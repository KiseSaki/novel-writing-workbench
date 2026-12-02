import { isUnicodeText, validTitle } from './library.ts'
import { absorbedChapters, activeChapters, resolveAbsorbed } from './chapter-flow.ts'
import type { WorkSnapshot } from './webdav'
import { localDate, shiftDays } from './writing-calendar.ts'
import type { manuscriptPreview } from './collaboration'

export const publicationChannel = 'library:publication'
export const stalePublication = '发稿记录或章节已变化，请重开后再操作。'
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const validTime = (value: unknown): value is number => integer(value) && value <= 8_640_000_000_000_000

export type CopySection = { chapterId: string; start: number; bodyStart: number; end: number }
export type CleanCopy = { id: string; kind: 'copy'; at: number; text: string; sections: CopySection[] }
export type Destination = { id: string; kind: 'destination'; name: string; startId: string }
export type PublicationMark = { id: string; kind: 'sent'; chapterId: string; copyId: string | null; destinationId: string; at: number }
export type PublicationRhythm = { id: 'rhythm'; kind: 'rhythm'; chaptersPerDay: number }
export type PublicationRecord = CleanCopy | Destination | PublicationMark | PublicationRhythm
export type PublicationState = Pick<WorkSnapshot, 'volumes' | 'chapterFlow' | 'planning' | 'publication'>
export interface PublicationApi {
  state(workId: string): Promise<PublicationState>
  write(workId: string, record: PublicationRecord, expected: PublicationRecord | null): Promise<{ warning?: string }>
}

export function captureCleanCopy(preview: ReturnType<typeof manuscriptPreview>, id: string, at: number): CleanCopy {
  let start = 0
  const sections = preview.sections.map(({ id: chapterId, heading, body }) => {
    const bodyStart = start + heading.length + (body ? 2 : 0)
    const end = bodyStart + body.length
    const section = { chapterId, start, bodyStart, end }
    start = end + 2
    return section
  })
  return { id, kind: 'copy', at, text: preview.text, sections }
}

export function copySection(copy: CleanCopy, chapterId: string) {
  const section = copy.sections.find((entry) => entry.chapterId === chapterId)
  if (!section) return
  return { text: copy.text.slice(section.start, section.end), body: copy.text.slice(section.bodyStart, section.end),
    heading: copy.text.slice(section.start, section.bodyStart).trimEnd() }
}

export function validDailyChapters(value: unknown): value is number {
  return integer(value) && value >= 1 && value <= 999
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(stalePublication)
  return value as Record<string, unknown>
}

