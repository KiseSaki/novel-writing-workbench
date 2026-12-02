<script setup lang="ts">
import ActionMenu from '../shared/ActionMenu.vue'
import EditorTypography from '../shared/EditorTypography.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { clampPosition, countBodyWords, isUnicodeText, normalizeBody } from '../shared/library'
import type { Idea, SceneCard, TextSelection, WritingPosition } from '../shared/library'
import { SaveQueue } from '../renderer/save-queue'
import type { SaveStatus } from '../renderer/save-queue'
import { blindReading, bookQa, chapterHistoryApi, collaboration, deviceChapterFlow, deviceDesk, deviceDraftNotebook, devicePublication, deviceRevisionImpact, deviceStoryRoute, local, message, mobileProofVoice, sandboxApi, workReview, writingTools } from './device'
import type { Chapter, Recoverable, SourceRequest } from './device'
import WritingResources from './WritingResources.vue'
import ModelSettingsDialog from '../shared/ModelSettingsDialog.vue'
import type { ModelPurpose } from '../shared/model-catalog'
import { knowledge, models, workflowDefinitions } from './device'
import WorkflowPanel from '../shared/WorkflowPanel.vue'
import type { WritingTask } from '../shared/writing-tools'
import BookSearch from '../shared/BookSearch.vue'
import WorkReviewPanel from '../shared/WorkReviewPanel.vue'
import CollaborationDialog from '../shared/CollaborationDialog.vue'
import FormatPreview from '../shared/FormatPreview.vue'
import PublicationDesk from '../shared/PublicationDesk.vue'
import ReadingProof from '../shared/ReadingProof.vue'
import ChapterFlow from '../shared/ChapterFlow.vue'
import RevisionImpactDialog from '../shared/RevisionImpactDialog.vue'
import ReleasePathDialog from '../shared/ReleasePathDialog.vue'
import StoryRouteDialog from '../shared/StoryRouteDialog.vue'
import { impactTextLimit, previewFactImpact } from '../shared/revision-impact'
import { staleChapterFlow } from '../shared/chapter-flow'
import type { FlowDraft } from '../shared/chapter-flow'
import type { ProofTarget, TextRange } from '../shared/reading-proof'
import StorySandbox from '../shared/StorySandbox.vue'
import ChapterHistory from '../shared/ChapterHistory.vue'
import WritingToolsPanel from '../shared/WritingToolsPanel.vue'
import WritingDesk from '../shared/WritingDesk.vue'
import CommunityDialog from '../shared/CommunityDialog.vue'
import { communityApi } from './device'
import DraftNotebook from '../shared/DraftNotebook.vue'
import type { DraftWrite } from '../shared/draft-notebook'
import type { SavedSearchChapter } from '../shared/book-search'
import { deskPosition } from '../shared/writing-desk'
import type { DeskChange, DeskEdits } from '../shared/writing-desk'
import { paragraphSelection } from '../shared/plot'
import WorkOverview from '../shared/WorkOverview.vue'
import { outlineNames, staleWriting } from '../shared/writing-tools'
import type { WritingAdoption, WritingApplied, WritingScope } from '../shared/writing-tools'
import HandoffPanel from '../shared/HandoffPanel.vue'
import { handoffSource, locateHandoff, showHandoffSelection, syncLabels } from '../shared/handoff'
import type { HandoffNote, HandoffWrite, WorkSyncState } from '../shared/handoff'
import type { SyncResult } from '../shared/webdav'
import type { LibraryWrite } from '../shared/library'

const props = defineProps<{ chapter: Chapter; workTitle: string; clean: boolean;
  syncStatus?: WorkSyncState['status']; syncFailure?: string; syncBusy: boolean; retrySync: () => void; showSync: () => Promise<void>;
  handoffNotes: HandoffNote[]; handoffFocus?: HandoffNote; openHandoff: (note: HandoffNote) => Promise<void>
  writeHandoff: (write: HandoffWrite) => Promise<void>; leave: () => Promise<void>;
  jump: (request: SourceRequest, position: WritingPosition, focused: boolean) => Promise<void>; source?: SourceRequest;
  openDraftChapter: (target: SavedSearchChapter, range?: { start: number; end: number }) => Promise<void>;
  openReadingChapter: (target: ProofTarget, reselect: boolean, leave: () => void) => Promise<boolean>;
  restoredPosition?: boolean; restoredFocus?: boolean; sourceSaved?: boolean; initialNotice?: string; initialWarning?: string;
  initialReadingFocus?: TextRange | null; initialScene?: Idea; initialPlot?: string }>()
const emit = defineEmits<{ change: []; saved: []; dismissHandoff: []; rollback: [chapter: Chapter, warning?: string];
  adopted: [chapter: Chapter, notice: string, warning?: string]; 'scene-opened': []; 'plot-opened': [];
  'flow-opened': [id: string, changed: boolean, warning?: string, range?: { start: number; end: number }];
  'publication-jump': [id: string]; records: [mode: 'feedback' | 'ledger'] }>()
