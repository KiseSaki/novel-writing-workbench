import type { CharacterDetails, OccurrenceKind, WorldKind } from './library'
import type { SavedSearchChapter } from './book-search'

export const bookQaChannel = 'model:book-qa'
export const qaUncertain = '现有记录无法确定'
export const qaStale = '原文或已确认资料已变化，本次出处已失效。请按现稿重问。'
export const qaFailure = '暂时无法完成本书问答。请重新核对发送范围后重试。'
export const qaNeedsModel = '请先在模型设置中填写 HTTPS 服务和本机密钥。'

export interface QaEvidence {
  id: string
  volumeTitle: string
  chapterTitle: string
  quote: string
}

export interface QaPerson {
  name: string
  aliases: string[]
  notes: string
  details: CharacterDetails
  records: { kind: OccurrenceKind; evidenceId: string }[]
}

export interface QaInput {
  question: string
  evidence: QaEvidence[]
  people: QaPerson[]
  world: { kind: WorldKind; name: string; aliases: string[]; description: string; evidenceIds: string[]; firstEvidenceId?: string }[]
  summaries: { text: string; evidenceId: string }[]
  relations: { from: string; fromEntry: number; label: string; to: string; toKind: 'entry' | 'character'; toRecord?: number }[]
}

export type QaPreview = { status: 'insufficient' | 'settings' } |
  ({ status: 'ready'; token: string; endpoint: string; model: string } & QaInput)
export type QaAnswer = { status: 'insufficient' | 'stale' } |
  { status: 'answered'; answer: string; citations: QaEvidence[] }
export type QaSource = { status: 'stale' } |
  { status: 'ready'; chapter: SavedSearchChapter; start: number; end: number }

export interface BookQaApi {
  prepare(workId: string, question: string): Promise<QaPreview>
  send(token: string): Promise<QaAnswer>
  source(token: string, id: string): Promise<QaSource>
  cancel(token: string): Promise<void>
}
