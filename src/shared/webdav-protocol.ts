import { DOMParser, type Element } from '@xmldom/xmldom'
import type { DavCatalogItem, WorkSnapshot } from './webdav'
import { readSnapshot, snapshotLimit, SyncError, uuidPattern, validTitle } from './work-snapshot.ts'
import { readIncomeList } from './income-ledger.ts'
import type { IncomeRow, LedgerScope } from './income-ledger'
import { attachVersion, fixedLabel, pinReference, readSeriesSnapshot, readSharedVersion, sharedVersionDigest } from './series.ts'
import type { SharedPin } from './series'

const workbenchNamespace = 'urn:novel-writing-workbench:webdav'
const collectionQuery = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:W="${workbenchNamespace}"><D:prop><D:resourcetype/><D:getetag/><W:work-title/></D:prop></D:propfind>`
const utf8 = new TextDecoder('utf-8', { fatal: true })
const incompatible = '服务未通过强 ETag 和条件写入验证，本机稿保持原样。'
const badListing = '服务返回了无法识别的 WebDAV 专用目录。请检查地址和目录权限后重试。'
export const tlsFailure = 'HTTPS 证书无法通过校验。请检查服务地址和系统信任设置。'
export const networkFailure = '暂时无法连接 WebDAV。请检查网络或稍后重试，本机稿保持原样。'

export type DavReply = { status: number; etag?: string; body: Uint8Array }
export type DavAccess = { url: URL; destination: string; authorization: string }
export type DavSend = (method: string, url: URL, headers: Record<string, string>, body: string | undefined, timeout: number, limit: number) => Promise<DavReply>
type WriteCondition = { 'If-Match': string } | { 'If-None-Match': '*' }

const versionFile = (id: string) => `shared-${id}.json`

export function missingVersionMessage(pin: SharedPin) {
  return `「${pin.name}」${fixedLabel(pin.number, pin.versionId)} 的固定版未找到。请在系列引用中重试下载，或从持有该固定版的设备同步。`
}

export function workWireJson(work: WorkSnapshot) {
  if (!work.series) return JSON.stringify(work)
  return JSON.stringify({ ...work, series: { info: work.series.info, pins: work.series.pins.map(pinReference) } })
}

export class DavStatus extends SyncError {
  readonly status: number

  constructor(status: number) {
    super(status === 401 || status === 403 ? 'WebDAV 验证失败或目录权限不足。请检查账户、应用密码和目录权限。'
      : status === 507 ? 'WebDAV 空间不足。请释放远端空间后再试，本机稿保持原样。'
        : status >= 300 && status < 400 ? 'WebDAV 地址返回了重定向。请填写最终的 HTTPS 服务地址。'
          : `WebDAV 请求未能完成（HTTP ${status}）。请稍后重试，本机稿保持原样。`)
    this.status = status
  }
}

function children(parent: Element, name: string, namespace = 'DAV:'): Element[] {
  const matches: Element[] = []
  for (let item = parent.firstChild; item; item = item.nextSibling) {
    if (item.nodeType === 1 && (item as Element).namespaceURI === namespace && (item as Element).localName === name) {
      matches.push(item as Element)
    }
  }
  return matches
}

function decodedPath(url: URL) {
  return url.pathname.replace(/\/$/u, '').slice(1).split('/')
    .map((segment) => {
      const decoded = decodeURIComponent(segment)
      if (/[/\\\u0000-\u001f\u007f]/u.test(decoded)) throw new Error()
      return decoded
    })
}

function successfulProperties(response: Element) {
  return children(response, 'propstat').flatMap((status) => {
    const line = children(status, 'status')[0]?.textContent?.trim() ?? ''
    return /^HTTP\/\d(?:\.\d)? 200(?: |$)/u.test(line) ? children(status, 'prop') : []
  })
}

function listedTitle(props: Element[]) {
  const tags = props.flatMap((prop) => children(prop, 'getetag'))
  const entries = props.flatMap((prop) => children(prop, 'work-title', workbenchNamespace))
  const tag = tags[0]?.textContent?.trim()
  const entry = entries[0]?.textContent
  if (tags.length !== 1 || entries.length !== 1 || !isStrongEtag(tag) || !entry || entry.length > 2048) return
  try {
    const metadata = JSON.parse(entry)
    if (metadata?.etag === tag && Object.keys(metadata).length === 2 && validTitle(metadata.title)) return metadata.title
  } catch {
    // 无法识别的书名属性不影响 UUID 选书。
  }
}

export function parseCatalog(body: Uint8Array, directory: URL): DavCatalogItem[] {
  try {
    const [first, second] = body
    const encoding = first === 0xff && second === 0xfe || first === 0x3c && second === 0 ? 'utf-16le'
      : first === 0xfe && second === 0xff || first === 0 && second === 0x3c ? 'utf-16be' : 'utf-8'
    const xml = new TextDecoder(encoding, { fatal: true }).decode(body)
    if (/<!DOCTYPE/iu.test(xml)) throw new Error()
    const root = new DOMParser({ onError: () => { throw new Error() } }).parseFromString(xml, 'application/xml').documentElement
    if (root?.namespaceURI !== 'DAV:' || root.localName !== 'multistatus') throw new Error()
    const base = decodedPath(directory)
    const works = new Map<string, DavCatalogItem>()
    let foundDirectory = false
    for (const item of children(root, 'response')) {
      const href = children(item, 'href')[0]?.textContent?.trim()
      if (!href || !/^(?:\/(?!\/)|https:\/\/)/iu.test(href) || /[\\?#]/u.test(href)) continue
      const url = new URL(href, directory)
      if (url.origin !== directory.origin || url.username || url.password) continue
      let pieces: string[]
      try { pieces = decodedPath(url) } catch { continue }
      if (!base.every((part, index) => pieces[index] === part)) continue
      const props = successfulProperties(item)
      const type = props.flatMap((prop) => children(prop, 'resourcetype'))[0]
      if (!type) continue
      const collection = children(type, 'collection').length > 0
      if (pieces.length === base.length && collection) foundDirectory = true
      if (pieces.length !== base.length + 1 || collection || url.pathname.endsWith('/')) continue
      const file = pieces[base.length]
      const id = file.slice(0, -5)
      if (!file.endsWith('.json') || !uuidPattern.test(id)) continue
      const title = works.has(id) ? undefined : listedTitle(props)
      works.set(id, title ? { id, title } : { id })
    }
    if (!foundDirectory) throw new Error()
    return [...works.values()]
  } catch {
    throw new SyncError(badListing)
  }
}

function isStrongEtag(etag: string | undefined): etag is string {
  return typeof etag === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(etag)
}

function strongEtag(etag: string | undefined): string {
  if (!isStrongEtag(etag)) {
    throw new SyncError('远端未提供可用于安全同步的强 ETag。本机稿保持原样。')
  }
  return etag
}

function expect(reply: DavReply, ...statuses: number[]) {
  if (!statuses.includes(reply.status)) throw new DavStatus(reply.status)
}

function ledgerFile(scope: LedgerScope) {
  if (scope !== 'account' && !uuidPattern.test(scope)) throw new SyncError('无效的账本同步范围。')
  return `ledger-${scope}.json`
}

const ledgerLimit = 8 * 1024 * 1024
export class DavProtocol {
  private readonly access: DavAccess
  private readonly transport: DavSend
  private readonly makeId: () => string

  constructor(access: DavAccess, transport: DavSend, makeId: () => string) {
    this.access = access
    this.transport = transport
    this.makeId = makeId
  }

  get destination() { return this.access.destination }

  private send(method: string, name: string, headers: Record<string, string> = {}, content?: string, timeout = 12_000) {
    const url = new URL(name, this.access.url)
    const limit = name.startsWith('ledger-') ? ledgerLimit : method === 'GET' ? snapshotLimit : 2 * 1024 * 1024
    return this.transport(method, url, {
      Authorization: this.access.authorization, 'Cache-Control': 'no-store, no-cache', 'Accept-Encoding': 'identity', ...headers,
    }, content, timeout, limit)
  }

  private async raw(name: string) {
    const reply = await this.send('GET', name)
    if (reply.status === 404) return
    expect(reply, 200)
    const etag = strongEtag(reply.etag)
    let text: string
    try { text = utf8.decode(reply.body) } catch {
      throw new SyncError('远端作品无法按 UTF-8 读取。本机稿保持原样。')
    }
    return { etag, text }
  }

  async read(workId: string) {
    const resource = await this.raw(`${workId}.json`)
    if (!resource) return
    const work = readSnapshot(resource.text, workId)
    if (work.series) {
      const { info, pins } = readSeriesSnapshot(JSON.parse(resource.text).series, true)
      // 校验主文档的作用域和引用后，才按固定 ID 下载实际读取的版本。
      work.series = { info, pins: [] }
      for (const pin of pins) work.series.pins.push(attachVersion(pin, info!.id, await this.sharedVersion(info!.id, pin)))
      if (new TextEncoder().encode(JSON.stringify(work)).length > snapshotLimit) {
        throw new SyncError('作品与共享资料超出同步大小上限，本机稿保持原样。')
      }
    }
    return { etag: resource.etag, work, json: JSON.stringify(work) }
  }

  private async put(name: string, data: string, condition: WriteCondition) {
    return this.send('PUT', name, { ...condition, 'Content-Type': 'application/json; charset=utf-8' }, data)
  }

  async write(workId: string, data: string, etag: string | undefined) {
    const work = readSnapshot(data, workId)
    await this.writeSharedVersions(work)
    expect(await this.put(`${workId}.json`, workWireJson(work), etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }), 200, 201, 204)
  }

  async readIncome(scope: LedgerScope) {
    const found = await this.raw(ledgerFile(scope))
    if (!found) return
    try {
      if (new TextEncoder().encode(found.text).byteLength > ledgerLimit) throw new Error()
      const { version, scope: owner, rows } = JSON.parse(found.text)
      if (version !== 1 || owner !== scope) throw new Error()
      const checked = readIncomeList(rows, scope)
      return { etag: found.etag, rows: checked, needsRewrite: JSON.stringify(rows) !== JSON.stringify(checked) }
    } catch { throw new SyncError('远端账本格式或同步范围无效，本机账本保持原样。') }
  }

  async writeIncome(scope: LedgerScope, rows: IncomeRow[], etag?: string) {
    const name = ledgerFile(scope)
    const body = JSON.stringify({ version: 1, scope, rows: readIncomeList(rows, scope) })
    if (new TextEncoder().encode(body).byteLength > ledgerLimit) throw new SyncError('账本超出同步大小上限。')
    const reply = await this.put(name, body, etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
    if (reply.status === 412) throw new SyncError('另一端已更新远端账本，请重新同步。')
    expect(reply, 200, 201, 204)
  }

  async sharedVersion(seriesId: string, pin: SharedPin) {
    const resource = await this.raw(versionFile(pin.versionId))
    if (!resource) return
    try {
      const fixed = readSharedVersion(JSON.parse(resource.text))
      attachVersion(pin, seriesId, fixed)
      if (await sharedVersionDigest(fixed) === pin.digest) return fixed
    } catch {
      // 远端内容与已保存的名称、版本和指纹不符时不能替换作者的引用。
    }
    throw new SyncError(`「${pin.name}」${fixedLabel(pin.number, pin.versionId)} 的远端内容与引用不兼容，作品保持原样。`)
  }

  async writeSharedVersions(work: WorkSnapshot) {
    for (const pin of work.series?.pins ?? []) {
      if (!pin.fixed) throw new SyncError(missingVersionMessage(pin))
      const seriesId = work.series!.info!.id
      if (await sharedVersionDigest(pin.fixed) !== pin.digest) throw new SyncError(missingVersionMessage(pin))
      // 固定版只允许首次创建，并且先读回确认，再提交引用它的作品。
      const reply = await this.put(versionFile(pin.versionId), JSON.stringify(pin.fixed), { 'If-None-Match': '*' })
      if (reply.status !== 412 && ![200, 201, 204].includes(reply.status)) throw new SyncError(new DavStatus(reply.status).message)
      if (!await this.sharedVersion(seriesId, pin)) throw new SyncError(missingVersionMessage(pin))
    }
  }

  async publishTitle(workId: string, title: string, etag: string) {
    const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\ufffe': '\\ufffe', '\uffff': '\\uffff' }
    const value = JSON.stringify({ title, etag }).replace(/[&<>\ufffe\uffff]/gu, (character) => entities[character])
    const body = `<D:propertyupdate xmlns:D="DAV:" xmlns:W="${workbenchNamespace}"><D:set><D:prop><W:work-title>${value}</W:work-title></D:prop></D:set></D:propertyupdate>`
    // 书名属性只供列举。拒绝、超时或标签过期时，后续列表按 UUID 显示。
    await this.send('PROPPATCH', `${workId}.json`, {
      'If-Match': etag, 'Content-Type': 'application/xml; charset=utf-8',
    }, body, 2500).catch(() => undefined)
  }

  async listing(create = false) {
    const list = () => this.send('PROPFIND', '', { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, collectionQuery)
    let reply = await list()
    if (reply.status === 404 && create) {
      expect(await this.send('MKCOL', ''), 201, 405)
      reply = await list()
    }
    if (reply.status === 404) throw new SyncError('WebDAV 专用目录已找不到。请检查连接设置，本机稿保持原样。')
    expect(reply, 207)
    return parseCatalog(reply.body, this.access.url)
  }

  async probe() {
    const name = `.workbench-probe-${this.makeId()}.tmp`
    const initial = '{"probe":1}'
    const updated = '{"probe":2}'
    const refused = '{"probe":3}'
    let mayExist = true
    let confirmedTag: string | undefined
    try {
      const creation = await this.put(name, initial, { 'If-None-Match': '*' })
      mayExist = creation.status !== 412
      expect(creation, 200, 201, 204)
      const first = await this.raw(name)
      if (first?.text !== initial) throw new SyncError(incompatible)
      expect(await this.put(name, updated, { 'If-Match': first.etag }), 200, 201, 204)
      const next = await this.raw(name)
      if (next?.text !== updated || next.etag === first.etag) throw new SyncError(incompatible)
      const stale = await this.put(name, refused, { 'If-Match': first.etag })
      const afterStale = await this.raw(name)
      if (stale.status !== 412 || afterStale?.etag !== next.etag || afterStale.text !== updated) throw new SyncError(incompatible)
      const duplicate = await this.put(name, refused, { 'If-None-Match': '*' })
      const afterDuplicate = await this.raw(name)
      if (duplicate.status !== 412 || afterDuplicate?.etag !== next.etag || afterDuplicate.text !== updated) {
        throw new SyncError(incompatible)
      }
      confirmedTag = afterDuplicate.etag
    } finally {
      if (mayExist) {
        // 仅清理本轮随机探测项，并核对它仍然含有本轮探测内容。
        if (!confirmedTag) {
          const item = await this.raw(name).catch(() => undefined)
          if (item && [initial, updated, refused].includes(item.text)) confirmedTag = item.etag
        }
        if (confirmedTag) {
          await this.send('DELETE', name, { 'If-Match': confirmedTag }).catch(() => undefined)
        }
      }
    }
  }
}