const field = ref<HTMLTextAreaElement>()
const desk = ref<InstanceType<typeof WritingDesk>>()
const community = ref<InstanceType<typeof CommunityDialog>>()
const deskOpen = ref(false)
const notebook = ref<InstanceType<typeof DraftNotebook>>()
const notebookOpen = ref(false)
const notebookApi = deviceDraftNotebook(props.chapter.generation)
const deskLocked = ref(false)
const deskSelection = ref(false)
const deskApi = deviceDesk(props.chapter.workId, props.chapter.generation)
const discard = ref<HTMLDialogElement>()
const resources = ref<InstanceType<typeof WritingResources>>()
const modelSettings = ref<InstanceType<typeof ModelSettingsDialog>>()
const workflow = ref<InstanceType<typeof WorkflowPanel>>()
const workflowApi = workflowDefinitions(() => props.chapter.generation)
const bookSearch = ref<InstanceType<typeof BookSearch>>()
const review = ref<InstanceType<typeof WorkReviewPanel>>()
const reviewDesk = ref<InstanceType<typeof CollaborationDialog>>()
const formatPreview = ref<InstanceType<typeof FormatPreview>>()
const publication = ref<InstanceType<typeof PublicationDesk>>()
const publicationApi = devicePublication(() => props.chapter.generation)
const chapterMenu = ref<InstanceType<typeof ActionMenu>>()
const readingProof = ref<InstanceType<typeof ReadingProof>>()
const chapterFlow = ref<InstanceType<typeof ChapterFlow>>()
const revisionImpact = ref<InstanceType<typeof RevisionImpactDialog>>()
const releasePath = ref<InstanceType<typeof ReleasePathDialog>>()
const storyRoute = ref<InstanceType<typeof StoryRouteDialog>>()
const routeApi = deviceStoryRoute(() => props.chapter.generation)
const revisionImpactApi = deviceRevisionImpact(() => props.chapter.generation)
provide(previewFactImpact, async (change, apply) => {
  await revisionImpact.value?.show(change, apply)
})
const flowApi = deviceChapterFlow(props.chapter.generation)
const collaborationApi = collaboration(() => props.chapter.generation)
let reviewDirection: HTMLTextAreaElement['selectionDirection'] | undefined
let reviewedChapter: { id: string; warning?: string } | undefined
const sandbox = ref<InstanceType<typeof StorySandbox>>()
const storySandbox = computed(() => sandboxApi(props.chapter.workId, props.chapter.generation))
let sandboxReload = false
const reviewApi = workReview(() => props.chapter.generation)
const qa = bookQa(() => props.chapter.generation)
const blind = blindReading(() => props.chapter.generation)
const creation = ref<InstanceType<typeof WritingToolsPanel>>()
const creationOpen = ref(false)
let creationDirection: HTMLTextAreaElement['selectionDirection'] | undefined
const history = ref<{ open: (chapterId: string) => Promise<void> }>()
const historyApi = chapterHistoryApi(props.chapter.generation)
const overview = ref<InstanceType<typeof WorkOverview>>()
const overviewApi = {
  readWorkOverview: (workId: string) => local.readWorkOverview(workId, props.chapter.generation),
  saveWritingGoals: (workId: string, goals: Parameters<typeof local.saveWritingGoals>[1]) =>
    local.saveWritingGoals(workId, goals, props.chapter.generation),
}
let overviewDirection: HTMLTextAreaElement['selectionDirection'] | undefined
const resourcesOpen = ref(false)
const selectionText = ref('')
const recovered = ref<Recoverable | undefined>(props.chapter.draft)
const body = ref(recovered.value?.body ?? props.chapter.body)
const status = ref<SaveStatus>('saved')
const savedRevision = ref(props.chapter.revision)
const composing = ref(false)
const notice = ref(props.initialNotice ?? '')
const backupWarning = ref(props.initialWarning ?? '')
const focused = ref(Boolean(props.restoredFocus))
const busy = ref(false)
const leaving = ref(false)
const count = computed(() => countBodyWords(body.value))
const lockedDraft = computed(() => recovered.value !== undefined && recovered.value.revision !== props.chapter.revision)
const troubled = computed(() => Boolean(recovered.value) || status.value === 'failed' || status.value === 'conflict')
const statusText = computed(() => {
  if (props.source) return props.source.reselect ? '长按正文，选中新出处' : props.source.source.location ? '已跳到原句' : '出处待定位 · 已打开原章'
  if (props.sourceSaved && status.value === 'saved') return '出处已更新 · 待同步'
  if (leaving.value) return '正在返回目录…'
  if (status.value === 'conflict' || lockedDraft.value) return '修订有变化 · 草稿待处理'
  if (status.value === 'failed') return '保存失败 · 草稿待处理'
  if (recovered.value) return '有可恢复草稿'
  if (composing.value) return '正在组词'
  if (status.value === 'saved') return props.clean ? '已存本机 · 已同步' : '已存本机 · 待同步'
  return status.value === 'saving' ? '正在保存…' : '等待保存…'
})

let lastPosition = props.chapter.position
let searchDirection: HTMLTextAreaElement['selectionDirection'] | undefined
let resourceDirection: HTMLTextAreaElement['selectionDirection'] | undefined
let returningPosition: WritingPosition | undefined
let positionTimer: ReturnType<typeof setTimeout> | undefined
let compositionTimer: ReturnType<typeof setTimeout> | undefined
let positionFrame = 0
let lastStashed = recovered.value
let stashing: Promise<boolean> | undefined
let compositionDone: Promise<void> | undefined
let resolveComposition: (() => void) | undefined
let savedBody = props.chapter.body

const newQueue = (initial: Recoverable) => new SaveQueue(props.chapter.id, initial, async (write) => {
  if (!isUnicodeText(write.body) || write.body.includes('\0')) return { kind: 'rolled-back', baseConfirmed: true }
  const result = await local.save(write, props.chapter.generation)
  backupWarning.value = result.dailyBackupWarning ?? ''
  if (result.kind === 'saved') {
    savedBody = write.body
    savedRevision.value = result.revision
    lastStashed = undefined
    recovered.value = undefined
  }
  return result
}, (value) => {
  status.value = value
  if (value === 'failed' || value === 'conflict') void stash()
  if (value === 'saved') { schedulePosition(); emit('saved') }
})
let queue = newQueue(props.chapter)

function deskInputReady() {
  if (!composing.value) return true
  notice.value = '请先在键盘上确认输入的候选词。'
  return false
}

function updateDeskSelection() {
  const editor = field.value
  deskSelection.value = !!editor && editor.selectionStart !== editor.selectionEnd
}

function deskSaved(warning?: string) {
  backupWarning.value = warning ?? ''
  emit('change')
  emit('saved')
}

function deskVisibility(visible: boolean) {
  deskOpen.value = visible
  if (!visible) emit('saved')
}

async function commitDesk(changes: DeskChange[], edits: DeskEdits, undo: boolean) {
  if (busy.value || !deskInputReady()) throw new Error('请先确认输入并保存当前正文。')
  const editor = field.value
  if (!editor) throw new Error('请重新打开当前正文。')
  busy.value = deskLocked.value = true
  editor.readOnly = true
  let saved: DeskChange[] | undefined
  try {
    await withSavedDraft(async () => {
      const result = await deskApi.batch(changes, undo)
      const revisions = new Map(result.value.map(({ chapterId, revision }) => [chapterId, revision]))
      saved = changes.map((change) => ({ ...change, revision: revisions.get(change.chapterId)! }))
      const updated = saved.find(({ chapterId }) => chapterId === props.chapter.id)
      if (updated) {
        const position = deskPosition(livePosition(), edits.get(updated.chapterId) ?? [], undo)
        const direction = editor.selectionDirection
        queue.stopTimer()
        queue = newQueue({ body: updated.after, revision: updated.revision })
        body.value = savedBody = editor.value = updated.after
        savedRevision.value = updated.revision
        editor.setSelectionRange(position.selectionStart, position.selectionEnd, direction)
        editor.scrollTop = position.scrollTop
        lastPosition = position
        returningPosition = undefined
        updateDeskSelection()
        schedulePosition()
      }
      deskSaved(result.dailyBackupWarning)
    })
    if (!saved) throw new Error('请先确认输入并保存当前正文。')
    return saved
  } finally {
    busy.value = deskLocked.value = false
    editor.readOnly = lockedDraft.value
  }
}

async function showRevisionImpact(event: MouseEvent) {
  const editor = field.value
  if (!editor || busy.value || lockedDraft.value || !await inputCompleted()) return
  const from = event.currentTarget as HTMLElement
  chapterMenu.value?.close()
  const { selectionStart: start, selectionEnd: end } = editor
  if (start === end) { await revisionImpact.value?.show(undefined, undefined, from); return }
  if (!await withSavedDraft(async () => {
    const current = await notebookChapter(props.chapter.id)
    const quote = current?.body.slice(start, end)
    if (!current || current.body !== editor.value || !quote?.trim() || quote.length > impactTextLimit) {
      notice.value = `请选中可试删的一段正文，最多 ${impactTextLimit} 字。`
      return
    }
    const { chapterId, body: before, revision } = current
    await revisionImpact.value?.show({ kind: 'scene', source: { chapterId, start, quote } }, async () => {
      const after = before.slice(0, start) + before.slice(end)
      await commitDesk([{ chapterId, revision, before, after }], new Map([[chapterId, [{ start, end, original: quote, text: '' }]]]), false)
      notice.value = '已从当前草稿删除所选场景。'
    }, from)
  }) && !notice.value) notice.value = '请先保存当前正文。'
}

