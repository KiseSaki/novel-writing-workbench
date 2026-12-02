import { createHash, randomUUID } from 'node:crypto'
import type { DavSettingsWrite, SyncChoices, SyncPreview, SyncPullResult, SyncResult, SyncSelection } from '../shared/webdav'
import type { Library } from './library'
import { incomeDisabled, transferIncome } from '../shared/income-ledger.ts'
import type { LedgerScope } from '../shared/income-ledger'
import { sameRecord, staleRecords } from '../shared/reader-feedback.ts'
import type { LibraryStore } from './library-store'
import { DavStatus, WebDavClient } from './webdav-client.ts'
import type { DavConnection } from './webdav-settings'
import { readSnapshot, snapshotLimit, summarize, SyncError } from '../shared/work-snapshot.ts'
import { badTag, refreshed, unverified, vanished } from '../shared/webdav-direction.ts'
import { syncVersion } from '../shared/webdav-merge.ts'
import { sandboxSyncNotice } from '../shared/story-sandbox.ts'
import { confirmed, crossWorkIdea, decide, equalBinding, mergeAfterTransfer, pendingCopyMessage, resolved, sameRemote, staged, writingRecordConflict } from '../shared/webdav-plan.ts'
import type { Binding, Remote, Review, Version } from '../shared/webdav-plan'
import { needsSharedVersion, seriesTransferScope, staleSeries } from '../shared/series.ts'
import { missingVersionMessage, workWireJson } from '../shared/webdav-protocol.ts'

type Transfer = {
  token: string; library: Library; destination: string; selection: SyncSelection
  local?: Version; remote?: Remote; binding?: Binding; target?: Version; review?: Review
  download?: boolean; receipt?: Remote; uploaded?: boolean
}

function localWork(library: Library, id: string) {
  const work = library.webdav.snapshot(id)
  if (!work) return
  const json = JSON.stringify(work)
  if (Buffer.byteLength(json, 'utf8') > snapshotLimit) throw new SyncError('作品超出同步大小上限，本机稿保持原样。')
  try { readSnapshot(json, id) } catch { throw new SyncError('本机作品目录或正文无法生成同步快照，本机稿保持原样。') }
  return { work, json }
}

function pending(message: string): SyncResult & { kind: 'pending' } {
  return { kind: 'pending', message }
}

export class WebDavSync {
  private readonly store: LibraryStore
  private readonly connection: DavConnection
  private plan?: Transfer
  private verified?: string
  private busy = false

  constructor(store: LibraryStore, connection: DavConnection) {
    this.store = store
    this.connection = connection
  }

  settings() { return this.connection.read() }

  async state(workId: string) {
    const connection = await this.connection.current().catch(() => undefined)
    return connection ? this.store.using((library) => library.webdav.syncState(connection.destination, workId))
      : { bound: false, enabled: false, status: 'local' } as const
  }

  setAutomatic(workId: string, enabled: boolean) {
    return this.one(async () => {
      const { destination } = await this.connection.current()
      return this.store.using((library) => library.webdav.setAutomatic(destination, workId, enabled))
    })
  }

  private async one<T>(action: () => Promise<T>) {
    if (this.busy) throw new SyncError('WebDAV 正在处理上一项操作，请稍候。')
    this.busy = true
    try { return await action() } finally { this.busy = false }
  }

  private async connected<T>(action: (client: WebDavClient) => Promise<T>) {
    const client = new WebDavClient(await this.connection.current())
    try { return await action(client) } finally { client.close() }
  }

  private async verify(client: WebDavClient, create = false) {
    this.verified = undefined
    const works = await client.listing(create)
    await client.probe()
    this.verified = client.destination
    return works
  }

  configure(input: DavSettingsWrite) {
    return this.one(async () => {
      this.plan = undefined
      const prepared = await this.connection.prepare(input)
      const client = new WebDavClient(prepared.client)
      try {
        await this.verify(client, true)
        this.connection.save(prepared.saved)
        return this.connection.read()
      } finally { client.close() }
    })
  }

