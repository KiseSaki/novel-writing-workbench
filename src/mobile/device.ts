import { registerPlugin } from '@capacitor/core'
import { readableBookZip } from '../shared/readable-book'
import type { ReadableBook } from '../shared/readable-book'
import { readExplanation } from '../shared/revision-impact'
import type { RevisionImpactApi } from '../shared/revision-impact'
import { confirmedStoryRoute, invalidStoryRoute, readStoryRoute } from '../shared/story-route'
import type { StoryRouteApi } from '../shared/story-route'
import type { PluginListenerHandle } from '@capacitor/core'
import type { SeriesCommit, SeriesState, SharedVersion } from '../shared/series'
import type { AnalysisBatch, AnalysisCandidateRef, AnalysisDecision, AnalysisDisposition, AnalysisOwner,
  AnalysisPreview, AnalysisReview, ModelSettings, ModelSettingsWrite } from '../shared/chapter-analysis'
import type {
  ChapterTransfer,
  CharacterCard, CharacterProfile, CharacterWrite, ChapterHistory, ChapterOwner, ChapterRevision, ChapterSource, ChapterStatus, ChapterWrite, Idea, IdeaTargets, ImportPreview,
  LibraryFileResult, LibraryWrite, OccurrenceChange, OutlineLevel, RetainVersionResult, WorkOverview, WritingGoals,
  OutlineOwner, OutlineWrite, PositionWrite, SceneCard, SceneWrite, TitledItem, WorkPlan, WorldCard, WorldEndpoint, WorldEntry, WorldEntryWrite,
  WorldReferenceChange, WorldReferenceView, WorldSourceChange, WritingPosition, WriteResult,
} from '../shared/library'
import type { HandoffApi, HandoffNote, WorkSyncState } from '../shared/handoff'
import type { DavSettings, DavSettingsWrite, KeptCopy, KeptVersions, WorkSnapshot, WritingRecord } from '../shared/webdav'
import type { DavSend } from '../shared/webdav-protocol'
import type { Binding } from '../shared/webdav-plan'
import { readSnapshot, SyncError } from '../shared/work-snapshot'
import { absorbedChapters, activeChapters, cutOperation, joinChapters, resolveAbsorbed, restoreReplaySentence, splitAt, staleChapterFlow, staleReplay } from '../shared/chapter-flow'
import type { FlowApi } from '../shared/chapter-flow'
import { readPublicationRecord } from '../shared/publication'
import type { PublicationApi } from '../shared/publication'
import { checkFeedbackLinks, mergeFeedback, readFeedbackList, sameRecord, staleRecords } from '../shared/reader-feedback'
import type { FeedbackApi } from '../shared/reader-feedback'
import { incomeKey, readIncomeList } from '../shared/income-ledger'
import type { IncomeRow, LedgerScope } from '../shared/income-ledger'
import { bodyDigest } from '../shared/handoff'
import { readContinuityDraft } from '../shared/continuity'
import type { ContinuityApi } from '../shared/continuity'
import { readSecretDraft } from '../shared/secret-knowledge'
import type { SecretApi } from '../shared/secret-knowledge'
import { readTestimonyDraft } from '../shared/testimony'
import type { TestimonyApi } from '../shared/testimony'
import { readPlotDraft } from '../shared/plot'
import type { PlotApi, PlotSource } from '../shared/plot'
import { captureSandboxAncestor, identifySandboxAncestor, sandboxState, sandboxWrite } from '../shared/story-sandbox'
import type { SandboxApi } from '../shared/story-sandbox'
import type { KnowledgeApi } from '../shared/chapter-knowledge'
import type { SavedSearchChapter } from '../shared/book-search'
import { readDraftBytes } from '../shared/draft-import'
import type { WritingToolsApi } from '../shared/writing-tools'
import type { BookQaApi } from '../shared/book-qa'
import type { BlindReadingApi } from '../shared/blind-reading'
import { readBlindScope, readBlindWrite } from '../shared/blind-reading'
import type { WorkReviewApi } from '../shared/work-review'
import type { CollaborationApi, ReviewConnection } from '../shared/collaboration'
import { readDeskChanges, readDeskRecord } from '../shared/writing-desk'
import { readDraftWrite } from '../shared/draft-notebook'
import type { DraftApi, DraftRecord } from '../shared/draft-notebook'
import type { DeskApi, DeskReceipt, DeskRecord } from '../shared/writing-desk'
import type { ProofVoice } from '../shared/proof-voice'