function notebookVisibility(visible: boolean) {
  notebookOpen.value = visible
  if (!visible) emit('saved')
}

function openNotebook(fromSelection = false, idea?: Idea) {
  if (deskOpen.value && !desk.value?.close()) return
  return notebook.value?.open(fromSelection, idea)
}

function openDesk() {
  if (notebook.value?.isBusy()) return
  notebook.value?.close(false)
  void desk.value?.open()
}

function notebookChapter(id: string) {
  return local.bookSearchChapter(props.chapter.workId, id, props.chapter.generation)
}

async function notebookSelection() {
  const editor = field.value
  if (!editor || !await withSavedDraft(async () => {})) throw new Error('请先保存当前正文。')
  const { selectionStart: start, selectionEnd: end } = editor
  const chapter = start === end ? null : await notebookChapter(props.chapter.id)
  if (!chapter || chapter.body !== editor.value) throw new Error('请先选中正文中的原句，再处理选区。')
  return { chapter, start, end }
}

async function commitNotebook(command: DraftWrite) {
  const editor = field.value
  if (!editor || busy.value || !deskInputReady()) throw new Error('请先确认输入并保存当前正文。')
  busy.value = deskLocked.value = true
  editor.readOnly = true
  try {
    const ready = await withSavedDraft(async () => {
      const result = await notebookApi.write(props.chapter.workId, command)
      const change = command.change
      if (change && change.chapterId === props.chapter.id && result.value !== null) {
        const position = clampPosition(change.after, livePosition())
        queue.stopTimer()
        queue = newQueue({ body: change.after, revision: result.value })
        body.value = savedBody = editor.value = change.after
        savedRevision.value = result.value
        editor.setSelectionRange(position.selectionStart, position.selectionEnd)
        editor.scrollTop = position.scrollTop
        lastPosition = position
        returningPosition = undefined
        updateDeskSelection()
        schedulePosition()
      }
      deskSaved(result.dailyBackupWarning)
    })
    if (!ready) throw new Error('请先确认输入并保存当前正文。')
  } finally {
    busy.value = deskLocked.value = false
    editor.readOnly = lockedDraft.value
  }
}

function focusDraftChapter(target: SavedSearchChapter, range?: { start: number; end: number }) {
  const editor = field.value
  if (!editor) return
  if (range && editor.value === target.body) showHandoffSelection(editor, range)
  else editor.focus({ preventScroll: true })
  trackPosition()
}

async function jumpNotebook(target: SavedSearchChapter, range?: { start: number; end: number }) {
  if (await withSavedDraft(async () => {
    if (target.chapterId === props.chapter.id) focusDraftChapter(target, range)
    else await props.openDraftChapter(target, range)
  })) return
  throw new Error('请先保存当前正文，再打开原章。')
}

function recordInput() {
  if (!field.value) return
  const value = normalizeBody(field.value.value)
  if (body.value !== value) {
    body.value = value
    notice.value = ''
    emit('change')
  }
  queue.edit(value)
  trackPosition()
}

function input(event: Event) {
  resumeWriting()
  if (!composing.value && !(event as InputEvent).isComposing) recordInput()
}

function startComposition() {
  resumeWriting()
  trackPosition()
  clearTimeout(compositionTimer)
  compositionTimer = undefined
  composing.value = true
  compositionDone ??= new Promise<void>((resolve) => { resolveComposition = resolve })
  queue.setComposing(true)
}

function endComposition() {
  // 等待输入法把最终候选交给文本框，再交给共用保存队列。
  compositionTimer = setTimeout(() => {
    compositionTimer = undefined
    composing.value = false
    recordInput()
    queue.setComposing(false)
    resolveComposition?.()
    resolveComposition = undefined
    compositionDone = undefined
  }, 0)
}

function trackPosition() {
  updateDeskSelection()
  const editor = field.value
  if (!editor || props.source || composing.value || leaving.value || resourcesOpen.value || searchDirection || creationOpen.value || returningPosition) return
  lastPosition = { selectionStart: editor.selectionStart, selectionEnd: editor.selectionEnd, scrollTop: editor.scrollTop }
  schedulePosition()
}

function schedulePosition() {
  clearTimeout(positionTimer)
  if (leaving.value || props.source) return
  positionTimer = setTimeout(() => void storePosition(), 260)
}

async function storePosition() {
  if (queue.status !== 'saved' || recovered.value || props.source) return
  const position = clampPosition(savedBody, lastPosition)
  await local.position({ chapterId: props.chapter.id, revision: queue.savedRevision, ...position }, props.chapter.generation).catch(() => undefined)
}

async function stash(): Promise<boolean> {
  if (stashing) await stashing
  if (body.value === savedBody && !recovered.value) return true
  const copy = { revision: recovered.value?.revision ?? queue.savedRevision, body: body.value }
  if (lastStashed?.body === copy.body && lastStashed.revision === copy.revision) return true
  const action = local.stash({ chapterId: props.chapter.id, ...copy }, props.chapter.generation).then(() => {
    lastStashed = copy
    return true
  }, () => false)
  stashing = action
  return action.finally(() => { if (stashing === action) stashing = undefined })
}

async function inputCompleted() {
  if (compositionTimer !== undefined && compositionDone) {
    await Promise.race([compositionDone, new Promise<void>((resolve) => setTimeout(resolve, 240))])
  }
  if (composing.value) {
    notice.value = '请先在键盘上确认输入的候选词。'
    return false
  }
  return true
}

async function openResources(idea?: Idea, plotId?: string, fromName = false) {
  if (busy.value || resourcesOpen.value || !resources.value || !await inputCompleted()) return
  resumeWriting()
  trackPosition()
  resourceDirection = field.value?.selectionDirection
  selectionText.value = body.value.slice(lastPosition.selectionStart, lastPosition.selectionEnd).trim()
  resourcesOpen.value = true
  resources.value.open(fromName ? 'characters' : plotId ? 'plot' : idea ? 'scenes' : undefined, idea, plotId,
    fromName ? selectionText.value : undefined)
}

function closeResources() {
  returnToManuscript(resourceDirection)
  resourceDirection = undefined
}

async function locateScene(source: NonNullable<SceneCard['source']>) {
  const { location, quote } = source
  if (!await withSavedDraft(async () => {})) throw new Error('请先保存当前正文，再回到原段。')
  if (!location || location.chapterId !== props.chapter.id || location.revision !== queue.savedRevision ||
      body.value.slice(location.start, location.end) !== quote) throw new Error('正文已变化，原文待定位。已保留摘录。')
  lastPosition = { selectionStart: location.start, selectionEnd: location.end, scrollTop: lastPosition.scrollTop }
  resourceDirection = undefined
}

function revealScene() {
  resumeWriting()
  keepCaretVisible()
}

async function openBookSearch() {
  const editor = field.value
  if (!editor || searchDirection || busy.value || !await inputCompleted()) return
  resumeWriting()
  trackPosition()
  searchDirection = editor.selectionDirection
  if (!bookSearch.value?.show()) searchDirection = undefined
}

