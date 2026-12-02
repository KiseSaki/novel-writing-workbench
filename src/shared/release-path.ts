import { activeChapters, absorbedChapters, resolveAbsorbed } from './chapter-flow.ts'
import { copySection } from './publication.ts'
import type { CleanCopy, Destination, PublicationMark } from './publication'
import type { ImpactQuote } from './revision-impact'
import type { WorkSnapshot } from './webdav'

export const readingPaths = { follow: '追更', catchUp: '补档' } as const
export type ReadingPath = keyof typeof readingPaths
type Chapter = ReturnType<typeof activeChapters>[number]
type ReleasedVersion = { kind: 'published'; mark: PublicationMark; copy: CleanCopy; body: string } |
  { kind: 'unknown'; mark: PublicationMark; body?: undefined }
type Version = ReleasedVersion | { kind: 'draft'; body: string }

export function releasePath(work: WorkSnapshot, destination: Destination, cutoffId: string, cutoffMarkId = '') {
  const chapters = activeChapters(work)
  const absorbed = absorbedChapters(work.chapterFlow)
  const startId = resolveAbsorbed(destination.startId, absorbed)
  const start = chapters.findIndex(({ id }) => id === startId)
  const cutoff = chapters.findIndex(({ id }) => id === cutoffId)
  const scope = start < 0 || cutoff < start ? [] : chapters.slice(start, cutoff + 1)
  const copies = new Map((work.publication ?? []).flatMap((record) => record.kind === 'copy' ? [[record.id, record] as const] : []))
  const marks = (work.publication ?? []).filter((mark): mark is PublicationMark => mark.kind === 'sent' &&
    mark.destinationId === destination.id).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const nodes = marks.filter((mark) => mark.chapterId === cutoffId)
  const node = nodes.find(({ id }) => id === cutoffMarkId) ?? nodes[0]
  const byChapter = new Map<string, ReleasedVersion[]>()
  if (node) for (const mark of marks) {
    if (mark.at > node.at) break
    const copy = mark.copyId ? copies.get(mark.copyId) : undefined
    const body = copy && copySection(copy, mark.chapterId)?.body
    const versions = byChapter.get(mark.chapterId) ?? []
    versions.push(!copy || body === undefined ? { kind: 'unknown', mark } : { kind: 'published', mark, copy, body })
    byChapter.set(mark.chapterId, versions)
  }
  return { chapters: scope, node, nodes, byChapter }
}

export function adoptedVersion(chapter: Chapter, versions: readonly ReleasedVersion[], path: ReadingPath, choice?: string): Version | undefined {
  if (choice === 'draft') return { kind: 'draft', body: chapter.body }
  const selected = versions.find((version) => version.mark.id === choice)
  if (selected) return selected
  const first = path === 'follow' ? versions[0] : versions.at(-1)
  if (!first) return first
  return versions.some(({ mark }) => mark.at === first.mark.at && mark.copyId !== first.mark.copyId) ?
    { kind: 'unknown', mark: first.mark } : first
}

export function literalCitations(chapterId: string, body: string, term: string): ImpactQuote[] {
  if (!term) return []
  const results: ImpactQuote[] = []
  const sentences = /[^\n。！？!?]+(?:[。！？!?]+[”’」』"]*)?|[。！？!?]+/gu
  for (const match of body.matchAll(sentences)) {
    const quote = match[0].trim()
    if (quote.includes(term)) results.push({ chapterId, start: match.index + match[0].indexOf(quote), quote })
  }
  return results
}

export type ReadingChoices = Record<string, Partial<Record<ReadingPath, Record<string, string>>>>
export function readReadingChoices(storage: Storage, key: string): ReadingChoices {
  const value: unknown = JSON.parse(storage.getItem(key) ?? '{}')
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ReadingChoices : {}
}
