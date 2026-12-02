import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { CommunityError, communityFailure, communityInvalid, communityOffline, emptyCommunitySettings, matrixId, object,
  progressValue, readableState, readGoal, readRoom, roomGoalEvent, roomProgressEvent } from '../shared/community.ts'
import type { CommunitySettings } from '../shared/community'
import { endpoint } from '../shared/webdav-connection.ts'
import type { SecureStorage } from './webdav-settings'

type Access = { endpoint: string; account: string; discussion: string; token: string }
const secureFailure = '无法使用系统安全存储。请重新填写 Matrix 访问令牌，或清除此设备上的连接。'
const localFailure = '无法保存本机 Matrix 连接设置，请检查本机存储后重试。'
const tokenPattern = /^[A-Za-z0-9._~+/-]{1,4094}={0,2}$/u

function safeText(value: unknown, limit: number, message: string, multiline = false) {
  if (typeof value !== 'string') throw new CommunityError(message)
  const cleaned = value.trim()
  const checked = multiline ? cleaned.replace(/[\n\r\t]/gu, '') : cleaned
  if (!cleaned || cleaned.length > limit || !cleaned.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(checked)) {
    throw new CommunityError(message)
  }
  return cleaned
}

const segment = encodeURIComponent
const v3 = '_matrix/client/v3'

export class CommunityConnection {
  private busy = false
  private readonly file: string
  private readonly secure: SecureStorage

  constructor(file: string, secure: SecureStorage) {
    this.file = file
    this.secure = secure
  }

  private summary(access: Access): CommunitySettings {
    const { endpoint, account, discussion } = access
    return { endpoint, account, discussion, connected: true }
  }

