import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, shell } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { analysisChannels } from '../shared/chapter-analysis'
import { bookSearchQuery } from '../shared/book-search'
import { readDeskChanges, readDeskRecord, validDeskText } from '../shared/writing-desk'
import { draftChannel, readDraftWrite } from '../shared/draft-notebook'
import type { DraftWrite } from '../shared/draft-notebook'
import { bookQaChannel } from '../shared/book-qa'
import { blindReadingChannel } from '../shared/blind-reading'
import { BlindReading } from './blind-reading'
import { reviewChannel } from '../shared/work-review'
import type { ReviewAdvance } from '../shared/auto-review'
import { isModelPurpose, modelsChannel } from '../shared/model-catalog'
import { readWorkflowAudit, readWorkflowDefinition, readWorkflowRequest, workflowsChannel } from '../shared/ai-workflows'
import type { ReviewWrite } from '../shared/work-review'
import type { AnalysisDecision, AnalysisReply } from '../shared/chapter-analysis'
import { chapterStatuses, characterFields, libraryChannels, normalizeBody, validTitle, worldKinds } from '../shared/library'
import { invalidSeries, readSharedVersion, seriesChannel, seriesRecoverChannel, sharedVersionDigest } from '../shared/series'
import type { SeriesChange } from '../shared/series'
import type {
  ChapterRevision, ChapterStatus, DraftExportResult, LibraryFileResult, OccurrenceChange, OutlineOwner,
  WorldEndpoint, WorldKind, WorldReferenceChange, WorldSourceChange,
} from '../shared/library'
import { createDraftExporter } from './draft-export'
import { readableBookZip } from '../shared/readable-book'
import { AnalysisUserError } from './analysis-error'
import { ChapterAnalysis } from './chapter-analysis'
import { plotChannel, readPlotDraft } from '../shared/plot'
import { sandboxChannel } from '../shared/story-sandbox'
import type { SandboxCommand } from '../shared/story-sandbox'
import { continuityChannel, readContinuityDraft } from '../shared/continuity'
import { readSecretDraft, secretsChannel } from '../shared/secret-knowledge'
import { readTestimonyDraft, testimonyChannel } from '../shared/testimony'
import { ChapterKnowledge } from './chapter-knowledge'
import { isFactCandidate, knowledgeChannel, knowledgeKinds } from '../shared/chapter-knowledge'
import type { KnowledgeAcceptance, KnowledgeKind } from '../shared/chapter-knowledge'
import type { Library } from './library'
import { LibraryStore, RecoveryRequired } from './library-store'
import { ModelConnection } from './model-settings'
import { CommunityConnection } from './community'
import { communityChannel, CommunityError, communityInvalid } from '../shared/community'
import { davChannels } from '../shared/webdav'
import type { SyncChoices } from '../shared/webdav'
import { DavConnection, type SecureStorage } from './webdav-settings'
import { WebDavSync } from './webdav-sync'
import { SyncError } from '../shared/work-snapshot'
import { failedWriting, writingChannel, writingTasks } from '../shared/writing-tools'
import { stylePeopleLimit, styleSampleLimit } from '../shared/style-profile'
import type { WritingChoice, WritingDestination, WritingTask } from '../shared/writing-tools'
import { WritingTools } from './writing-tools'
import { BookQa } from './book-qa'
import { WorkReview } from './work-review'
import { collaborationChannel } from '../shared/collaboration'
import { Collaboration } from './collaboration'
import { proofVoiceChannel } from '../shared/proof-voice'
import { chapterFlowChannel, staleChapterFlow } from '../shared/chapter-flow'
import { publicationChannel, readPublicationRecord, stalePublication } from '../shared/publication'
import { readFeedbackList, recordsChannel, staleRecords } from '../shared/reader-feedback'
import { readIncomeList } from '../shared/income-ledger'
import { readExplanation, revisionImpactChannel } from '../shared/revision-impact'
import { invalidStoryRoute, readStoryRoute, storyRouteChannel } from '../shared/story-route'
import { windowsProofVoice } from './proof-voice'

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined
declare const MAIN_WINDOW_VITE_NAME: string | undefined

let window: BrowserWindow | undefined
let store: LibraryStore | undefined
let nextCloseId = 0
let waitingForClose: number | undefined
let closeApproved = false

function validateSender(event: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('请求并非来自当前写作页')
  }
  return window
}

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的请求')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed()) throw new Error('无效的文本')
  return value
}

function title(value: unknown): string {
  const result = text(value).trim()
  if (!validTitle(result)) throw new Error('无效的标题')
  return result
}

function itemId(value: unknown): string {
  const result = text(value)
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(result)) throw new Error('无效的条目 ID')
  return result
}

function nonnegativeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('无效的非负整数')
  }
  return value
}

function chapterRevision(input: Record<string, unknown>): ChapterRevision {
  return { chapterId: itemId(input.chapterId), revision: nonnegativeInteger(input.revision) }
}

function chapterOwner(input: Record<string, unknown>) {
  return { workId: itemId(input.workId), chapterId: itemId(input.chapterId) }
}

function selection(value: unknown) {
  const input = fields(value)
  return { ...chapterRevision(input), start: nonnegativeInteger(input.start), end: nonnegativeInteger(input.end) }
}

function optionalId(value: unknown) {
  return value === null ? null : itemId(value)
}

function planningText(value: unknown) {
  return normalizeBody(text(value))
}

function aliases(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw new Error('别名最多 100 项。')
  return value.map(title)
}

function worldEndpoint(value: unknown): WorldEndpoint {
  const input = fields(value)
  if (input.kind !== 'entry' && input.kind !== 'character') throw new Error('无效的引用目标。')
  return { kind: input.kind, id: itemId(input.id) }
}

function worldReferenceChange(value: unknown): WorldReferenceChange {
  const input = fields(value)
  const workId = itemId(input.workId)
  if (input.action === 'remove') return { action: input.action, workId, id: itemId(input.id) }
  if (input.action !== 'save') throw new Error('无效的引用操作。')
  const reference = fields(input.reference)
  return {
    action: input.action, workId,
    reference: { id: itemId(reference.id), fromId: itemId(reference.fromId), to: worldEndpoint(reference.to), label: title(reference.label) },
  }
}

function worldSourceChange(value: unknown): WorldSourceChange {
  const input = fields(value)
  const workId = itemId(input.workId)
  const entryId = itemId(input.entryId)
  const { action } = input
  if (action === 'register') return { action, workId, entryId, selection: selection(input.selection) }
  if (action === 'reselect') return { action, workId, entryId, id: itemId(input.id), selection: selection(input.selection) }
  if (action === 'remove') return { action, workId, entryId, id: itemId(input.id) }
  throw new Error('无效的设定出处操作。')
}