  incomeConsent(scope: LedgerScope, enabled?: boolean) {
    return this.one(async () => {
      const connection = await this.connection.current().catch(() => undefined)
      if (!connection) {
        if (enabled) throw new SyncError('请先配置 WebDAV 连接。')
        return false
      }
      return this.store.using((library) => library.webdav.incomeConsent(connection.destination, scope, enabled))
    })
  }

  synchronizeIncome(scope: LedgerScope) {
    return this.one(() => this.connected(async (client) => {
      const consent = { destination: client.destination, scope }
      const read = () => this.store.using((library) => {
        if (!library.webdav.incomeConsent(consent.destination, scope)) throw new SyncError(incomeDisabled)
        return { library, rows: library.webdav.incomeRows(scope) }
      })
      const initial = await read()
      return transferIncome(client, scope, initial.rows, async () => {
        const current = await read()
        if (current.library !== initial.library || !sameRecord(current.rows, initial.rows)) throw new SyncError(staleRecords)
      }, async (rows) => {
        const { value, dailyBackupWarning } = await this.store.writeProtected((library) => {
          if (library !== initial.library) throw new SyncError(staleRecords)
          return library.webdav.writeIncome(initial.rows, rows, consent)
        })
        return { changed: value, warning: dailyBackupWarning }
      })
    }))
  }

  check() {
    return this.one(() => this.connected(async (client) => {
      this.plan = undefined
      await this.verify(client)
    }))
  }

  catalog() {
    return this.one(() => this.connected(async (client) => {
      const works = this.verified === client.destination ? await client.listing() : await this.verify(client)
      return works.sort((left, right) => Number(!left.title) - Number(!right.title) ||
        (left.title ?? left.id).localeCompare(right.title ?? right.id, 'zh-CN') || left.id.localeCompare(right.id))
    }))
  }

  recoverSharedVersion(workId: string, versionId: string) {
    return this.one(() => this.connected(async (client) => {
      const current = await this.store.using((library) => ({ library, series: library.series.snapshot(workId) }))
      const pin = current.series?.pins.find((item) => item.versionId === versionId)
      if (!pin || !current.series?.info) throw new SyncError(staleSeries)
      if (pin.fixed) return {}
      const fixed = await client.sharedVersion(current.series.info.id, pin)
      if (!fixed) throw new SyncError(missingVersionMessage(pin))
      const { dailyBackupWarning } = await this.store.writeProtected((library) => {
        if (library !== current.library) throw new SyncError(staleSeries)
        library.series.recover(workId, fixed)
      })
      return { dailyBackupWarning }
    }))
  }

  private preserve(library: Library, destination: string, local: Version, remote: Remote, base: string | null,
    title = local.work.title, pending = false) {
    const id = local.work.id
    const identity = [destination, id, local.json, remote.json, base]
    if (pending) identity.push('待确认上传稿')
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    library.webdav.preserve(key, destination, id, title, local.json, remote.json, base)
    return key
  }

