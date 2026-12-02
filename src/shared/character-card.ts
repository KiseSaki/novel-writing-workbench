import { occurrenceKinds } from './library.ts'
import type { CharacterOccurrence, CharacterProfile, OccurrenceKind } from './library'
import { chapterOrder } from './secret-knowledge.ts'

export const occurrenceLabels = { mention: '提及', appearance: '出场' } satisfies Record<OccurrenceKind, string>

export function findCharacters(people: CharacterProfile[], query: string) {
  const term = query.trim().toLowerCase()
  return people.filter(({ name, aliases, details }) =>
    [name, ...aliases, details?.nicknames ?? '', details?.formerNames ?? ''].some((label) => label.toLowerCase().includes(term)))
}

export function appearanceStats(occurrences: CharacterOccurrence[] = []) {
  const firsts = occurrenceKinds.map((kind) => {
    const records = occurrences.filter((item) => item.kind === kind)
    return { kind, first: records[0], unresolved: records.filter(({ location }) => !location).length }
  })
  const appearances = occurrences.filter(({ kind }) => kind === 'appearance')
  const chapters = new Map<string, CharacterOccurrence>()
  for (const record of appearances) {
    if (!chapters.get(record.chapterId)?.location) chapters.set(record.chapterId, record)
  }
  return { firsts, latestAppearance: appearances.at(-1), appearanceChapters: [...chapters.values()] }
}

export function reunion(occurrences: readonly CharacterOccurrence[], chapterIds: readonly string[], currentId: string) {
  const order = chapterOrder(chapterIds.map((id) => ({ id, title: '' })))
  const current = order(currentId)
  if (!Number.isFinite(current)) return
  const earlier = occurrences.filter(({ chapterId }) => order(chapterId) < current)
  const appearances = earlier.filter(({ kind }) => kind === 'appearance')
  const start = appearances.reduce((latest, { chapterId }) => Math.max(latest, order(chapterId)), -1)
  if (start < 0) return
  const candidates = appearances.filter(({ chapterId }) => order(chapterId) === start)
  const last = candidates.find((candidate) => candidates.every((other) => candidate === other || laterInChapter(candidate, other)))
  const mentions = earlier.filter(({ kind, chapterId }) => kind === 'mention' && order(chapterId) > start)
    .sort((a, b) => order(a.chapterId) - order(b.chapterId))
  return { last, candidates, gap: current - start - 1, mentions }
}

function laterInChapter(candidate: CharacterOccurrence, earlier: CharacterOccurrence) {
  const left = candidate.location, right = earlier.location
  if (left && right && left.revision === right.revision) return left.start > right.start
  // 两条记录只有来自同一份已留存正文，才能比较原始偏移。
  const a = candidate.originalOrder, b = earlier.originalOrder
  return a !== undefined && b !== undefined && a.bodyHash === b.bodyHash && a.start > b.start
}
