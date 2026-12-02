import { activeChapters, absorbedChapters, resolveAbsorbed } from './chapter-flow.ts'
import { isUnicodeText } from './library.ts'
import type { TitledItem } from './library'
import { copySection } from './publication.ts'
import type { CleanCopy, Destination, PublicationMark } from './publication'
import type { WorkSnapshot } from './webdav'

export const recordsChannel = 'library:reader-records'
export const staleRecords = '录入依据已变化，请重新打开预览后确认。'
export const feedbackKinds = { book: '书评', chapter: '章评', paragraph: '段评' } as const
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
export const recordId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
export const sameRecord = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
export const canonicalText = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
export function recordText(value: unknown, max: number, required = false): value is string {
  return typeof value === 'string' && value.length <= max && (!required || Boolean(value.trim())) &&
    !value.includes('\0') && isUnicodeText(value)
}
export const recordTime = (value: unknown): value is number => typeof value === 'number' &&
  Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000

export type FeedbackKind = keyof typeof feedbackKinds
export type SourceEvidence = { method: 'paste' | 'image' | 'file' | 'manual'; text: string }
export type FeedbackLink = { markId: string; copyId: string; chapterId: string; destinationId: string; destination: string; start: number; end: number }
export type FeedbackFields = {
  kind: FeedbackKind; platform: string; comment: string; chapter: string; quote: string; date: string; platformId: string
}
export type ReaderFeedback = FeedbackFields & {
  id: string; evidence: SourceEvidence[]; link: FeedbackLink | null; updatedAt: number; revision: number
}
export type FeedbackBasis = Pick<WorkSnapshot, 'title' | 'volumes' | 'chapterFlow' | 'publication'>
export type FeedbackCandidate = {
  link: FeedbackLink; destination: string; heading: string; sentAt: number; copiedAt: number; body: string
}
export interface FeedbackApi {
  state(workId: string): Promise<FeedbackBasis & { feedback: ReaderFeedback[]; works: TitledItem[] }>
  save(workId: string, expected: ReaderFeedback[], records: ReaderFeedback[]): Promise<{ warning?: string }>
}

export function readEvidenceList(value: unknown): SourceEvidence[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) throw new Error(staleRecords)
  return value.map((item: SourceEvidence) => {
    if (!item || !['paste', 'image', 'file', 'manual'].includes(item.method) || !recordText(item.text, 12000)) throw new Error(staleRecords)
    return { method: item.method, text: item.text }
  })
}

export function mergeEvidence<T extends SourceEvidence>(...lists: T[][]): T[] {
  return [...new Map(lists.flat().map((item) => [JSON.stringify(item), item])).entries()]
    .sort(([left], [right]) => left < right ? -1 : Number(left !== right)).slice(0, 16).map(([, item]) => item)
}

export function feedbackKey({ id, platform, platformId }: Pick<ReaderFeedback, 'id' | 'platform' | 'platformId'>) {
  return JSON.stringify(platformId.trim() ? [canonicalText(platform), platformId.trim()] : [id])
}

export function possibleFeedbackDuplicate(left: FeedbackFields, right: FeedbackFields) {
  return (!left.platformId.trim() || !right.platformId.trim()) &&
    canonicalText(left.platform) === canonicalText(right.platform) &&
    canonicalText(left.comment) === canonicalText(right.comment) &&
    (!left.chapter || !right.chapter || canonicalText(left.chapter) === canonicalText(right.chapter))
}

export function readFeedback(value: ReaderFeedback): ReaderFeedback {
  if (!value || !recordId(value.id) || !Object.hasOwn(feedbackKinds, value.kind) ||
    !recordText(value.platform, 160, true) || !recordText(value.comment, 8000, true) || !recordText(value.chapter, 160) ||
    !recordText(value.quote, 2000) || !recordText(value.date, 100) || !recordText(value.platformId, 160) ||
    !recordTime(value.updatedAt) || !recordTime(value.revision) || value.revision < 1) throw new Error(staleRecords)
  const { id, kind, platform, comment, chapter, quote, date, platformId, link, updatedAt, revision } = value
  if (link !== null && (kind === 'book' || !link || !recordId(link.markId) || !recordId(link.copyId) || !recordId(link.chapterId) || !recordId(link.destinationId) || !recordText(link.destination, 160, true) ||
    !recordTime(link.start) || !recordTime(link.end) || link.end < link.start)) throw new Error(staleRecords)
  return { id, kind, platform, comment, chapter, quote, date, platformId,
    evidence: mergeEvidence(readEvidenceList(value.evidence)),
    link: link && { markId: link.markId, copyId: link.copyId, chapterId: link.chapterId, destinationId: link.destinationId, destination: link.destination, start: link.start, end: link.end },
    updatedAt, revision }
}

export function readFeedbackList(value: unknown): ReaderFeedback[] {
  if (!Array.isArray(value) || value.length > 10000) throw new Error(staleRecords)
  const result = value.map(readFeedback).sort(compareFeedback)
  if (new Set(result.map(feedbackKey)).size !== result.length || new Set(result.map(({ id }) => id)).size !== result.length) {
    throw new Error(staleRecords)
  }
  return result
}

function compareFeedback(left: ReaderFeedback, right: ReaderFeedback) {
  return left.id < right.id ? -1 : Number(left.id !== right.id)
}

