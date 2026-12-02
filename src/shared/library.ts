import type {
  AnalysisBatch, AnalysisCandidateRef, AnalysisDecision, AnalysisDisposition, AnalysisOwner, AnalysisPreview,
  AnalysisReview, ModelSettings, ModelSettingsWrite,
} from './chapter-analysis'
import type { WebDavApi } from './webdav'
import type { KnowledgeApi } from './chapter-knowledge'
import type { WritingToolsApi } from './writing-tools'
import type { BookQaApi } from './book-qa'
import type { WorkReviewApi } from './work-review'

export interface NewWork {
  bookTitle: string
  volumeTitle: string
  chapterTitle: string
}

export interface WritingPosition {
  selectionStart: number
  selectionEnd: number
  scrollTop: number
}

export interface Chapter extends NewWork {
  workId: string
  volumeId: string
  chapterId: string
  chapterOrder: number
  body: string
  revision: number
  position: WritingPosition
}

export interface TitledItem {
  id: string
  title: string
}

export const chapterStatuses = ['draft', 'revising', 'done'] as const
export type ChapterStatus = typeof chapterStatuses[number]
export const chapterStatusLabels: Record<ChapterStatus, string> = { draft: '草稿', revising: '修订中', done: '已完成' }

export interface ChapterListing extends TitledItem {
  order: number
  status: ChapterStatus
}

export interface VolumeListing extends TitledItem {
  order: number
  chapters: ChapterListing[]
}

export interface WorkDirectory {
  works: TitledItem[]
  volumes: VolumeListing[]
  chapterMove?: { undo: ChapterTransfer; volumeOutline: Outline }
}

export interface WritingGoals {
  dailyWords: number | null
  finishWords: number | null
}

export interface DailyWriting {
  date: string
  words: number
}

export interface WorkOverview {
  today: string
  goals: WritingGoals
  words: number
  status: Record<ChapterStatus, number>
  characterCount: number
  volumes: (Omit<VolumeListing, 'chapters'> & {
    words: number
    chapters: (ChapterListing & { words: number })[]
  })[]
  days: DailyWriting[]
}

export interface OpenedDesk {
  chapter: Chapter
  directory: WorkDirectory
  outlines: Record<OutlineLevel, Outline>
  layout: WritingLayout
}

export const outlineLevels = ['chapter', 'volume', 'work'] as const
export type OutlineLevel = typeof outlineLevels[number]
export type OutlineOwner = Pick<Chapter, 'workId' | 'volumeId' | 'chapterId'> & { level: OutlineLevel }
export interface Outline {
  body: string
  revision: number
}
export type OutlineWrite = OutlineOwner & Outline

export interface CharacterProfile {
  id: string
  name: string
  aliases: string[]
  notes: string
  details?: CharacterDetails
}

export type CharacterWrite = Omit<CharacterProfile, 'id'> & { workId: string; id?: string }
export const characterFieldGroups = [
  { label: '称谓与生辰', fields: { nicknames: '绰号', formerNames: '曾用名', gender: '性别', age: '年龄', birthday: '生日' } },
  { label: '外貌与习性', fields: { appearance: '外貌', height: '身高', clothing: '服饰', personality: '性格', habits: '习惯', catchphrase: '口头禅' } },
  { label: '身份与来历', fields: { identity: '身份', occupation: '职业', affiliation: '势力', background: '背景', experiences: '经历' } },
  { label: '动机与状态', fields: { motivation: '动机', goals: '目标', secrets: '秘密', abilities: '能力', currentState: '当前状态' } },
] as const
type CharacterField = typeof characterFieldGroups[number] extends infer Group
  ? Group extends { fields: infer Fields } ? keyof Fields : never : never
export const characterFields = characterFieldGroups.flatMap(({ fields }) => Object.keys(fields)) as CharacterField[]
export type CharacterDetails = Partial<Record<CharacterField, string>>
export const occurrenceKinds = ['mention', 'appearance'] as const
export type OccurrenceKind = typeof occurrenceKinds[number]

export interface TextSelection extends ChapterRevision {
  start: number
  end: number
}

export type OccurrenceSelection = TextSelection

export interface ChapterSource {
  id: string
  chapterId: string
  chapterTitle: string
  quote: string
  before: string
  after: string
  location: OccurrenceSelection | null
}