type Args = Record<string, unknown>
type CommunityApi = import('../shared/community').CommunityApi
type CommunitySettings = import('../shared/community').CommunitySettings
type RecordFile = { name: string; type: string; bytes: string }
interface Bridge {
  community(options: Parameters<CommunityApi>[0]): Promise<{ value: CommunitySettings | { data: unknown } }>
  proofVoice(options: { op: string; text?: string }): Promise<{ available?: boolean; audio?: string }>
  sharedScreenshots(options: { op: 'count' | 'read' | 'discard' }): Promise<{ value: { count?: number } & Partial<RecordFile> }>
  pickRecordFile(options: { kind: 'image' | 'file' }): Promise<{ value: RecordFile | null }>
  library<T>(options: { op: string; args?: Args }): Promise<{ value: T }>
  connection<T>(options: { op: string; args?: Args }): Promise<{ value: T }>
  analysis<T>(options: { op: string; args?: Args }): Promise<{ value: T }>
  writingTools<T>(options: { op: string; args: Args }): Promise<{ value: T }>
  bookQa<T>(options: { op: string; args: Args }): Promise<{ value: T }>
  blindReading<T>(options: { op: string; args: Args }): Promise<{ value: T }>
  workReview<T>(options: { op: string; args: Args }): Promise<{ value: T }>
  collaboration<T>(options: { op: string; args: Args; connection?: ReviewConnection }): Promise<{ value: T }>
  addListener(event: 'analysisChanged' | 'sharedScreenshots', callback: () => void): Promise<PluginListenerHandle>
  request(options: { url: string; method: string; headers: Record<string, string>; body?: string; timeout: number; candidate: boolean }):
    Promise<{ value: { status: number; etag?: string; body: string } }>
  exportDraft(options: { name: string; body: string }): Promise<{ value: boolean }>
  libraryFile<T>(options: { op: string; id?: string; name?: string; token?: string; bytes?: string }): Promise<{ value: T }>
}

const device = registerPlugin<Bridge>('WorkbenchDevice')

export const communityApi: CommunityApi = async (command) => {
  const { value } = await device.community(command)
  return 'data' in value ? value.data : value
}

function importedRecordFile(bytes: string, name: string, type = '') {
  const binary = atob(bytes)
  const content = new Uint8Array(binary.length)
  for (let offset = 0; offset < binary.length; offset++) content[offset] = binary.charCodeAt(offset)
  return new File([content], name, { type })
}

export async function pickRecordFile(kind: 'image' | 'file') {
  const { value } = await device.pickRecordFile({ kind })
  if (value) return importedRecordFile(value.bytes, value.name, value.type)
}

export const screenshotShare = {
  count: async () => (await device.sharedScreenshots({ op: 'count' })).value.count ?? 0,
  discard: () => device.sharedScreenshots({ op: 'discard' }),
  listen: (callback: () => void) => device.addListener('sharedScreenshots', callback),
  read: async (index: number) => {
    const { type, bytes, name } = (await device.sharedScreenshots({ op: 'read' })).value
    if (bytes) return importedRecordFile(bytes, name || '分享截图-' + (index + 1), type)
  },
}

export const mobileProofVoice: ProofVoice = {
  available: async () => (await device.proofVoice({ op: 'available' })).available === true,
  synthesize: async (text) => (await device.proofVoice({ op: 'synthesize', text })).audio ?? '',
  stop: async () => { await device.proofVoice({ op: 'stop' }) },
}

export function collaboration(generation: () => string): CollaborationApi {
  async function call<T>(op: string, args: object, connection?: ReviewConnection) {
    return (await device.collaboration<T>({ op, args: { ...args, generation: generation() }, connection })).value
  }
  return {
    request: (connection, op, args) => call(op, args, connection),
    manuscript: (workId) => call('manuscript', { workId }),
    publish: (connection, workId) => call('publish', { workId }, connection),
    adopt: (connection, workId, suggestionId, deviceId) => call('adopt', { workId, suggestionId, deviceId }, connection),
    copy: (text) => call('copy', { text }),
  }
}

export function workReview(generation: () => string): WorkReviewApi {
  async function call<T>(op: string, args: Args) {
    return (await device.workReview<T>({ op, args })).value
  }
  return {
    automatic: (workId) => library('reviewAutomatic', workId ? { workId } : {}),
    capture: (workId, token) => library('reviewCapture', { workId, token }),
    advance: (batch) => library<{ ok: boolean }>('reviewAdvance', batch).then(({ ok }) => ok),
    pause: (workId, paused) => library('reviewPause', { workId, paused }),
    state: (workId) => library('reviewState', { workId, generation: generation() }),
    save: (workId, write) => library('reviewSave', { workId, generation: generation(), write }),
    prepare: (owner) => call('prepare', { ...owner, generation: generation() }),
    send: (token) => call('send', { token }),
    cancel: (token) => call('cancel', { token }),
  }
}

