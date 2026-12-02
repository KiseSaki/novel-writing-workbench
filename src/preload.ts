import { contextBridge, ipcRenderer } from 'electron'
import { communityChannel } from './shared/community'
import { analysisChannels } from './shared/chapter-analysis'
import { writingChannel } from './shared/writing-tools'
import { bookQaChannel } from './shared/book-qa'
import { blindReadingChannel } from './shared/blind-reading'
import { reviewChannel } from './shared/work-review'
import type { AnalysisReply } from './shared/chapter-analysis'
import { libraryChannels } from './shared/library'
import type { ChapterOwner, WorkbenchApi } from './shared/library'
import { davChannels } from './shared/webdav'
import { continuityChannel } from './shared/continuity'
import { secretsChannel } from './shared/secret-knowledge'
import { testimonyChannel } from './shared/testimony'
import { plotChannel } from './shared/plot'
import { sandboxChannel } from './shared/story-sandbox'
import { knowledgeChannel } from './shared/chapter-knowledge'
import { modelsChannel } from './shared/model-catalog'
import { workflowsChannel } from './shared/ai-workflows'
import { seriesChannel, seriesRecoverChannel } from './shared/series'
import { collaborationChannel } from './shared/collaboration'
import { draftChannel } from './shared/draft-notebook'
import { proofVoiceChannel } from './shared/proof-voice'
import { chapterFlowChannel } from './shared/chapter-flow'
import { publicationChannel } from './shared/publication'
import { recordsChannel } from './shared/reader-feedback'
import { revisionImpactChannel } from './shared/revision-impact'
import { storyRouteChannel } from './shared/story-route'

const knowledgeCall = <T>(op: string, args: object) => invokeReply<T>(knowledgeChannel, { op, args })

async function invokeReply<T>(channel: string, value?: unknown): Promise<T> {
  const reply: AnalysisReply<T> = await ipcRenderer.invoke(channel, value)
  if (!reply.ok) throw new Error(reply.message)
  return reply.value
}

