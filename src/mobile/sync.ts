import type { DavSettings, DavSettingsWrite, SyncChoices, SyncPreview, SyncResult, SyncSelection, WorkSnapshot } from '../shared/webdav'
import { directoryName, endpoint, validAuth, validateSecret } from '../shared/webdav-connection'
import { badTag, refreshed, unverified, vanished } from '../shared/webdav-direction'
import { syncVersion } from '../shared/webdav-merge'
import { sandboxSyncNotice } from '../shared/story-sandbox'
import { confirmed, crossWorkIdea, decide, equalBinding, mergeAfterTransfer, pendingCopyMessage, resolved, sameRemote, staged, writingRecordConflict } from '../shared/webdav-plan'
import type { Binding, Remote, Review, Version } from '../shared/webdav-plan'
import { DavProtocol, DavStatus, missingVersionMessage, workWireJson } from '../shared/webdav-protocol'
import { needsSharedVersion, prepareSeriesChange, seriesTransferScope, staleSeries } from '../shared/series'
import type { SeriesApi } from '../shared/series'
import { readSnapshot, snapshotLimit, summarize, SyncError, uuidPattern } from '../shared/work-snapshot'
import { libraryFiles, local, nativeDav, secure } from './device'
import type { WorkSyncState } from '../shared/handoff'
import { transferIncome } from '../shared/income-ledger'
import type { LedgerApi } from '../shared/income-ledger'
import { sameRecord, staleRecords } from '../shared/reader-feedback'
import type { SyncWriteKey } from './device'

type Commit = (action: () => Promise<SyncResult>) => Promise<SyncResult>
type Plan = { key: SyncWriteKey; selection: SyncSelection; token: string; existing?: Version; remote?: Remote; binding?: Binding;
  target?: Version; review?: Review; download?: boolean }
export type MobilePreview = SyncPreview & { firstUpload?: boolean; preserved?: boolean }

const encoder = new TextEncoder()
const pending = (message: string): SyncResult => ({ kind: 'pending', message })
const completed = (message: string, syncedAt: number): SyncResult => ({ kind: 'complete', message, syncedAt })
const ideaIds = (work: WorkSnapshot) => work.planning?.ideas.flatMap((idea) => 'deleted' in idea ? [] : [idea.id])