export function bookQa(generation: () => string): BookQaApi {
  async function call<T>(op: string, args: Args) {
    return (await device.bookQa<T>({ op, args })).value
  }
  return {
    prepare: (workId, question) => call('prepare', { workId, question, generation: generation() }),
    send: (token) => call('send', { token }),
    source: (token, id) => call('source', { token, id }),
    cancel: (token) => call('cancel', { token }),
  }
}

export function blindReading(generation: () => string): BlindReadingApi {
  async function invoke<T>(op: string, args: Args): Promise<T> {
    return (await device.blindReading<T>({ op, args: { ...args, generation: generation() } })).value
  }
  return {
    state: (workId) => invoke('state', { workId }),
    prepare: (workId, scope) => invoke('prepare', { workId, scope: readBlindScope(scope) }),
    send: (token) => invoke('send', { token }),
    cancel: (token) => invoke('cancel', { token }),
    save: (token, write) => invoke('save', { token, write: readBlindWrite(write) }),
    source: (workId, roundId, index) => invoke('source', { workId, roundId, index }),
  }
}

async function writingTool<T>(op: string, args: Args): Promise<T> {
  return (await device.writingTools<T>({ op, args })).value
}

export const writingTools: WritingToolsApi = {
  open: (scope) => writingTool('open', scope),
  prepare: (input) => writingTool('prepare', input),
  generate: (id, token) => writingTool<{ options: Awaited<ReturnType<WritingToolsApi['generate']>> }>('generate', { id, token })
    .then(({ options }) => options),
  cancel: (id) => writingTool('cancel', { id }),
  apply: (input) => writingTool('apply', input),
  styleState: (id) => writingTool('styleState', { id }),
  stylePrepare: (id, chapters, people) => writingTool('stylePrepare', { id, chapters, people }),
  styleGenerate: (id, token) => writingTool('styleGenerate', { id, token }),
  styleSave: (id, draft, token) => writingTool('styleSave', { id, draft, ...(token ? { token } : {}) }),
}

async function library<T>(op: string, args?: Args): Promise<T> {
  return (await device.library<T>({ op, args })).value
}

export function continuityApi(workId: string, generation: string): ContinuityApi {
  const owner = { workId, generation }
  return {
    state: (chapterId) => library('continuityState', { ...owner, chapterId }),
    save: ({ fact, selection }) => library('continuitySave', { ...owner, fact: readContinuityDraft(fact), selection }),
  }
}

export function secretsApi(workId: string, generation: string): SecretApi {
  const owner = { workId, generation }
  return {
    state: () => library('secretsState', owner),
    save: ({ record, selection, clearEvidence }) => library('secretsSave', {
      ...owner, record: readSecretDraft(record), selection, clearEvidence,
    }),
  }
}

export function testimonyApi(workId: string, generation: string): TestimonyApi {
  const owner = { workId, generation }
  return {
    state: () => library('testimonyState', owner),
    save: ({ record, selection }) => library('testimonySave', { ...owner, record: readTestimonyDraft(record), selection }),
  }
}

export function plotApi(workId: string, generation: string): PlotApi {
  const owner = { workId, generation }
  return {
    state: () => library('plotState', owner),
    save: ({ record, selection, payoffSelection }) => library('plotSave', { ...owner, record: readPlotDraft(record), selection, payoffSelection }),
    sources: (id) => library<{ sources: PlotSource[] }>('plotSources', { ...owner, id }).then(({ sources }) => sources),
  }
}

export function sandboxApi(workId: string, generation: string): SandboxApi {
  const owner = { workId, generation }
  const read = () => library<{ snapshot: WorkSnapshot; stamp: string }>('sandboxState', owner)
  return {
    state: async () => sandboxState((await read()).snapshot),
    write: async (command) => {
      const { snapshot, stamp } = await read()
      const state = sandboxState(snapshot)
      const draft = captureSandboxAncestor(state, command)
      let ancestor
      if (draft) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(draft)))
        ancestor = identifySandboxAncestor(draft, Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''))
      }
      const { records, entries, applied } = sandboxWrite(state, command, ancestor)
      if (records === state.records) return { applied }
      const { warning } = await library<{ warning?: string }>('sandboxCommit', { ...owner, stamp, records, entries })
      return { applied, warning }
    },
  }
}