  private async unlock(optional = false): Promise<Access | undefined> {
    try {
      const encrypted = readFileSync(this.file, 'utf8')
      if (!await this.secure.available() || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encrypted)) throw new Error()
      const saved = object(JSON.parse(await this.secure.decrypt(Buffer.from(encrypted, 'base64'))))
      if (typeof saved.endpoint !== 'string' || typeof saved.token !== 'string' || !tokenPattern.test(saved.token)) throw new Error()
      return { endpoint: endpoint(saved.endpoint), token: saved.token,
        account: matrixId(saved.account, 'account'), discussion: matrixId(saved.discussion, 'address') }
    } catch (error) {
      if (object(error).code === 'ENOENT' && optional) return
      throw new CommunityError(secureFailure)
    }
  }

  private async save(args: Record<string, unknown>) {
    if (typeof args.endpoint !== 'string' || typeof args.token !== 'string') throw new CommunityError('请填写 Matrix 服务地址和访问令牌。')
    let service: string
    try { service = endpoint(args.endpoint) } catch (error) {
      throw new CommunityError(error instanceof Error ? error.message : communityInvalid)
    }
    const discussion = matrixId(typeof args.discussion === 'string' ? args.discussion.trim() : args.discussion, 'address')
    const old = args.token.trim() ? undefined : await this.unlock(true)
    const token = args.token.trim() || (old?.endpoint === service ? old.token : '')
    if (!tokenPattern.test(token)) throw new CommunityError('请在访问令牌栏填写有效的 Matrix 访问令牌。')
    if ([service, decodeURIComponent(service), discussion].some((field) => field === token || token.length >= 8 && field.includes(token))) {
      throw new CommunityError('请只在访问令牌栏填写令牌。')
    }
    const identity = object(await this.request({ endpoint: service, token }, `${v3}/account/whoami`))
    if (identity.is_guest === true) throw new CommunityError('请使用可读写房间的 Matrix 账号。')
    const access = { endpoint: service, token, discussion, account: matrixId(identity.user_id, 'account') }
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      let encrypted: Buffer
      try {
        if (!await this.secure.available()) throw new Error()
        encrypted = await this.secure.encrypt(JSON.stringify(access))
      } catch { throw new CommunityError(secureFailure) }
      writeFileSync(temporary, encrypted.toString('base64'), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, this.file)
    } catch (error) {
      if (error instanceof CommunityError) throw error
      throw new CommunityError(localFailure)
    } finally {
      try { rmSync(temporary, { force: true }) } catch { /* 保留固定的本机存储反馈。 */ }
    }
    return this.summary(access)
  }

  async command(raw: unknown): Promise<unknown> {
    if (this.busy) throw new CommunityError('社区正在处理上一项操作，请稍候再试。')
    this.busy = true
    try {
      const args = object(raw)
      if (args.op === 'settings') {
        const access = await this.unlock(true)
        return access ? this.summary(access) : emptyCommunitySettings
      }
      if (args.op === 'clear') {
        try { rmSync(this.file, { force: true }) } catch { throw new CommunityError(localFailure) }
        return emptyCommunitySettings
      }
      if (args.op === 'save') return await this.save(args)
      const access = await this.unlock(true)
      if (!access) throw new CommunityError('请先保存 Matrix 连接设置。')
      return await this.run(access, args)
    } finally { this.busy = false }
  }

  private async run(access: Access, args: Record<string, unknown>): Promise<unknown> {
    const { op } = args
    if (op === 'create') {
      const name = safeText(args.name, 100, '请填写 1 至 100 字的房间名称。')
      const invite = args.invite === '' ? [] : [matrixId(args.invite, 'account')]
      if (invite.includes(access.account)) throw new CommunityError('请输入同伴的 Matrix 账号 ID。')
      return this.request(access, `${v3}/createRoom`, 'POST', {
        name, invite, preset: 'private_chat', visibility: 'private',
        initial_state: [{ type: roomGoalEvent, state_key: '', content: readGoal(args.goal) }],
        power_level_content_override: { events: { [roomProgressEvent]: 0, 'm.room.history_visibility': 100,
          'm.room.server_acl': 100, 'm.room.tombstone': 100, 'm.room.encryption': 100 } },
      })
    }
    if (op === 'join') return this.request(access, `${v3}/join/${segment(matrixId(args.room, 'address'))}`, 'POST', {})
    if (op === 'resolve') return this.request(access, `${v3}/directory/room/${segment(matrixId(args.room, 'alias'))}`)
    const room = matrixId(args.room, 'room')
    const root = `${v3}/rooms/${segment(room)}`
    if (op === 'state') return this.request(access, `${root}/state`)
    if (op === 'progress') {
      const value = progressValue(args.value)
      readRoom(room, await this.request(access, `${root}/state`), access.account)
      return this.request(access, `${root}/state/${roomProgressEvent}/${segment(access.account)}`, 'PUT', { value })
    }
    if (op === 'history' || op === 'replies') {
      const query = new URLSearchParams({ limit: '40' })
      if (args.from !== undefined) query.set('from', safeText(args.from, 2048, communityInvalid))
      if (op === 'history') {
        query.set('dir', 'b')
        query.set('filter', JSON.stringify({ types: ['m.room.message'] }))
        return this.request(access, `${root}/messages?${query}`)
      }
      const event = segment(matrixId(args.root, 'event'))
      return this.request(access, `_matrix/client/v1/rooms/${segment(room)}/relations/${event}/m.thread/m.room.message?${query}`)
    }
    if (op === 'post') {
      const body = safeText(args.text, 4_000, '请输入 1 至 4000 字的讨论内容。', true)
      if (typeof args.txn !== 'string' || !/^[0-9a-f-]{36}$/u.test(args.txn)) throw new CommunityError(communityInvalid)
      const event = args.root === undefined ? undefined : matrixId(args.root, 'event')
      const previous = event && (args.previous === undefined ? event : matrixId(args.previous, 'event'))
      readableState(await this.request(access, `${root}/state`), access.account)
      return this.request(access, `${root}/send/m.room.message/${args.txn}`, 'PUT', {
        msgtype: 'm.text', body, ...(event ? { 'm.relates_to': { rel_type: 'm.thread', event_id: event,
          is_falling_back: true, 'm.in_reply_to': { event_id: previous } } } : {}),
      })
    }
    throw new CommunityError(communityInvalid)
  }

  private async request(access: Pick<Access, 'endpoint' | 'token'>, route: string, method = 'GET', body?: object): Promise<unknown> {
    try {
      const response = await fetch(new URL(route, access.endpoint), { method, redirect: 'manual', cache: 'no-store',
        signal: AbortSignal.timeout(12_000), headers: { Authorization: `Bearer ${access.token}`, Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new CommunityError(communityFailure(response.status))
      }
      const reader = response.body?.getReader()
      if (!reader) throw new CommunityError(communityInvalid)
      const parts: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > 4 * 1024 * 1024) throw new CommunityError('Matrix 房间响应过大，请选择较小的房间。')
          parts.push(part.value)
        }
      } finally {
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
        if (access.token.length >= 8 && text.includes(access.token)) throw new Error()
        return JSON.parse(text)
      } catch { throw new CommunityError(communityInvalid) }
    } catch (error) {
      if (error instanceof CommunityError) throw error
      throw new CommunityError(communityOffline)
    }
  }
}