  private compare(library: Library, destination: string, selection: SyncSelection, remote?: Remote): SyncPreview {
    const { id, from } = selection
    const local = localWork(library, id)
    const binding = library.webdav.binding(destination, id)
    const decision = decide(from, local, remote, binding)
    const details = { token: randomUUID(), local: local && summarize(local.work), remote: remote && summarize(remote.work),
      syncedAt: binding?.syncedAt ?? undefined }
    const plan = { token: details.token, library, destination, selection, local, remote, binding }
    const review = decision.direction === 'paused' ? decision.review : undefined
    const base = review?.base?.json ?? binding?.base ?? null
    const attempted = decision.pending
    const attemptId = attempted && remote && this.preserve(library, destination, attempted, remote, base,
      `${attempted.work.title} · 待确认上传稿`, true)
    const keep = attempted || review || decision.direction === 'paused' && decision.copies
    const copyId = keep && local && remote ? this.preserve(library, destination, local, remote, base) : undefined
    if (local) library.webdav.markConflict(destination, id, Boolean(copyId && decision.direction === 'paused'))
    if (decision.direction === 'paused') {
      let conflict: SyncPreview['conflict']
      if (review && copyId) {
        this.plan = { ...plan, review }
        conflict = { id: attemptId ? `${copyId}:${attemptId}` : copyId, items: review.items }
      }
      return { ...details, direction: 'paused', message: decision.message, conflict }
    }
    if (decision.direction === 'none') {
      const missing = needsSharedVersion(remote?.work.series ?? local?.work.series)
      if (missing) return { ...details, direction: 'paused', message: missingVersionMessage(missing) }
      if (remote && (binding?.base !== remote.json || binding.etag !== remote.etag || binding.pending)) {
        const next = confirmed(remote)
        library.webdav.confirm(destination, id, remote.json, remote.etag, next.syncedAt!)
        details.syncedAt = next.syncedAt!
      }
      const message = decision.dirty ? '已核对先前的上传。本机还有新改动，请重新预览。' : '本机与远端已一致。'
      return { ...details, direction: 'none', needsFollowup: decision.dirty, message: attempted ? `${message}${pendingCopyMessage}` : message }
    }
    const missing = needsSharedVersion(decision.target.work.series)
    if (missing) return { ...details, direction: 'paused', message: missingVersionMessage(missing) }
    if (library.planning.hasOtherOwner(id, decision.target.work.planning)) return { ...details, direction: 'paused', message: crossWorkIdea }
    if (library.webdav.hasWritingConflict(id, decision.target.work.writing)) return { ...details, direction: 'paused', message: writingRecordConflict }
    this.plan = { ...plan, download: decision.direction === 'download', target: decision.target }
    const message = [attempted && pendingCopyMessage, sandboxSyncNotice(decision.target.work),
      seriesTransferScope(decision.target.work.series)].filter(Boolean).join(' ')
    return { ...details, direction: decision.direction, message: message || undefined }
  }

  preview(selection: SyncSelection) {
    return this.one(() => this.connected(async (client): Promise<SyncPreview> => {
      this.plan = undefined
      if (this.verified !== client.destination) await this.verify(client)
      const remote = await client.read(selection.id)
      return this.store.using((library) => this.compare(library, client.destination, selection, remote))
    }))
  }