function occurrenceChange(value: unknown): OccurrenceChange {
  const input = fields(value)
  const workId = itemId(input.workId)
  const { action } = input
  if (action === 'remove') return { action, workId, id: itemId(input.id) }
  if (action === 'reselect') return { action, workId, id: itemId(input.id), selection: selection(input.selection) }
  const { kind } = input
  if (kind !== 'mention' && kind !== 'appearance') throw new Error('无效的人物记录类别。')
  const characterId = itemId(input.characterId)
  if (action === 'register') return { action, workId, characterId, kind, selection: selection(input.selection) }
  if (action === 'correct') return { action, workId, id: itemId(input.id), characterId, kind }
  throw new Error('无效的人物记录操作。')
}

function analysisCandidate(input: Record<string, unknown>) {
  return { ...chapterOwner(input), revision: nonnegativeInteger(input.revision),
    batchId: itemId(input.batchId), candidateIndex: nonnegativeInteger(input.candidateIndex) }
}

function analysisDecision(value: unknown): AnalysisDecision {
  const input = fields(value)
  const ref = analysisCandidate(input)
  if (input.action === 'ignore') return { ...ref, action: input.action }
  const { action, kind } = input
  if (action !== 'accept' || (kind !== 'mention' && kind !== 'appearance')) throw new Error('无效的候选处置。')
  const person = fields(input.target)
  const name = title(person.name)
  return { ...ref, action, kind, start: nonnegativeInteger(input.start), end: nonnegativeInteger(input.end),
    target: person.id === undefined ? { name } : { name, id: itemId(person.id) },
    alias: input.alias === undefined ? undefined : title(input.alias) }
}

function outlineOwner(input: Record<string, unknown>): OutlineOwner {
  const { level } = input
  if (level !== 'chapter' && level !== 'volume' && level !== 'work') throw new Error('无效的大纲层级')
  return { level, workId: itemId(input.workId), volumeId: itemId(input.volumeId), chapterId: itemId(input.chapterId) }
}

function checkedBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('无效的显示设置')
  return value
}

function scrollOffset(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('无效的滚动位置')
  return value
}

const secureStorage: SecureStorage = {
  available: async () => {
    if (!await safeStorage.isAsyncEncryptionAvailable()) return false
    return process.platform !== 'linux' || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
  },
  encrypt: (value) => safeStorage.encryptStringAsync(value),
  decrypt: async (encrypted) => (await safeStorage.decryptStringAsync(encrypted)).result,
}