export type Directory = TitledItem & {
  volumes: (TitledItem & { chapters: (TitledItem & { status: ChapterStatus; hasDraft?: boolean })[] })[]
  chapterMove?: { undo: ChapterTransfer }
}
export type Recent = TitledItem & { workId: string; workTitle: string }
export type Recoverable = { body: string; revision: number }
export type MobileOutline = Recoverable & { draft?: Recoverable }
export type Chapter = TitledItem & Recoverable & {
  volumeId: string; volumeTitle: string; workId: string; position: WritingPosition; draft?: Recoverable; generation: string
  outlines: Record<OutlineLevel, MobileOutline>
}
export type ImportedDraft = { directory: Directory; chapter: Chapter; dailyBackupWarning?: string }

export function deviceDraftNotebook(generation: string): DraftApi {
  return {
    records: async (workId) => (await library<{ records: DraftRecord[] }>('draftRecords', { workId, generation })).records,
    write: (workId, command) => library<LibraryWrite<number | null>>('draftWrite', { workId, generation, ...readDraftWrite(command) }),
  }
}

export function deviceDesk(workId: string, generation: string): DeskApi {
  const owner = { workId, generation }
  return {
    records: async () => (await library<{ records: DeskRecord[] }>('deskRecords', owner)).records,
    write: async (record, expected) => {
      const result = await library<{ dailyBackupWarning?: string }>('deskWrite', {
        ...owner, record: readDeskRecord(record), expected: expected && readDeskRecord(expected),
      })
      return { value: undefined, ...result }
    },
    chapters: async () => (await local.directory(workId))?.volumes.flatMap(({ title: volume, chapters }) =>
      chapters.map(({ id, title }) => ({ id, title, volume }))) ?? [],
    materials: async () => (await local.listWorldEntries(workId, generation)).entries.map(({ id, name }) => ({ id, title: name })),
    people: async () => (await local.listCharacters(workId, generation)).people.map(({ name }) => name),
    source: async (kind, chapterId) => {
      if (kind === 'material') return (await local.readWorldEntry(workId, chapterId, generation)).description
      const current = await local.chapter(chapterId, false)
      if (current?.workId !== workId || current.generation !== generation) throw new Error('参考来源不在当前作品中。')
      return kind === 'outline' ? current.outlines.chapter.body : current.body
    },
    search: (query) => local.bookSearchChapters(workId, query, generation),
    batch: (changes, undo) => library<LibraryWrite<DeskReceipt[]>>('deskBatch', { ...owner, changes: readDeskChanges(changes), undo }),
  }
}
type Rollback = { kind: 'saved'; chapter: Chapter; dailyBackupWarning?: string } | { kind: 'conflict' }
export type SourceRequest = { source: ChapterSource; reselect: boolean } &
  ({ kind: 'character' } | { kind: 'world'; entryId: string } | { kind: 'knowledge' | 'testimony'; reselect: false } |
    { kind: 'plot'; plotId: string; reselect: false })
export type DirectoryChange =
  | { action: 'create'; workId: string; title: string }
  | { action: 'renameWork'; workId: string; title: string }
  | { action: 'volume' | 'renameVolume'; workId: string; volumeId: string; title: string }
  | { action: 'chapter' | 'renameChapter'; workId: string; volumeId: string; chapterId: string; title: string }
  | { action: 'moveVolume'; workId: string; volumeId: string; delta: number }
  | { action: 'moveChapter'; workId: string; volumeId: string; chapterId: string; delta: number }
  | ({ action: 'transferChapter' } & ChapterTransfer)
  | { action: 'chapterStatus'; workId: string; volumeId: string; chapterId: string; status: ChapterStatus }

export type SyncState = { snapshot?: WorkSnapshot; binding?: Binding; hasDrafts: boolean; generation: string }
export type SyncKey = { destination: string; id: string }
export type SyncWriteKey = SyncKey & { generation: string }
type Change = SyncWriteKey & { expected?: Binding; next?: Binding; local?: WorkSnapshot; remote?: WorkSnapshot; source?: WorkSnapshot;
  ideaIds?: string[]; writingRecords?: WritingRecord[] }
export type BackupStatus = { daily: string[]; protection: string[]; warning?: string }
export type BackupPreview = { token: string; name: string; works: number; chapters: number; drafts: number; savedAt: number }

async function file<T>(op: string, options?: { id?: string; name?: string; token?: string }): Promise<T> {
  return (await device.libraryFile<T>({ op, ...options })).value
}

