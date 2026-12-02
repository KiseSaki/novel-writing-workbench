import { onBeforeUnmount, onMounted } from 'vue'
import { planReview } from './review-dependencies'
import { inspectReviewTargets, reviewDigest } from './review-rules'
import type { LocalReviewStatus, ReviewAdvance } from './auto-review'
import type { WorkReviewApi } from './work-review'

const sliceSize = 4
const nextSlice = 300

export function useAutomaticReview(api: WorkReviewApi) {
  let timer: ReturnType<typeof setTimeout>
  let stopped = false

  function later(delay: number, action: () => void) {
    if (!stopped) timer = setTimeout(action, delay)
  }

  async function run(status: LocalReviewStatus) {
    const { workId, token } = status
    const capture = await api.capture(workId, token)
    if (!capture || stopped) return
    const { work, at } = capture
    const input = await reviewDigest(JSON.stringify([work.id,
      work.volumes.map(({ id, chapters }) => [id, chapters.map(({ id, body }) => [id, body])]),
      work.characters?.people.map(({ id, name, aliases }) => [id, name, aliases]),
      work.world?.entries.map(({ id, kind, name, aliases }) => [id, kind, name, aliases]),
      work.world?.sources, work.plot, work.continuity, work.history,
      work.secrets?.map((row) => row.kind === 'secret' ? [row.id, row.title] : row.kind === 'knowledge' ? row : null)]))
    let cursor = status.checkpoint?.done.length ?? 0
    const checkpoint = status.checkpoint?.input === input ? status.checkpoint : await planReview(capture, input)
    const impacts = new Map(checkpoint.impacts.map((row) => [row.chapterId, row]))
    const remaining = new Set(checkpoint.impacts.slice(checkpoint.done.length).map(({ chapterId }) => chapterId))
    const rules = inspectReviewTargets(work, remaining)
    const id = await reviewDigest(JSON.stringify([input, checkpoint.changes, checkpoint.impacts]))
    try {
      while (!stopped) {
        for (let index = 0; index < sliceSize && checkpoint.done.length < checkpoint.impacts.length; index++) {
          const next = await rules.next()
          if (next.done) throw new Error('未找到待查章节。')
          const [chapterId, findings] = next.value
          checkpoint.done.push({ ...impacts.get(chapterId)!, findings })
        }
        if (stopped) return
        const finished = checkpoint.done.length === checkpoint.impacts.length
        const batch: ReviewAdvance = { workId, token, cursor, checkpoint,
          ...(finished && checkpoint.done.length ? { report: { id, at, changes: checkpoint.changes, targets: checkpoint.done } } : {}) }
        if (!await api.advance(batch) || finished) return
        cursor = checkpoint.done.length
        await new Promise((resolve) => setTimeout(resolve, nextSlice))
      }
    } finally { await rules.return(undefined) }
  }

  async function tick() {
    let status: LocalReviewStatus | null = null
    try {
      status = await api.automatic()
      if (status && !stopped) await run(status)
    } catch (error) {
      // 失败停在已保存的断点，等待作者重试，其他作品仍可继续。
      if (status && !stopped) await api.pause(status.workId, true).catch(() => {})
      console.warn('自动规则审查暂时停止。', error instanceof Error ? error.name : '')
    } finally {
      later(status ? nextSlice : 1200, () => void tick())
    }
  }

  onMounted(() => later(nextSlice, () => void tick()))
  onBeforeUnmount(() => {
    stopped = true
    clearTimeout(timer)
  })
}
