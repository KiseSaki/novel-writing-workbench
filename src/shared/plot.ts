import { isUnicodeText, normalizeBody, validTitle } from './library.ts'
import type { ChapterSource, TextSelection, TitledItem } from './library'
import type { EvidenceSnapshot } from './webdav'
import { readEventLinks } from './continuity.ts'
import type { EventLinks, ReferenceCatalog } from './continuity'

export const plotKinds = { thread: '剧情线', event: '事件', clue: '伏笔', question: '未解问题' } as const
export type PlotKind = keyof typeof plotKinds
interface RecordBase { id: string; name: string }
export type PlotThread = RecordBase & { kind: 'thread'; role: 'main' | 'side'; description: string }
export type PlotEvent = RecordBase & {
  kind: 'event'; state: 'planned' | 'realized'; storyTime: string; storyOrder: number | null
  place: string; participants: string; account: string; result: string; impact: string
  chapterId: string | null; threadIds: string[]; evidence: EvidenceSnapshot | null; links?: EventLinks
}
export type PlotClue = RecordBase & {
  kind: 'clue'; description: string; readerClue: string; authorAnswer: string
  setupChapterId: string | null; planChapterId: string | null; method: string
  payoffChapterId: string | null; effect: string; impact: string
  threadIds: string[]; eventIds: string[]; evidence: EvidenceSnapshot | null; relatedEvidence: EvidenceSnapshot[]
  payoffEvidence?: EvidenceSnapshot
}
export type PlotQuestion = RecordBase & {
  kind: 'question'; description: string; answer: string; state: 'open' | 'resolved'
  threadIds: string[]; eventIds: string[]
}
export type PlotRecord = PlotThread | PlotEvent | PlotClue | PlotQuestion
export type PlotDraft<T = PlotRecord> = T extends PlotRecord ? Omit<T, 'evidence' | 'relatedEvidence' | 'payoffEvidence'> : never
export type PlotWrite = { record: PlotDraft; selection?: TextSelection; payoffSelection?: TextSelection }
export type PlotSourceRole = 'event' | 'setup' | 'payoff' | 'related'
export type PlotSource = ChapterSource & { role: PlotSourceRole }
export type PlotChapter = TitledItem & { volume: string }
export type PlotState = ReferenceCatalog & { records: PlotRecord[]; chapters: PlotChapter[]; eventPositions: Record<string, number> }
export interface PlotApi {
  state(): Promise<PlotState>
  save(write: PlotWrite): Promise<{ warning?: string }>
  sources(id: string): Promise<PlotSource[]>
}
export const plotChannel = 'library:plot'

export const eventRevealChapter = (event: PlotEvent) => event.links?.revealChapterId ?? event.chapterId

export function compareEventRevelation(a: PlotEvent, b: PlotEvent, chapterIndex: (id: string | null) => number,
  positions: Readonly<Record<string, number>>) {
  return chapterIndex(eventRevealChapter(a)) - chapterIndex(eventRevealChapter(b)) ||
    (positions[a.id] ?? Infinity) - (positions[b.id] ?? Infinity) || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)
}

export function newPlotRecord(kind: PlotKind, name: string, id: string, chapterId: string | null = null): PlotDraft {
  const base = { id, name }
  switch (kind) {
    case 'thread': return { ...base, kind, role: 'side', description: '' }
    case 'event': return { ...base, kind, state: chapterId ? 'realized' : 'planned', storyTime: '', storyOrder: null,
      place: '', participants: '', account: '', result: '', impact: '', chapterId, threadIds: [] }
    case 'clue': return { ...base, kind, description: '', readerClue: '', authorAnswer: '', setupChapterId: chapterId,
      planChapterId: null, method: '', payoffChapterId: null, effect: '', impact: '', threadIds: [], eventIds: [] }
    case 'question': return { ...base, kind, description: '', answer: '', state: 'open', threadIds: [], eventIds: [] }
  }
}

function invalidPlot(): never { throw new Error('剧情资料字段无效，或关联内容不属于当前作品。') }
const plotId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u