function registerAnalysis(library: LibraryStore, dataDir: string) {
  const settings = new ModelConnection(path.join(dataDir, 'model-settings.json'), secureStorage)
  const writing = new WritingTools(library, settings)
  ipcMain.handle(writingChannel, async (event, raw: unknown): Promise<AnalysisReply<unknown>> => {
    validateSender(event)
    try {
      const { operation, args } = fields(raw)
      const input = fields(args)
      if (operation === 'open') {
        return { ok: true, value: await writing.open({ ...chapterOwner(input), ...selection(input),
          volumeId: itemId(input.volumeId), body: text(input.body) }) }
      }
      const id = itemId(input.id)
      if (operation === 'cancel') return { ok: true, value: writing.cancel(id) }
      if (operation === 'generate') return { ok: true, value: await writing.generate(id, itemId(input.token)) }
      if (operation === 'styleState') return { ok: true, value: await writing.styleState(id) }
      if (operation === 'styleGenerate') return { ok: true, value: await writing.styleGenerate(id, itemId(input.token)) }
      if (operation === 'styleSave') return { ok: true, value: await writing.styleSave(id, input.draft,
        input.token === undefined ? undefined : itemId(input.token)) }
      if (operation === 'stylePrepare') {
        if (!Array.isArray(input.chapters) || input.chapters.length > styleSampleLimit ||
          !Array.isArray(input.people) || input.people.length > stylePeopleLimit) throw new Error()
        return { ok: true, value: await writing.stylePrepare(id, input.chapters.map(itemId), input.people.map(itemId)) }
      }
      if (operation === 'prepare') {
        if (typeof input.task !== 'string' || !Object.hasOwn(writingTasks, input.task) ||
            !Array.isArray(input.materials) || input.materials.length > 32 ||
            !Array.isArray(input.sources) || input.sources.length > 12 || input.stylePeople !== undefined &&
            (!Array.isArray(input.stylePeople) || input.stylePeople.length > stylePeopleLimit)) throw new Error()
        const view = input.perspective === undefined ? undefined : fields(input.perspective)
        return { ok: true, value: await writing.prepare({ id, task: input.task as WritingTask, instruction: text(input.instruction),
          materials: input.materials.map(text), sources: input.sources.map((item: unknown) => ({
            ...selection(item), quote: text(fields(item).quote),
          })), perspective: view && { chapterId: itemId(view.chapterId), personId: itemId(view.personId) },
          stylePeople: (input.stylePeople as unknown[] | undefined)?.map(itemId), constraints: input.constraints }) }
      }
      if (operation === 'apply') {
        const destination = input.destination
        if (destination !== 'insert' && destination !== 'replace' && destination !== 'work' &&
            destination !== 'volume' && destination !== 'chapter') throw new Error()
        const picked = fields(input.choice)
        const range = { start: nonnegativeInteger(picked.start), end: nonnegativeInteger(picked.end) }
        let choice: WritingChoice
        if (picked.level === 'work' || picked.level === 'volume' || picked.level === 'chapter') choice = { ...range, level: picked.level }
        else choice = { ...range, option: nonnegativeInteger(picked.option) }
        return { ok: true, value: await writing.apply({ id, destination: destination as WritingDestination, choice }) }
      }
      throw new Error()
    } catch (error) {
      return { ok: false, message: error instanceof AnalysisUserError ? error.message : failedWriting }
    }
  })
  const analysis = new ChapterAnalysis(path.join(dataDir, 'chapter-analysis.sqlite'), library, settings, (owner) => {
    if (window && !window.webContents.isDestroyed()) window.webContents.send(analysisChannels.changed, owner)
  })

  function handle<T>(channel: string, action: (value: unknown) => T | Promise<T>) {
    ipcMain.handle(channel, async (event, value: unknown): Promise<AnalysisReply<T>> => {
      validateSender(event)
      try {
        return { ok: true, value: await action(value) }
      } catch (error) {
        // 模型服务与凭据相关错误只通过固定文案返回，避免记录稿件或凭据。
        return { ok: false, message: error instanceof AnalysisUserError ? error.message : '分析操作未能完成，请重试。' }
      }
    })
  }

  const qa = new BookQa(library, settings)
  const blind = new BlindReading(library, settings)
  const review = new WorkReview(library, settings)
  handle<unknown>(reviewChannel, (value) => {
    const { operation, workId, scope, focus, token, write, workflow, paused, batch } = fields(value)
    if (operation === 'automatic') return review.automatic(workId === undefined ? undefined : itemId(workId))
    if (operation === 'capture' && typeof token === 'string' && /^[a-f0-9]{32}$/u.test(token)) return review.capture(itemId(workId), token)
    if (operation === 'advance') return review.advance({ ...fields(batch), workId: itemId(fields(batch).workId) } as ReviewAdvance)
    if (operation === 'pause' && typeof paused === 'boolean') return review.pause(itemId(workId), paused)
    if (operation === 'state') return review.state(itemId(workId))
    if (operation === 'prepare') return review.prepare(itemId(workId), scope, workflow === undefined ? undefined : readWorkflowAudit(workflow), focus)
    if (operation === 'save') return review.save(itemId(workId), fields(write) as ReviewWrite)
    if (operation === 'send') return review.send(itemId(token))
    if (operation === 'cancel') return review.cancel(itemId(token))
    throw new Error()
  })
  handle<unknown>(bookQaChannel, (value) => {
    const { operation, workId, question, token, id } = fields(value)
    if (operation === 'prepare') return qa.prepare(itemId(workId), text(question))
    const owner = itemId(token)
    if (operation === 'cancel') return qa.cancel(owner)
    if (operation === 'send') return qa.send(owner)
    if (operation === 'source') return qa.source(owner, text(id))
    throw new Error()
  })
  handle<unknown>(blindReadingChannel, (value) => {
    const { operation, workId, scope, token, write, roundId, index } = fields(value)
    switch (operation) {
      case 'state': {
        const work = itemId(workId)
        return library.using((db) => ({ chapters: db.blindChapters(work), rounds: db.webdav.blindRounds(work) }))
      }
      case 'prepare': return blind.prepare(itemId(workId), scope)
      case 'send': return blind.send(itemId(token))
      case 'cancel': return blind.cancel(itemId(token))
      case 'save': return blind.save(itemId(token), write)
      case 'source': {
        const work = itemId(workId), round = itemId(roundId)
        if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
          return library.using((db) => db.blindSource(work, round, index))
        }
        break
      }
    }
    throw new Error()
  })
  handle(workflowsChannel, async (value) => {
    const { op, workId: id, command } = fields(value)
    const workId = itemId(id)
    if (op === 'list') return library.using((db) => db.webdav.workflows(workId))
    if (op === 'save') {
      const { record, expected } = fields(command)
      try {
        const write = { record: readWorkflowDefinition(record), expected: expected === null ? null : text(expected) }
        const { dailyBackupWarning } = await library.writeProtected((db) => db.webdav.saveWorkflow(workId, write))
        return { warning: dailyBackupWarning }
      } catch (error) {
        if (error instanceof AnalysisUserError) throw error
        throw new AnalysisUserError('工作流或题材模板未能保存，请检查内容后重试。')
      }
    }
    throw new AnalysisUserError('无法识别工作流编辑操作。')
  })
  handle(modelsChannel, (value) => {
    if (value === undefined) return settings.catalog()
    const { op, purpose, id, endpoint, model, key } = fields(value)
    const profileId = (value: unknown) => value === 'default' ? value : itemId(value)
    if (op === 'save') return settings.change({ op, id: id === undefined ? undefined : profileId(id),
      endpoint: text(endpoint), model: text(model), key: text(key) })
    if (op === 'remove') return settings.change({ op, id: profileId(id) })
    if (op === 'route' && (purpose === 'default' || isModelPurpose(purpose))) {
      return settings.change({ op, purpose, id: id === null ? null : profileId(id) })
    }
    throw new AnalysisUserError('无法识别模型设置操作。')
  })
  handle(analysisChannels.modelSettings, () => settings.read())
  handle(analysisChannels.saveModel, (value) => {
    const { endpoint, model, key } = fields(value)
    return settings.save({ endpoint: text(endpoint), model: text(model), key: text(key) })
  })
  handle(analysisChannels.prepare, (value) => {
    const input = fields(value)
    return analysis.prepare({ ...chapterOwner(input), revision: nonnegativeInteger(input.revision) })
  })
  handle(analysisChannels.cancel, (id) => analysis.cancel(itemId(id)))
  handle(analysisChannels.start, (id) => analysis.start(itemId(id)))
  handle(analysisChannels.list, (value) => analysis.list(chapterOwner(fields(value))))
  handle(analysisChannels.review, (value) => analysis.review(analysisCandidate(fields(value))))
  handle(analysisChannels.decide, (value) => analysis.decide(analysisDecision(value)))
  const knowledge = new ChapterKnowledge(path.join(dataDir, 'chapter-knowledge.sqlite'), library, settings)
  function acceptKnowledge(input: Record<string, unknown>): KnowledgeAcceptance {
    const ref = analysisCandidate(input)
    const kind = input.kind as KnowledgeKind
    if (input.action !== 'accept' || !Object.hasOwn(knowledgeKinds, kind)) throw new AnalysisUserError('无法识别章节知识操作。')
    const value = kind === 'summary' ? normalizeBody(text(input.text)).trim() : title(input.text)
    if (!value || value.length > 4000 || value.includes('\0')) throw new AnalysisUserError('请输入有效的摘要或条目名称。')
    return { ...ref, action: 'accept', kind, text: value, start: nonnegativeInteger(input.start), end: nonnegativeInteger(input.end),
      targetId: kind === 'summary' || input.targetId === undefined ? undefined : itemId(input.targetId),
      alias: kind === 'person' && input.alias !== undefined ? title(input.alias) : undefined,
      fact: isFactCandidate(kind) ? readContinuityDraft(input.fact) : undefined,
      eventIndex: isFactCandidate(kind) && input.eventIndex !== undefined ? nonnegativeInteger(input.eventIndex) : undefined }
  }
  handle<unknown>(knowledgeChannel, (value) => {
    const { op, args } = fields(value)
    const input = fields(args)
    if (op === 'start') return knowledge.start(itemId(input.id))
    if (op === 'cancel') return knowledge.cancel(itemId(input.id))
    if (op === 'confirmGroup' && Array.isArray(input.decisions) && input.decisions.length <= 100) {
      return knowledge.confirmGroup(input.decisions.map((item) => acceptKnowledge(fields(item))))
    }
    const owner = chapterOwner(input)
    if (op === 'state') return knowledge.state(owner)
    if (op === 'setAutomation') {
      const consent = input.consent === null ? null : fields(input.consent)
      return knowledge.setAutomation(owner, consent && { endpoint: text(consent.endpoint), model: text(consent.model) })
    }
    if (op === 'retryAutomation') return knowledge.retryAutomation(owner, itemId(input.pendingChapterId))
    if (op === 'pause') return knowledge.pause({ ...owner, queueId: itemId(input.queueId) })
    if (op === 'prepare') {
      const base = { ...owner, revision: nonnegativeInteger(input.revision) }
      if (input.mode === 'single') return knowledge.prepare({ ...base, mode: input.mode,
        workflow: input.workflow === undefined ? undefined : readWorkflowRequest(input.workflow) })
      if (input.mode === 'range') return knowledge.prepare({ ...base, mode: input.mode, first: itemId(input.first), last: itemId(input.last) })
      if (input.mode === 'resume') return knowledge.prepare({ ...base, mode: input.mode, queueId: itemId(input.queueId) })
    }
    if (op === 'review') return knowledge.review(analysisCandidate(input))
    if (op === 'decide') {
      const ref = analysisCandidate(input)
      if (input.action === 'ignore') return knowledge.decide({ ...ref, action: 'ignore' })
      if (input.action === 'accept') return knowledge.decide(acceptKnowledge(input))
    }
    throw new AnalysisUserError('无法识别章节知识操作。')
  })
  app.once('will-quit', () => { analysis.close(); knowledge.close() })
  return knowledge
}