function shape(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

export function readPublicationRecord(value: unknown): PublicationRecord {
  const record = object(value)
  const { id, kind, at, text, sections, name, startId, chapterId, copyId, destinationId, chaptersPerDay } = record
  if (kind === 'rhythm' && id === 'rhythm' && validDailyChapters(chaptersPerDay) && shape(record, ['id', 'kind', 'chaptersPerDay'])) {
    return { id, kind, chaptersPerDay }
  }
  if (!isId(id)) throw new Error(stalePublication)
  if (kind === 'destination' && validTitle(name) && isId(startId) && shape(record, ['id', 'kind', 'name', 'startId'])) {
    return { id, kind, name, startId }
  }
  if (kind === 'sent' && isId(chapterId) && (copyId === null || isId(copyId)) && isId(destinationId) && validTime(at) &&
    shape(record, ['id', 'kind', 'chapterId', 'copyId', 'destinationId', 'at'])) return { id, kind, chapterId, copyId, destinationId, at }
  if (kind === 'copy' && validTime(at) && typeof text === 'string' && !text.includes('\0') && isUnicodeText(text) &&
    Array.isArray(sections) && sections.length && shape(record, ['id', 'kind', 'at', 'text', 'sections'])) {
    let cursor = 0
    const seen = new Set<string>()
    const checked = sections.map((value, index): CopySection => {
      const section = object(value)
      const { chapterId, start, bodyStart, end } = section
      if (!shape(section, ['chapterId', 'start', 'bodyStart', 'end']) || !isId(chapterId) || seen.has(chapterId) ||
        start !== cursor || !integer(bodyStart) || !integer(end) || bodyStart <= cursor || end < bodyStart || end > text.length ||
        (bodyStart < end && text.slice(bodyStart - 2, bodyStart) !== '\n\n') ||
        (index === sections.length - 1 ? end !== text.length : text.slice(end, end + 2) !== '\n\n')) throw new Error(stalePublication)
      const heading = text.slice(start as number, bodyStart < end ? bodyStart - 2 : end)
      if (!heading.trim() || /[\r\n]/u.test(heading)) throw new Error(stalePublication)
      seen.add(chapterId)
      cursor = end + 2
      return { chapterId, start: start as number, bodyStart, end }
    })
    return { id, kind, at, text, sections: checked }
  }
  throw new Error(stalePublication)
}

export function checkPublicationLinks(record: PublicationRecord, records: ReadonlyMap<string, PublicationRecord>, chapterIds: ReadonlySet<string>) {
  if (record.kind === 'copy' && record.sections.some(({ chapterId }) => !chapterIds.has(chapterId)) ||
    record.kind === 'destination' && !chapterIds.has(record.startId)) throw new Error(stalePublication)
  if (record.kind === 'sent') {
    const copy = record.copyId === null ? undefined : records.get(record.copyId)
    if (!chapterIds.has(record.chapterId) || records.get(record.destinationId)?.kind !== 'destination' ||
      record.copyId !== null && (copy?.kind !== 'copy' || !copy.sections.some(({ chapterId }) => chapterId === record.chapterId))) {
      throw new Error(stalePublication)
    }
  }
}

export function readPublication(value: unknown, chapterIds: ReadonlySet<string>): PublicationRecord[] {
  if (!Array.isArray(value) || !value.length) throw new Error(stalePublication)
  const records = new Map<string, PublicationRecord>()
  for (const valueRecord of value) {
    const record = readPublicationRecord(valueRecord)
    if (records.has(record.id)) throw new Error(stalePublication)
    records.set(record.id, record)
  }
  for (const record of records.values()) checkPublicationLinks(record, records, chapterIds)
  return [...records.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export function checkPublicationWrite(record: PublicationRecord, expected: PublicationRecord | null,
  current: PublicationRecord | undefined) {
  if (JSON.stringify(current) === JSON.stringify(record)) return false
  if (JSON.stringify(current ?? null) !== JSON.stringify(expected) ||
    current && !samePublicationIdentity(current, record)) {
    throw new Error(stalePublication)
  }
  return true
}

export function samePublicationIdentity(left: PublicationRecord, right: PublicationRecord) {
  if (left.kind !== right.kind) return false
  if (left.kind === 'copy') return JSON.stringify(left) === JSON.stringify(right)
  return left.kind !== 'sent' || right.kind === 'sent' && left.chapterId === right.chapterId && left.at === right.at
}

export function publicationBuffer(state: PublicationState, destination: Destination, chaptersPerDay: number) {
  const chapters = activeChapters(state)
  const absorbed = absorbedChapters(state.chapterFlow)
  const start = chapters.findIndex(({ id }) => id === resolveAbsorbed(destination.startId, absorbed))
  const sent = new Set(state.publication?.flatMap((record) =>
    record.kind === 'sent' && record.destinationId === destination.id ? [record.chapterId] : []))
  const next = chapters.findIndex(({ id }, index) => start >= 0 && index >= start && !sent.has(id))
  const finished = new Set(state.planning?.progress.filter(({ status }) => status === 'done').map(({ chapterId }) => chapterId))
  const remaining = next < 0 ? [] : chapters.slice(next)
  const gap = remaining.findIndex(({ id }) => !finished.has(id))
  const ready = gap < 0 ? remaining : remaining.slice(0, gap)
  return { next: remaining[0], ready, gap: remaining[gap], days: Math.floor(ready.length / chaptersPerDay) }
}

export function bufferCalendar<T>(chapters: T[], rate: number, today = new Date()) {
  const days: { date: string; chapters: T[]; full: boolean }[] = []
  const first = localDate(today)
  for (let index = 0; index < chapters.length; index += rate) {
    const batch = chapters.slice(index, index + rate)
    days.push({ date: shiftDays(first, days.length), chapters: batch, full: batch.length === rate })
  }
  return days
}

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' })
const sentences = (text: string) => Array.from(sentenceSegmenter.segment(text), ({ segment }) => segment.trim()).filter(Boolean)
export type PublicationDifference = { kind: 'same' | 'change' | 'remove' | 'add'; before?: string; after?: string }
type SentenceMatch = [before: number, after: number]

function containedSentences(shorter: string[], longer: string[], reversed: boolean): SentenceMatch[] | undefined {
  const matches: SentenceMatch[] = []
  for (let index = 0, match = 0; index < longer.length; index++) {
    if (longer[index] !== shorter[match]) continue
    matches.push(reversed ? [index, match] : [match, index])
    if (++match === shorter.length) return matches
  }
}

function exactSentences(before: string[], after: string[]): SentenceMatch[] | undefined {
  // Myers 最短增删路径。按编辑步数扩张，常见的局部改稿只需保留少量路径。
  const trace: Int32Array[] = []
  let budget = 2_000_000
  function previousDiagonal(row: Int32Array, step: number, diagonal: number) {
    const position = diagonal + step - 1
    if (diagonal === -step || diagonal !== step && row[position - 1] < row[position + 1]) return diagonal + 1
    return diagonal - 1
  }
  for (let step = 0; step <= Math.min(before.length + after.length, 512); step++) {
    const row = new Int32Array(2 * step + 1)
    trace.push(row)
    for (let diagonal = -step; diagonal <= step; diagonal += 2) {
      const prior = step ? previousDiagonal(trace[step - 1], step, diagonal) : 0
      let left = step ? trace[step - 1][prior + step - 1] + Number(prior < diagonal) : 0
      let right = left - diagonal
      while (left < before.length && right < after.length && before[left] === after[right]) {
        if (--budget === 0) return
        left++
        right++
      }
      row[diagonal + step] = left
      if (left < before.length || right < after.length) continue
      const matches: SentenceMatch[] = []
      for (let distance = step; distance > 0; distance--) {
        const frontier = trace[distance - 1]
        const previous = previousDiagonal(frontier, distance, left - right)
        const x = frontier[previous + distance - 1], y = x - previous
        while (left > x && right > y) matches.push([--left, --right])
        left = x
        right = y
      }
      while (left > 0 && right > 0) matches.push([--left, --right])
      return matches.reverse()
    }
  }
}

function orderedUniqueSentences(before: string[], after: string[]): SentenceMatch[] {
  // 大段重写时用两稿各只出现一次、且相对顺序一致的句子定位。
  const indexOfUnique = (sentences: string[]) => {
    const positions = new Map<string, number>()
    for (const [index, sentence] of sentences.entries()) positions.set(sentence, positions.has(sentence) ? -1 : index)
    return positions
  }
  const left = indexOfUnique(before), right = indexOfUnique(after)
  const anchors: SentenceMatch[] = [], tails: number[] = [], parents: number[] = []
  for (const [sentence, index] of left) {
    const target = right.get(sentence) ?? -1
    if (index < 0 || target < 0) continue
    let lower = 0, upper = tails.length
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2)
      if (anchors[tails[middle]][1] < target) lower = middle + 1
      else upper = middle
    }
    parents.push(lower ? tails[lower - 1] : -1)
    tails[lower] = anchors.length
    anchors.push([index, target])
  }
  const matches: SentenceMatch[] = []
  for (let index = tails.at(-1) ?? -1; index >= 0; index = parents[index]) matches.push(anchors[index])
  return matches.reverse()
}

export function publicationDifferences(original: string, current: string): PublicationDifference[] {
  const before = sentences(original), after = sentences(current), rows: PublicationDifference[] = []
  let prefix = 0, leftEnd = before.length, rightEnd = after.length
  while (prefix < leftEnd && prefix < rightEnd && before[prefix] === after[prefix]) prefix++
  while (leftEnd > prefix && rightEnd > prefix && before[leftEnd - 1] === after[rightEnd - 1]) {
    leftEnd--
    rightEnd--
  }
  const leftMiddle = before.slice(prefix, leftEnd), rightMiddle = after.slice(prefix, rightEnd)
  let matches: SentenceMatch[] = []
  if (leftMiddle.length && rightMiddle.length) {
    const contained = leftMiddle.length <= rightMiddle.length ? containedSentences(leftMiddle, rightMiddle, false) :
      containedSentences(rightMiddle, leftMiddle, true)
    matches = contained ?? exactSentences(leftMiddle, rightMiddle) ?? orderedUniqueSentences(leftMiddle, rightMiddle)
  }
  let left = 0, right = 0
  function same() { rows.push({ kind: 'same', before: before[left++], after: after[right++] }) }
  function edits(leftEnd: number, rightEnd: number) {
    while (left < leftEnd && right < rightEnd) {
      if (before[left] === after[right]) same()
      else rows.push({ kind: 'change', before: before[left++], after: after[right++] })
    }
    while (left < leftEnd) rows.push({ kind: 'remove', before: before[left++] })
    while (right < rightEnd) rows.push({ kind: 'add', after: after[right++] })
  }
  while (left < prefix) same()
  for (const [l, r] of matches) {
    edits(prefix + l, prefix + r)
    same()
  }
  edits(leftEnd, rightEnd)
  while (left < before.length) same()
  return rows
}