function closeBookSearch() {
  const direction = searchDirection
  searchDirection = undefined
  returnToManuscript(direction)
}

const openWorkReview = (mode: 'standard' | 'targeted' = 'standard') => act(async () => {
  const editor = field.value
  if (!editor || searchDirection || !await inputCompleted()) return
  if (mode === 'targeted') chapterMenu.value?.close()
  resumeWriting()
  trackPosition()
  searchDirection = editor.selectionDirection
  const opened = await withSavedDraft(async () => {
    if (!review.value?.show(mode)) searchDirection = undefined
  })
  if (!opened) {
    searchDirection = undefined
    if (!notice.value) notice.value = '当前稿尚未保存。请完成保存后再打开作品审查。'
  }
})

const openSandbox = () => act(async () => {
  resumeWriting()
  trackPosition()
  sandboxReload = false
  if (!await withSavedDraft(async () => { await sandbox.value?.show() }) && !notice.value) {
    notice.value = '当前稿尚未保存。请完成保存后再打开剧情沙盘。'
  }
})

function sandboxApplied(ids: string[]) {
  sandboxReload ||= ids.includes(props.chapter.id)
  emit('change')
  notice.value = '已按项合入正式稿。'
}

const closeSandbox = () => act(async () => {
  if (!sandboxReload) { returnToManuscript(); return }
  try {
    const chapter = await local.chapter(props.chapter.id, false)
    if (!chapter) throw new Error('章节已找不到。')
    emit('adopted', chapter, '正式正文已更新，合入前正文可在历史中查看。', backupWarning.value)
  } catch {
    notice.value = '正式正文已合入，编辑器暂未重读。请从目录重新打开该章。'
  }
})

const openWritingTools = (task: WritingTask = 'brainstorm') => act(async () => {
  const editor = field.value
  if (!editor || !creation.value || creationOpen.value || !await inputCompleted()) return
  if (task === 'unblock') chapterMenu.value?.close()
  resumeWriting()
  trackPosition()
  const { selectionStart: start, selectionEnd: end } = lastPosition
  creationDirection = editor.selectionDirection
  if (!await withSavedDraft(async () => {
    const { id: chapterId, workId, volumeId, generation } = props.chapter
    creationOpen.value = true
    void creation.value?.open({ chapterId, workId, volumeId, generation, revision: queue.savedRevision, body: body.value, start, end }, task)
  })) notice.value = '当前稿尚未保存。请完成保存后再打开 AI 创作。'
})

function currentWritingScope(scope: WritingScope) {
  const editor = field.value
  const { workId, id, volumeId, generation } = props.chapter
  return !!editor && !composing.value && !recovered.value && creationOpen.value && scope.workId === workId && scope.chapterId === id &&
    scope.volumeId === volumeId && scope.generation === generation && scope.revision === queue.savedRevision &&
    normalizeBody(editor.value) === scope.body &&
    lastPosition.selectionStart === scope.start && lastPosition.selectionEnd === scope.end
}

async function adoptWriting(adoption: WritingAdoption, scope: WritingScope) {
  if (!currentWritingScope(scope)) throw new Error(staleWriting)
  return writingTools.apply(adoption)
}

function closeWritingTools() {
  const direction = creationDirection
  creationDirection = undefined
  creationOpen.value = false
  returnToManuscript(direction)
}

function openWritingModelSettings(purpose: ModelPurpose = 'writing') {
  void modelSettings.value?.open(purpose)
}

function appliedWriting({ value, dailyBackupWarning }: LibraryWrite<WritingApplied>) {
  creationOpen.value = false
  const outlines = resources.value?.snapshot() ?? props.chapter.outlines
  if (value.type === 'chapter') {
    const position = { selectionStart: value.start, selectionEnd: value.end, scrollTop: lastPosition.scrollTop }
    emit('adopted', { ...props.chapter, draft: undefined, body: value.body, revision: value.revision, position, outlines },
      '已采用片段，采用前正文已留存。', dailyBackupWarning)
  } else {
    emit('adopted', { ...props.chapter, draft: undefined, body: body.value, revision: queue.savedRevision, position: lastPosition,
      outlines: { ...outlines, [value.level]: value.outline } }, `已保存到${outlineNames[value.level]}。`, dailyBackupWarning)
  }
}

async function saveForAnalysis() {
  if (!await inputCompleted()) throw new Error('请先在键盘上确认输入的候选词。')
  if (!recovered.value) recordInput()
  if (!await save() || queue.status !== 'saved' || body.value !== savedBody || composing.value) {
    throw new Error('当前正文尚未保存。请返回正文完成保存，再分析本章。')
  }
  return queue.savedRevision
}

async function withSavedDraft(action: () => Promise<void>) {
  if (desk.value?.hasDraft()) {
    notice.value = '请先在案头保存参考草稿或放弃改动。'
    return false
  }
  if (!await inputCompleted()) return false
  if (!recovered.value) recordInput()
  if (!await save() || queue.status !== 'saved' || body.value !== savedBody || composing.value) return false
  await action()
  return true
}

const openHistory = () => act(async () => {
  if (!history.value) return
  if (!await withSavedDraft(async () => { await history.value?.open(props.chapter.id) }) && !notice.value) {
    notice.value = '当前稿尚未保存。请完成保存后再打开章节历史。'
  }
})

const openOverview = () => act(async () => {
  resumeWriting()
  trackPosition()
  overviewDirection = field.value?.selectionDirection
  if (!await withSavedDraft(async () => { await overview.value?.open({ id: props.chapter.workId, title: props.workTitle }) }) && !notice.value) {
    notice.value = '当前稿尚未保存。请完成保存后再打开作品概览。'
  }
})

function closeOverview() {
  returnToManuscript(overviewDirection)
  overviewDirection = undefined
}

async function applyRollback(chapter: Chapter, warning?: string) {
  emit('rollback', chapter, warning)
}

function showCollaboration() {
  resumeWriting()
  trackPosition()
  reviewDirection = field.value?.selectionDirection
  reviewDesk.value?.open()
}

function showFormatPreview() {
  resumeWriting()
  trackPosition()
  reviewDirection = field.value?.selectionDirection
  void formatPreview.value?.open(props.chapter.workId, props.chapter.id)
}

function openPublication(view: 'marks' | 'buffer') {
  const editor = field.value
  if (!editor || composing.value) return
  chapterMenu.value?.close()
  resumeWriting()
  trackPosition()
  reviewDirection = editor.selectionDirection
  void publication.value?.open(props.chapter.workId, { id: props.chapter.id, title: props.chapter.title, body: normalizeBody(editor.value) }, view)
}

function openRecords(mode: 'feedback' | 'ledger') {
  if (composing.value) return
  chapterMenu.value?.close()
  void act(async () => {
    if (!await withSavedDraft(async () => emit('records', mode)) && !notice.value) notice.value = '请先保存当前正文，再打开核对。'
  })
}

function openCommunity(mode: 'rooms' | 'discussion') {
  const editor = field.value
  if (!editor || composing.value) return
  chapterMenu.value?.close()
  resumeWriting()
  trackPosition()
  reviewDirection = editor.selectionDirection
  void community.value?.open(mode)
}