function registerWebDav(library: LibraryStore, dataDir: string) {
  const sync = new WebDavSync(library, new DavConnection(path.join(dataDir, 'webdav-settings.json'), secureStorage))
  function handle<T>(channel: string, action: (value: unknown) => T | Promise<T>) {
    ipcMain.handle(channel, async (event, value: unknown) => {
      validateSender(event)
      try {
        return { ok: true, value: await action(value) }
      } catch (error) {
        // 只传递固定错误文案，避免服务端响应、稿件和凭据进入日志或错误消息。
        return { ok: false, message: error instanceof SyncError ? error.message : 'WebDAV 操作未能完成，本机稿仍在书库中。请重试。' }
      }
    })
  }
  handle(davChannels.settings, () => sync.settings())
  handle(davChannels.configure, (input) => {
    const { endpoint, directory, account, password } = fields(input)
    return sync.configure({ endpoint: text(endpoint), directory: text(directory), account: text(account), password: text(password) })
  })
  handle(davChannels.state, (id) => sync.state(itemId(id)))
  handle(davChannels.automatic, (input) => {
    if (!input || typeof input !== 'object' || !('id' in input) || !('enabled' in input) ||
        typeof input.enabled !== 'boolean') throw new Error('请选择作品和自动同步设置。')
    return sync.setAutomatic(itemId(input.id), input.enabled)
  })
  handle(davChannels.notes, (id) => library.using((bookcase) => bookcase.webdav.notes(itemId(id))))
  handle(davChannels.writeNote, async (input) => {
    if (!input || typeof input !== 'object' || !('id' in input) || !('write' in input)) throw new Error('无法保存便签。')
    const id = itemId(input.id)
    await library.writeProtected((bookcase) => bookcase.webdav.writeNote(id, input.write as Parameters<typeof bookcase.webdav.writeNote>[1]))
  })
  handle(davChannels.check, () => sync.check())
  handle(davChannels.catalog, () => sync.catalog())
  handle(davChannels.preview, (input) => {
    const { id, from } = fields(input)
    if (from !== 'local' && from !== 'remote') throw new Error('无效的同步选书来源')
    return sync.preview({ id: itemId(id), from })
  })
  handle(davChannels.copies, (id) => library.using((bookcase) => bookcase.webdav.copies(itemId(id))))
  handle(davChannels.copy, (id) => {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/u.test(id)) throw new SyncError('请选择有效的保留稿。')
    return library.using((bookcase) => bookcase.webdav.copy(id))
  })
  handle(davChannels.transfer, (input) => {
    const { token, choices } = fields(input)
    return sync.transfer(itemId(token), choices === undefined ? undefined : fields(choices) as SyncChoices)
  })
  handle(davChannels.apply, (token) => sync.apply(itemId(token)))
  handle(seriesRecoverChannel, (input) => {
    const { workId, versionId } = fields(input)
    return sync.recoverSharedVersion(itemId(workId), itemId(versionId))
  })
  return sync
}