export type CharacterOccurrence = ChapterSource & {
  kind: OccurrenceKind
  originalOrder?: { bodyHash: string; start: number }
}

export interface CharacterCard extends CharacterProfile {
  details: CharacterDetails
  occurrences: CharacterOccurrence[]
}

export type OccurrenceChange =
  | { action: 'register'; workId: string; characterId: string; kind: OccurrenceKind; selection: OccurrenceSelection }
  | { action: 'correct'; workId: string; id: string; characterId: string; kind: OccurrenceKind }
  | { action: 'reselect'; workId: string; id: string; selection: OccurrenceSelection }
  | { action: 'remove'; workId: string; id: string }

export type LibraryWrite<T> = { value: T; dailyBackupWarning?: string }
export type CharacterSave<T> = LibraryWrite<T>

export const worldKinds = {
  place: '地点', faction: '势力', item: '物品', technique: '能力功法',
  rank: '等级体系', culture: '种族与文化', history: '世界历史', rule: '规则与禁忌',
} as const
export type WorldKind = keyof typeof worldKinds

export interface WorldEntry {
  id: string
  kind: WorldKind
  name: string
  aliases: string[]
  description: string
}
export type WorldCard = WorldEntry & { sources: ChapterSource[] }
export type WorldEntryWrite = WorldEntry & { workId: string }
export type WorldEndpoint = { kind: 'entry' | 'character'; id: string }
export type WorldReference = {
  id: string
  fromId: string
  to: WorldEndpoint
  label: string
}
export type WorldReferenceView = WorldReference & { otherName: string; otherAliases: string[]; incoming: boolean }
export type WorldReferenceChange =
  | { action: 'save'; workId: string; reference: WorldReference }
  | { action: 'remove'; workId: string; id: string }
export type WorldSourceChange =
  | { action: 'register'; workId: string; entryId: string; selection: TextSelection }
  | { action: 'reselect'; workId: string; entryId: string; id: string; selection: TextSelection }
  | { action: 'remove'; workId: string; entryId: string; id: string }

export interface WritingLayout {
  directory: boolean
  resources: boolean
  focused: boolean
}

export const defaultWritingLayout: Readonly<WritingLayout> = { directory: true, resources: false, focused: false }

export type ChapterTransfer = {
  workId: string
  volumeId: string
  chapterId: string
  targetVolumeId: string
  beforeChapterId: string | null
}

export type DirectoryChange =
  | { kind: 'add-volume'; workId: string; title: string }
  | { kind: 'add-chapter'; workId: string; volumeId: string; title: string }
  | { kind: 'rename-volume'; workId: string; volumeId: string; title: string }
  | { kind: 'rename-chapter'; workId: string; volumeId: string; chapterId: string; title: string }
  | { kind: 'move-chapter'; workId: string; volumeId: string; chapterId: string; step: -1 | 1 }
  | { kind: 'reorder-chapter'; workId: string; volumeId: string; chapterId: string; targetId: string; edge: 'before' | 'after' }
  | ({ kind: 'transfer-chapter' } & ChapterTransfer)
  | { kind: 'move-volume'; workId: string; volumeId: string; step: -1 | 1 }
  | { kind: 'chapter-status'; workId: string; volumeId: string; chapterId: string; status: ChapterStatus }

export type DirectoryTitleChange = Extract<DirectoryChange, { title: string }>

export const workPlanFields = ['pitch', 'genre', 'theme', 'synopsis', 'sellingPoints'] as const
export type WorkPlan = Record<typeof workPlanFields[number], string>

export interface Idea {
  id: string
  body: string
  workId: string | null
  chapterId: string | null
  characterId: string | null
}

export interface IdeaTargets {
  chapters: (TitledItem & { volumeTitle: string })[]
  characters: CharacterProfile[]
}

export type ChapterOwner = Pick<Chapter, 'workId' | 'chapterId'>
export const sceneTextFields = ['place', 'viewpoint', 'goal', 'conflict', 'outcome'] as const
export type SceneFields = Record<typeof sceneTextFields[number], string> & { title: string; characterIds: string[] }
export type SceneWrite = ChapterOwner & SceneFields & { id: string; selection?: TextSelection }
export type SceneCard = SceneFields & {
  id: string
  source: Pick<CharacterOccurrence, 'quote' | 'location'> | null
}