export function readPlotDraft(value: unknown, canonical = false): PlotDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidPlot()
  const input = value as Record<string, unknown>
  const id = (value: unknown): string => typeof value === 'string' && plotId.test(value) ? value : invalidPlot()
  const chapter = (key: string) => input[key] === null ? null : id(input[key])
  const links = (key: string) => {
    const value = input[key]
    if (!Array.isArray(value) || new Set(value).size !== value.length) return invalidPlot()
    return value.map(id).sort()
  }
  const text = (key: string) => {
    const value = input[key]
    if (typeof value !== 'string' || value.length > 8000 || !isUnicodeText(value) || value.includes('\0')) return invalidPlot()
    if (canonical && normalizeBody(value) !== value) return invalidPlot()
    return normalizeBody(value)
  }
  const name = text('name')
  if (!validTitle(name)) return invalidPlot()
  const base = { id: id(input.id), name }
  switch (input.kind) {
    case 'thread':
      if (input.role !== 'main' && input.role !== 'side') return invalidPlot()
      return { ...base, kind: 'thread', role: input.role, description: text('description') }
    case 'event': {
      const { state, storyOrder } = input
      if (state !== 'planned' && state !== 'realized' ||
        storyOrder !== null && (typeof storyOrder !== 'number' || !Number.isSafeInteger(storyOrder))) return invalidPlot()
      const chapterId = chapter('chapterId')
      const eventLinks = input.links === undefined ? undefined : readEventLinks(input.links)
      if (state === 'realized' && chapterId === null) throw new Error('已发生事件需要叙述章节。')
      return { ...base, kind: 'event', state, storyTime: text('storyTime'), storyOrder, place: text('place'),
        participants: text('participants'), account: text('account'), result: text('result'), impact: text('impact'),
        chapterId, threadIds: links('threadIds'), ...(eventLinks ? { links: eventLinks } : {}) }
    }
    case 'clue':
      return { ...base, kind: 'clue', description: text('description'), readerClue: text('readerClue'), authorAnswer: text('authorAnswer'),
        setupChapterId: chapter('setupChapterId'), planChapterId: chapter('planChapterId'), method: text('method'),
        payoffChapterId: chapter('payoffChapterId'), effect: text('effect'), impact: text('impact'), threadIds: links('threadIds'), eventIds: links('eventIds') }
    case 'question':
      if (input.state !== 'open' && input.state !== 'resolved') return invalidPlot()
      return { ...base, kind: 'question', description: text('description'), answer: text('answer'), state: input.state,
        threadIds: links('threadIds'), eventIds: links('eventIds') }
    default: return invalidPlot()
  }
}

export function plotChapterIds(record: PlotDraft): (string | null)[] {
  if (record.kind === 'event') return [record.chapterId, record.links?.revealChapterId ?? null]
  if (record.kind === 'clue') return [record.setupChapterId, record.planChapterId, record.payoffChapterId]
  return []
}

export function validatePlotLinks(record: PlotRecord, chapters: ReadonlySet<string>, kinds: ReadonlyMap<string, PlotKind>) {
  const ownedChapter = (id: string | null) => id === null || chapters.has(id)
  if (!plotChapterIds(record).every(ownedChapter) ||
    'threadIds' in record && !record.threadIds.every((id) => kinds.get(id) === 'thread') ||
    'eventIds' in record && !record.eventIds.every((id) => kinds.get(id) === 'event')) return invalidPlot()
  if (record.kind === 'event' && record.evidence && record.evidence.chapterId !== record.chapterId) return invalidPlot()
  if (record.kind === 'clue' && (record.evidence && record.evidence.chapterId !== record.setupChapterId ||
    record.payoffEvidence && record.payoffEvidence.chapterId !== record.payoffChapterId ||
    !record.relatedEvidence.every(({ chapterId }) => chapters.has(chapterId)))) return invalidPlot()
}

export function plotEvidence(record: PlotRecord): { role: PlotSourceRole; source: EvidenceSnapshot }[] {
  if (record.kind === 'event') return record.evidence ? [{ role: 'event', source: record.evidence }] : []
  if (record.kind !== 'clue') return []
  const references: ReturnType<typeof plotEvidence> = []
  if (record.evidence) references.push({ role: 'setup', source: record.evidence })
  if (record.payoffEvidence) references.push({ role: 'payoff', source: record.payoffEvidence })
  for (const source of record.relatedEvidence) references.push({ role: 'related', source })
  return references
}

export function paragraphSelection(body: string, start: number, end: number) {
  if (start !== end) return { start, end }
  const next = body.indexOf('\n', start)
  return { start: start ? body.lastIndexOf('\n', start - 1) + 1 : 0, end: next < 0 ? body.length : next }
}
