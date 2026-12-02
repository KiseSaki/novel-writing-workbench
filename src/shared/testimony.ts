import { isUnicodeText, normalizeBody, validTitle } from './library.ts'
import type { ChapterSource, TextSelection, TitledItem } from './library'
import type { PlotChapter } from './plot'
import type { EvidenceSnapshot } from './webdav'

export const testimonyChannel = 'library:testimony'
export const testimonyLabels = { fact: '世界事实', belief: '人物所信', speech: '人物所说' } as const
export type ClaimKind = keyof typeof testimonyLabels
export type EventDraft = { id: string; kind: 'event'; title: string }
export type ClaimDraft = { id: string; eventId: string; chapterId: string; text: string } & (
  { kind: 'fact' } | { kind: 'belief' | 'speech'; personId: string })
export type TestimonyDraft = EventDraft | ClaimDraft
export type Claim = ClaimDraft & { evidence: EvidenceSnapshot }
export type TestimonyRecord = EventDraft | Claim
export type TestimonyWrite = { record: TestimonyDraft; selection?: TextSelection }
export type TestimonyState = {
  records: TestimonyRecord[]; chapters: PlotChapter[]; activeChapterIds: string[]; people: TitledItem[]; sources: ChapterSource[]
}
export interface TestimonyApi {
  state(): Promise<TestimonyState>
  save(write: TestimonyWrite): Promise<{ warning?: string }>
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const invalid = (): never => { throw new Error('证词记录有误，或关联内容不属于当前作品。') }

export function readTestimonyDraft(raw: unknown, canonical = false): TestimonyDraft {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid()
  const input = raw as Record<string, unknown>
  const id = (key: string) => {
    const value = input[key]
    return typeof value === 'string' && uuid.test(value) ? value : invalid()
  }
  const base = { id: id('id') }
  const { kind } = input
  if (kind === 'event') {
    if (typeof input.title !== 'string' || !validTitle(input.title)) return invalid()
    return { ...base, kind, title: input.title }
  }
  if (kind !== 'fact' && kind !== 'belief' && kind !== 'speech') return invalid()
  const { text } = input
  if (typeof text !== 'string' || text.length > 8000 || !isUnicodeText(text) || text.includes('\0')) return invalid()
  const value = normalizeBody(text).trim()
  if (!value || (canonical && text !== value)) return invalid()
  const claim = { ...base, eventId: id('eventId'), chapterId: id('chapterId'), text: value }
  return kind === 'fact' ? { id: claim.id, kind, eventId: claim.eventId, chapterId: claim.chapterId, text: claim.text }
    : { id: claim.id, kind, eventId: claim.eventId, chapterId: claim.chapterId, text: claim.text, personId: id('personId') }
}

export function validateTestimonies(records: readonly TestimonyRecord[], chapters: ReadonlySet<string>, people: ReadonlySet<string>) {
  const events = new Set(records.filter(({ kind }) => kind === 'event').map(({ id }) => id))
  const ids = new Set<string>()
  for (const record of records) {
    if (ids.has(record.id)) invalid()
    ids.add(record.id)
    if (record.kind !== 'event' && (!events.has(record.eventId) || !chapters.has(record.chapterId) ||
        !chapters.has(record.evidence.chapterId) || !record.evidence.bodyHash ||
        (record.kind !== 'fact' && !people.has(record.personId)))) invalid()
  }
}