export const local = {
  ledger: async (generation: string, scope?: LedgerScope, destination?: string) => {
    const { works, rows } = await library<{ works: TitledItem[]; rows: IncomeRow[] }>('ledgerState', { generation, scope, destination })
    return { works, rows: readIncomeList(rows, scope) }
  },
  ledgerSave: async (generation: string, expected: IncomeRow[], rows: IncomeRow[], scope?: LedgerScope, destination?: string) => {
    const { rows: current } = await library<{ rows: IncomeRow[] }>('ledgerState', { generation, scope, destination })
    if (!sameRecord(readIncomeList(current, scope), readIncomeList(expected, scope))) throw new Error(staleRecords)
    const keyed = (records: IncomeRow[]) => records.map((row) => ({ key: incomeKey(row), row }))
    return library<{ changed: boolean; warning?: string }>('ledgerSave', {
      generation, scope, destination, expected: keyed(current), rows: keyed(readIncomeList(rows, scope)),
    })
  },
  ledgerConsent: async (generation: string, scope: LedgerScope, destination: string, enabled?: boolean) =>
    (await library<{ enabled: boolean }>('ledgerConsent', { generation, scope, destination, enabled })).enabled,
  shelf: () => library<{ works: TitledItem[]; recent?: Recent; generation: string }>('shelf'),
  directory: (id: string) => library<Directory | null>('directory', { id }),
  structure: (change: DirectoryChange) => library<Directory>('structure', { ...change }),
  chapter: (id: string, remember = true) => library<Chapter | null>('chapter', { id, remember }),
  bookSearchChapters: async (workId: string, query: string, generation: string) =>
    (await library<{ chapters: SavedSearchChapter[] }>('bookSearchChapters', { workId, query, generation })).chapters,
  bookSearchChapter: (workId: string, chapterId: string, generation: string) =>
    library<SavedSearchChapter | null>('bookSearchChapter', { workId, chapterId, generation }),
  save: (write: ChapterWrite, generation: string) => library<WriteResult>('save', { ...write, generation }),
  readWorkOverview: (workId: string, generation: string) => library<WorkOverview>('readWorkOverview', { workId, generation }),
  saveWritingGoals: (workId: string, goals: WritingGoals, generation: string) =>
    library<LibraryWrite<WritingGoals>>('saveWritingGoals', { workId, goals, generation }),
  readOutline: (owner: OutlineOwner, generation: string) => library<MobileOutline>('readOutline', { ...owner, generation }),
  saveOutline: (write: OutlineWrite, generation: string, draftRevision?: number) =>
    library<WriteResult>('saveOutline', { ...write, generation, draftRevision }),
  stashOutline: (write: OutlineWrite, generation: string) => library('stashOutline', { ...write, generation }),
  listCharacters: (workId: string, generation: string) => library<{ people: CharacterProfile[] }>('listCharacters', { workId, generation }),
  readCharacter: (workId: string, id: string, generation: string) =>
    library<CharacterCard>('readCharacter', { workId, id, generation }),
  saveCharacter: (write: CharacterWrite, generation: string) =>
    library<{ id: string; warning?: string }>('saveCharacter', { ...write, generation }),
  changeOccurrence: (change: OccurrenceChange, generation: string) =>
    library<{ warning?: string }>('changeOccurrence', { ...change, generation }),
  listWorldEntries: (workId: string, generation: string) => library<{ entries: WorldEntry[] }>('listWorldEntries', { workId, generation }),
  seriesState: (workId: string, generation: string) => library<SeriesState>('seriesState', { workId, generation }),
  seriesCommit: (workId: string, generation: string, commit: SeriesCommit) =>
    library<{ warning?: string }>('seriesCommit', { workId, generation, ...commit }),
  seriesRecover: (workId: string, generation: string, version: SharedVersion) =>
    library<{ warning?: string }>('seriesRecover', { workId, generation, version }),
  readWorldEntry: (workId: string, id: string, generation: string) => library<WorldCard>('readWorldEntry', { workId, id, generation }),
  listWorldReferences: (workId: string, endpoint: WorldEndpoint, generation: string) =>
    library<{ references: WorldReferenceView[] }>('listWorldReferences', { workId, endpoint, generation }),
  saveWorldEntry: (write: WorldEntryWrite, generation: string) => library<{ warning?: string }>('saveWorldEntry', { ...write, generation }),
  changeWorldReference: (change: WorldReferenceChange, generation: string) =>
    library<{ warning?: string }>('changeWorldReference', { ...change, generation }),
  changeWorldSource: (change: WorldSourceChange, generation: string) =>
    library<{ warning?: string }>('changeWorldSource', { ...change, generation }),
  listIdeas: (workId: string | null, generation: string) => library<{ ideas: Idea[] }>('listIdeas', { workId, generation }),
  saveIdea: (idea: Idea, generation: string) => library<{ warning?: string }>('saveIdea', { ...idea, generation }),
  ideaTargets: (workId: string, generation: string) => library<IdeaTargets>('ideaTargets', { workId, generation }),
  readPlan: (workId: string, generation: string) => library<WorkPlan>('readPlan', { workId, generation }),
  savePlan: (workId: string, plan: WorkPlan, generation: string) => library<{ warning?: string }>('savePlan', { workId, plan, generation }),
  listScenes: (owner: ChapterOwner, generation: string) => library<{ cards: SceneCard[] }>('listScenes', { ...owner, generation }),
  saveScene: (scene: SceneWrite, generation: string) => library<{ cards: SceneCard[]; warning?: string }>('saveScene', { ...scene, generation }),
  moveScene: (owner: ChapterOwner, id: string, delta: number, generation: string) =>
    library<{ cards: SceneCard[]; warning?: string }>('moveScene', { ...owner, id, delta, generation }),
  position: (write: PositionWrite, generation: string) => library('position', { ...write, generation }),
  stash: (write: ChapterWrite, generation: string) => library('stash', { ...write, generation }),
  discardDraft: (write: ChapterWrite, generation: string) => library('discardDraft', { ...write, generation }),
  exportDraft: async (name: string, body: string) => (await device.exportDraft({ name, body })).value,
  workSyncState: (key: SyncKey) => library<WorkSyncState>('workSyncState', key),
  setAutomatic: (key: SyncWriteKey, enabled: boolean) => library<WorkSyncState>('workSyncAutomatic', { ...key, enabled }),
  markSyncConflict: (key: SyncWriteKey, conflict: boolean) => library('workSyncConflict', { ...key, conflict }),
  syncRead: (key: SyncKey) => library<SyncState>('syncRead', key),
  syncClean: (key: SyncKey) => library<{ clean: boolean }>('syncClean', key),
  syncPlanningCheck: (key: SyncWriteKey, ideaIds: string[]) => library<{ ok: boolean }>('syncPlanningCheck', { ...key, ideaIds }),
  syncWritingCheck: (key: SyncWriteKey, writingRecords: WritingRecord[]) =>
    library<{ ok: boolean }>('syncWritingCheck', { ...key, writingRecords }),
  syncWrite: (op: 'syncStage' | 'syncReject' | 'syncConfirm' | 'syncApply', change: Change) =>
    library<{ ok: boolean }>(op, change),
  preserve: (copy: SyncWriteKey & { key: string; title: string; savedAt: number; local: string; remote: string; base?: string }) =>
    library<{ ok: boolean }>('syncPreserve', copy),
  divergences: (workId: string) => library<{ entries: KeptCopy[] }>('divergences', { workId }),
  divergence: (id: string) => library<KeptVersions>('divergence', { id }),
}