export interface ChapterRevision {
  chapterId: string
  revision: number
}

export interface ChapterWrite extends ChapterRevision {
  body: string
}

export interface PositionWrite extends ChapterRevision, WritingPosition {}

export type WriteResult = (
  | { kind: 'saved'; revision: number }
  | { kind: 'conflict' }
  | { kind: 'rolled-back'; baseConfirmed: boolean }
) & { dailyBackupWarning?: string }

export type DraftExportResult = 'saved' | 'canceled' | 'invalid-target'

export type LibraryFileResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'canceled' }
  | { kind: 'error'; message: string }

export interface RestorePreview {
  id: string
  name: string
  modifiedAt: number
  works: number
  chapters: number
}

export interface RestoredLibrary {
  desk: OpenedDesk | null
  backupPath: string
}

export interface ImportChapter {
  title: string
  body: string
}

export interface ImportPreview {
  id: string
  fileName: string
  bookTitle: string
  chapters: ImportChapter[]
}

export interface ImportedDraft {
  desk: OpenedDesk
  dailyBackupWarning?: string
}

export type VersionKind = 'import' | 'manual' | 'before-rollback' | 'rollback'

export interface VersionInfo {
  id: string
  revision: number
  createdAt: number
  kind: VersionKind
  localOnly?: boolean
}

export interface ChapterHistory {
  current: Chapter
  versions: VersionInfo[]
}

export type RetainVersionResult = { kind: 'saved'; version: VersionInfo } | { kind: 'conflict' }
export type RollbackResult =
  | { kind: 'saved'; chapter: Chapter; dailyBackupWarning?: string }
  | { kind: 'conflict' }

