import type { ChapterOwner, ChapterRevision, CharacterProfile, OccurrenceKind } from './library'

export type ModelSettings = { endpoint: string; model: string; hasKey: boolean }
export type ModelSettingsWrite = Pick<ModelSettings, 'endpoint' | 'model'> & { key: string }
export type AnalysisOwner = ChapterOwner & ChapterRevision

export type AnalysisPreview = Pick<ModelSettings, 'endpoint' | 'model'> & {
  id: string
  bookTitle: string
  chapterTitle: string
  revision: number
  characterCount: number
}

export type AnalysisCandidate = {
  quote: string
  name: string
  kind: OccurrenceKind
  aliasSuggestion?: string
  settingSuggestion?: string
  location: { start: number } | { matches: number }
}

export type AnalysisDisposition = 'accepted' | 'ignored'
export type AnalysisCandidateRef = AnalysisOwner & { batchId: string; candidateIndex: number }
export type AnalysisPosition = {
  start: number; end: number; before: string; after: string
  line: number; column: number
}
export type AnalysisReview = { people: CharacterProfile[]; positions: AnalysisPosition[] }
export type AnalysisDecision = AnalysisCandidateRef & (
  | { action: 'ignore' }
  | { action: 'accept'; kind: OccurrenceKind; start: number; end: number; alias?: string;
      target: { id: string; name: string } | { name: string } }
)

export type AnalysisFailure = 'timeout' | 'service' | 'network' | 'structure' | 'local'
export type AnalysisReply<T> = { ok: true; value: T } | { ok: false; message: string }
export type AnalysisBatch = {
  id: string
  revision: number
  createdAt: number
  model: string
  stale: boolean
} & (
  | { status: 'running' | 'interrupted' }
  | { status: 'failed'; failure: AnalysisFailure }
  | { status: 'complete'; candidates: (AnalysisCandidate & { disposition?: AnalysisDisposition })[]; rejected: number }
)

export const analysisChannels = {
  modelSettings: 'analysis:model-settings',
  saveModel: 'analysis:save-model',
  prepare: 'analysis:prepare',
  cancel: 'analysis:cancel',
  start: 'analysis:start',
  list: 'analysis:list',
  review: 'analysis:review',
  decide: 'analysis:decide',
  changed: 'analysis:changed',
} as const