export function deviceRevisionImpact(generation: () => string): RevisionImpactApi {
  return { save: (workId, record) => library('saveRevisionExplanation', { workId, generation: generation(), record: readExplanation(record) }) }
}

export function deviceStoryRoute(generation: () => string): StoryRouteApi {
  return { async save(workId, route, expected) {
    const currentGeneration = generation()
    const work = await deviceChapterFlow(currentGeneration).state(workId)
    const next = confirmedStoryRoute(route, work)
    const prior = work.storyRoute ? readStoryRoute(work.storyRoute) : null
    if (JSON.stringify(prior) === JSON.stringify(next)) return {}
    if (JSON.stringify(prior) !== JSON.stringify(expected)) throw new Error(invalidStoryRoute)
    return library('saveStoryRoute', { workId, generation: currentGeneration, route: next, expected: prior })
  } }
}

export function deviceFeedback(generation: () => string): FeedbackApi {
  const state = async (workId: string, owner: string) => {
    const current = await library<Awaited<ReturnType<FeedbackApi['state']>>>('feedbackState', { workId, generation: owner })
    return { ...current, feedback: readFeedbackList(current.feedback) }
  }
  return {
    state: (workId) => state(workId, generation()),
    save: async (workId, expected, records) => {
      const owner = generation()
      const current = await state(workId, owner)
      if (!sameRecord(current.feedback, readFeedbackList(expected))) throw new Error(staleRecords)
      const incoming = readFeedbackList(records)
      checkFeedbackLinks(current, incoming, current.feedback)
      return library('feedbackSave', { workId, generation: owner, publication: current.publication ?? [],
        expected: current.feedback, rows: readFeedbackList(mergeFeedback(current.feedback, incoming)) })
    },
  }
}

export function devicePublication(generation: () => string): PublicationApi {
  return {
    state: (workId) => library('publicationState', { workId, generation: generation() }),
    write: (workId, record, expected) => library('publicationWrite', { workId, generation: generation(),
      record: readPublicationRecord(record), expected: expected && readPublicationRecord(expected) }),
  }
}

