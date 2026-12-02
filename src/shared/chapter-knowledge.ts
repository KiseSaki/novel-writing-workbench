import type { AnalysisCandidateRef, AnalysisDisposition, AnalysisOwner, AnalysisPosition, AnalysisPreview } from './chapter-analysis'
import type { ContinuityDraft } from './continuity'
import type { ChapterSource, CharacterProfile, TitledItem, WorldEntry } from './library'

export const knowledgeKinds = { summary: '摘要', person: '人物', place: '地点', item: '物品', event: '事件', clue: '伏笔',
  personState: '人物状态', itemState: '物品状态', relationship: '关系变化', question: '未决问题' } as const
export type KnowledgeKind = keyof typeof knowledgeKinds
export const isPlotCandidate = (kind: KnowledgeKind) => kind === 'event' || kind === 'clue'
export const isFactCandidate = (kind: KnowledgeKind) => kind === 'personState' || kind === 'itemState' || kind === 'relationship' || kind === 'question'
export const knowledgeMode = (kind: KnowledgeKind) => kind === 'summary' || isPlotCandidate(kind) || isFactCandidate(kind) ? kind : 'entity'
export type KnowledgeResolution = { kind: KnowledgeKind; text: string; targetId?: string; alias?: string }
export type KnowledgeCandidate = {
  kind: KnowledgeKind
  text: string
  quote: string
  alias?: string
  disposition?: AnalysisDisposition
  resolution?: KnowledgeResolution
}
export type KnowledgeResult = { candidates: KnowledgeCandidate[]; rejected: number }
export type KnowledgeBatch = { id: string; revision: number; stale: boolean; model: string; status: 'running' | 'complete' | 'interrupted' | 'failed' }
  & Partial<KnowledgeResult>
export type KnowledgeSummary = ChapterSource & { text: string; stale: boolean }
export type KnowledgeChapter = TitledItem & { volume: string; eligible: boolean }
export type KnowledgeQueue = {
  id: string
  status: 'paused' | 'running' | 'complete'
  chapters: { id: string; title: string; done: boolean }[]
  message?: string
}
export type KnowledgeAutomation = {
  enabled: boolean
  connection?: Pick<AnalysisPreview, 'endpoint' | 'model'>
  pending: { id: string; title: string; revision: number }[]
}
export type KnowledgeState = { automation: KnowledgeAutomation; chapters: KnowledgeChapter[]; queue?: KnowledgeQueue; batches: KnowledgeBatch[]; summaries: KnowledgeSummary[]; running: boolean }
export type KnowledgePlan = AnalysisOwner & { generation?: string } & (
  { mode: 'single'; workflow?: import('./ai-workflows').WorkflowRequest } | { mode: 'range'; first: string; last: string } | { mode: 'resume'; queueId: string }
)
export type KnowledgePreview = Pick<AnalysisPreview, 'id' | 'bookTitle' | 'endpoint' | 'model'> & {
  chapters: { id: string; title: string; revision: number }[]
}
export type KnowledgeRef = AnalysisCandidateRef & { generation?: string }
export type KnowledgeReview = { positions: AnalysisPosition[]; people: CharacterProfile[]; entries: WorldEntry[]; clues: TitledItem[] }
export type KnowledgeAcceptance = KnowledgeRef & {
  action: 'accept'; kind: KnowledgeKind; text: string; start: number; end: number; targetId?: string; alias?: string
  fact?: ContinuityDraft; eventIndex?: number
}
export type KnowledgeDecision = (KnowledgeRef & { action: 'ignore' }) | KnowledgeAcceptance
export type KnowledgeOwner = Omit<KnowledgeRef, 'batchId' | 'candidateIndex' | 'revision'>

export interface KnowledgeApi {
  state(owner: KnowledgeOwner): Promise<KnowledgeState>
  prepare(plan: KnowledgePlan): Promise<KnowledgePreview | null>
  start(id: string): Promise<void>
  cancel(id: string): Promise<void>
  pause(owner: KnowledgeOwner & { queueId: string }): Promise<void>
  review(ref: KnowledgeRef): Promise<KnowledgeReview>
  setAutomation(owner: KnowledgeOwner, consent: KnowledgeAutomation['connection'] | null): Promise<void>
  retryAutomation(owner: KnowledgeOwner, chapterId: string): Promise<void>
  confirmGroup(decisions: KnowledgeAcceptance[]): Promise<{ warning?: string }>
  decide(decision: KnowledgeDecision): Promise<{ disposition: AnalysisDisposition; warning?: string }>
}

export const knowledgeChannel = 'analysis:knowledge'
