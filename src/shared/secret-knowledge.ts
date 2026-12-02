import { isUnicodeText, normalizeBody, validTitle } from './library.ts'
import type { ChapterSource, TextSelection, TitledItem } from './library'
import type { PlotChapter } from './plot'
import type { EvidenceSnapshot } from './webdav'

export const knowledgeLabels = { known: '知道', partial: '部分知道', unknown: '不知道' } as const
export type KnowledgeStatus = keyof typeof knowledgeLabels
export const secretKinds = { secret: '秘密', reveal: '读者线索', knowledge: '人物知情' } as const
type DatedRecord = { id: string; chapterId: string }
export type Secret = DatedRecord & { kind: 'secret'; title: string; answer: string }
export type Reveal = DatedRecord & { kind: 'reveal'; secretId: string; text: string }
export type Knowledge = DatedRecord & { kind: 'knowledge'; secretId: string; personId: string; status: KnowledgeStatus; text: string }
export type SecretDraft = Secret | Reveal | Knowledge
export type SecretRecord = SecretDraft & { evidence: EvidenceSnapshot | null }
export type SecretWrite = { record: SecretDraft; selection?: TextSelection; clearEvidence?: boolean }
export type SecretState = { records: SecretRecord[]; chapters: PlotChapter[]; people: TitledItem[]; sources: ChapterSource[] }
export type Perspective = { chapterId: string; personId: string }
export type PerspectiveInput = { chapter: string; person: string }
export interface SecretApi {
  state(): Promise<SecretState>
  save(write: SecretWrite): Promise<{ warning?: string }>
}
export const secretsChannel = 'library:secrets'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const invalid = (): never => { throw new Error('秘密字段无效，或关联内容不属于当前作品。') }

export function readSecretDraft(raw: unknown, canonical = false): SecretDraft {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid()
  const input = raw as Record<string, unknown>
  const id = (key: string) => {
    const value = input[key]
    return typeof value === 'string' && uuid.test(value) ? value : invalid()
  }
  const text = (key: string) => {
    const value = input[key]
    if (typeof value !== 'string' || value.length > 8000 || !isUnicodeText(value) || value.includes('\0')) return invalid()
    const normalized = normalizeBody(value)
    return canonical && value !== normalized ? invalid() : normalized
  }
  const base = { id: id('id'), chapterId: id('chapterId') }
  const { kind, status } = input
  if (kind === 'secret') {
    const title = text('title')
    if (!validTitle(title)) return invalid()
    return { ...base, kind, title, answer: text('answer') }
  }
  const secretId = id('secretId')
  if (kind === 'reveal') {
    const clue = text('text')
    return clue.trim() ? { ...base, kind, secretId, text: clue } : invalid()
  }
  if (kind !== 'knowledge' || (status !== 'known' && status !== 'partial' && status !== 'unknown')) return invalid()
  const confirmed = text('text')
  if (status === 'unknown' ? confirmed !== '' : !confirmed.trim()) return invalid()
  return { ...base, kind, secretId, personId: id('personId'), status, text: confirmed }
}

export function secretSlot(record: SecretDraft): string {
  if (record.kind === 'secret') return record.id
  return record.kind === 'reveal' ? `${record.secretId}:${record.chapterId}` :
    `${record.secretId}:${record.personId}:${record.chapterId}`
}

export function validateSecrets(records: readonly SecretRecord[], chapters: ReadonlySet<string>, people: ReadonlySet<string>) {
  const secrets = new Set(records.filter(({ kind }) => kind === 'secret').map(({ id }) => id))
  const slots = new Set<string>()
  for (const record of records) {
    const slot = secretSlot(record)
    if (slots.has(slot) || !chapters.has(record.chapterId) || record.evidence &&
        (record.evidence.chapterId !== record.chapterId || !record.evidence.bodyHash) ||
        record.kind !== 'secret' && !secrets.has(record.secretId) ||
        record.kind === 'knowledge' && !people.has(record.personId)) invalid()
    slots.add(slot)
  }
}

export function chapterOrder(chapters: readonly TitledItem[]) {
  const positions = new Map(chapters.map(({ id }, index) => [id, index]))
  return (id: string) => positions.get(id) ?? Infinity
}

export function viewpointLabels(people: readonly TitledItem[]) {
  const counts = new Map<string, number>()
  for (const { title } of people) counts.set(title, (counts.get(title) ?? 0) + 1)
  return new Map(people.map(({ id, title }) => [id, counts.get(title) === 1 ? title : `${title} · ${id.slice(0, 8)}`]))
}

export function secretHistory(records: readonly SecretRecord[], order: (id: string) => number, secretId: string, personId: string) {
  return records.filter((record): record is Knowledge & { evidence: EvidenceSnapshot | null } =>
    record.kind === 'knowledge' && record.secretId === secretId && record.personId === personId)
    .sort((a, b) => order(a.chapterId) - order(b.chapterId))
}

export function readerClues(records: readonly SecretRecord[], order: (id: string) => number, target: string, secretId?: string) {
  const end = order(target)
  if (!Number.isFinite(end)) return []
  const eligible = new Set(records.filter((item) => item.kind === 'secret' && order(item.chapterId) <= end &&
    (!secretId || item.id === secretId)).map(({ id }) => id))
  return records.filter((record): record is Reveal & { evidence: EvidenceSnapshot | null } =>
    record.kind === 'reveal' && eligible.has(record.secretId) && order(record.chapterId) <= end)
    .sort((a, b) => order(a.chapterId) - order(b.chapterId))
}

export function perspectiveKnowledge(records: readonly SecretRecord[], chapters: readonly TitledItem[], perspective: Perspective) {
  const order = chapterOrder(chapters)
  const end = order(perspective.chapterId)
  const latest = new Map<string, Knowledge>()
  const eligible = new Set(records.filter(({ kind, chapterId }) => kind === 'secret' && order(chapterId) <= end).map(({ id }) => id))
  for (const record of records) {
    if (record.kind !== 'knowledge' || record.personId !== perspective.personId ||
        !eligible.has(record.secretId) || order(record.chapterId) > end) continue
    const earlier = latest.get(record.secretId)
    if (!earlier || order(earlier.chapterId) < order(record.chapterId)) latest.set(record.secretId, record)
  }
  // 私有标题、作者答案、读者线索及出处原文均不属于角色已确认掌握的内容。
  return [...latest.values()].filter(({ status }) => status !== 'unknown').sort((a, b) => a.id < b.id ? -1 : 1)
    .map(({ status, text }) => ({ label: knowledgeLabels[status], text }))
}
