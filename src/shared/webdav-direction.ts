import type { SyncSelection, WorkSnapshot } from './webdav'
import { readSnapshot, retainsDirectory } from './work-snapshot.ts'

export const vanished = '已绑定的远端作品找不到。已暂停同步，本机稿保持原样。'
export const badTag = '远端正文已改变，但仍使用原来的 ETag。已暂停同步，本机稿保持原样。'
export const refreshed = '预览后的作品有变化。已保留本机稿，请重新预览。'
export const unverified = '上传结果还无法确认。已保留本机稿，作品待同步，请重新核对。'

type Version = { work: WorkSnapshot; json: string }
type Decision = { direction: 'upload' | 'download' | 'none' } | { direction: 'paused'; message: string; copies?: boolean }

export function chooseDirection(from: SyncSelection['from'], local?: Version, remote?: Version, base?: string | null): Decision {
  const pause = (message: string, copies?: boolean): Decision => ({ direction: 'paused', message, copies })
  if (!local) {
    if (!remote || from === 'local') return pause('所选作品已找不到，请刷新后重新选择。')
    return { direction: 'download' }
  }
  if (!remote) {
    if (base) return pause(vanished)
    if (from !== 'local') return pause('远端作品已找不到，请刷新远端列表。本机稿保持原样。')
    return { direction: 'upload' }
  }
  if (!base) return pause('两端已有相同作品 ID，但缺少共同底稿。已暂停同步，保留两端稿件。', true)
  const common = readSnapshot(base, local.work.id)
  if (!retainsDirectory(common, local.work) || !retainsDirectory(common, remote.work)) {
    return pause('作品目录缺少共同底稿里的卷或章。已暂停同步，保留两端稿件。', true)
  }
  if (local.json === remote.json) return { direction: 'none' }
  if (local.json === base) return { direction: 'download' }
  if (remote.json === base) return { direction: 'upload' }
  return pause('本机和远端都改动了共同底稿。已暂停同步，保留两端稿件。', true)
}