function registerLibrary(store: LibraryStore, knowledge: ChapterKnowledge, sync: WebDavSync) {
  async function saveExport(owner: BrowserWindow, label: string, filename: string, content: string | (() => Uint8Array)): Promise<DraftExportResult> {
    const extension = typeof content === 'string' ? 'txt' : 'zip'
    const name = filename.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').slice(0, 100).toWellFormed()
    const result = await dialog.showSaveDialog(owner, {
      title: label,
      defaultPath: `${name}.${extension}`,
      filters: [{ name: extension === 'txt' ? '纯文本' : '作品 ZIP', extensions: [extension] }],
    })
    if (result.canceled || !result.filePath) return 'canceled'
    const write = createDraftExporter(store.dbPath, extension === 'txt' ? '.txt' : '.zip')
    return await write(result.filePath, typeof content === 'string' ? content : content()) ? 'saved' : 'invalid-target'
  }

  function handle<T>(channel: string, action: (value: unknown, extra: unknown, owner: BrowserWindow) => T) {
    ipcMain.handle(channel, async (event, value: unknown, extra: unknown) => {
      const owner = validateSender(event)
      try {
        return await action(value, extra, owner)
      } catch (error) {
        console.error(`[${channel}]`, error)
        throw error
      }
    })
  }

  function handleDb<T>(channel: string, action: (db: Library, value: unknown, extra: unknown) => T) {
    handle(channel, (value, extra) => store.using((db) => action(db, value, extra)))
  }

  handle(draftChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { workId, op, command } = fields(raw)
      const id = itemId(workId)
      if (op === 'records') return { ok: true, value: await store.using((db) => db.webdav.draftRecords(id)) }
      if (op !== 'write') throw new Error('待补或弃稿操作无效。')
      const write = readDraftWrite(fields(command) as DraftWrite)
      return { ok: true, value: await store.writeProtected((db) => db.writeDraftRecord(id, write)) }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '待补或弃稿未能保存，请重试。' }
    }
  })

  const collaboration = new Collaboration(store, (value) => clipboard.writeText(value))
  handle(collaborationChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      return { ok: true, value: await collaboration.execute(fields(raw) as Parameters<Collaboration['execute']>[0]) }
    } catch (error) {
      return { ok: false, message: error instanceof AnalysisUserError ? error.message : '协作操作未能确认，请在此设备重试。' }
    }
  })

  async function fileResult<T>(action: () => Promise<T | undefined>): Promise<LibraryFileResult<T>> {
    try {
      const value = await action()
      return value === undefined ? { kind: 'canceled' } : { kind: 'ok', value }
    } catch (error) {
      console.error('[书库文件操作失败]', error)
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  handle(continuityChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.op === 'state') return store.using((db) => db.continuity.state(workId, itemId(input.chapterId)))
    if (input.op !== 'save') throw new Error('无法识别章节历史操作。')
    const fact = readContinuityDraft(input.fact)
    const at = input.selection === undefined ? undefined : selection(input.selection)
    const result = await store.writeProtected((db) => db.continuity.save(workId, { fact, selection: at }))
    return { warning: result.dailyBackupWarning }
  })
  handle(secretsChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.op === 'state') return store.using((db) => db.secrets.state(workId))
    if (input.op !== 'save') throw new Error('无法识别秘密操作。')
    const record = readSecretDraft(input.record)
    const at = input.selection === undefined ? undefined : selection(input.selection)
    const result = await store.writeProtected((db) => db.secrets.save(workId, {
      record, selection: at, clearEvidence: input.clearEvidence === true,
    }))
    return { warning: result.dailyBackupWarning }
  })
  handle(testimonyChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.op === 'state') return store.using((db) => db.secrets.testimonyState(workId))
    if (input.op !== 'save') throw new Error('无法识别证词操作。')
    const record = readTestimonyDraft(input.record)
    const at = input.selection === undefined ? undefined : selection(input.selection)
    const result = await store.writeProtected((db) => db.secrets.saveTestimony(workId, { record, selection: at }))
    return { warning: result.dailyBackupWarning }
  })
  handle(sandboxChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.op === 'state') return store.using((db) => db.storySandbox(workId))
    const command = fields(input.command) as SandboxCommand
    const result = await store.writeProtected((db) => db.writeStorySandbox(workId, command))
    return { ...result.value, warning: result.dailyBackupWarning }
  })
  handle(plotChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.op === 'state') return store.using((db) => {
      const records = db.plot.records(workId)
      return { records, chapters: db.plot.chapters(workId), eventPositions: db.plot.eventPositions(workId, records),
        ...db.continuity.catalog(workId) }
    })
    if (input.op === 'sources') return store.using((db) => db.plot.sources(workId, itemId(input.id)))
    if (input.op !== 'save') throw new Error('无法识别剧情资料操作。')
    const record = readPlotDraft(input.record)
    const source = input.selection === undefined ? undefined : selection(input.selection)
    const payoffSelection = input.payoffSelection === undefined ? undefined : selection(input.payoffSelection)
    const result = await store.writeProtected((db) => db.plot.save(workId, { record, selection: source, payoffSelection }))
    return { warning: result.dailyBackupWarning }
  })
  handleDb(libraryChannels.openRecent, (db) => db.openRecent())
  handleDb(libraryChannels.createWork, (db, value) => {
    const input = fields(value)
    return db.createWork({
      bookTitle: title(input.bookTitle),
      volumeTitle: title(input.volumeTitle),
      chapterTitle: title(input.chapterTitle),
    })
  })
  handleDb(libraryChannels.openWork, (db, value) => db.openWork(itemId(value)))
  handle(libraryChannels.readWorkOverview, (value) => store.readWorkOverview(itemId(value)))
  handle(libraryChannels.saveWritingGoals, (value, extra) => {
    const workId = itemId(value)
    const goals = fields(extra)
    function goal(input: unknown) {
      if (input === null) return null
      const words = nonnegativeInteger(input)
      if (words === 0) throw new Error('写作目标须为正整数。')
      return words
    }
    const write = { dailyWords: goal(goals.dailyWords), finishWords: goal(goals.finishWords) }
    return store.writeProtected((db) => db.saveWritingGoals(workId, write))
  })
  handleDb(libraryChannels.openChapter, (db, workId, chapterId) => db.openChapter(itemId(workId), itemId(chapterId)))
  handleDb(libraryChannels.changeDirectory, (db, value) => {
    const change = fields(value)
    const workId = itemId(change.workId)
    if (change.kind === 'add-volume') return db.changeDirectory({ kind: change.kind, workId, title: title(change.title) })
    const volumeId = itemId(change.volumeId)
    switch (change.kind) {
      case 'add-chapter':
      case 'rename-volume':
        return db.changeDirectory({ kind: change.kind, workId, volumeId, title: title(change.title) })
      case 'rename-chapter':
        return db.changeDirectory({ kind: change.kind, workId, volumeId, chapterId: itemId(change.chapterId), title: title(change.title) })
      case 'move-chapter':
        if (change.step !== -1 && change.step !== 1) throw new Error('无效的移动方向')
        return db.changeDirectory({ kind: change.kind, workId, volumeId, chapterId: itemId(change.chapterId), step: change.step })
      case 'move-volume':
        if (change.step !== -1 && change.step !== 1) throw new Error('无效的移动方向')
        return db.changeDirectory({ kind: change.kind, workId, volumeId, step: change.step })
      case 'reorder-chapter':
        if (change.edge !== 'before' && change.edge !== 'after') throw new Error('无效的放置位置')
        return db.changeDirectory({
          kind: change.kind, workId, volumeId, chapterId: itemId(change.chapterId),
          targetId: itemId(change.targetId), edge: change.edge,
        })
      case 'transfer-chapter': {
        return db.changeDirectory({
          kind: change.kind, workId, volumeId, chapterId: itemId(change.chapterId), targetVolumeId: itemId(change.targetVolumeId),
          beforeChapterId: change.beforeChapterId === null ? null : itemId(change.beforeChapterId),
        })
      }
      case 'chapter-status':
        if (!chapterStatuses.includes(change.status as ChapterStatus)) throw new Error('无效的章节状态')
        {
          const chapterId = itemId(change.chapterId)
          const result = db.changeDirectory({ kind: change.kind, workId, volumeId, chapterId, status: change.status as ChapterStatus })
          void knowledge.markedStatus({ workId, chapterId }, change.status as ChapterStatus).catch(() => undefined)
          return result
        }
      default:
        throw new Error('无效的目录操作')
    }
  })
  handleDb(libraryChannels.readChapter, (db, value) => db.readChapter(itemId(value)))
  handleDb(libraryChannels.bookSearchChapters, (db, workId, query) => db.bookSearchChapters(itemId(workId), bookSearchQuery(text(query))))
  handleDb(libraryChannels.bookSearchChapter, (db, workId, chapterId) => db.bookSearchChapter(itemId(workId), itemId(chapterId)))
  handleDb(libraryChannels.deskRecords, (db, workId) => db.webdav.deskRecords(itemId(workId)))
  handleDb(libraryChannels.deskSearch, (db, workId, query) => {
    if (!validDeskText(query)) throw new Error('查找文字无效。')
    return db.bookSearchChapters(itemId(workId), query)
  })
  handle(libraryChannels.writeDeskRecord, (value) => {
    const { workId, record, expected } = fields(value)
    return store.writeProtected((db) => db.writeDeskRecord(itemId(workId), readDeskRecord(record), expected === null ? null : readDeskRecord(expected)))
  })
  handle(libraryChannels.writeDeskBatch, (value) => {
    const { workId, changes, undo } = fields(value)
    const batch = readDeskChanges(changes)
    if (typeof undo !== 'boolean') throw new Error('替换操作无效。')
    return store.writeProtected((db) => db.writeDeskBatch(itemId(workId), batch, undo))
  })
  handle(libraryChannels.saveChapter, (value) => {
    const input = fields(value)
    return store.save({
      ...chapterRevision(input), body: text(input.body),
    })
  })
  handle(revisionImpactChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { workId, record } = fields(raw)
      const id = itemId(workId), explanation = readExplanation(record)
      const { dailyBackupWarning } = await store.writeProtected((db) => db.webdav.saveRevisionExplanation(id, explanation))
      return { ok: true, value: { warning: dailyBackupWarning } }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '改稿解释未能保存。' }
    }
  })
  handle(storyRouteChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { workId, route, expected } = fields(raw)
      const id = itemId(workId), next = readStoryRoute(route), prior = expected === null ? null : readStoryRoute(expected)
      const { dailyBackupWarning } = await store.writeProtected((db) => db.webdav.saveStoryRoute(id, next, prior))
      return { ok: true, value: { warning: dailyBackupWarning } }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : invalidStoryRoute }
    }
  })
  handle(recordsChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { op, expected, rows, workId, scope: rawScope, enabled } = fields(raw)
      if (op === 'feedbackState') {
        const { snapshot, works } = await store.using((db) => ({ snapshot: db.webdav.snapshot(itemId(workId)), works: db.listWorks() }))
        if (!snapshot) throw new Error(staleRecords)
        const { title, volumes, chapterFlow, publication, feedback = [] } = snapshot
        return { ok: true, value: { title, volumes, chapterFlow, publication, feedback, works } }
      }
      if (op === 'feedbackSave') {
        const id = itemId(workId)
        const prior = readFeedbackList(expected), next = readFeedbackList(rows)
        const { dailyBackupWarning } = await store.writeProtected((db) => db.webdav.writeFeedback(id, prior, next))
        return { ok: true, value: { warning: dailyBackupWarning } }
      }
      if (op === 'ledgerState') {
        return { ok: true, value: await store.using((db) => ({ works: db.listWorks(), rows: db.webdav.incomeRows() })) }
      }
      if (op === 'ledgerSave') {
        const prior = readIncomeList(expected), next = readIncomeList(rows)
        const { dailyBackupWarning } = await store.writeProtected((db) => db.webdav.writeIncome(prior, next))
        return { ok: true, value: { warning: dailyBackupWarning } }
      }
      const scope = rawScope === 'account' ? rawScope : itemId(rawScope)
      if (op === 'ledgerConsent' && (enabled === undefined || typeof enabled === 'boolean')) {
        return { ok: true, value: await sync.incomeConsent(scope, enabled) }
      }
      if (op === 'ledgerSync') return { ok: true, value: await sync.synchronizeIncome(scope) }
      throw new Error(staleRecords)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : staleRecords }
    }
  })
  handle(publicationChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { workId, op, record, expected } = fields(raw)
      const id = itemId(workId)
      if (op === 'state') {
        const snapshot = await store.using((db) => db.webdav.snapshot(id))
        if (!snapshot) throw new Error(stalePublication)
        const { volumes, chapterFlow, planning, publication } = snapshot
        return { ok: true, value: { volumes, chapterFlow, planning, publication } }
      }
      if (op !== 'write') throw new Error(stalePublication)
      const entry = readPublicationRecord(record)
      const prior = expected === null ? null : readPublicationRecord(expected)
      const { dailyBackupWarning } = await store.writeProtected((db) => db.webdav.writePublication(id, entry, prior))
      return { ok: true, value: { warning: dailyBackupWarning } }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : stalePublication }
    }
  })
  handle(chapterFlowChannel, async (raw): Promise<AnalysisReply<unknown>> => {
    try {
      const { workId, op, command } = fields(raw)
      const id = itemId(workId)
      if (op === 'state') return { ok: true, value: await store.using((db) => db.webdav.snapshot(id)) }
      const input = fields(command)
      const owner = chapterRevision(input)
      if (op === 'cut') {
        const operation = { ...owner, id: itemId(input.id), body: text(input.body), title: title(input.title) }
        const cut = input.kind === 'split' ? { ...operation, kind: 'split' as const,
          offset: nonnegativeInteger(input.offset), rightId: itemId(input.rightId), rightTitle: title(input.rightTitle) }
          : input.kind === 'merge' ? { ...operation, kind: 'merge' as const, neighborId: itemId(input.neighborId),
            neighborBody: text(input.neighborBody), neighborTitle: title(input.neighborTitle) } : undefined
        if (!cut) throw new Error(staleChapterFlow)
        const { value, dailyBackupWarning } = await store.writeProtected((db) => db.cutChapter(id, cut))
        return { ok: true, value: { chapterId: value, warning: dailyBackupWarning } }
      }
      if (op === 'recover') {
        const request = { ...owner, saveId: itemId(input.saveId), sentence: nonnegativeInteger(input.sentence) }
        const { value: { start, end }, dailyBackupWarning } = await store.writeProtected((db) => db.recoverSentence(id, request))
        return { ok: true, value: { start, end, warning: dailyBackupWarning } }
      }
      throw new Error(staleChapterFlow)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '章节操作未能完成。' }
    }
  })
  handleDb(libraryChannels.savePosition, (db, value) => {
    const input = fields(value)
    return db.savePosition({
      ...chapterRevision(input),
      selectionStart: nonnegativeInteger(input.selectionStart),
      selectionEnd: nonnegativeInteger(input.selectionEnd),
      scrollTop: scrollOffset(input.scrollTop),
    })
  })
  handleDb(libraryChannels.readOutline, (db, value) => db.readOutline(outlineOwner(fields(value))))
  handleDb(libraryChannels.listCharacters, (db, value) => db.characters.list(itemId(value)))
  handleDb(libraryChannels.readCharacter, (db, workId, id) => db.characters.read(itemId(workId), itemId(id)))
  handle(libraryChannels.saveCharacter, (value) => {
    const input = fields(value)
    const details = input.details === undefined ? undefined : fields(input.details)
    const write = {
      workId: itemId(input.workId), id: input.id === undefined ? undefined : itemId(input.id),
      name: title(input.name), aliases: aliases(input.aliases), notes: planningText(input.notes),
      details: details && Object.fromEntries(characterFields.filter((key) => Object.hasOwn(details, key))
        .map((key) => [key, planningText(details[key]).trim()]).filter(([, value]) => value)),
    }
    return store.writeCharacters((characters) => characters.save(write))
  })
  handle(libraryChannels.changeOccurrence, (value) => {
    const change = occurrenceChange(value)
    return store.writeCharacters((characters) => characters.change(change))
  })
  handleDb(libraryChannels.listWorldEntries, (db, value) => db.world.list(itemId(value)))
  handle(seriesChannel, async (value) => {
    const input = fields(value)
    const workId = itemId(input.workId)
    if (input.change === undefined) return store.using((db) => db.series.state(workId))
    const change = fields(input.change) as SeriesChange
    if (change.kind === 'publish') {
      const version = readSharedVersion(change.version)
      if (await sharedVersionDigest(version) !== version.digest) throw new Error(invalidSeries)
    }
    const { dailyBackupWarning } = await store.writeProtected((db) => db.series.save(workId, change))
    return { dailyBackupWarning }
  })
  handleDb(libraryChannels.readWorldEntry, (db, workId, id) => db.world.read(itemId(workId), itemId(id)))
  handle(libraryChannels.saveWorldEntry, (value) => {
    const input = fields(value)
    if (typeof input.kind !== 'string' || !Object.hasOwn(worldKinds, input.kind)) throw new Error('无效的设定类别。')
    const write = {
      id: itemId(input.id), workId: itemId(input.workId), kind: input.kind as WorldKind,
      name: title(input.name), aliases: aliases(input.aliases), description: planningText(input.description),
    }
    return store.writeProtected((db) => db.world.save(write))
  })
  handleDb(libraryChannels.listWorldReferences, (db, workId, endpoint) => db.world.references(itemId(workId), worldEndpoint(endpoint)))
  handle(libraryChannels.changeWorldReference, (value) => {
    const change = worldReferenceChange(value)
    return store.writeProtected((db) => db.world.changeReference(change))
  })
  handle(libraryChannels.changeWorldSource, (value) => {
    const change = worldSourceChange(value)
    return store.writeProtected((db) => db.world.changeSource(change))
  })
  handleDb(libraryChannels.listWorks, (db) => db.listWorks())
  handleDb(libraryChannels.listIdeas, (db, value) => db.planning.ideas(optionalId(value)))
  handleDb(libraryChannels.listIdeaTargets, (db, value) => {
    const workId = itemId(value)
    return { chapters: db.planning.ideaChapters(workId), characters: db.characters.list(workId) }
  })
  handle(libraryChannels.saveIdea, (value) => {
    const input = fields(value)
    const body = planningText(input.body).trim()
    if (!body) throw new Error('请填写灵感。')
    const idea = {
      id: itemId(input.id), body, workId: optionalId(input.workId),
      chapterId: optionalId(input.chapterId), characterId: optionalId(input.characterId),
    }
    return store.writeProtected((db) => db.planning.saveIdea(idea))
  })
  handleDb(libraryChannels.readWorkPlan, (db, value) => db.planning.readPlan(itemId(value)))
  handle(libraryChannels.saveWorkPlan, (value, extra) => {
    const workId = itemId(value)
    const input = fields(extra)
    const plan = {
      pitch: planningText(input.pitch), genre: planningText(input.genre), theme: planningText(input.theme),
      synopsis: planningText(input.synopsis), sellingPoints: planningText(input.sellingPoints),
    }
    return store.writeProtected((db) => db.planning.savePlan(workId, plan))
  })
  handleDb(libraryChannels.listScenes, (db, value) => db.planning.scenes(chapterOwner(fields(value))))
  handle(libraryChannels.saveScene, (value) => {
    const input = fields(value)
    if (!Array.isArray(input.characterIds)) throw new Error('无效的场景人物。')
    const write = {
      ...chapterOwner(input), id: itemId(input.id), title: title(input.title), characterIds: input.characterIds.map(itemId),
      place: planningText(input.place), viewpoint: planningText(input.viewpoint), goal: planningText(input.goal),
      conflict: planningText(input.conflict), outcome: planningText(input.outcome),
      selection: input.selection === undefined ? undefined : selection(input.selection),
    }
    return store.writeProtected((db) => db.planning.saveScene(write))
  })
  handle(libraryChannels.saveOutline, (value) => {
    const input = fields(value)
    return store.saveOutline({ ...outlineOwner(input), revision: nonnegativeInteger(input.revision), body: text(input.body) })
  })
  handleDb(libraryChannels.saveWritingLayout, (db, id, value) => {
    const layout = fields(value)
    db.saveWritingLayout(itemId(id), {
      directory: checkedBoolean(layout.directory),
      resources: checkedBoolean(layout.resources),
      focused: checkedBoolean(layout.focused),
    })
  })
  handle(libraryChannels.exportDraft, async (id, value, owner) => {
    const chapter = await store.using((db) => db.readChapter(itemId(id)))
    return saveExport(owner, '另存本章草稿', `草稿 - ${chapter.chapterTitle}`, normalizeBody(text(value)))
  })
  handle(libraryChannels.exportWork, async (id, format, owner) => {
    const workId = itemId(id)
    if (format === 'zip') {
      const book = await store.using((db) => db.webdav.readableBook(workId))
      return saveExport(owner, '导出作品 ZIP', book.title, () => readableBookZip(book))
    }
    const work = await store.using((db) => db.workText(workId))
    return saveExport(owner, `导出整本 TXT · ${work.title}`, work.title, work.body)
  })

  handle(libraryChannels.selectImport, (_value, _extra, owner) => fileResult(async () => {
    const result = await dialog.showOpenDialog(owner, {
      title: '选择要导入的旧稿', filters: [{ name: '纯文本', extensions: ['txt'] }], properties: ['openFile'],
    })
    if (result.canceled || !result.filePaths[0]) return
    return await store.stageImport(result.filePaths[0])
  }))
  handle(libraryChannels.cancelImport, (id) => store.cancelImport(itemId(id)))
  handle(libraryChannels.confirmImport, (id, name) => fileResult(() => store.confirmImport(itemId(id), title(name))))
  handleDb(libraryChannels.chapterHistory, (db, chapterId) => db.chapterHistory(itemId(chapterId)))
  handleDb(libraryChannels.readChapterVersion, (db, chapterId, versionId) => {
    return db.readChapterVersion(itemId(chapterId), itemId(versionId))
  })
  handleDb(libraryChannels.shareChapterVersion, (db, chapterId, versionId) => db.shareChapterVersion(itemId(chapterId), itemId(versionId)))
  handleDb(libraryChannels.retainVersion, (db, value) => db.retainVersion(chapterRevision(fields(value))))
  handle(libraryChannels.rollbackChapter, (value) => {
    const input = fields(value)
    return store.rollbackChapter({ ...chapterRevision(input), versionId: itemId(input.versionId) })
  })

  const filters = [{ name: 'SQLite 书库快照', extensions: ['sqlite'] }]
  handle(libraryChannels.backupLibrary, (_value, _extra, owner) => fileResult(async () => {
    const result = await dialog.showSaveDialog(owner, { title: '备份书库', defaultPath: '书库备份.sqlite', filters })
    if (result.canceled || !result.filePath) return
    return await store.manualBackup(result.filePath)
  }))
  handle(libraryChannels.selectRestore, (_value, _extra, owner) => fileResult(async () => {
    const result = await dialog.showOpenDialog(owner, {
      title: '选择要恢复的书库备份', filters, properties: ['openFile'],
    })
    if (result.canceled || !result.filePaths[0]) return
    return await store.using(() => store.stageRestore(result.filePaths[0]))
  }))
  handle(libraryChannels.cancelRestore, (id) => store.cancelRestore(itemId(id)))
  handle(libraryChannels.restoreLibrary, (id) => fileResult(() => store.restore(itemId(id))))
  handle(libraryChannels.showLibraryFolder, () => fileResult(async () => {
    const error = await shell.openPath(path.dirname(store.dbPath))
    if (error) throw new Error(error)
    return true as const
  }))
}