  transfer(token: string, choices?: SyncChoices) {
    return this.one(() => this.connected(async (client): Promise<SyncResult> => {
      const plan = this.plan
      if (!plan || plan.token !== token || plan.receipt || plan.destination !== client.destination) return pending(refreshed)
      this.plan = undefined
      const { selection, destination, binding, local } = plan
      const { id } = selection
      const target = plan.review ? resolved(plan.review, choices) : plan.target!
      const missing = needsSharedVersion(target.work.series)
      if (missing) return pending(missingVersionMessage(missing))
      const review = plan.review
      if (review && target.json !== local?.json && Object.values(choices ?? {}).some((choice) => choice?.side === 'manual')) {
        // 手工合并稿先留在本机。远端继续变化或传输失败时，作者仍能读回这份稿。
        const saved = await this.store.using((library) => library === plan.library &&
          this.preserve(library, destination, target, review.remote, review.base?.json ?? null, `${target.work.title} · 手工合并稿`))
        if (!saved) return pending(refreshed)
      }
      const remote = await client.read(id)
      const same = sameRemote(remote, plan.remote)
      if (!same) {
        const preview = await this.store.using((library) => library === plan.library ? this.compare(library, destination, selection, remote) : undefined)
        return { ...pending(binding?.base && !remote ? vanished : refreshed), preview }
      }
      const download = plan.download || target.json === remote?.json
      if (download && remote) {
        this.plan = { ...plan, target, receipt: remote }
        return { kind: 'ready', message: '远端稿已核对，正在检查本机正文…' }
      }
      const attempt = staged(binding, local!, target, remote)
      const repairing = remote?.work.series && workWireJson(remote.work) === workWireJson(target.work)
      const checked = await this.store.using((library): SyncResult | undefined => {
        if (library !== plan.library || !equalBinding(binding, library.webdav.binding(destination, id))) return pending(refreshed)
        if (localWork(library, id)?.json !== local?.json) return { ...pending(refreshed), preview: this.compare(library, destination, selection, remote) }
        if (library.planning.hasOtherOwner(id, target.work.planning)) return pending(crossWorkIdea)
        if (library.webdav.hasWritingConflict(id, target.work.writing)) return pending(writingRecordConflict)
        if (!repairing) library.webdav.startUpload(destination, id, attempt.pending!)
      })
      if (checked) return checked
      if (repairing) {
        await client.writeSharedVersions(target.work)
        const receipt = await client.read(id)
        if (receipt?.etag !== remote.etag || receipt.json !== target.json) return pending(refreshed)
        this.plan = { ...plan, target, receipt, uploaded: true }
        return { kind: 'ready', message: '远端固定版已复读确认，正在核对本机正文…' }
      }
      let failure: unknown
      try {
        await client.write(id, target.json, remote?.etag)
      } catch (error) {
        if (error instanceof DavStatus && error.status === 412) {
          // 重新比较最新远端；本次确认的取舍不能用于尚未核对的稿件。
          await this.store.using((library) => {
            if (library === plan.library && equalBinding(attempt, library.webdav.binding(destination, id))) {
              library.webdav.rejectUpload(destination, id, binding)
            }
          })
          const latest = await client.read(id).then((work) => ({ work }), () => undefined)
          const preview = latest && await this.store.using((library) => library === plan.library
            ? this.compare(library, destination, selection, latest.work) : undefined)
          return { ...pending('远端版本已变化，条件写入被拒绝。本机稿已保留，请核对最新版本。'), preview }
        }
        failure = error
      }
      const receipt = await client.read(id).catch(() => undefined)
      if (receipt?.json !== target.json) return pending(failure instanceof DavStatus ? `${failure.message} ${unverified}` : unverified)
      if (remote && receipt.etag === remote.etag) return pending(badTag)
      await client.publishTitle(id, receipt.work.title, receipt.etag)
      this.plan = { ...plan, target, binding: attempt, receipt, uploaded: true }
      return { kind: 'ready', message: '远端已复读确认，正在核对本机正文…' }
    }))
  }

  apply(token: string) {
    return this.one(async (): Promise<SyncPullResult> => {
      const plan = this.plan
      if (!plan || plan.token !== token || !plan.receipt || !plan.target) return pending(refreshed)
      this.plan = undefined
      const { destination, selection, local, receipt } = plan
      const { id } = selection
      const { value, dailyBackupWarning } = await this.store.writeProtected((library): SyncPullResult => {
        if (library !== plan.library || !equalBinding(plan.binding, library.webdav.binding(destination, id))) return pending(refreshed)
        const current = localWork(library, id)
        let target = plan.target!
        if (local && current && current.json !== local.json && current.json !== target.json) {
          // 以传输开始时的本机稿为共同底稿接回后来保存的改动。
          const merged = mergeAfterTransfer(local, current, target, receipt, plan.binding)
          if (merged.paused || merged.conflicts.length) {
            return { ...pending('同步期间本机有新改动。请核对保留的稿件。'), preview: this.compare(library, destination, selection, receipt) }
          }
          target = syncVersion(merged.work)
        } else if (current?.json !== local?.json && current?.json !== target.json) return pending(refreshed)
        const syncedAt = Date.now()
        if (!library.webdav.apply(destination, current?.json, target.work, receipt.etag, syncedAt, receipt.json,
          plan.remote?.work, local?.work, receipt.work)) return pending(refreshed)
        const opened = current?.json !== target.json ? library.openRecent() ?? undefined : undefined
        return target.json === receipt.json
          ? { kind: 'complete', message: plan.uploaded ? '已上传，远端稿已复读确认。' : '已下载并保存到本机书库。', opened, syncedAt }
          : { ...pending('已确认远端稿。本机新改动已保留，等待下次同步。'), opened, syncedAt, needsFollowup: true }
      })
      return { ...value, dailyBackupWarning }
    })
  }
}
