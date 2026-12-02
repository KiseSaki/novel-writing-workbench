import type { SyncChoices, SyncConflictItem, SyncSelection, WorkSnapshot } from './webdav'
import { badTag, chooseDirection } from './webdav-direction.ts'
import { mergeWork, mergeWorkAfterReceipt, syncVersion } from './webdav-merge.ts'
import { readSnapshot, SyncError } from './work-snapshot.ts'
import { workWireJson } from './webdav-protocol.ts'

export type Binding = { base: string | null; etag: string | null; syncedAt: number | null; pending: string | null }
export type Version = { work: WorkSnapshot; json: string }
export type Remote = Version & { etag: string }
export type Review = { base?: Version; local: Version; remote: Remote; items: SyncConflictItem[]; pending?: Version; acknowledged?: true }
export type Decision = (
  | { direction: 'paused'; message: string; copies?: boolean; review?: Review }
  | { direction: 'none'; dirty?: boolean }
  | { direction: 'upload' | 'download' | 'merge'; target: Version }
) & { pending?: Version }

export const conflictMessage = '本机稿和远端稿有分歧。请核对并确认各项取舍。'
export const pendingCopyMessage = '上次上传的稿件已在本机保留。'
export const crossWorkIdea = '同一灵感已归入本机另一部作品。已暂停同步，请先在灵感收集箱核对归属。'
export const writingRecordConflict = '同一写作记录 ID 对应不同作品、日期或字数。已暂停同步，保留两端稿件。'

export function equalBinding(left: Binding | undefined, right: Binding | undefined) {
  return left?.base === right?.base && left?.etag === right?.etag && left?.syncedAt === right?.syncedAt && left?.pending === right?.pending
}

export function confirmed(remote: Remote): Binding {
  return { base: remote.json, etag: remote.etag, syncedAt: Date.now(), pending: null }
}

export function staged(binding: Binding | undefined, local: Version, target: Version, remote?: Remote): Binding {
  return { base: null, etag: null, syncedAt: null, ...binding,
    pending: JSON.stringify([local.json === target.json ? null : local.json, target.json, remote?.etag ?? null]) }
}

function pendingWrite(pending: string) {
  if (pending.startsWith('[')) {
    const [original, target, tag] = JSON.parse(pending) as [string | null, string, string | null]
    return { original, target, tag }
  }
  return { original: null, target: pending, tag: null }
}

export function mergeAfterTransfer(original: Version, local: Version, target: Version, receipt: Remote, binding?: Binding) {
  return binding?.pending && pendingWrite(binding.pending).target === receipt.json
    ? mergeWorkAfterReceipt(original.work, local.work, target.work)
    : mergeWork(original.work, local.work, target.work)
}

function compare(base: Version | undefined, local: Version, remote: Remote, recovering = false, pending?: Version): Decision {
  const merged = recovering && base ? mergeWorkAfterReceipt(base.work, local.work, remote.work)
    : mergeWork(base?.work, local.work, remote.work, undefined, pending?.work)
  if (merged.paused) return { direction: 'paused', message: merged.paused, copies: true, pending }
  if (merged.conflicts.length) return { direction: 'paused', pending,
    message: pending ? '上次上传结果未确认，当前远端稿已有差异。请核对保留的稿件并确认取舍。' : conflictMessage,
    review: { base, local, remote, items: merged.conflicts, pending, ...(recovering ? { acknowledged: true } : {}) } }
  const target = syncVersion(merged.work)
  if (recovering) return target.json === local.json
    ? { direction: 'none', dirty: local.json !== remote.json }
    : { direction: 'download', target }
  if (target.json === remote.json) return target.json === local.json
    ? { direction: 'none', pending } : { direction: 'download', target, pending }
  return { direction: target.json === local.json ? 'upload' : 'merge', target, pending }
}

export function decide(from: SyncSelection['from'], local?: Version, remote?: Remote, binding?: Binding): Decision {
  if (binding?.base && remote?.etag === binding.etag && remote.json !== binding.base &&
    (!remote.work.series || workWireJson(remote.work) !== workWireJson(readSnapshot(binding.base, remote.work.id)))) {
    return { direction: 'paused', message: badTag, copies: true }
  }
  if (binding && !remote && !binding.base && !binding.pending) {
    return { direction: 'paused', message: '恢复前绑定过的远端作品找不到。已暂停同步，本机稿保持原样。' }
  }
  if (local && remote) {
    const version = (json: string) => ({ json, work: readSnapshot(json, local.work.id) })
    if (binding?.pending) {
      const attempt = pendingWrite(binding.pending)
      if (attempt.target === remote.json) {
        if (attempt.tag === remote.etag) throw new SyncError(badTag)
        if (attempt.original === null) return { direction: 'none', dirty: local.json !== remote.json }
        if (attempt.original === local.json) return { direction: 'download', target: remote }
        return compare(version(attempt.original), local, remote, true)
      }
      // 强标签可能随内容回到旧值。没有精确读回的稿件仍需纳入比较。
      return compare(binding.base ? version(binding.base) : undefined, local, remote, false, version(attempt.target))
    }
    if (!binding?.base && local.json === remote.json) return { direction: 'none' }
    if (binding?.base && (local.json !== remote.json || local.json !== binding.base)) {
      const base = version(binding.base)
      if (local.work.version >= 2 || remote.work.version >= 2 || base.work.version >= 2 ||
        (local.json !== remote.json && local.json !== binding.base && remote.json !== binding.base)) return compare(base, local, remote)
    }
  }
  const direction = chooseDirection(from, local, remote, binding?.base)
  if (direction.direction === 'upload') return { direction: 'upload', target: local! }
  if (direction.direction === 'download') return { direction: 'download', target: remote! }
  return direction.direction === 'paused' ? direction : { direction: 'none' }
}

export function resolved(review: Review, choices: SyncChoices | undefined): Version {
  const result = review.acknowledged && review.base
    ? mergeWorkAfterReceipt(review.base.work, review.local.work, review.remote.work, choices)
    : mergeWork(review.base?.work, review.local.work, review.remote.work, choices, review.pending?.work)
  if (result.paused) throw new SyncError(result.paused)
  if (result.missing.length) throw new SyncError('请为每处分歧选用版本，或填写手工合并稿。')
  return syncVersion(result.work)
}

export function sameRemote(left: Remote | undefined, right: Remote | undefined) {
  return left?.etag === right?.etag && left?.json === right?.json
}