export function deviceChapterFlow(generation: string): FlowApi {
  const read = (workId: string) => library<{ snapshot: WorkSnapshot; stamp: string; revisions: Record<string, number> }>(
    'chapterFlowState', { workId, generation })
  return {
    state: async (workId) => (await read(workId)).snapshot,
    async cut(workId, command) {
      const { snapshot, stamp, revisions } = await read(workId)
      const receipt = snapshot.chapterFlow?.find(({ id }) => id === command.id)
      if (receipt && receipt.kind === command.kind) return { chapterId: receipt.left }
      const chapters = activeChapters(snapshot)
      const current = chapters.find(({ id }) => id === command.chapterId)
      if (!current || revisions[current.id] !== command.revision) throw new Error(staleChapterFlow)
      const bodies = command.kind === 'split' ? [current.body, ...splitAt(current.body, command.offset) ?? []] :
        [current.body, command.neighborBody, joinChapters(current.body, command.neighborBody).body,
          joinChapters(command.neighborBody, current.body).body]
      const digests = new Map(await Promise.all(bodies.map(async (body) => [body, await bodyDigest(body)] as const)))
      const { next, result } = cutOperation(snapshot, command, Date.now(), () => crypto.randomUUID(), (body) => digests.get(body)!,
        (chapterId) => revisions[chapterId])
      const target = readSnapshot(JSON.stringify(next), workId)
      const { warning } = await library<{ warning?: string }>('chapterFlowApply', { workId, generation, stamp, target,
        chapterId: current.id, revision: command.revision })
      return { chapterId: result.left, warning }
    },
    async recover(workId, command) {
      const { snapshot, revisions } = await read(workId)
      const current = activeChapters(snapshot).find(({ id }) => id === command.chapterId)
      const save = snapshot.chapterFlow?.find(({ id }) => id === command.saveId)
      if (!current || revisions[current.id] !== command.revision || save?.kind !== 'save' ||
          resolveAbsorbed(save.chapterId, absorbedChapters(snapshot.chapterFlow)) !== current.id) throw new Error(staleReplay)
      const restored = restoreReplaySentence(current.body, save, command.sentence)
      if (!restored) throw new Error(staleReplay)
      const result = await local.save({ chapterId: current.id, revision: command.revision, body: restored.body }, generation)
      if (result.kind !== 'saved') throw new Error(staleReplay)
      return { start: restored.start, end: restored.end, warning: result.dailyBackupWarning }
    },
  }
}

export function handoffApi(generation: () => string): HandoffApi {
  return {
    notes: async (workId) => (await library<{ notes: HandoffNote[] }>('handoffNotes', { workId, generation: generation() })).notes,
    write: async (workId, write) => { await library('handoffWrite', { workId, write, generation: generation() }) },
  }
}

export const libraryFiles = {
  async saveReadableBook(id: string) {
    const book = await library<ReadableBook>('readableBook', { id })
    const archive = readableBookZip(book)
    // 分块长度为三的倍数，各段 Base64 可直接相连。
    const encoded: string[] = []
    const chunk = 3 * 8192
    for (let start = 0; start < archive.length; start += chunk) {
      encoded.push(btoa(String.fromCharCode(...archive.subarray(start, start + chunk))))
    }
    return (await device.libraryFile<boolean>({ op: 'saveBookZip', name: book.title, bytes: encoded.join('') })).value
  },
  saveText: (id: string) => file<boolean>('saveText', { id }),
  shareText: (id: string) => file<null>('shareText', { id }),
  status: () => library<BackupStatus>('dailyStatus'),
  saveBackup: () => file<boolean>('saveBackup'),
  chooseBackup: () => file<BackupPreview | null>('chooseBackup'),
  previewSaved: (name: string) => file<BackupPreview>('previewSaved', { name }),
  cancelRestore: () => file<null>('cancelRestore'),
  restore: (token: string) => file<{ protection: string }>('restore', { token }),
}

export const draftImports = {
  async selectImport(): Promise<LibraryFileResult<ImportPreview>> {
    try {
      const selected = await file<{ name: string; bytes: string; generation: string } | null>('chooseImport')
      if (!selected) return { kind: 'canceled' }
      const decoded = atob(selected.bytes)
      const bytes = new Uint8Array(decoded.length)
      for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index)
      const draft = readDraftBytes(selected.name, bytes)
      const { id } = await library<{ id: string }>('stageImport', { generation: selected.generation, chapters: draft.chapters })
      return { kind: 'ok', value: { ...draft, id } }
    } catch (failure) {
      return { kind: 'error', message: message(failure, '未能打开旧稿，请重试。') }
    }
  },
  async cancelImport(id: string) {
    await library('cancelImport', { id })
  },
  async confirmImport(id: string, title: string): Promise<LibraryFileResult<ImportedDraft>> {
    try {
      return { kind: 'ok', value: await library<ImportedDraft>('confirmImport', { id, title }) }
    } catch (failure) {
      return { kind: 'error', message: message(failure, '导入未完成，请重试。') }
    }
  },
}

