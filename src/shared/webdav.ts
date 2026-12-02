import type { ChapterStatus, CharacterProfile, DailyWriting, Idea, OccurrenceKind, OpenedDesk, SceneFields, TitledItem, VersionInfo, WorkPlan, WorldEntry, WorldReference, WritingGoals } from './library'

import type { PlotRecord } from './plot'
import type { ContinuityFact } from './continuity'
import type { SecretRecord } from './secret-knowledge'
import type { ReviewDecision } from './work-review'
import type { AutoReviewReport } from './auto-review'
import type { StyleProfile } from './style-profile'
import type { SandboxRecord } from './story-sandbox'
import type { WorkflowDefinition } from './ai-workflows'
import type { SeriesSnapshot } from './series'

import type { HandoffNote, HandoffApi, WorkSyncState } from './handoff'
import type { DeskRecord } from './writing-desk'
import type { DraftRecord } from './draft-notebook'
import type { ChapterFlowRecord } from './chapter-flow'
import type { PublicationRecord } from './publication'

type OutlinedItem = TitledItem & { outline?: string }
export type EvidenceSnapshot = {
  chapterId: string; start: number; end: number; quote: string; before: string; after: string; bodyHash: string | null; unique: boolean
  pending?: true
}
export type RecordedOccurrence = {
  id: string; characterId: string; kind: OccurrenceKind; source: 'manual' | 'analysis'; evidence: EvidenceSnapshot
}
export type DeletedRecord = { id: string; deleted: true }
export type OccurrenceSnapshot = RecordedOccurrence | DeletedRecord
export type CharacterSnapshot = { people: CharacterProfile[]; occurrences: OccurrenceSnapshot[] }
export type WorldReferenceSnapshot = WorldReference | DeletedRecord
export type WorldSourceSnapshot = { id: string; entryId: string; evidence: EvidenceSnapshot } | DeletedRecord
export type WorldSnapshot = { entries: WorldEntry[]; references: WorldReferenceSnapshot[]; sources: WorldSourceSnapshot[] }
export type SummarySnapshot = { id: string; revision: number; text: string; evidence: EvidenceSnapshot }
export type ChapterVersionSnapshot = Omit<VersionInfo, 'localOnly'> & { chapterId: string; body: string }
export type IdeaSnapshot = Omit<Idea, 'workId'> & { createdAt: number } | DeletedRecord
export type SceneSnapshot = SceneFields & { id: string; chapterId: string; evidence: EvidenceSnapshot | null }
export type PlanningSnapshot = {
  plan: WorkPlan | null
  ideas: IdeaSnapshot[]
  scenes: SceneSnapshot[]
  progress: { chapterId: string; status: ChapterStatus }[]
}
export type WorkSnapshot = OutlinedItem & {
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29
  feedback?: import('./reader-feedback').ReaderFeedback[]
  storyRoute?: import('./story-route').StoryRoute
  revisionExplanations?: import('./revision-impact').SavedExplanation[]
  blindReading?: import('./blind-reading').BlindRound[]
  testimonies?: import('./testimony').TestimonyRecord[]
  volumes: (OutlinedItem & { chapters: (OutlinedItem & { body: string })[] })[]
  characters?: CharacterSnapshot
  world?: WorldSnapshot
  summaries?: SummarySnapshot[]
  history?: ChapterVersionSnapshot[]
  planning?: PlanningSnapshot
  writing?: WritingSnapshot
  plot?: PlotRecord[]
  continuity?: ContinuityFact[]
  secrets?: SecretRecord[]
  reviews?: ReviewDecision[]
  styleProfile?: StyleProfile
  sandbox?: SandboxRecord[]
  workflows?: WorkflowDefinition[]
  autoReview?: AutoReviewReport[]
  series?: SeriesSnapshot
  handoff?: HandoffNote[]
  writingDesk?: DeskRecord[]
  draftNotebook?: DraftRecord[]
  chapterFlow?: ChapterFlowRecord[]
  publication?: PublicationRecord[]
}
export type WritingRecord = DailyWriting & { id: string }
export type WritingSnapshot = { goals?: WritingGoals; records: WritingRecord[] }

export type SyncSummary = TitledItem & { volumes: number; chapters: number }
export type DavCatalogItem = { id: string; title?: string }
export type DavSettingsWrite = { endpoint: string; directory: string; account: string; password: string }
export type DavSettings = Omit<DavSettingsWrite, 'password'> & { hasPassword: boolean }
export type SyncSelection = { id: string; from: 'local' | 'remote' }
export type SyncConflictItem = {
  id: string
  field: string
  title: string
  kind: 'text' | 'body' | 'outline' | 'order'
  base: string
  local: string
  remote: string
  pending?: string
}
export type SyncChoices = Record<string, { side: 'local' | 'remote' } | { side: 'manual'; body: string }>
export type KeptCopy = TitledItem & { savedAt: number }
export type KeptVersions = { local: string; remote: string; base?: string | null }
export type SyncPreview = {
  token: string
  direction: 'upload' | 'download' | 'merge' | 'none' | 'paused'
  local?: SyncSummary
  remote?: SyncSummary
  message?: string
  syncedAt?: number
  needsFollowup?: boolean
  conflict?: { id: string; items: SyncConflictItem[] }
}
export type SyncResult = { kind: 'ready' | 'complete' | 'pending'; message: string; syncedAt?: number; preview?: SyncPreview; updated?: boolean; needsFollowup?: boolean }
export type SyncPullResult = SyncResult & { opened?: OpenedDesk; dailyBackupWarning?: string }

export interface WebDavApi extends HandoffApi {
  state(id: string): Promise<WorkSyncState>
  setAutomatic(id: string, enabled: boolean): Promise<WorkSyncState>
  settings(): Promise<DavSettings>
  configure(input: DavSettingsWrite): Promise<DavSettings>
  check(): Promise<void>
  catalog(): Promise<DavCatalogItem[]>
  preview(selection: SyncSelection): Promise<SyncPreview>
  copies(id: string): Promise<KeptCopy[]>
  copy(id: string): Promise<KeptVersions>
  transfer(token: string, choices?: SyncChoices): Promise<SyncResult>
  apply(token: string): Promise<SyncPullResult>
}

export const davChannels = {
  settings: 'webdav:settings', configure: 'webdav:configure', check: 'webdav:check',
  catalog: 'webdav:catalog', preview: 'webdav:preview', transfer: 'webdav:transfer', apply: 'webdav:apply',
  copies: 'webdav:copies', copy: 'webdav:copy',
  state: 'webdav:state', automatic: 'webdav:automatic', notes: 'webdav:notes', writeNote: 'webdav:write-note',
} as const