export interface WorkbenchApi {
  community: import('./community').CommunityApi
  revisionImpact: import('./revision-impact').RevisionImpactApi
  storyRoute: import('./story-route').StoryRouteApi
  proofVoice: import('./proof-voice').ProofVoice
  chapterFlow: import('./chapter-flow').FlowApi
  publication: import('./publication').PublicationApi
  feedback: import('./reader-feedback').FeedbackApi
  ledger: import('./income-ledger').LedgerApi
  collaboration: import('./collaboration').CollaborationApi
  series: import('./series').SeriesApi
  continuity: {
    state(workId: string, chapterId: string): ReturnType<import('./continuity').ContinuityApi['state']>
    save(workId: string, write: import('./continuity').ContinuityWrite): ReturnType<import('./continuity').ContinuityApi['save']>
  }
  secrets: {
    state(workId: string): ReturnType<import('./secret-knowledge').SecretApi['state']>
    save(workId: string, write: import('./secret-knowledge').SecretWrite): ReturnType<import('./secret-knowledge').SecretApi['save']>
  }
  testimony: {
    state(workId: string): ReturnType<import('./testimony').TestimonyApi['state']>
    save(workId: string, write: import('./testimony').TestimonyWrite): ReturnType<import('./testimony').TestimonyApi['save']>
  }
  sandbox: {
    state(workId: string): ReturnType<import('./story-sandbox').SandboxApi['state']>
    write(workId: string, command: import('./story-sandbox').SandboxCommand): ReturnType<import('./story-sandbox').SandboxApi['write']>
  }
  plot: {
    state(workId: string): ReturnType<import('./plot').PlotApi['state']>
    save(workId: string, write: import('./plot').PlotWrite): ReturnType<import('./plot').PlotApi['save']>
    sources(workId: string, id: string): ReturnType<import('./plot').PlotApi['sources']>
  }
  writingTools: WritingToolsApi
  bookQa: BookQaApi
  blindReading: import('./blind-reading').BlindReadingApi
  workReview: WorkReviewApi
  webdav: WebDavApi
  workflows: import('./ai-workflows').WorkflowDefinitionsApi
  models: import('./model-catalog').ModelsApi
  modelSettings(): Promise<ModelSettings>
  saveModelSettings(input: ModelSettingsWrite): Promise<ModelSettings>
  prepareAnalysis(owner: AnalysisOwner): Promise<AnalysisPreview | null>
  knowledge: KnowledgeApi
  cancelAnalysis(id: string): Promise<void>
  startAnalysis(id: string): Promise<void>
  listAnalysis(owner: ChapterOwner): Promise<AnalysisBatch[]>
  reviewAnalysis(candidate: AnalysisCandidateRef): Promise<AnalysisReview>
  decideAnalysis(decision: AnalysisDecision): Promise<LibraryWrite<AnalysisDisposition>>
  onAnalysisChanged(handler: (owner: ChapterOwner) => void): () => void
  openRecent(): Promise<OpenedDesk | null>
  createWork(titles: NewWork): Promise<OpenedDesk>
  openWork(workId: string): Promise<OpenedDesk>
  openChapter(workId: string, chapterId: string): Promise<OpenedDesk>
  changeDirectory(change: DirectoryChange): Promise<WorkDirectory>
  readChapter(chapterId: string): Promise<Chapter>
  bookSearchChapters(workId: string, query: string): Promise<import('./book-search').SavedSearchChapter[]>
  bookSearchChapter(workId: string, chapterId: string): Promise<import('./book-search').SavedSearchChapter | null>
  saveChapter(write: ChapterWrite): Promise<WriteResult>
  deskRecords(workId: string): Promise<import('./writing-desk').DeskRecord[]>
  draftNotebook: import('./draft-notebook').DraftApi
  writeDeskRecord(workId: string, record: import('./writing-desk').DeskRecord, expected: import('./writing-desk').DeskRecord | null): Promise<LibraryWrite<void>>
  deskSearch(workId: string, query: string): Promise<import('./book-search').SavedSearchChapter[]>
  writeDeskBatch(workId: string, changes: import('./writing-desk').DeskChange[], undo: boolean): Promise<LibraryWrite<import('./writing-desk').DeskReceipt[]>>
  savePosition(write: PositionWrite): Promise<boolean>
  readWorkOverview(workId: string): Promise<WorkOverview>
  saveWritingGoals(workId: string, goals: WritingGoals): Promise<LibraryWrite<WritingGoals>>
  readOutline(owner: OutlineOwner): Promise<Outline>
  saveOutline(write: OutlineWrite): Promise<WriteResult>
  saveWritingLayout(workId: string, layout: WritingLayout): Promise<void>
  listCharacters(workId: string): Promise<CharacterProfile[]>
  readCharacter(workId: string, id: string): Promise<CharacterCard>
  saveCharacter(write: CharacterWrite): Promise<CharacterSave<string>>
  changeOccurrence(change: OccurrenceChange): Promise<CharacterSave<void>>
  listWorldEntries(workId: string): Promise<WorldEntry[]>
  readWorldEntry(workId: string, id: string): Promise<WorldCard>
  saveWorldEntry(write: WorldEntryWrite): Promise<LibraryWrite<void>>
  listWorldReferences(workId: string, endpoint: WorldEndpoint): Promise<WorldReferenceView[]>
  changeWorldReference(change: WorldReferenceChange): Promise<LibraryWrite<void>>
  changeWorldSource(change: WorldSourceChange): Promise<LibraryWrite<void>>
  listWorks(): Promise<TitledItem[]>
  listIdeas(workId: string | null): Promise<Idea[]>
  listIdeaTargets(workId: string): Promise<IdeaTargets>
  saveIdea(idea: Idea): Promise<LibraryWrite<void>>
  readWorkPlan(workId: string): Promise<WorkPlan>
  saveWorkPlan(workId: string, plan: WorkPlan): Promise<LibraryWrite<void>>
  listScenes(owner: ChapterOwner): Promise<SceneCard[]>
  saveScene(write: SceneWrite): Promise<LibraryWrite<SceneCard[]>>
  exportDraft(chapterId: string, body: string): Promise<DraftExportResult>
  exportWork(workId: string, format?: 'txt' | 'zip'): Promise<DraftExportResult>
  selectImport(): Promise<LibraryFileResult<ImportPreview>>
  cancelImport(id: string): Promise<void>
  confirmImport(id: string, bookTitle: string): Promise<LibraryFileResult<ImportedDraft>>
  chapterHistory(chapterId: string): Promise<ChapterHistory>
  readChapterVersion(chapterId: string, versionId: string): Promise<string>
  shareChapterVersion(chapterId: string, versionId: string): Promise<void>
  retainVersion(write: ChapterRevision): Promise<RetainVersionResult>
  rollbackChapter(write: ChapterRevision & { versionId: string }): Promise<RollbackResult>
  backupLibrary(): Promise<LibraryFileResult<string>>
  selectRestore(): Promise<LibraryFileResult<RestorePreview>>
  cancelRestore(id: string): Promise<void>
  restoreLibrary(id: string): Promise<LibraryFileResult<RestoredLibrary>>
  showLibraryFolder(): Promise<LibraryFileResult<true>>
  onCloseRequested(handler: () => Promise<boolean>): void
}