function createWindow() {
  const owner = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 480,
    minHeight: 420,
    show: false,
    backgroundColor: '#ebf0f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window = owner
  owner.webContents.on('will-navigate', (event) => event.preventDefault())
  owner.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  owner.once('ready-to-show', () => owner.show())
  owner.on('close', (event) => {
    if (closeApproved) return
    event.preventDefault()
    if (waitingForClose !== undefined || owner.webContents.isDestroyed()) return
    waitingForClose = ++nextCloseId
    owner.webContents.send(libraryChannels.closeRequested, waitingForClose)
  })
  owner.on('closed', () => {
    window = undefined
  })

  if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'undefined' && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    return owner.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
  } else {
    const renderer = typeof MAIN_WINDOW_VITE_NAME === 'undefined' ? 'main_window' : MAIN_WINDOW_VITE_NAME
    return owner.loadFile(path.join(__dirname, '../renderer', renderer, 'index.html'))
  }
}

async function start() {
  const override = process.env.WORKBENCH_DEV_DATA_DIR
  if (override && !path.isAbsolute(override)) throw new Error('WORKBENCH_DEV_DATA_DIR 必须是绝对路径')
  const dataDir = override || path.join(app.getPath('appData'), 'NovelWritingWorkbench-Dev')
  mkdirSync(dataDir, { recursive: true })
  app.setPath('userData', dataDir)
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => store?.close())

  await app.whenReady()
  Menu.setApplicationMenu(null)
  store = new LibraryStore(dataDir)
  const library = await store.open()
  console.info('[书库]', JSON.stringify({ path: store.dbPath, ...library.describe(), versions: process.versions }))
  const knowledge = registerAnalysis(store, dataDir)
  const sync = registerWebDav(store, dataDir)
  registerLibrary(store, knowledge, sync)
  const community = new CommunityConnection(path.join(dataDir, 'community-settings.enc'), secureStorage)
  ipcMain.handle(communityChannel, async (event, command: unknown): Promise<AnalysisReply<unknown>> => {
    validateSender(event)
    try { return { ok: true, value: await community.command(command) } }
    catch (error) { return { ok: false, message: error instanceof CommunityError ? error.message : communityInvalid } }
  })
  ipcMain.handle(proofVoiceChannel, (event, operation: unknown, text: unknown) => {
    validateSender(event)
    return windowsProofVoice(operation, text)
  })
  ipcMain.on(libraryChannels.closeResult, (event, requestId: unknown, ready: unknown) => {
    if (waitingForClose === undefined || requestId !== waitingForClose) return
    const owner = validateSender(event)
    waitingForClose = undefined
    if (ready === true) {
      closeApproved = true
      owner.close()
    }
  })
  await createWindow()
}

void start().catch(async (error: unknown) => {
  console.error('[启动失败]', error)
  if (error instanceof RecoveryRequired && error.backupPath && error.confirmCopy) {
    const result = await dialog.showMessageBox({
      type: 'error', title: '书库恢复中断', message: '活动书库无法打开', detail: error.message,
      buttons: ['确认使用此保护副本', '退出'], defaultId: 1, cancelId: 1,
    })
    if (result.response === 0) {
      try {
        error.confirmCopy()
        shell.showItemInFolder(error.backupPath)
      } catch (failure) {
        dialog.showErrorBox('无法确认保护副本', failure instanceof Error ? failure.message : String(failure))
      }
    }
  } else {
    dialog.showErrorBox('无法打开网文创作工作台', error instanceof Error ? error.message : String(error))
  }
  app.exit(1)
})