const api: WorkbenchApi = {
  community: (command) => invokeReply(communityChannel, command),
  revisionImpact: { save: (workId, record) => invokeReply(revisionImpactChannel, { workId, record }) },
  storyRoute: { save: (workId, route, expected) => invokeReply(storyRouteChannel, { workId, route, expected }) },
  proofVoice: {
    available: () => ipcRenderer.invoke(proofVoiceChannel, 'available'),
    synthesize: (text) => ipcRenderer.invoke(proofVoiceChannel, 'synthesize', text),
    stop: () => ipcRenderer.invoke(proofVoiceChannel, 'stop'),
  },
  chapterFlow: {
    state: (workId) => invokeReply(chapterFlowChannel, { workId, op: 'state' }),
    cut: (workId, command) => invokeReply(chapterFlowChannel, { workId, op: 'cut', command }),
    recover: (workId, command) => invokeReply(chapterFlowChannel, { workId, op: 'recover', command }),
  },
  feedback: {
    state: (workId) => invokeReply(recordsChannel, { op: 'feedbackState', workId }),
    save: (workId, expected, rows) => invokeReply(recordsChannel, { op: 'feedbackSave', workId, expected, rows }),
  },
  ledger: {
    state: () => invokeReply(recordsChannel, { op: 'ledgerState' }),
    save: (expected, rows) => invokeReply(recordsChannel, { op: 'ledgerSave', expected, rows }),
    consent: (scope, enabled) => invokeReply(recordsChannel, { op: 'ledgerConsent', scope, enabled }),
    synchronize: (scope) => invokeReply(recordsChannel, { op: 'ledgerSync', scope }),
  },
  publication: {
    state: (workId) => invokeReply(publicationChannel, { workId, op: 'state' }),
    write: (workId, record, expected) => invokeReply(publicationChannel, { workId, op: 'write', record, expected }),
  },
  draftNotebook: {
    records: (workId) => invokeReply(draftChannel, { workId, op: 'records' }),
    write: (workId, command) => invokeReply(draftChannel, { workId, op: 'write', command }),
  },
  collaboration: {
    request: (connection, op, args) => invokeReply(collaborationChannel, { connection, op, args }),
    manuscript: (workId) => invokeReply(collaborationChannel, { op: 'manuscript', args: { workId } }),
    publish: (connection, workId) => invokeReply(collaborationChannel, { connection, op: 'publish', args: { workId } }),
    adopt: (connection, workId, suggestionId, deviceId) =>
      invokeReply(collaborationChannel, { connection, op: 'adopt', args: { workId, suggestionId, deviceId } }),
    copy: (text) => invokeReply(collaborationChannel, { op: 'copy', args: { text } }),
  },
  series: {
    state: (workId) => ipcRenderer.invoke(seriesChannel, { workId }),
    save: (workId, change) => ipcRenderer.invoke(seriesChannel, { workId, change }),
    recover: (workId, versionId) => invokeReply(seriesRecoverChannel, { workId, versionId }),
  },
  webdav: {
    state: (id) => invokeReply(davChannels.state, id),
    setAutomatic: (id, enabled) => invokeReply(davChannels.automatic, { id, enabled }),
    notes: (id) => invokeReply(davChannels.notes, id),
    write: (id, write) => invokeReply(davChannels.writeNote, { id, write }),
    settings: () => invokeReply(davChannels.settings),
    configure: (input) => invokeReply(davChannels.configure, input),
    check: () => invokeReply(davChannels.check),
    catalog: () => invokeReply(davChannels.catalog),
    preview: (selection) => invokeReply(davChannels.preview, selection),
    copies: (id) => invokeReply(davChannels.copies, id),
    copy: (id) => invokeReply(davChannels.copy, id),
    transfer: (token, choices) => invokeReply(davChannels.transfer, { token, choices }),
    apply: (token) => invokeReply(davChannels.apply, token),
  },
  workflows: {
    list: (workId) => invokeReply(workflowsChannel, { op: 'list', workId }),
    save: (workId, command) => invokeReply(workflowsChannel, { op: 'save', workId, command }),
  },
  models: { state: () => invokeReply(modelsChannel), change: (command) => invokeReply(modelsChannel, command) },
  modelSettings: () => invokeReply(analysisChannels.modelSettings),
  workReview: {
    automatic: (workId) => invokeReply(reviewChannel, { operation: 'automatic', workId }),
    capture: (workId, token) => invokeReply(reviewChannel, { operation: 'capture', workId, token }),
    advance: (batch) => invokeReply(reviewChannel, { operation: 'advance', batch }),
    pause: (workId, paused) => invokeReply(reviewChannel, { operation: 'pause', workId, paused }),
    state: (workId) => invokeReply(reviewChannel, { operation: 'state', workId }),
    save: (workId, write) => invokeReply(reviewChannel, { operation: 'save', workId, write }),
    prepare: (owner) => invokeReply(reviewChannel, { operation: 'prepare', ...owner }),
    send: (token) => invokeReply(reviewChannel, { operation: 'send', token }),
    cancel: (token) => invokeReply(reviewChannel, { operation: 'cancel', token }),
  },
  bookQa: {
    prepare: (workId, question) => invokeReply(bookQaChannel, { operation: 'prepare', workId, question }),
    send: (token) => invokeReply(bookQaChannel, { operation: 'send', token }),
    source: (token, id) => invokeReply(bookQaChannel, { operation: 'source', token, id }),
    cancel: (token) => invokeReply(bookQaChannel, { operation: 'cancel', token }),
  },
  blindReading: {
    state: (workId) => invokeReply(blindReadingChannel, { operation: 'state', workId }),
    prepare: (workId, scope) => invokeReply(blindReadingChannel, { operation: 'prepare', workId, scope }),
    send: (token) => invokeReply(blindReadingChannel, { operation: 'send', token }),
    cancel: (token) => invokeReply(blindReadingChannel, { operation: 'cancel', token }),
    save: (token, write) => invokeReply(blindReadingChannel, { operation: 'save', token, write }),
    source: (workId, roundId, index) => invokeReply(blindReadingChannel, { operation: 'source', workId, roundId, index }),
  },
  writingTools: {
    open: (args) => invokeReply(writingChannel, { operation: 'open', args }),
    prepare: (args) => invokeReply(writingChannel, { operation: 'prepare', args }),
    generate: (id, token) => invokeReply(writingChannel, { operation: 'generate', args: { id, token } }),
    cancel: (id) => invokeReply(writingChannel, { operation: 'cancel', args: { id } }),
    apply: (args) => invokeReply(writingChannel, { operation: 'apply', args }),
    styleState: (id) => invokeReply(writingChannel, { operation: 'styleState', args: { id } }),
    stylePrepare: (id, chapters, people) => invokeReply(writingChannel, { operation: 'stylePrepare', args: { id, chapters, people } }),
    styleGenerate: (id, token) => invokeReply(writingChannel, { operation: 'styleGenerate', args: { id, token } }),
    styleSave: (id, draft, token) => invokeReply(writingChannel, { operation: 'styleSave', args: { id, draft, token } }),
  },
  saveModelSettings: (input) => invokeReply(analysisChannels.saveModel, input),
  prepareAnalysis: (owner) => invokeReply(analysisChannels.prepare, owner),
  continuity: {
    state: (workId, chapterId) => ipcRenderer.invoke(continuityChannel, { workId, chapterId, op: 'state' }),
    save: (workId, write) => ipcRenderer.invoke(continuityChannel, { workId, op: 'save', ...write }),
  },
  secrets: {
    state: (workId) => ipcRenderer.invoke(secretsChannel, { workId, op: 'state' }),
    save: (workId, write) => ipcRenderer.invoke(secretsChannel, { workId, ...write, op: 'save' }),
  },
  testimony: {
    state: (workId) => ipcRenderer.invoke(testimonyChannel, { workId, op: 'state' }),
    save: (workId, write) => ipcRenderer.invoke(testimonyChannel, { workId, ...write, op: 'save' }),
  },
  sandbox: {
    state: (workId) => ipcRenderer.invoke(sandboxChannel, { workId, op: 'state' }),
    write: (workId, command) => ipcRenderer.invoke(sandboxChannel, { workId, command }),
  },
  plot: {
    state: (workId) => ipcRenderer.invoke(plotChannel, { workId, op: 'state' }),
    save: (workId, write) => ipcRenderer.invoke(plotChannel, { workId, op: 'save', ...write }),
    sources: (workId, id) => ipcRenderer.invoke(plotChannel, { workId, op: 'sources', id }),
  },
  knowledge: {
    state: (owner) => knowledgeCall('state', owner),
    prepare: (plan) => knowledgeCall('prepare', plan),
    start: (id) => knowledgeCall('start', { id }),
    cancel: (id) => knowledgeCall('cancel', { id }),
    pause: (owner) => knowledgeCall('pause', owner),
    review: (ref) => knowledgeCall('review', ref),
    decide: (decision) => knowledgeCall('decide', decision),
    setAutomation: (owner, consent) => knowledgeCall('setAutomation', { ...owner, consent }),
    retryAutomation: (owner, pendingChapterId) => knowledgeCall('retryAutomation', { ...owner, pendingChapterId }),
    confirmGroup: (decisions) => knowledgeCall('confirmGroup', { decisions }),
  },
  cancelAnalysis: (id) => invokeReply(analysisChannels.cancel, id),
  startAnalysis: (id) => invokeReply(analysisChannels.start, id),
  listAnalysis: (owner) => invokeReply(analysisChannels.list, owner),
  reviewAnalysis: (candidate) => invokeReply(analysisChannels.review, candidate),
  decideAnalysis: (decision) => invokeReply(analysisChannels.decide, decision),
  onAnalysisChanged: (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, owner: ChapterOwner) => handler(owner)
    ipcRenderer.on(analysisChannels.changed, listener)
    return () => ipcRenderer.removeListener(analysisChannels.changed, listener)
  },
  openRecent: () => ipcRenderer.invoke(libraryChannels.openRecent),
  createWork: (titles) => ipcRenderer.invoke(libraryChannels.createWork, titles),
  openWork: (workId) => ipcRenderer.invoke(libraryChannels.openWork, workId),
  openChapter: (workId, chapterId) => ipcRenderer.invoke(libraryChannels.openChapter, workId, chapterId),
  changeDirectory: (change) => ipcRenderer.invoke(libraryChannels.changeDirectory, change),
  readChapter: (chapterId) => ipcRenderer.invoke(libraryChannels.readChapter, chapterId),
  bookSearchChapters: (workId, query) => ipcRenderer.invoke(libraryChannels.bookSearchChapters, workId, query),
  bookSearchChapter: (workId, chapterId) => ipcRenderer.invoke(libraryChannels.bookSearchChapter, workId, chapterId),
  saveChapter: (write) => ipcRenderer.invoke(libraryChannels.saveChapter, write),
  deskRecords: (workId) => ipcRenderer.invoke(libraryChannels.deskRecords, workId),
  writeDeskRecord: (workId, record, expected) => ipcRenderer.invoke(libraryChannels.writeDeskRecord, { workId, record, expected }),
  deskSearch: (workId, query) => ipcRenderer.invoke(libraryChannels.deskSearch, workId, query),
  writeDeskBatch: (workId, changes, undo) => ipcRenderer.invoke(libraryChannels.writeDeskBatch, { workId, changes, undo }),
  savePosition: (write) => ipcRenderer.invoke(libraryChannels.savePosition, write),
  readWorkOverview: (workId) => ipcRenderer.invoke(libraryChannels.readWorkOverview, workId),
  saveWritingGoals: (workId, goals) => ipcRenderer.invoke(libraryChannels.saveWritingGoals, workId, goals),
  readOutline: (owner) => ipcRenderer.invoke(libraryChannels.readOutline, owner),
  saveOutline: (write) => ipcRenderer.invoke(libraryChannels.saveOutline, write),
  saveWritingLayout: (workId, layout) => ipcRenderer.invoke(libraryChannels.saveWritingLayout, workId, layout),
  listCharacters: (workId) => ipcRenderer.invoke(libraryChannels.listCharacters, workId),
  readCharacter: (workId, id) => ipcRenderer.invoke(libraryChannels.readCharacter, workId, id),
  saveCharacter: (write) => ipcRenderer.invoke(libraryChannels.saveCharacter, write),
  changeOccurrence: (change) => ipcRenderer.invoke(libraryChannels.changeOccurrence, change),
  listWorldEntries: (workId) => ipcRenderer.invoke(libraryChannels.listWorldEntries, workId),
  readWorldEntry: (workId, id) => ipcRenderer.invoke(libraryChannels.readWorldEntry, workId, id),
  saveWorldEntry: (write) => ipcRenderer.invoke(libraryChannels.saveWorldEntry, write),
  listWorldReferences: (workId, endpoint) => ipcRenderer.invoke(libraryChannels.listWorldReferences, workId, endpoint),
  changeWorldReference: (change) => ipcRenderer.invoke(libraryChannels.changeWorldReference, change),
  changeWorldSource: (change) => ipcRenderer.invoke(libraryChannels.changeWorldSource, change),
  listWorks: () => ipcRenderer.invoke(libraryChannels.listWorks),
  listIdeas: (workId) => ipcRenderer.invoke(libraryChannels.listIdeas, workId),
  listIdeaTargets: (workId) => ipcRenderer.invoke(libraryChannels.listIdeaTargets, workId),
  saveIdea: (idea) => ipcRenderer.invoke(libraryChannels.saveIdea, idea),
  readWorkPlan: (workId) => ipcRenderer.invoke(libraryChannels.readWorkPlan, workId),
  saveWorkPlan: (workId, plan) => ipcRenderer.invoke(libraryChannels.saveWorkPlan, workId, plan),
  listScenes: (owner) => ipcRenderer.invoke(libraryChannels.listScenes, owner),
  saveScene: (write) => ipcRenderer.invoke(libraryChannels.saveScene, write),
  exportDraft: (chapterId, body) => ipcRenderer.invoke(libraryChannels.exportDraft, chapterId, body),
  exportWork: (workId, format) => ipcRenderer.invoke(libraryChannels.exportWork, workId, format),
  selectImport: () => ipcRenderer.invoke(libraryChannels.selectImport),
  cancelImport: (id) => ipcRenderer.invoke(libraryChannels.cancelImport, id),
  confirmImport: (id, bookTitle) => ipcRenderer.invoke(libraryChannels.confirmImport, id, bookTitle),
  chapterHistory: (chapterId) => ipcRenderer.invoke(libraryChannels.chapterHistory, chapterId),
  readChapterVersion: (chapterId, versionId) => ipcRenderer.invoke(libraryChannels.readChapterVersion, chapterId, versionId),
  shareChapterVersion: (chapterId, versionId) => ipcRenderer.invoke(libraryChannels.shareChapterVersion, chapterId, versionId),
  retainVersion: (write) => ipcRenderer.invoke(libraryChannels.retainVersion, write),
  rollbackChapter: (write) => ipcRenderer.invoke(libraryChannels.rollbackChapter, write),
  backupLibrary: () => ipcRenderer.invoke(libraryChannels.backupLibrary),
  selectRestore: () => ipcRenderer.invoke(libraryChannels.selectRestore),
  cancelRestore: (id) => ipcRenderer.invoke(libraryChannels.cancelRestore, id),
  restoreLibrary: (id) => ipcRenderer.invoke(libraryChannels.restoreLibrary, id),
  showLibraryFolder: () => ipcRenderer.invoke(libraryChannels.showLibraryFolder),
  onCloseRequested: (handler) => {
    ipcRenderer.on(libraryChannels.closeRequested, (_event, requestId: number) => {
      void Promise.resolve()
        .then(handler)
        .then(
          (ready) => ipcRenderer.send(libraryChannels.closeResult, requestId, ready),
          () => ipcRenderer.send(libraryChannels.closeResult, requestId, false),
        )
    })
  },
}

contextBridge.exposeInMainWorld('workbench', api)