async function digest(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function asVersion(work: WorkSnapshot | undefined): Version | undefined {
  if (!work) return
  if (!work.volumes.some(({ chapters }) => chapters.length)) throw new SyncError('请在目录中添加至少一卷和一章，再同步这部作品。')
  const json = JSON.stringify(work)
  if (encoder.encode(json).length > snapshotLimit) throw new SyncError('作品超出同步大小上限，本机稿保持原样。')
  try { readSnapshot(json, work.id) }
  catch { throw new SyncError('本机作品目录或正文无法生成同步快照，本机稿保持原样。') }
  return { work, json }
}

export class MobileSync {
  private busy = false
  private verified?: string
  private plan?: Plan

  ledgerApi(generation: () => string): LedgerApi {
    return {
      state: () => local.ledger(generation()),
      save: (expected, rows) => local.ledgerSave(generation(), expected, rows),
      consent: (scope, enabled) => this.one(async () => {
        const settings = await secure.read()
        if (!settings.hasPassword && !enabled) return false
        const client = await this.client()
        return local.ledgerConsent(generation(), scope, client.destination, enabled)
      }),
      synchronize: (scope) => this.one(async () => {
        const owner = generation()
        const client = await this.client()
        const read = async () => (await local.ledger(owner, scope, client.destination)).rows
        const expected = await read()
        return transferIncome(client, scope, expected, async () => {
          if (!sameRecord(await read(), expected)) throw new SyncError(staleRecords)
        }, (rows) => local.ledgerSave(owner, expected, rows, scope, client.destination))
      }),
    }
  }

  seriesApi(generation: string): SeriesApi {
    return {
      state: (workId) => local.seriesState(workId, generation),
      save: async (workId, change) => {
        const current = await local.seriesState(workId, generation)
        const { warning } = await local.seriesCommit(workId, generation, prepareSeriesChange(current, change))
        return { dailyBackupWarning: warning }
      },
      recover: (workId, versionId) => this.one(async () => {
        const { snapshot } = await local.seriesState(workId, generation)
        const pin = snapshot?.pins.find((item) => item.versionId === versionId)
        if (!pin || !snapshot?.info) throw new SyncError(staleSeries)
        if (pin.fixed) return {}
        const client = await this.client()
        const fixed = await client.sharedVersion(snapshot.info.id, pin)
        if (!fixed) throw new SyncError(missingVersionMessage(pin))
        const { warning } = await local.seriesRecover(workId, generation, fixed)
        return { dailyBackupWarning: warning }
      }),
    }
  }

  private async one<T>(action: () => Promise<T>) {
    if (this.busy) throw new SyncError('WebDAV 正在处理上一项操作，请稍候。')
    this.busy = true
    try { return await action() } finally { this.busy = false }
  }

  private async client(settings?: DavSettings) {
    const configured = settings ?? await secure.read()
    if (!configured.hasPassword) throw new SyncError('请先保存并验证 WebDAV 连接。')
    const url = new URL(`${encodeURIComponent(configured.directory)}/`, configured.endpoint)
    const destination = await digest(JSON.stringify([url.href, configured.account]))
    return new DavProtocol({ url, destination, authorization: '' }, nativeDav(Boolean(settings)), () => crypto.randomUUID())
  }

  private async verify(client: DavProtocol, create = false) {
    this.verified = undefined
    const result = await client.listing(create)
    await client.probe()
    this.verified = client.destination
    return result
  }

  settings() { return secure.read() }

  async state(id: string): Promise<WorkSyncState> {
    const settings = await secure.read()
    if (!settings.hasPassword) return { bound: false, enabled: false, status: 'local' }
    const client = await this.client(settings)
    return local.workSyncState({ id, destination: client.destination })
  }

  setAutomatic(id: string, enabled: boolean) {
    return this.one(async () => {
      const client = await this.client()
      const key = { id, destination: client.destination }
      const { generation } = await local.syncRead(key)
      return local.setAutomatic({ ...key, generation }, enabled)
    })
  }

  restoreLibrary(token: string) {
    return this.one(async () => {
      this.plan = undefined
      this.verified = undefined
      return libraryFiles.restore(token)
    })
  }

  async clean(id: string) {
    const settings = await secure.read()
    if (!settings.hasPassword) return false
    const client = await this.client(settings)
    return (await local.syncClean({ id, destination: client.destination })).clean
  }

  configure(input: DavSettingsWrite) {
    return this.one(async () => {
      this.plan = undefined
      const service = endpoint(input.endpoint)
      const directory = directoryName(input.directory)
      const account = input.account.trim()
      if (!validAuth(account, input.password || 'x')) throw new SyncError('请填写有效的 WebDAV 账户和应用密码。')
      if (input.password) validateSecret(service, directory, account, input.password)
      try {
        const prepared = await secure.prepare({ endpoint: service, directory, account, password: input.password })
        await this.verify(await this.client(prepared), true)
        return await secure.commit()
      } catch (error) {
        this.verified = undefined
        await secure.cancel().catch(() => undefined)
        throw error
      }
    })
  }

  catalog() {
    return this.one(async () => {
      this.plan = undefined
      const client = await this.client()
      const books = this.verified === client.destination ? await client.listing() : await this.verify(client)
      return books.sort((left, right) => Number(!left.title) - Number(!right.title) ||
        (left.title ?? left.id).localeCompare(right.title ?? right.id, 'zh-CN') || left.id.localeCompare(right.id))
    })
  }

  private async preserve(key: SyncWriteKey, existing: Version, remote: Remote, base?: string, title = existing.work.title, pending = false) {
    const identity = [key.destination, key.id, existing.json, remote.json, base ?? null]
    if (pending) identity.push('待确认上传稿')
    const id = await digest(JSON.stringify(identity))
    const result = await local.preserve({
      ...key, key: id,
      title, savedAt: Date.now(), local: existing.json, remote: remote.json, base,
    })
    if (!result.ok) throw new SyncError(refreshed)
    return id
  }

  private async compare(destination: string, selection: SyncSelection, remote?: Remote): Promise<MobilePreview> {
    const { id, from } = selection
    const keyAtDestination = { id, destination }
    const state = await local.syncRead(keyAtDestination)
    const key = { ...keyAtDestination, generation: state.generation }
    const existing = asVersion(state.snapshot)
    const { binding } = state
    const details = { token: crypto.randomUUID(), local: existing && summarize(existing.work), remote: remote && summarize(remote.work),
      syncedAt: binding?.syncedAt ?? undefined }
    const pause = (message: string): MobilePreview => ({ ...details, direction: 'paused', message })
    if (state.hasDrafts) return pause('此书有待恢复的正文或大纲草稿。请先从目录打开相关章节，在写作页或资料中处理草稿。')
    const decision = decide(from, existing, remote, binding)
    const plan = { key, selection, token: details.token, existing, remote, binding }
    const review = decision.direction === 'paused' ? decision.review : undefined
    const base = review?.base?.json ?? binding?.base ?? undefined
    const attempted = decision.pending
    const attemptId = attempted && remote && await this.preserve(key, attempted, remote, base, `${attempted.work.title} · 待确认上传稿`, true)
    const keep = attempted || review || decision.direction === 'paused' && decision.copies
    const copyId = keep && existing && remote ? await this.preserve(key, existing, remote, base) : undefined
    if (existing) await local.markSyncConflict(key, Boolean(copyId && decision.direction === 'paused'))
    if (decision.direction === 'paused') {
      let conflict: SyncPreview['conflict']
      if (review && copyId) {
        this.plan = { ...plan, review }
        conflict = { id: attemptId ? `${copyId}:${attemptId}` : copyId, items: review.items }
      }
      return { ...pause(decision.message), preserved: Boolean(copyId), conflict }
    }
    if (decision.direction === 'none') {
      const missing = needsSharedVersion(remote?.work.series ?? existing?.work.series)
      if (missing) return pause(missingVersionMessage(missing))
      if (remote && (binding?.base !== remote.json || binding.etag !== remote.etag || binding.pending)) {
        const next = confirmed(remote)
        if (!(await local.syncWrite('syncConfirm', { ...key, expected: binding, next })).ok) return pause(refreshed)
        details.syncedAt = next.syncedAt ?? undefined
      }
      const message = decision.dirty ? '已核对先前的上传。本机还有新改动，请重新预览。' : '本机与远端已一致。'
      return { ...details, direction: 'none', needsFollowup: decision.dirty, message: attempted ? `${message}${pendingCopyMessage}` : message }
    }
    const missing = needsSharedVersion(decision.target.work.series)
    if (missing) return pause(missingVersionMessage(missing))
    const ideas = ideaIds(decision.target.work)
    if (ideas?.length && !(await local.syncPlanningCheck(key, ideas)).ok) return pause(crossWorkIdea)
    const records = decision.target.work.writing?.records
    if (records?.length && !(await local.syncWritingCheck(key, records)).ok) return pause(writingRecordConflict)
    this.plan = { ...plan, download: decision.direction === 'download', target: decision.target }
    const message = [attempted && pendingCopyMessage, sandboxSyncNotice(decision.target.work),
      seriesTransferScope(decision.target.work.series)].filter(Boolean).join(' ')
    return { ...details, direction: decision.direction, firstUpload: decision.direction === 'upload' && !remote, message: message || undefined }
  }

  preview(selection: SyncSelection) {
    return this.one(async (): Promise<MobilePreview> => {
      this.plan = undefined
      if (!uuidPattern.test(selection.id)) throw new SyncError('请选择有效的作品。')
      const client = await this.client()
      if (this.verified !== client.destination) await this.verify(client)
      return this.compare(client.destination, selection, await client.read(selection.id))
    })
  }

  transfer(token: string, choices?: SyncChoices, commit?: Commit) {
    return this.one(async (): Promise<SyncResult> => {
      const plan = this.plan
      this.plan = undefined
      if (!plan || plan.token !== token) return pending(refreshed)
      const client = await this.client()
      const { key, binding, existing, selection } = plan
      if (client.destination !== key.destination) return pending(refreshed)
      const target = plan.review ? resolved(plan.review, choices) : plan.target!
      const missing = needsSharedVersion(target.work.series)
      if (missing) return pending(missingVersionMessage(missing))
      const review = plan.review
      if (review && target.json !== existing?.json && Object.values(choices ?? {}).some((choice) => choice?.side === 'manual')) {
        await this.preserve(key, target, review.remote, review.base?.json, `${target.work.title} · 手工合并稿`)
      }
      const remote = await client.read(key.id)
      if (!sameRemote(remote, plan.remote)) {
        return { ...pending(binding?.base && !remote ? vanished : refreshed), preview: await this.compare(key.destination, selection, remote) }
      }
      if ((plan.download || target.json === remote?.json) && remote) return this.commit(plan, remote, target, false, commit)
      if (!existing) return pending(refreshed)
      if (remote?.work.series && workWireJson(remote.work) === workWireJson(target.work)) {
        const current = await local.syncRead(key)
        if (current.generation !== key.generation || current.hasDrafts || !equalBinding(binding, current.binding) ||
          asVersion(current.snapshot)?.json !== existing.json) return pending(refreshed)
        await client.writeSharedVersions(target.work)
        const receipt = await client.read(key.id)
        if (receipt?.etag !== remote.etag || receipt.json !== target.json) return pending(refreshed)
        return this.commit(plan, receipt, target, true, commit)
      }
      return this.upload(client, plan, existing, target, commit)
    })
  }

  private async upload(client: DavProtocol, plan: Plan, original: Version, target: Version, commit?: Commit): Promise<SyncResult> {
    const { key, binding, remote, selection } = plan
    const attempt = staged(binding, original, target, remote)
    if (!(await local.syncWrite('syncStage', { ...key, expected: binding, next: attempt, local: original.work,
      ideaIds: ideaIds(target.work), writingRecords: target.work.writing?.records })).ok) {
      return { ...pending(refreshed), preview: await this.compare(key.destination, selection, remote) }
    }
    let failure: unknown
    try { await client.write(key.id, target.json, remote?.etag) }
    catch (error) {
      if (error instanceof DavStatus && error.status === 412) {
        await local.syncWrite('syncReject', { ...key, expected: attempt, next: binding })
        const latest = await client.read(key.id).then((work) => ({ work }), () => undefined)
        const preview = latest && await this.compare(key.destination, selection, latest.work)
        return { ...pending('远端版本已变化，条件写入被拒绝。本机稿已保留，请核对最新版本。'), preview }
      }
      failure = error
    }
    const receipt = await client.read(key.id).catch(() => undefined)
    if (receipt?.json !== target.json) return pending(failure instanceof DavStatus ? `${failure.message} ${unverified}` : unverified)
    if (receipt.etag === remote?.etag) return pending(badTag)
    await client.publishTitle(key.id, receipt.work.title, receipt.etag)
    return this.commit({ ...plan, binding: attempt }, receipt, target, true, commit)
  }

  private commit(plan: Plan, receipt: Remote, target: Version, uploaded: boolean, commit?: Commit) {
    const action = () => this.finish(plan, receipt, target, uploaded)
    return commit ? commit(action) : action()
  }

  private async finish({ key, selection, existing, binding, remote }: Plan, receipt: Remote, target: Version, uploaded = false): Promise<SyncResult> {
    const state = await local.syncRead(key)
    if (state.generation !== key.generation || state.hasDrafts || !equalBinding(binding, state.binding)) return pending(refreshed)
    const current = asVersion(state.snapshot)
    if (existing && current && current.json !== existing.json && current.json !== target.json) {
      const merged = mergeAfterTransfer(existing, current, target, receipt, binding)
      if (merged.paused || merged.conflicts.length) {
        return { ...pending('同步期间本机有新改动。请核对保留的稿件。'), preview: await this.compare(key.destination, selection, receipt) }
      }
      target = syncVersion(merged.work)
    } else if (current?.json !== existing?.json && current?.json !== target.json) return pending(refreshed)
    const next = confirmed(receipt)
    const source = remote?.json !== target.json ? remote?.work : undefined
    const result = await local.syncWrite('syncApply', { ...key, expected: binding, next, local: current?.work, remote: target.work, source })
    if (!result.ok) return pending(refreshed)
    const updated = current?.json !== target.json
    return target.json === receipt.json
      ? { ...completed(uploaded ? '已上传，远端稿已复读确认。' : '已下载并保存到本机书库。', next.syncedAt!), updated }
      : { ...pending('已确认远端稿。本机新改动已保留，等待下次同步。'), syncedAt: next.syncedAt!, updated, needsFollowup: true }
  }
}

export const mobileSync = new MobileSync()