function openStoryWorkbench(view: 'release' | 'route') {
  if (composing.value) return
  chapterMenu.value?.close()
  void act(async () => {
    if (!await withSavedDraft(async () => {
      if (view === 'release') await releasePath.value?.open(props.chapter.id)
      else await storyRoute.value?.open()
    }) && !notice.value) notice.value = '请先保存当前正文，再打开核对。'
  })
}

const jumpToPublicationGap = (id: string) => act(async () => {
  if (!await withSavedDraft(async () => emit('publication-jump', id))) closeFormatPreview()
})

function closeFormatPreview() {
  returnToManuscript(reviewDirection)
  reviewDirection = undefined
}

const showReadingProof = () => act(async () => {
  resumeWriting()
  trackPosition()
  reviewDirection = field.value?.selectionDirection
  if (!await withSavedDraft(async () => {
    await readingProof.value?.open(props.chapter.workId, props.chapter.id, lastPosition.selectionStart)
  }) && !notice.value) notice.value = '当前正文尚未保存。请完成保存后再打开阅读。'
})

const showChapterFlow = (tab: 'cut' | 'replay') => act(async () => {
  const editor = field.value
  if (!editor || composing.value) return
  resumeWriting()
  trackPosition()
  reviewDirection = editor.selectionDirection
  await chapterFlow.value?.open({ workId: props.chapter.workId, chapterId: props.chapter.id,
    body: normalizeBody(editor.value), offset: lastPosition.selectionStart }, tab)
})

async function saveChapterFlowDraft<T>(draft: FlowDraft, apply: (revision: number) => Promise<T>): Promise<T> {
  const matches = () => props.chapter.workId === draft.workId && props.chapter.id === draft.chapterId && !!field.value &&
    normalizeBody(field.value.value) === draft.body
  if (!matches()) throw new Error(staleChapterFlow)
  let result: T
  if (!await withSavedDraft(async () => {
    if (!matches()) throw new Error(staleChapterFlow)
    result = await apply(queue.savedRevision)
  })) throw new Error(notice.value || '当前正文尚未保存，请完成保存后重试。')
  return result!
}

const checkChapterFlowSource = (id: string) => act(async () => {
  if (id === props.chapter.id) {
    notice.value = '请结合留版和当前正文核对出处。'
    return
  }
  if (!await withSavedDraft(async () => emit('flow-opened', id, false)) && !notice.value) {
    notice.value = '当前正文尚未保存，请完成保存后重试。'
  }
})

function collaborationApplied(id: string, warning?: string) {
  emit('change')
  if (id === props.chapter.id) reviewedChapter = { id, warning }
}

const closeCollaboration = () => act(async () => {
  const applied = reviewedChapter
  reviewedChapter = undefined
  if (applied) {
    try {
      const chapter = await local.chapter(applied.id, false)
      if (!chapter) throw new Error('章节已找不到。')
      emit('adopted', chapter, '已采纳建议。采纳前正文可在章节历史找回。', applied.warning)
      return
    } catch {
      notice.value = '正式稿已采纳建议，编辑器暂未重读。请从目录重新打开该章。'
    }
  }
  closeFormatPreview()
})

async function selectedEvidence(position = lastPosition): Promise<TextSelection> {
  if (!await inputCompleted()) throw new Error('请先确认键盘上的候选词。')
  const { selectionStart: start, selectionEnd: end } = clampPosition(body.value, position)
  if (!body.value.slice(start, end).trim()) throw new Error('请先从正文选中完整原句。')
  if (!await save()) throw new Error('请先保存当前正文，再登记出处。')
  return { chapterId: props.chapter.id, revision: queue.savedRevision, start, end }
}

function selectedParagraph() {
  const { start, end } = paragraphSelection(body.value, lastPosition.selectionStart, lastPosition.selectionEnd)
  return selectedEvidence({ ...lastPosition, selectionStart: start, selectionEnd: end })
}

async function jump(request: SourceRequest) {
  if (!await save()) throw new Error('请先保存当前正文，再打开原出处。')
  await props.jump(request, clampPosition(body.value, lastPosition), focused.value)
}

function returnToManuscript(direction?: HTMLTextAreaElement['selectionDirection']) {
  const editor = field.value
  if (!editor) return
  const position = clampPosition(body.value, lastPosition)
  returningPosition = position
  editor.focus({ preventScroll: true })
  editor.setSelectionRange(position.selectionStart, position.selectionEnd, direction)
  editor.scrollTop = position.scrollTop
  resourcesOpen.value = false
}

function resumeWriting() { returningPosition = undefined }

async function save(retry = false) {
  if (lockedDraft.value) return false
  if (stashing) await stashing
  if (recovered.value) {
    if (!retry) return false
    queue.edit(body.value)
  }
  const ok = await queue.flush(retry)
  if (ok) {
    const copy = lastStashed
    if (retry && copy && body.value === savedBody && queue.status === 'saved') {
      // 作者把正文改回已存版本时，保存队列无需写正文，仍要清除对应的恢复草稿。
      await local.discardDraft({ chapterId: props.chapter.id, ...copy }, props.chapter.generation)
      if (lastStashed === copy) {
        lastStashed = undefined
        recovered.value = undefined
      }
    }
    await storePosition()
  } else await stash()
  return ok
}

async function act(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try { await action() }
  catch (error) { notice.value = message(error, '本机书库暂时无法读写。请稍后重试。') }
  finally { busy.value = false }
}

const saveNow = () => act(async () => {
  if (!await inputCompleted()) return
  field.value?.blur()
  if (await save(true) && queue.status === 'saved' && !composing.value) notice.value = '已手动保存。'
})

const leave = (prepare: () => Promise<boolean>) => act(async () => {
  if (!await inputCompleted()) return
  const editor = field.value
  if (!editor) return
  if (!lockedDraft.value && (!recovered.value || normalizeBody(editor.value) !== body.value)) recordInput()
  // 关闭输入窗口要与最终正文快照衔接，并涵盖光标落库和父页面的目录读取。
  leaving.value = true
  editor.readOnly = true
  clearTimeout(positionTimer)
  try {
    editor.blur()
    if (await prepare()) await props.leave()
  } finally {
    leaving.value = false
    if (field.value === editor) editor.readOnly = lockedDraft.value
  }
})

const back = () => {
  if (chapterMenu.value?.close()) return
  if (notebookOpen.value) {
    if (!notebook.value?.isBusy()) notebook.value?.close()
    return
  }
  if (desk.value?.close()) return
  return props.source ? act(props.leave) : leave(async () => {
    if (await save()) return true
    notice.value = '当前草稿还未写入正文。可重试、另存，或保留草稿后返回目录。'
    return false
  })
}

const confirmSource = () => act(async () => {
  const editor = field.value
  if (!editor || !props.source?.reselect) return
  const selection = await selectedEvidence({ selectionStart: editor.selectionStart, selectionEnd: editor.selectionEnd, scrollTop: editor.scrollTop })
  const change = { action: 'reselect' as const, workId: props.chapter.workId, id: props.source.source.id, selection }
  const result = props.source.kind === 'world'
    ? await local.changeWorldSource({ ...change, entryId: props.source.entryId }, props.chapter.generation)
    : await local.changeOccurrence(change, props.chapter.generation)
  backupWarning.value = result.warning ?? ''
  emit('change')
  await props.leave()
})