export const libraryChannels = {
  openRecent: 'library:open-recent',
  createWork: 'library:create-work',
  openWork: 'library:open-work',
  openChapter: 'library:open-chapter',
  changeDirectory: 'library:change-directory',
  readChapter: 'library:read-chapter',
  bookSearchChapters: 'library:book-search-chapters',
  bookSearchChapter: 'library:book-search-chapter',
  saveChapter: 'library:save-chapter',
  deskRecords: 'library:desk-records',
  writeDeskRecord: 'library:write-desk-record',
  deskSearch: 'library:desk-search',
  writeDeskBatch: 'library:write-desk-batch',
  readWorkOverview: 'library:read-work-overview',
  saveWritingGoals: 'library:save-writing-goals',
  savePosition: 'library:save-position',
  readOutline: 'library:read-outline',
  saveOutline: 'library:save-outline',
  saveWritingLayout: 'library:save-writing-layout',
  listCharacters: 'library:list-characters',
  readCharacter: 'library:read-character',
  saveCharacter: 'library:save-character',
  changeOccurrence: 'library:change-occurrence',
  listWorldEntries: 'library:list-world-entries',
  readWorldEntry: 'library:read-world-entry',
  saveWorldEntry: 'library:save-world-entry',
  listWorldReferences: 'library:list-world-references',
  changeWorldReference: 'library:change-world-reference',
  changeWorldSource: 'library:change-world-source',
  listWorks: 'library:list-works',
  listIdeas: 'library:list-ideas',
  listIdeaTargets: 'library:list-idea-targets',
  saveIdea: 'library:save-idea',
  readWorkPlan: 'library:read-work-plan',
  saveWorkPlan: 'library:save-work-plan',
  listScenes: 'library:list-scenes',
  saveScene: 'library:save-scene',
  exportDraft: 'library:export-draft',
  exportWork: 'library:export-work',
  selectImport: 'library:select-import',
  cancelImport: 'library:cancel-import',
  confirmImport: 'library:confirm-import',
  chapterHistory: 'library:chapter-history',
  readChapterVersion: 'library:read-chapter-version',
  shareChapterVersion: 'library:share-chapter-version',
  retainVersion: 'library:retain-version',
  rollbackChapter: 'library:rollback-chapter',
  backupLibrary: 'library:backup',
  selectRestore: 'library:select-restore',
  cancelRestore: 'library:cancel-restore',
  restoreLibrary: 'library:restore',
  showLibraryFolder: 'library:show-folder',
  closeRequested: 'writer:close-requested',
  closeResult: 'writer:close-result',
} as const

export function normalizeBody(body: string): string {
  return body.replace(/\r\n?/g, '\n')
}

export function isUnicodeText(value: string): boolean {
  // Unicode 模式按码点匹配，只会命中没有配对的 UTF-16 代理码元。
  return !/[\uD800-\uDFFF]/u.test(value)
}

export const maximumTitleLength = 160

export function validTitle(title: unknown): title is string {
  return typeof title === 'string' && title.length > 0 && title.length <= maximumTitleLength && isUnicodeText(title) &&
    title === title.trim() && !/[\u0000-\u001f]/u.test(title)
}

export function countBodyWords(body: string): number {
  let count = 0
  for (const codePoint of body) if (!/\s/u.test(codePoint)) count++
  return count
}

function safeOffset(body: string, offset: number): number {
  const index = Math.max(0, Math.min(offset, body.length))
  const left = body.charCodeAt(index - 1)
  const right = body.charCodeAt(index)
  // UTF-16 的两个代理码元之间没有可恢复的光标位置。
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff
    ? index - 1
    : index
}

export function clampPosition(body: string, position: WritingPosition): WritingPosition {
  const selectionStart = safeOffset(body, position.selectionStart)
  return {
    selectionStart,
    selectionEnd: Math.max(selectionStart, safeOffset(body, position.selectionEnd)),
    scrollTop: Math.max(0, position.scrollTop),
  }
}
