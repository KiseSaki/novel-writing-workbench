import { isUnicodeText, normalizeBody } from './library.ts'
import type { ChapterSource, TextSelection, TitledItem, WorldKind } from './library'
import type { PlotChapter, PlotRecord } from './plot'
import type { EvidenceSnapshot } from './webdav'

export const personFields = {
  age: '年龄', identity: '身份', rank: '境界', location: '所在地', faction: '所属势力', affection: '感情', life: '生死',
} as const
export const itemFields = { owner: '所有权', holder: '持有', quantity: '剩余数量', consumption: '本次消耗' } as const
export type ContinuityField = keyof typeof personFields | keyof typeof itemFields | 'relationship' | 'question'
export type ContinuityDraft = {
  id: string
  field: ContinuityField
  subjectId: string | null
  relatedId: string | null
  relationType: string | null
  value: string | number | null
  effectiveChapterId: string
  revealChapterId: string
  order: number
  eventId: string | null
}
export type ContinuityFact = ContinuityDraft & { evidence: EvidenceSnapshot | null }
export type ContinuityWrite = { fact: ContinuityDraft; selection?: TextSelection }
export type EventLinks = { revealChapterId: string; personIds: string[]; entryIds: string[]; placeId: string | null; sceneId: string | null }
export type ReferenceCatalog = {
  people: TitledItem[]
  entries: (TitledItem & { kind: WorldKind })[]
  scenes: (TitledItem & { chapterId: string })[]
}
export type ContinuityState = ReferenceCatalog & {
  chapters: PlotChapter[]
  facts: ContinuityFact[]
  sources: ChapterSource[]
  summaries: (ChapterSource & { text: string })[]
}
export interface ContinuityApi {
  state(chapterId: string): Promise<ContinuityState>
  save(write: ContinuityWrite): Promise<{ warning?: string }>
}
export const continuityChannel = 'library:continuity'

const identifier = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const fail = (): never => { throw new Error('章节历史字段无效，或关联内容不属于当前作品。') }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
  return value as Record<string, unknown>
}
function id(value: unknown): string { return typeof value === 'string' && identifier.test(value) ? value : fail() }
function nullableId(value: unknown) { return value === null ? null : id(value) }
function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !isUnicodeText(value) ||
    value.includes('\0') || normalizeBody(value) !== value) return fail()
  return value
}
function nonnegative(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail()
}
export function readContinuityDraft(value: unknown): ContinuityDraft {
  const input = object(value)
  const { field } = input
  if (typeof field !== 'string' || !Object.hasOwn(personFields, field) && !Object.hasOwn(itemFields, field) &&
    field !== 'relationship' && field !== 'question') return fail()
  const subjectId = nullableId(input.subjectId)
  const relatedId = nullableId(input.relatedId)
  const relationType = input.relationType === null ? null : text(input.relationType, 160)
  if (field === 'question' ? subjectId !== null : subjectId === null) return fail()
  if (field === 'relationship' ? !relatedId || relatedId === subjectId || !relationType : relatedId !== null || relationType !== null) return fail()
  const next = input.value === null ? null : field === 'quantity' || field === 'consumption' ? nonnegative(input.value)
    : field === 'owner' || field === 'holder' ? id(input.value) : text(input.value, 8000)
  if (field === 'question' && next === null || field === 'consumption' && (next === null || next === 0)) return fail()
  return { id: id(input.id), field: field as ContinuityField, subjectId, relatedId, relationType, value: next,
    effectiveChapterId: id(input.effectiveChapterId), revealChapterId: id(input.revealChapterId), order: nonnegative(input.order),
    eventId: nullableId(input.eventId) }
}
export function readEventLinks(value: unknown): EventLinks {
  const input = object(value)
  function ids(value: unknown) {
    if (!Array.isArray(value) || new Set(value).size !== value.length) return fail()
    return value.map(id).sort()
  }
  if (Object.keys(input).length !== 5) return fail()
  return { revealChapterId: id(input.revealChapterId), personIds: ids(input.personIds), entryIds: ids(input.entryIds),
    placeId: nullableId(input.placeId), sceneId: nullableId(input.sceneId) }
}
export function validateEventLinks(links: EventLinks, catalog: ReferenceCatalog, chapters: ReadonlySet<string>) {
  if (!chapters.has(links.revealChapterId) ||
    links.personIds.some((id) => !catalog.people.some((person) => person.id === id)) ||
    links.entryIds.some((id) => !catalog.entries.some((entry) => entry.id === id)) ||
    links.placeId && !catalog.entries.some((entry) => entry.id === links.placeId && entry.kind === 'place') ||
    links.sceneId && !catalog.scenes.some((scene) => scene.id === links.sceneId && scene.chapterId === links.revealChapterId)) fail()
}
export function validateFact(fact: ContinuityFact, catalog: ReferenceCatalog, chapters: ReadonlySet<string>, plot: ReadonlyMap<string, PlotRecord>) {
  const person = (id: string | null) => catalog.people.some((entry) => entry.id === id)
  if (!chapters.has(fact.effectiveChapterId) || !chapters.has(fact.revealChapterId) ||
    fact.eventId && plot.get(fact.eventId)?.kind !== 'event' ||
    fact.evidence && fact.evidence.chapterId !== fact.revealChapterId) fail()
  if (Object.hasOwn(itemFields, fact.field)) {
    if (!catalog.entries.some((entry) => entry.id === fact.subjectId && entry.kind === 'item') ||
      (fact.field === 'owner' || fact.field === 'holder') && fact.value !== null && !person(String(fact.value))) fail()
  } else if (fact.field !== 'question' && (!person(fact.subjectId) || fact.relatedId && !person(fact.relatedId))) fail()
}
export function factKey(fact: ContinuityDraft) {
  return JSON.stringify([fact.field, fact.subjectId, fact.relatedId, fact.relationType, fact.field === 'question' ? fact.id : null])
}

export function factsThrough(chapters: readonly TitledItem[], targetId: string, facts: readonly ContinuityFact[]) {
  const indices = new Map(chapters.map(({ id }, index) => [id, index]))
  const target = indices.get(targetId)
  if (target === undefined) return []
  const index = (id: string) => indices.get(id) ?? Infinity
  return facts.filter((fact) => index(fact.effectiveChapterId) <= target && index(fact.revealChapterId) <= target)
    .sort((a, b) => index(a.effectiveChapterId) - index(b.effectiveChapterId) || a.order - b.order ||
      index(a.revealChapterId) - index(b.revealChapterId) || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
}