const keepAndBack = () => leave(async () => {
  if (await stash()) return true
  notice.value = '未能保存到本机草稿区。可用系统文件选择器另存一份。'
  return false
})

const exportDraft = () => act(async () => {
  if (composing.value) {
    notice.value = '请先在键盘上确认输入的候选词。'
    return
  }
  const name = props.chapter.title.replace(/[\\/:*?"<>|]/gu, '－')
  if (await local.exportDraft(`${name}（草稿）.txt`, body.value)) notice.value = '草稿已另存为 UTF-8 文本。'
})

const discardDraft = () => leave(async () => {
  if (!recovered.value) return false
  await local.discardDraft({ chapterId: props.chapter.id, ...recovered.value }, props.chapter.generation)
  recovered.value = undefined
  body.value = savedBody
  if (field.value) field.value.value = savedBody
  discard.value?.close()
  return true
})

async function suspend() {
  if (props.source) return
  void resources.value?.suspend()
  if (recovered.value && queue.status === 'saved') {
    await stash()
    return
  }
  let ok = await queue.flushCompleted()
  if (!ok && queue.status === 'pending') ok = await queue.flushCompleted()
  if (ok) await storePosition()
  else await stash()
}

function keepCaretVisible() {
  cancelAnimationFrame(positionFrame)
  positionFrame = requestAnimationFrame(() => {
    const editor = field.value
  if (!editor || resourcesOpen.value || searchDirection || creationOpen.value || document.activeElement !== editor || !editor.clientHeight) return
    if (returningPosition) {
      // 键盘重新出现时视口还会缩放，直到作者重新交互都保留资料打开前的正文位置。
      editor.scrollTop = returningPosition.scrollTop
      return
    }
    const mirror = document.createElement('div')
    const marker = document.createElement('span')
    mirror.className = 'manuscript-text caret-mirror'
    mirror.style.width = `${editor.clientWidth}px`
    marker.textContent = '\u200b'
    const offset = props.source ? editor.selectionStart : editor.selectionEnd
    mirror.append(editor.value.slice(0, offset), marker, editor.value.slice(offset))
    editor.parentElement?.append(mirror)
    const row = marker.getBoundingClientRect().top - mirror.getBoundingClientRect().top
    const line = Number.parseFloat(getComputedStyle(editor).lineHeight)
    if (row < editor.scrollTop) editor.scrollTop = row
    else if (row + line > editor.scrollTop + editor.clientHeight) editor.scrollTop = row + line - editor.clientHeight + 12
    mirror.remove()
  })
}

onMounted(async () => {
  await nextTick()
  if (field.value) {
    const editor = field.value
    editor.value = body.value
    const position = clampPosition(body.value, props.chapter.position)
    const anchor = props.source?.source.location
    if (props.restoredPosition) returningPosition = position
    if (props.source) editor.focus({ preventScroll: true })
    editor.setSelectionRange(anchor?.start ?? position.selectionStart,
      anchor?.end ?? (props.source ? position.selectionStart : position.selectionEnd))
    editor.scrollTop = position.scrollTop
    if (anchor && props.source) keepCaretVisible()
    if (props.initialReadingFocus !== undefined) {
      // 等已保存的编辑位置恢复后，再把焦点放到本次听校指定的原段。
      if (props.initialReadingFocus) showHandoffSelection(editor, props.initialReadingFocus)
      else editor.focus({ preventScroll: true })
      trackPosition()
    }
  }
  window.visualViewport?.addEventListener('resize', keepCaretVisible)
  document.addEventListener('selectionchange', updateDeskSelection)
  window.addEventListener('resize', keepCaretVisible)
  if (props.initialScene) {
    await openResources(props.initialScene)
    emit('scene-opened')
  }
  if (props.initialPlot) {
    await openResources(undefined, props.initialPlot)
    emit('plot-opened')
  }
})

onBeforeUnmount(() => {
  queue.stopTimer()
  clearTimeout(positionTimer)
  clearTimeout(compositionTimer)
  cancelAnimationFrame(positionFrame)
  window.visualViewport?.removeEventListener('resize', keepCaretVisible)
  document.removeEventListener('selectionchange', updateDeskSelection)
  window.removeEventListener('resize', keepCaretVisible)
})

const unlocatedHandoff = ref(false)
let handoffRequest = 0
watch(() => props.handoffFocus, async (note) => {
  const request = ++handoffRequest
  if (!note || note.source.chapterId !== props.chapter.id) return
  await nextTick()
  const manuscript = body.value
  const location = await locateHandoff(manuscript, note.source)
  if (request !== handoffRequest) return
  const editor = field.value
  if (!location || !editor || editor.value !== manuscript) {
    unlocatedHandoff.value = true
    return
  }
  unlocatedHandoff.value = false
  resumeWriting()
  showHandoffSelection(editor, location)
  trackPosition()
}, { immediate: true })

async function openHandoff(note: HandoffNote) {
  if (!await withSavedDraft(async () => props.openHandoff(note))) {
    throw new Error('请先处理当前正文，再打开停笔便签。')
  }
}

async function writeHandoff(text: string, expected?: HandoffNote, done = false) {
  const editor = field.value
  if (!editor) return
  const position = { selectionStart: editor.selectionStart, selectionEnd: editor.selectionEnd, scrollTop: editor.scrollTop }
  if (expected && !done && position.selectionStart === position.selectionEnd) throw new Error('请先选中新原句。')
  if (!await withSavedDraft(async () => {
    const source = done ? expected!.source : await handoffSource(props.chapter.id, body.value, position)
    const note = { id: expected?.id ?? crypto.randomUUID(), text, createdAt: expected?.createdAt ?? Date.now(), done, source }
    await props.writeHandoff({ expected, note, revision: queue.savedRevision })
    unlocatedHandoff.value = false
  })) throw new Error('请先处理当前正文，再保存便签。')
}

function hasUnsavedDraft() { return queue.status !== 'saved' || composing.value || Boolean(recovered.value) }

function canAutoSync() {
  return queue.status === 'saved' && !composing.value && !busy.value && !leaving.value &&
    !recovered.value && !deskOpen.value && !notebookOpen.value && !resourcesOpen.value && !props.source && !document.querySelector('dialog[open]')
}

async function withAutoCommit(action: () => Promise<SyncResult>) {
  if (!canAutoSync()) return { kind: 'pending', message: '本机正在编辑，保存后可继续同步。' } as const
  // 只在本机提交阶段锁住编辑器，网络传输期间可以继续写作。
  busy.value = leaving.value = true
  try { return await action() }
  finally { busy.value = leaving.value = false }
}

function livePosition() {
  const editor = field.value
  return editor ? { selectionStart: editor.selectionStart, selectionEnd: editor.selectionEnd, scrollTop: editor.scrollTop } : lastPosition
}

const backToSync = () => act(async () => {
  if (await withSavedDraft(async () => props.showSync())) return
  notice.value = '请先处理当前稿，再打开同步。'
})

defineExpose({ back, backToSync, suspend, focusManuscript: returnToManuscript, canAutoSync, hasUnsavedDraft, withAutoCommit,
  livePosition, openNotebook })
const typography = ref<InstanceType<typeof EditorTypography>>()
</script>

<template>
  <section class="writing-page" :class="{ 'with-writing-desk': deskOpen || notebookOpen }" aria-label="章节写作">
    <header class="chapter-header">
      <div class="chapter-top" :class="{ 'chapter-top-search': !source }">
        <h1 v-if="source" class="source-chapter-title">{{ chapter.title }}</h1>
        <h1 v-else><button class="chapter-key" type="button" :aria-label="`打开目录 · ${chapter.title}`" :disabled="busy" @pointerdown.prevent @click="back">
          <span aria-hidden="true" class="chevron">‹</span><span>{{ chapter.title }}</span>
        </button></h1>
        <button v-if="!source" type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy"
          @pointerdown.prevent @click="openBookSearch">查全书</button>
        <button v-if="source" class="quiet-button" type="button" :disabled="busy" @pointerdown.prevent @click="back">‹ 返回原稿</button>
        <button v-else class="ink-button" type="button" :disabled="busy || lockedDraft" @pointerdown.prevent @click="saveNow">{{ troubled ? '重试保存' : '保存' }}</button>
      </div>
      <div class="chapter-status">
        <span v-if="!source && syncStatus" role="status">{{ syncLabels[syncStatus] }}</span>
        <button v-if="!source && (syncFailure || syncStatus === 'conflict')" type="button" class="quiet-button"
          :disabled="syncBusy || busy" @pointerdown.prevent @click="retrySync">
          {{ syncStatus === 'conflict' ? '处理冲突' : '重试同步' }}
        </button>
        <small v-if="!source && syncFailure" role="status">{{ syncFailure }}</small>
        <span :class="{ 'save-problem': troubled }" role="status">{{ statusText }}</span>
        <span v-if="!focused && !source" class="word-count">{{ count }} 字</span>
        <button v-if="!source && focused" type="button" class="quiet-button focus-button" :aria-pressed="focused"
          @click="focused = false">退出专注</button>
        <button v-if="source?.reselect" type="button" class="ink-button resources-button" :disabled="busy"
          @pointerdown.prevent @click="confirmSource">确认新出处</button>
      </div>
      <nav v-if="!source && !focused" class="chapter-tools" aria-label="写作工具">
        <button type="button" class="quiet-button" :aria-expanded="deskOpen" :disabled="busy || lockedDraft"
          @pointerdown.prevent @click="openDesk">写作案头</button>
        <button type="button" class="quiet-button" aria-haspopup="dialog" :aria-expanded="resourcesOpen"
          :disabled="busy" @pointerdown.prevent @click="openResources()">资料</button>
        <button type="button" class="quiet-button" aria-haspopup="dialog" :aria-expanded="creationOpen"
          :disabled="busy" @pointerdown.prevent @click="openWritingTools()">AI 创作</button>
        <ActionMenu ref="chapterMenu" class="publication-chapter-menu" label="章节菜单">
          <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="typography?.open()">正文排版</button>
          <section class="action-menu-group" aria-label="写作">
            <h2>写作</h2>
            <button type="button" class="quiet-button" :aria-pressed="focused" @click="focused = true">专注</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openOverview">作品概览</button>
            <button type="button" class="quiet-button" :aria-expanded="notebookOpen" :disabled="busy || lockedDraft" @pointerdown.prevent @click="openNotebook()">待补与弃稿</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openWritingTools('unblock')">带条件解卡</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="workflow?.open()">AI 工作流</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openStoryWorkbench('route')">日期与地图</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openSandbox">剧情沙盘</button>
          </section>
          <section class="action-menu-group" aria-label="审查与修订">
            <h2>审查与修订</h2>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openWorkReview()">作品审查</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openWorkReview('targeted')">定向点评</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showCollaboration">协作审阅</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showFormatPreview">格式预览</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showReadingProof">阅读与听校</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showChapterFlow('cut')">章节试切</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showRevisionImpact">改稿影响</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="showChapterFlow('replay')">码字回放</button>
            <button type="button" class="quiet-button" aria-label="章节历史" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openHistory">历史</button>
          </section>
          <section class="action-menu-group" aria-label="连载">
            <h2>连载</h2>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openPublication('marks')">发稿留版</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openPublication('buffer')">存稿日历</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openStoryWorkbench('release')">追更与补档</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openRecords('feedback')">读者反馈</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="openRecords('ledger')">收入账本</button>
          </section>
          <section class="action-menu-group" aria-label="作者社区">
            <h2>作者社区</h2>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openCommunity('rooms')">拼字房</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="openCommunity('discussion')">作者讨论</button>
          </section>
        </ActionMenu>
      </nav>
    </header>
    <EditorTypography ref="typography" :default-size="18" :default-spacing="1.88" :excerpt="body" />
    <HandoffPanel v-if="!source" :notes="handoffNotes" :current="handoffFocus" :unlocated="unlocatedHandoff"
      :disabled="busy" :leave="writeHandoff" :open="openHandoff"
      :done="(note) => writeHandoff(note.text, note, true)" :reselect="(note) => writeHandoff(note.text, note)"
      @dismiss="emit('dismissHandoff')" />
    <div v-if="troubled || notice || backupWarning" class="draft-notice">
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-else-if="lockedDraft">本机正文在草稿产生后发生变化。可查看已存正文或另存这份草稿。</p>
      <p v-else-if="recovered">已找回上次未提交的文字，可重试保存到正文。</p>
      <p v-if="backupWarning" class="error" role="alert">{{ backupWarning }}</p>
      <div v-if="troubled" class="actions">
        <button type="button" :disabled="busy" @click="exportDraft">另存草稿</button>
        <button type="button" :disabled="busy" @pointerdown.prevent @click="keepAndBack">保留草稿并返回</button>
      </div>
      <details v-if="lockedDraft">
        <summary>查看已存正文</summary>
        <pre>{{ chapter.body || '（空章）' }}</pre>
        <button type="button" @click="discard?.showModal()">使用已存正文</button>
      </details>
    </div>
    <div class="manuscript">
      <p v-if="!focused" class="manuscript-context">{{ workTitle }} <span aria-hidden="true">／</span> {{ chapter.volumeTitle }}</p>
      <div v-if="!source && deskSelection && !deskOpen && !notebookOpen" class="desk-selection-actions" aria-label="选区写作工具">
        <button type="button" class="quiet-button" :disabled="busy || lockedDraft" @pointerdown.prevent @click="openResources(undefined, undefined, true)">人物资料</button>
        <button type="button" class="quiet-button" :disabled="busy || lockedDraft" @pointerdown.prevent @click="desk?.open('proof', true)">纠错选区</button>
        <button type="button" class="quiet-button" :disabled="busy || lockedDraft" @pointerdown.prevent @click="desk?.open('replace', true)">查找替换选区</button>
        <button type="button" class="quiet-button" :disabled="busy || lockedDraft" @pointerdown.prevent @click="openNotebook(true)">待补或移入弃稿盒</button>
      </div>
      <textarea ref="field" class="manuscript-text" aria-label="章节正文" placeholder="从这里续写正文…" :readonly="!!source || lockedDraft || leaving || deskLocked"
        autocapitalize="off" autocomplete="off" spellcheck="false"
        @input="input" @compositionstart="startComposition" @compositionend="endComposition" @focus="desk?.manuscriptFocused()"
        @pointerdown="resumeWriting" @keydown="resumeWriting" @wheel="resumeWriting"
        @select="trackPosition" @scroll="trackPosition" @keyup="trackPosition" @click="trackPosition" @blur="trackPosition"
        @keydown.ctrl.s.prevent="!source && saveNow()" @keydown.meta.s.prevent="!source && saveNow()"></textarea>
    </div>
    <CommunityDialog v-if="!source" ref="community" mobile :api="communityApi" :chapter-id="chapter.id" :word-count="count" @closed="closeFormatPreview" />
    <WritingDesk v-if="!source" ref="desk" mobile :api="deskApi" :work-id="chapter.workId" :chapter-id="chapter.id"
      :blocked="busy || lockedDraft || leaving" :manuscript="() => field" :current="() => ({ body, revision: queue.savedRevision })"
      :prepare="() => withSavedDraft(async () => {})" :input-ready="deskInputReady" :commit="commitDesk"
      @visibility="deskVisibility" @saved="deskSaved" />
    <DraftNotebook v-if="!source" ref="notebook" mobile :api="notebookApi" :work-id="chapter.workId"
      :blocked="busy || lockedDraft || leaving" :chapter="notebookChapter" :selection="notebookSelection"
      :ideas="async () => (await local.listIdeas(chapter.workId, chapter.generation)).ideas"
      :people="async () => (await local.ideaTargets(chapter.workId, chapter.generation)).characters"
      :commit="commitNotebook" :jump="jumpNotebook" @visibility="notebookVisibility" @close="returnToManuscript" />
    <dialog ref="discard" aria-labelledby="discard-heading">
      <h2 id="discard-heading">使用已存正文</h2>
      <p>待恢复草稿将从本机草稿区移除。可先另存草稿文件。</p>
      <div class="actions"><button type="button" @click="discard?.close()">取消</button><button type="button" class="ink-button" @click="discardDraft">确认使用已存正文</button></div>
    </dialog>
    <BookSearch v-if="!source" ref="bookSearch" mobile :work-id="chapter.workId" :work-title="workTitle" :qa="qa" :blind="blind"
      :chapters="(query) => local.bookSearchChapters(chapter.workId, query, chapter.generation)"
      :chapter="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)" @close="closeBookSearch" @settings="openWritingModelSettings('qa')" />
    <ModelSettingsDialog ref="modelSettings" :api="models" @closed="workflow?.refreshModels()" />
    <WorkflowPanel v-if="!source" ref="workflow" mobile :definitions="workflowApi" :models="models" :knowledge="knowledge" :review="reviewApi"
      :owner="{ workId: chapter.workId, chapterId: chapter.id, generation: chapter.generation }"
      :title="chapter.title" :volume-id="chapter.volumeId" :save="saveForAnalysis"
      :chapter="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)"
      @settings="openWritingModelSettings" @roleplay="openWritingTools('roleplay')" @change="emit('change')" @warning="backupWarning = $event" />
    <WorkReviewPanel v-if="!source" ref="review" mobile :work-id="chapter.workId" :chapter-id="chapter.id" :volume-id="chapter.volumeId"
      :api="reviewApi" :chapter="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)"
      @close="closeBookSearch" @settings="openWritingModelSettings('review')" @warning="backupWarning = $event" />
    <StorySandbox v-if="!source" ref="sandbox" mobile :api="storySandbox" :chapter-id="chapter.id" @closed="closeSandbox"
      @applied="sandboxApplied" @warning="backupWarning = $event" />
    <CollaborationDialog v-if="!source" ref="reviewDesk" :api="collaborationApi"
      :local-work="{ id: chapter.workId, title: workTitle, chapterId: chapter.id }"
      :run-after-save="withSavedDraft" @applied="collaborationApplied" @closed="closeCollaboration" />
    <FormatPreview v-if="!source" ref="formatPreview" :api="collaborationApi" :records="notebookApi.records" :publication="publicationApi"
      @closed="closeFormatPreview" @retained="deskSaved" />
    <PublicationDesk v-if="!source" ref="publication" mobile :api="publicationApi"
      @closed="closeFormatPreview" @saved="deskSaved" @jump="jumpToPublicationGap" />
    <RevisionImpactDialog v-if="!source" ref="revisionImpact" mobile :state="() => flowApi.state(chapter.workId)"
      :chapter="notebookChapter" :jump="jumpNotebook" :save="(record) => revisionImpactApi.save(chapter.workId, record)" @saved="deskSaved" />
    <ReleasePathDialog v-if="!source" ref="releasePath" mobile :state="() => flowApi.state(chapter.workId)"
      :rescue="async (request) => { await revisionImpact?.showReadingRescue(request) }" />
    <StoryRouteDialog v-if="!source" ref="storyRoute" mobile :state="() => flowApi.state(chapter.workId)" :api="routeApi" @saved="deskSaved" />
    <ChapterFlow v-if="!source" ref="chapterFlow" mobile :api="flowApi" :desk="deskApi" :voice="mobileProofVoice"
      :save-draft="saveChapterFlowDraft" @close="closeFormatPreview"
      @applied="result => emit('flow-opened', result.chapterId, true, result.warning)"
      @recovered="result => emit('flow-opened', chapter.id, true, result.warning, result)"
      @check="checkChapterFlowSource" />
    <ReadingProof v-if="!source" ref="readingProof" mobile :api="collaborationApi" :desk="deskApi" :voice="mobileProofVoice"
      :people="async () => (await local.listCharacters(chapter.workId, chapter.generation)).people"
      :scenes="async (id) => (await local.listScenes({ workId: chapter.workId, chapterId: id }, chapter.generation)).cards"
      :current="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)" :navigate="openReadingChapter"
      @closed="closeFormatPreview" @saved="deskSaved" />
    <ChapterHistory v-if="!source" ref="history" mobile :api="historyApi" :run-after-save="withSavedDraft" :apply-rollback="applyRollback"
      @retained="emit('change')" />
    <WorkOverview v-if="!source" ref="overview" mobile :api="overviewApi" @closed="closeOverview"
      @goals-saved="emit('change')" @warning="backupWarning = $event" />
    <WritingResources v-if="!source" ref="resources" :chapter="chapter" :work-title="workTitle" :selection-text="selectionText"
      :selection="selectedEvidence" :paragraph="selectedParagraph" :jump="jump" :locate-scene="locateScene" :save-for-analysis="saveForAnalysis" :saved-revision="savedRevision"
      @close="closeResources" @reveal-scene="revealScene" @settings="openWritingModelSettings"
      @change="emit('change')" @warning="backupWarning = $event" />
    <WritingToolsPanel v-if="!source" ref="creation" mobile :api="writingTools" :work-title="workTitle" :volume-title="chapter.volumeTitle"
      :current="currentWritingScope" :adopt="adoptWriting"
      :chapters="(query) => local.bookSearchChapters(chapter.workId, query, chapter.generation)"
      :chapter="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)"
      @close="closeWritingTools" @applied="appliedWriting" @settings="openWritingModelSettings" />
  </section>
</template>