export function chapterHistoryApi(generation: string) {
  type History = Omit<ChapterHistory, 'current'> & {
    current: Pick<ChapterHistory['current'], 'body' | 'chapterId' | 'chapterTitle' | 'revision'>
  }
  return {
    chapterHistory: (chapterId: string) => library<History>('chapterHistory', { chapterId, generation }),
    readChapterVersion: async (chapterId: string, versionId: string) =>
      (await library<{ body: string }>('readChapterVersion', { chapterId, versionId, generation })).body,
    retainVersion: (write: ChapterRevision) => library<RetainVersionResult>('retainVersion', { ...write, generation }),
    rollbackChapter: (write: ChapterRevision & { versionId: string }) =>
      library<Rollback>('rollbackChapter', { ...write, generation }),
  }
}

export const secure = {
  read: async () => (await device.connection<DavSettings>({ op: 'read' })).value,
  prepare: async (args: DavSettingsWrite) => (await device.connection<DavSettings>({ op: 'prepare', args })).value,
  commit: async () => (await device.connection<DavSettings>({ op: 'commit' })).value,
  cancel: () => device.connection({ op: 'cancel' }),
}

async function analysisCall<T>(op: string, args?: Args) {
  return (await device.analysis<T>({ op, args })).value
}

type MobileAnalysisOwner = AnalysisOwner & { generation: string }

export const analysis = {
  settings: () => analysisCall<ModelSettings>('modelSettings'),
  saveModel: (input: ModelSettingsWrite) => analysisCall<ModelSettings>('saveModel', input),
  prepare: (owner: MobileAnalysisOwner) => analysisCall<AnalysisPreview | null>('prepare', { ...owner }),
  start: (id: string) => analysisCall<null>('start', { id }),
  cancel: (id: string) => analysisCall<null>('cancel', { id }),
  list: (owner: Omit<MobileAnalysisOwner, 'revision'>) => analysisCall<{ batches: AnalysisBatch[] }>('list', owner),
  review: (candidate: AnalysisCandidateRef & { generation: string }) => analysisCall<AnalysisReview>('review', { ...candidate }),
  decide: (decision: AnalysisDecision & { generation: string }) =>
    analysisCall<{ disposition: AnalysisDisposition; warning?: string }>('decide', { ...decision }),
  listen: (callback: () => void) => device.addListener('analysisChanged', callback),
}

export function workflowDefinitions(generation: () => string): import('../shared/ai-workflows').WorkflowDefinitionsApi {
  return {
    list: async (workId) => (await library<{ records: import('../shared/ai-workflows').WorkflowDefinition[] }>(
      'workflowsList', { workId, generation: generation() })).records,
    save: (workId, command) => library('workflowsSave', { workId, generation: generation(), command }),
  }
}

export const models: import('../shared/model-catalog').ModelsApi = {
  state: () => analysisCall('modelCatalog'),
  change: (command) => analysisCall('modelChange', command),
}

export const knowledge: KnowledgeApi = {
  state: (owner) => analysisCall('knowledgeState', owner),
  prepare: (plan) => analysisCall('knowledgePrepare', { ...plan }),
  start: (id) => analysisCall('knowledgeStart', { id }),
  cancel: (id) => analysisCall('knowledgeCancel', { id }),
  pause: (owner) => analysisCall('knowledgePause', owner),
  review: (ref) => analysisCall('knowledgeReview', { ...ref }),
  decide: (decision) => analysisCall('knowledgeDecide', { ...decision }),
  setAutomation: (owner, consent) => analysisCall('knowledgeSetAutomation', { ...owner, consent }),
  retryAutomation: (owner, pendingChapterId) => analysisCall('knowledgeRetryAutomation', { ...owner, pendingChapterId }),
  confirmGroup: (decisions) => analysisCall('knowledgeConfirmGroup', { ...decisions[0], decisions }),
}

export function nativeDav(candidate: boolean): DavSend {
  return async (method, url, headers, body, timeout) => {
    try {
      const reply = (await device.request({ candidate, method, url: url.href, headers, body, timeout })).value
      const decoded = atob(reply.body)
      const bytes = new Uint8Array(decoded.length)
      for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index)
      return { status: reply.status, etag: reply.etag, body: bytes }
    } catch (error) {
      throw new SyncError(message(error, '暂时无法连接 WebDAV。请检查网络或稍后重试。'))
    }
  }
}

export function message(error: unknown, fallback: string) {
  return error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message
    ? error.message : fallback
}