export function mergeFeedback(...lists: ReaderFeedback[][]): ReaderFeedback[] {
  const result = new Map<string, ReaderFeedback>()
  for (const list of lists) for (const item of list) {
    const key = feedbackKey(item), previous = result.get(key)
    if (!previous) { result.set(key, item); continue }
    // 同一平台标识可从两端导入。保留来源，优先采用作者随后确认的补挂。
    const winner = [previous, item].sort((a, b) => Number(Boolean(b.link)) - Number(Boolean(a.link)) ||
      b.revision - a.revision || b.updatedAt - a.updatedAt ||
      (JSON.stringify(a) < JSON.stringify(b) ? -1 : Number(!sameRecord(a, b))))[0]
    result.set(key, { ...winner, evidence: mergeEvidence(previous.evidence, item.evidence) })
  }
  return [...result.values()].sort(compareFeedback)
}

function chapterNumber(chapter: string) {
  const value = chapter.normalize('NFKC').trim()
  const numeric = /^(?:第\s*)?([0-9]+)(?:\s*[章回节]|(?=\s|$))/u.exec(value)
  if (numeric) return Number(numeric[1])
  const chinese = /^第([零〇一二两三四五六七八九十百千]+)[章回节]/u.exec(value)?.[1]
  if (!chinese) return
  const digits = '零一二三四五六七八九'
  let total = 0, digit = 0
  for (const character of chinese) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[character]
    if (unit) { total += (digit || 1) * unit; digit = 0 }
    else digit = character === '两' ? 2 : Math.max(0, digits.indexOf(character))
  }
  return total + digit
}

export function feedbackCandidates(basis: FeedbackBasis, fields: FeedbackFields, selectedChapter?: string): FeedbackCandidate[] {
  if (fields.kind === 'book') return []
  const chapters = activeChapters(basis)
  const known = new Set(chapters.filter(({ id, title }, index) => selectedChapter ? id === selectedChapter :
    !fields.chapter.trim() || canonicalText(title) === canonicalText(fields.chapter) ||
    (chapterNumber(title) ?? index + 1) === chapterNumber(fields.chapter)).map(({ id }) => id))
  const absorbed = absorbedChapters(basis.chapterFlow)
  const copies = new Map(basis.publication?.filter((entry): entry is CleanCopy => entry.kind === 'copy').map((entry) => [entry.id, entry]))
  const destinations = new Map(basis.publication?.filter((entry): entry is Destination => entry.kind === 'destination')
    .map((entry) => [entry.id, entry.name]))
  const marks = basis.publication?.filter((entry): entry is PublicationMark => entry.kind === 'sent') ?? []
  const platformMatches = new Set([...destinations].filter(([, name]) => canonicalText(name) === canonicalText(fields.platform)).map(([id]) => id))
  const matches: FeedbackCandidate[] = []
  const quote = fields.quote.trim()
  if (!quote && fields.kind === 'paragraph') return []
  for (const mark of marks) {
    if ((platformMatches.size && !platformMatches.has(mark.destinationId)) ||
      !known.has(resolveAbsorbed(mark.chapterId, absorbed))) continue
    const copy = mark.copyId ? copies.get(mark.copyId) : undefined
    const destination = destinations.get(mark.destinationId)
    if (!copy || !destination) continue
    const candidate = feedbackVersion(basis, { markId: mark.id, copyId: copy.id, chapterId: mark.chapterId,
      destinationId: mark.destinationId, destination, start: 0, end: 0 }, mark, copy)
    if (!candidate) continue
    if (!quote) {
      if (fields.chapter.trim() || selectedChapter) matches.push(candidate)
      continue
    }
    for (let start = candidate.body.indexOf(quote); start !== -1; start = candidate.body.indexOf(quote, start + 1)) {
      matches.push({ ...candidate, link: { ...candidate.link, start, end: start + quote.length } })
      if (matches.length >= 1000) return matches
    }
  }
  return matches.sort((a, b) => b.sentAt - a.sentAt || b.copiedAt - a.copiedAt || a.link.start - b.link.start)
}

export function feedbackVersion(basis: FeedbackBasis, link: FeedbackLink,
  mark = basis.publication?.find((item): item is PublicationMark => item.id === link.markId && item.kind === 'sent'),
  copy = basis.publication?.find((item): item is CleanCopy => item.id === link.copyId && item.kind === 'copy')): FeedbackCandidate | undefined {
  if (!mark || !copy || mark.chapterId !== link.chapterId) return
  const section = copySection(copy, link.chapterId)
  if (!section || link.end > section.body.length) return
  return { link, destination: link.destination, heading: section.heading, sentAt: mark.at, copiedAt: copy.at, body: section.body }
}

export function checkFeedbackLinks(basis: FeedbackBasis, records: ReaderFeedback[], previous?: ReaderFeedback[]) {
  const old = previous && new Map(previous.map((record) => [feedbackKey(record), record]))
  for (const record of records) {
    const { link, kind, quote } = record
    if (!link) continue
    const version = feedbackVersion(basis, link)
    if (old && !sameRecord(old.get(feedbackKey(record))?.link, link)) {
      const mark = basis.publication?.find((item) => item.id === link.markId)
      const destination = basis.publication?.find((item) => item.id === link.destinationId)
      if (mark?.kind !== 'sent' || mark.copyId !== link.copyId || mark.destinationId !== link.destinationId ||
        destination?.kind !== 'destination' || destination.name !== link.destination) throw new Error(staleRecords)
    }
    if (!version || (quote.trim() ? version.body.slice(link.start, link.end) !== quote.trim() :
      kind !== 'chapter' || link.start !== 0 || link.end !== 0)) throw new Error(staleRecords)
  }
}

export function currentFeedbackChapter(basis: FeedbackBasis, link: FeedbackLink) {
  const id = resolveAbsorbed(link.chapterId, absorbedChapters(basis.chapterFlow))
  return activeChapters(basis).find((chapter) => chapter.id === id)
}
