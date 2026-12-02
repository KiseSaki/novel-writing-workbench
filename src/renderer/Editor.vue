<script setup lang="ts">
import HandoffPanel from '../shared/HandoffPanel.vue'
import { handoffSource, locateHandoff, showHandoffSelection } from '../shared/handoff'
import type { HandoffNote } from '../shared/handoff'
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import type { AnalysisDecision } from '../shared/chapter-analysis'
import { clampPosition, countBodyWords, normalizeBody, outlineLevels } from '../shared/library'
import type {
  Chapter, ChapterSource, ChapterTransfer, DirectoryChange, DirectoryTitleChange, Idea, LibraryWrite, OccurrenceKind,
  OpenedDesk, OutlineLevel, TitledItem, WorldEndpoint, WritingLayout, WritingPosition,
} from '../shared/library'
import AnalysisDialogs from './AnalysisDialogs.vue'
import AnalysisPanel from './AnalysisPanel.vue'
import KnowledgePanel from '../shared/KnowledgePanel.vue'
import PlotPanel from '../shared/PlotPanel.vue'
import StorySandbox from '../shared/StorySandbox.vue'
import { paragraphSelection } from '../shared/plot'
import BookSearch from '../shared/BookSearch.vue'
import ActionMenu from '../shared/ActionMenu.vue'
import EditorTypography from '../shared/EditorTypography.vue'
import WorkReviewPanel from '../shared/WorkReviewPanel.vue'
import CollaborationDialog from '../shared/CollaborationDialog.vue'
import FormatPreview from '../shared/FormatPreview.vue'
import PublicationDesk from '../shared/PublicationDesk.vue'
import ReaderRecordsDialog from '../shared/ReaderRecordsDialog.vue'
import CommunityDialog from '../shared/CommunityDialog.vue'
import ReadingProof from '../shared/ReadingProof.vue'
import ChapterFlow from '../shared/ChapterFlow.vue'
import RevisionImpactDialog from '../shared/RevisionImpactDialog.vue'
import ReleasePathDialog from '../shared/ReleasePathDialog.vue'
import StoryRouteDialog from '../shared/StoryRouteDialog.vue'
import { impactTextLimit, previewFactImpact } from '../shared/revision-impact'
import { staleChapterFlow } from '../shared/chapter-flow'
import type { FlowDraft } from '../shared/chapter-flow'
import { locateProofing, staleProof } from '../shared/reading-proof'
import type { ProofTarget } from '../shared/reading-proof'
import WorkflowPanel from '../shared/WorkflowPanel.vue'
import type { ModelPurpose } from '../shared/model-catalog'
import type { WritingTask } from '../shared/writing-tools'
import WritingToolsPanel from '../shared/WritingToolsPanel.vue'
import WritingDesk from '../shared/WritingDesk.vue'
import DraftNotebook from '../shared/DraftNotebook.vue'
import type { DraftWrite } from '../shared/draft-notebook'
import type { SavedSearchChapter } from '../shared/book-search'
import { staleWriting } from '../shared/writing-tools'
import { deskPosition, readDeskChanges, readDeskRecord } from '../shared/writing-desk'
import type { DeskApi, DeskChange, DeskEdits } from '../shared/writing-desk'
import type { WritingAdoption, WritingApplied, WritingScope } from '../shared/writing-tools'
import CharacterPanel from './CharacterPanel.vue'
import ChapterHistory from '../shared/ChapterHistory.vue'
import Directory from './Directory.vue'
import ScenePanel from './ScenePanel.vue'
import WorldPanel from './WorldPanel.vue'
import WorkOverview from '../shared/WorkOverview.vue'
import WritingResources from './WritingResources.vue'
import { SaveQueue } from './save-queue'
import type { SaveStatus } from './save-queue'

const props = defineProps<{ initial: OpenedDesk; initialBackupWarning: string }>()
const emit = defineEmits<{ plan: [work: TitledItem]; work: [id: string]; saved: [id: string]; dirty: [id: string] }>()
const api = window.workbench
const chapter = shallowRef(props.initial.chapter)
const directory = shallowRef(props.initial.directory)
const desk = ref<InstanceType<typeof WritingDesk>>()
const deskOpen = ref(false)
const notebook = ref<InstanceType<typeof DraftNotebook>>()
const notebookOpen = ref(false)
const outlines = shallowRef(props.initial.outlines)
const layout = shallowRef(props.initial.layout)
let savedLayout = props.initial.layout
const compact = window.matchMedia('(max-width: 1040px)')
const compactDirectory = ref(compact.matches)
const directoryRevealed = ref(false)
const showDirectory = computed(() => !layout.value.focused && layout.value.directory &&
  (!compactDirectory.value || directoryRevealed.value))
const showResources = computed(() => !layout.value.focused && layout.value.resources && !deskOpen.value && !notebookOpen.value)
const resources = ref<InstanceType<typeof WritingResources> | null>(null)
const outlineVersion = ref(0)
const characterPanel = ref<InstanceType<typeof CharacterPanel> | null>(null)
const scenePanel = ref<InstanceType<typeof ScenePanel> | null>(null)
const worldPanel = ref<InstanceType<typeof WorldPanel> | null>(null)
const resourceMode = ref<OutlineLevel | 'characters' | 'scenes' | 'world' | 'analysis' | 'knowledge' | 'creation'>('chapter')
const creation = ref<InstanceType<typeof WritingToolsPanel>>()
const resourceLabels = { chapter: '章纲', volume: '卷纲', work: '总纲' }
const isOutline = computed(() => resourceMode.value === 'chapter' || resourceMode.value === 'volume' || resourceMode.value === 'work')
const characterRefresh = ref(0)
const sceneRefresh = ref(0)
const worldRefresh = ref(0)
const referenceRefresh = ref(0)
const textarea = ref<HTMLTextAreaElement | null>(null)
const bookSearch = ref<InstanceType<typeof BookSearch>>()
const workReview = ref<InstanceType<typeof WorkReviewPanel>>()
const collaboration = ref<InstanceType<typeof CollaborationDialog>>()
const formatPreview = ref<InstanceType<typeof FormatPreview>>()
const publication = ref<InstanceType<typeof PublicationDesk>>()
const recordsDialog = ref<InstanceType<typeof ReaderRecordsDialog>>()
const community = ref<InstanceType<typeof CommunityDialog>>()
const readingProof = ref<InstanceType<typeof ReadingProof>>()
const chapterFlow = ref<InstanceType<typeof ChapterFlow>>()
const revisionImpact = ref<InstanceType<typeof RevisionImpactDialog>>()
const releasePath = ref<InstanceType<typeof ReleasePathDialog>>()
const storyRoute = ref<InstanceType<typeof StoryRouteDialog>>()
provide(previewFactImpact, async (change, apply) => {
  await revisionImpact.value?.show(change, apply)
})
let reviewedChapter: { id: string; warning?: string } | undefined
const workflow = ref<InstanceType<typeof WorkflowPanel>>()
let searchPosition: (WritingPosition & { direction: HTMLTextAreaElement['selectionDirection'] }) | undefined
const body = ref(chapter.value.body)
const saveStatus = ref<SaveStatus>('saved')
const composing = ref(false)
const frozen = ref(false)
const notice = ref('')
const outlineSaveNotice = '大纲尚未保存，请在资料栏重试。'
const resourceEditNotices = {
  world: '世界设定有未保存的编辑，请保存或取消后再操作。',
  characters: '人物档案有未保存的编辑，请保存或取消后再操作。',
}
const editingResource = computed(() => worldPanel.value?.editing ? 'world' : characterPanel.value?.editing ? 'characters' : undefined)
watch(editingResource, (_, previous) => {
  if (previous && notice.value === resourceEditNotices[previous]) notice.value = ''
})
const dailyBackupWarning = ref(props.initialBackupWarning)
const exporting = ref(false)
const busy = ref(false)
const confirmingSave = ref(false)
const dialog = ref<HTMLDialogElement | null>(null)
const history = ref<{ open: (chapterId: string) => Promise<void> } | null>(null)
const overview = ref<InstanceType<typeof WorkOverview> | null>(null)
const analysisDialogs = ref<InstanceType<typeof AnalysisDialogs> | null>(null)
const analysisPanel = ref<InstanceType<typeof AnalysisPanel> | null>(null)
const knowledgePanel = ref<InstanceType<typeof KnowledgePanel> | null>(null)
const analysisOwner = computed(() => ({ workId: chapter.value.workId, chapterId: chapter.value.chapterId }))
let analysisPosition: (WritingPosition & { direction: HTMLTextAreaElement['selectionDirection'] }) | undefined
let overviewDirection: HTMLTextAreaElement['selectionDirection'] | undefined
type TitleForm = DirectoryTitleChange | { kind: 'create-work' }
const titleForm = shallowRef<TitleForm>()
const formTitle = ref('')
const firstVolume = ref('')
const firstChapter = ref('')
const formError = ref('')
const formLabels: Record<TitleForm['kind'], string> = {
  'create-work': '新建作品',
  'add-volume': '新增卷',
  'add-chapter': '新增章',
  'rename-volume': '修改卷名',
  'rename-chapter': '修改章题',
}
let compositionDone: Promise<void> | undefined
let resolveComposition: (() => void) | undefined
let compositionTimer: ReturnType<typeof setTimeout> | undefined
let positionTimer: ReturnType<typeof setTimeout> | undefined
let dialogPosition: WritingPosition | undefined
let resourcesPosition: (WritingPosition & { direction: HTMLTextAreaElement['selectionDirection'] }) | undefined
const plotDialog = ref<HTMLDialogElement>()
const sandbox = ref<InstanceType<typeof StorySandbox>>()
let sandboxReload = false
const sandboxApi = {
  state: () => api.sandbox.state(chapter.value.workId),
  write: (command: Parameters<typeof api.sandbox.write>[1]) => api.sandbox.write(chapter.value.workId, command),
}
const plotPanel = ref<InstanceType<typeof PlotPanel>>()
const plotWork = ref('')
const plotStart = ref<string>()
const historyApi = computed(() => ({ state: (chapterId: string) => api.continuity.state(chapter.value.workId, chapterId),
  save: (write: Parameters<typeof api.continuity.save>[1]) => api.continuity.save(chapter.value.workId, write) }))
const secretsApi = computed(() => {
  const workId = chapter.value.workId
  return { state: () => api.secrets.state(workId), save: (write: Parameters<typeof api.secrets.save>[1]) => api.secrets.save(workId, write) }
})
async function readPlotReference(kind: 'person' | 'entry' | 'scene', id: string, chapterId?: string) {
  const { workId } = chapter.value
  if (kind === 'person') return api.readCharacter(workId, id)
  if (kind === 'entry') return api.readWorldEntry(workId, id)
  return chapterId ? (await api.listScenes({ workId, chapterId })).find((scene) => scene.id === id) : undefined
}
const plotApi = computed(() => {
  const id = chapter.value.workId
  return { state: () => api.plot.state(id), save: (input: Parameters<typeof api.plot.save>[1]) => api.plot.save(id, input),
    sources: (recordId: string) => api.plot.sources(id, recordId) }
})

const sourceVisit = shallowRef<{
  chapterId: string; position: WritingPosition; direction: HTMLTextAreaElement['selectionDirection']; resources: boolean; plot?: boolean; plotRoute?: string
}>()
type SourceVisit = { owner: WorldEndpoint; source: ChapterSource }
const reselecting = shallowRef<SourceVisit>()

const wordCount = computed(() => countBodyWords(body.value))
const currentVolume = computed(() => directory.value.volumes.find(({ id }) => id === chapter.value.volumeId))
const currentEntry = computed(() => currentVolume.value?.chapters.find(({ id }) => id === chapter.value.chapterId))
const chapterTitle = computed(() => currentEntry.value?.title ?? chapter.value.chapterTitle)
const chapterLabel = computed(() => `第${currentEntry.value?.order ?? chapter.value.chapterOrder}章`)
const statusLabels: Record<SaveStatus, string> = {
  saved: '已保存',
  pending: '待保存',
  saving: '保存中…',
  failed: '保存失败',
  conflict: '书库中的正文已更新',
}
const hasIssue = computed(() => saveStatus.value === 'failed' || saveStatus.value === 'conflict')
const statusText = computed(() => {
  if (confirmingSave.value && !hasIssue.value) {
    return composing.value ? '等待确认中文候选…' : '正在确认当前稿…'
  }
  return composing.value ? '正在组词…' : statusLabels[saveStatus.value]
})

function newQueue(opened: Chapter) {
  const source = new SaveQueue(opened.chapterId, opened, async (write) => {
    const result = await api.saveChapter(write)
    dailyBackupWarning.value = result.dailyBackupWarning ?? ''
    if (result.kind === 'saved') {
      characterRefresh.value++
      sceneRefresh.value++
      worldRefresh.value++
    }
    return result
  }, (status) => {
    if (queue !== source) return
    saveStatus.value = status
    if (status === 'saved') {
      schedulePosition()
      emit('saved', opened.workId)
    } else if (status === 'pending') emit('dirty', opened.workId)
  })
  return source
}

let queue: SaveQueue = newQueue(chapter.value)

const deskApi: DeskApi = {
  records: () => api.deskRecords(chapter.value.workId),
  write: (record, expected) => api.writeDeskRecord(chapter.value.workId, readDeskRecord(record), expected && readDeskRecord(expected)),
  chapters: async () => directory.value.volumes.flatMap(({ title: volume, chapters }) =>
    chapters.map(({ id, title }) => ({ id, title, volume }))),
  materials: async () => (await api.listWorldEntries(chapter.value.workId)).map(({ id, name }) => ({ id, title: name })),
  people: async () => (await api.listCharacters(chapter.value.workId)).map(({ name }) => name),
  source: async (kind, chapterId) => {
    const workId = chapter.value.workId
    if (kind === 'material') return (await api.readWorldEntry(workId, chapterId)).description
    const volumeId = directory.value.volumes.find(({ chapters }) => chapters.some(({ id }) => id === chapterId))?.id
    if (!volumeId) throw new Error('参考来源不在当前作品中。')
    if (kind === 'outline') return (await api.readOutline({ workId, volumeId, chapterId, level: 'chapter' })).body
    const source = await api.bookSearchChapter(workId, chapterId)
    if (!source) throw new Error('参考章节已找不到。')
    return source.body
  },
  search: (query) => api.deskSearch(chapter.value.workId, query),
  batch: (changes, undo) => api.writeDeskBatch(chapter.value.workId, readDeskChanges(changes), undo),
}

function deskInputReady() {
  if (!composing.value) return true
  notice.value = '请先在输入法中确认候选词。'
  return false
}

function openWritingDesk() {
  if (!canLeaveResources()) return
  notebook.value?.close(false)
  void desk.value?.open()
}

function notebookVisibility(visible: boolean) {
  notebookOpen.value = visible
  if (!visible) emit('saved', chapter.value.workId)
}

function openNotebook(idea?: Idea) {
  if (!canLeaveResources()) return
  if (deskOpen.value) desk.value?.close()
  const field = textarea.value
  void notebook.value?.open(!idea && !!field && field.selectionStart !== field.selectionEnd, idea)
}

async function openNotebookIdea(idea: Idea) {
  if (!idea.workId || !canLeaveResources()) return
  const workId = idea.workId
  const opened = await afterSave(async () => {
    if (workId === chapter.value.workId && !sourceVisit.value) return
    const owner = await api.listIdeaTargets(workId)
    const first = idea.chapterId ?? owner.chapters[0]?.id
    if (!first) throw new Error('此作品没有可打开的章节。')
    sourceVisit.value = undefined
    await applyOpened(await api.openChapter(workId, first))
  }, '未能打开灵感所属作品，请从书架重试。')
  if (opened) openNotebook(idea)
}

async function notebookSelection() {
  let picked: { chapter: SavedSearchChapter; start: number; end: number } | undefined
  await afterSave(async () => {
    const field = textarea.value
    if (!field || field.selectionStart === field.selectionEnd) return
    const { selectionStart: start, selectionEnd: end } = field
    const saved = await api.bookSearchChapter(chapter.value.workId, chapter.value.chapterId)
    if (saved && saved.body === field.value) picked = { chapter: saved, start, end }
  })
  if (!picked) throw new Error('请先选中正文中的原句，再处理选区。')
  return picked
}

async function commitNotebook(command: DraftWrite) {
  let failure: unknown
  const ready = await afterSave(async () => {
    try {
      const current = chapter.value
      const result = await api.draftNotebook.write(current.workId, command)
      const change = command.change
      const field = textarea.value
      if (change && field && change.chapterId === current.chapterId && result.value !== null) {
        const position = clampPosition(change.after, readPosition(field))
        await applyChapter({ ...current, body: change.after, revision: result.value, position })
      }
      deskSaved(result.dailyBackupWarning)
    } catch (error) { failure = error }
  })
  if (failure) throw failure
  if (!ready) throw new Error('请先确认输入并保存当前正文。')
}

async function jumpNotebook(target: SavedSearchChapter, range?: { start: number; end: number }) {
  if (!await afterSave(async () => {
    if (target.chapterId !== chapter.value.chapterId) await applyOpened(await api.openChapter(target.workId, target.chapterId))
    const field = textarea.value
    if (field && range && field.value === target.body) {
      showHandoffSelection(field, range)
      schedulePosition()
    }
  })) throw new Error('请先保存当前正文，再打开原章。')
}

function deskSaved(warning?: string) {
  dailyBackupWarning.value = warning ?? ''
  emit('dirty', chapter.value.workId)
  emit('saved', chapter.value.workId)
}

function deskVisibility(visible: boolean) {
  deskOpen.value = visible
  if (!visible) emit('saved', chapter.value.workId)
}

async function commitDesk(changes: DeskChange[], edits: DeskEdits, undo: boolean) {
  let saved: DeskChange[] | undefined
  let failure: unknown
  await afterSave(async () => {
    const field = textarea.value
    const current = chapter.value
    try {
      const result = await deskApi.batch(changes, undo)
      const revisions = new Map(result.value.map(({ chapterId, revision }) => [chapterId, revision]))
      saved = changes.map((change) => ({ ...change, revision: revisions.get(change.chapterId)! }))
      const updated = saved.find(({ chapterId }) => chapterId === current.chapterId)
      if (updated && field) {
        const position = deskPosition(readPosition(field), edits.get(updated.chapterId) ?? [], undo)
        const direction = field.selectionDirection
        queue.stopTimer()
        chapter.value = { ...current, body: updated.after, revision: updated.revision, position }
        queue = newQueue(chapter.value)
        body.value = field.value = updated.after
        restorePosition(field, position, direction)
        characterRefresh.value++
        sceneRefresh.value++
        worldRefresh.value++
      }
      deskSaved(result.dailyBackupWarning)
    } catch (error) { failure = error }
  }, '', true)
  if (failure) throw failure
  if (!saved) throw new Error('请先确认输入并保存当前正文。')
  schedulePosition()
  return saved
}

async function showRevisionImpact(event: MouseEvent) {
  const field = textarea.value
  if (!field || !deskInputReady() || !canLeaveResources()) return
  const from = event.currentTarget as HTMLElement
  const { selectionStart: start, selectionEnd: end } = field
  if (start === end) { await revisionImpact.value?.show(undefined, undefined, from); return }
  await afterSave(async () => {
    const current = await api.bookSearchChapter(chapter.value.workId, chapter.value.chapterId)
    const quote = current?.body.slice(start, end)
    if (!current || current.body !== field.value || !quote?.trim() || quote.length > impactTextLimit) {
      notice.value = `请选中可试删的一段正文，最多 ${impactTextLimit} 字。`
      return
    }
    const { chapterId, body: before, revision } = current
    await revisionImpact.value?.show({ kind: 'scene', source: { chapterId, start, quote } }, async () => {
      const after = before.slice(0, start) + before.slice(end)
      await commitDesk([{ chapterId, revision, before, after }], new Map([[chapterId, [{ start, end, original: quote, text: '' }]]]), false)
      notice.value = '已从当前草稿删除所选场景。'
    }, from)
  })
}

function restore(opened: Chapter) {
  const field = textarea.value
  if (!field) return
  field.value = opened.body
  field.focus({ preventScroll: true })
  restorePosition(field, opened.position)
}

function restorePosition(field: HTMLTextAreaElement, saved: WritingPosition, direction?: HTMLTextAreaElement['selectionDirection']) {
  const position = clampPosition(field.value, saved)
  field.setSelectionRange(position.selectionStart, position.selectionEnd, direction)
  field.scrollTop = position.scrollTop
}

function readPosition(field: HTMLTextAreaElement): WritingPosition {
  return { selectionStart: field.selectionStart, selectionEnd: field.selectionEnd, scrollTop: field.scrollTop }
}

function recordInput() {
  const field = textarea.value
  if (!field) return
  const draft = normalizeBody(field.value)
  if (draft !== body.value) notice.value = ''
  body.value = draft
  queue.edit(draft)
  schedulePosition()
}

function input(event: Event) {
  if (!composing.value && !(event as InputEvent).isComposing) recordInput()
}

function startComposition() {
  clearTimeout(compositionTimer)
  composing.value = true
  compositionDone ??= new Promise<void>((resolve) => { resolveComposition = resolve })
  queue.setComposing(true)
}

function endComposition() {
  // 等浏览器把候选的最终 input 事件交给原生文本框。
  compositionTimer = setTimeout(() => {
    recordInput()
    composing.value = false
    queue.setComposing(false)
    resolveComposition?.()
    resolveComposition = undefined
    compositionDone = undefined
    schedulePosition()
  }, 0)
}

function currentPosition(): WritingPosition | undefined {
  const field = textarea.value
  return searchPosition ?? dialogPosition ?? resourcesPosition ?? (field ? readPosition(field) : undefined)
}

function openBookSearch() {
  const field = textarea.value
  if (!field || searchPosition || busy.value || exporting.value) return
  if (composing.value) {
    notice.value = '请先在输入法中确认候选词。'
    return
  }
  searchPosition = resourcesPosition ?? { ...readPosition(field), direction: field.selectionDirection }
  if (!bookSearch.value?.show()) searchPosition = undefined
}

function closeBookSearch() {
  const position = searchPosition
  searchPosition = undefined
  const field = textarea.value
  if (!position || !field) return
  field.focus({ preventScroll: true })
  restorePosition(field, position, position.direction)
  schedulePosition()
}

function openWorkReview() {
  const field = textarea.value
  if (!field || searchPosition || busy.value || exporting.value) return
  searchPosition = resourcesPosition ?? { ...readPosition(field), direction: field.selectionDirection }
  void withSavedDraft(async () => {
    if (!workReview.value?.show()) searchPosition = undefined
  }).then((opened) => { if (!opened) searchPosition = undefined })
}

async function savePosition(position = currentPosition()) {
  const source = queue
  if (!position || source.status !== 'saved' || composing.value) return
  try {
    const saved = await api.savePosition({
      chapterId: chapter.value.chapterId,
      revision: source.savedRevision,
      ...position,
    })
    if (!saved && source === queue && source.status === 'saved') notice.value = '最近写作位置未能保存。'
  } catch {
    if (source === queue) notice.value = '最近写作位置未能保存。'
  }
}

function schedulePosition() {
  clearTimeout(positionTimer)
  if (frozen.value || composing.value || queue.status !== 'saved') return
  positionTimer = setTimeout(() => void savePosition(), 300)
}

async function saveNow() {
  if (composing.value || busy.value || exporting.value) return
  const source = queue
  const saved = await source.flush(true)
  if (saved && source === queue && !busy.value) {
    clearTimeout(positionTimer)
    await savePosition()
  }
}

function shortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || composing.value || resources.value?.composing || event.keyCode === 229) return
  const target = event.target as HTMLElement
  if (target.closest('dialog')) return
  if (event.key === 'Escape' && showResources.value) {
    event.preventDefault()
    if (resourceMode.value === 'creation') { creation.value?.back(); return }
    if (resourceMode.value === 'analysis' && analysisPanel.value?.back()) return
    if (resourceMode.value === 'knowledge' && knowledgePanel.value?.back()) return
    void toggleResources()
    return
  }
  if (event.key === 'Escape' && compactDirectory.value && showDirectory.value) {
    event.preventDefault()
    void toggleDirectory()
    return
  }
  if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (target.closest('.outline-editor')) void retryOutline()
    else void saveNow()
  }
}

function leaveResourcesPosition() {
  resourcesPosition = undefined
}

function rememberWritingPosition() {
  const field = textarea.value
  if (field) resourcesPosition ??= { ...readPosition(field), direction: field.selectionDirection }
}

function resumeWriting() {
  const field = textarea.value
  if (!field) return
  const position = resourcesPosition
  resourcesPosition = undefined
  field.focus({ preventScroll: true })
  if (position) restorePosition(field, position, position.direction)
  schedulePosition()
}

async function useResources(action: () => void | Promise<void>): Promise<boolean> {
  if (busy.value || exporting.value) return false
  busy.value = true
  try {
    await Promise.all([compositionDone, resources.value?.waitForComposition()])
    frozen.value = true
    await action()
    return true
  } finally {
    frozen.value = false
    busy.value = false
    if (document.activeElement === textarea.value) schedulePosition()
  }
}

function focusResources() {
  if (resourceMode.value === 'characters') characterPanel.value?.focus()
  else if (resourceMode.value === 'scenes') scenePanel.value?.focus()
  else if (resourceMode.value === 'world') worldPanel.value?.focus()
  else if (resourceMode.value === 'analysis') analysisPanel.value?.focus()
  else if (resourceMode.value === 'knowledge') knowledgePanel.value?.focus()
  else if (resourceMode.value === 'creation') creation.value?.focus()
  else resources.value?.focus()
}

function changeLayout(next: WritingLayout, { revealed = directoryRevealed.value, returnToWriting = false } = {}) {
  return useResources(async () => {
    rememberWritingPosition()
    const opensDirectory = !showDirectory.value && !next.focused && next.directory && revealed
    const opensResources = !showResources.value && !next.focused && next.resources
    const closesResources = showResources.value && (next.focused || !next.resources)
    if (closesResources && !await resources.value?.flush()) {
      resources.value?.focus()
      return
    }
    if (opensResources && isOutline.value) {
      if (!await resources.value?.select('chapter')) return
      resourceMode.value = 'chapter'
    }
    layout.value = next
    directoryRevealed.value = revealed
    await nextTick()
    if (returnToWriting) resumeWriting()
    else if (opensResources) focusResources()
    else if (opensDirectory) document.querySelector<HTMLButtonElement>('.chapter-link[aria-current="page"]')?.focus()
    else if (!showResources.value) resumeWriting()
  })
}

function toggleResources() {
  const { focused, directory } = layout.value
  const resources = !showResources.value
  return changeLayout({ focused: false, directory: !focused && directory, resources },
    { revealed: resources && compactDirectory.value ? false : directoryRevealed.value })
}

function toggleDirectory() {
  const directory = !showDirectory.value
  const opensDrawer = directory && compactDirectory.value
  return changeLayout({ focused: false, directory, resources: !opensDrawer && showResources.value }, { revealed: opensDrawer })
}

function toggleFocus() {
  return changeLayout({ ...layout.value, focused: !layout.value.focused }, { returnToWriting: true })
}

function selectOutline(level: OutlineLevel) {
  return useResources(async () => {
    if (await resources.value?.select(level)) resourceMode.value = level
    await nextTick()
    resources.value?.focus()
  })
}

function selectKnowledge(mode: 'characters' | 'world', fromSelection = false, id?: string) {
  return useResources(async () => {
    if (!await resources.value?.flush()) {
      resources.value?.focus()
      return
    }
    rememberWritingPosition()
    const field = textarea.value
    const selected = field?.value.slice(field.selectionStart, field.selectionEnd) ?? ''
    if (!showResources.value) layout.value = { ...layout.value, focused: false, resources: true }
    if (compactDirectory.value) directoryRevealed.value = false
    resourceMode.value = mode
    await nextTick()
    if (id && mode === 'characters') await characterPanel.value?.selectPerson(id, true)
    else if (id) await worldPanel.value?.select(id, true)
    else if (fromSelection && selected.trim()) {
      if (mode === 'characters') characterPanel.value?.searchSelection(selected)
      else worldPanel.value?.searchSelection(selected)
    } else focusResources()
  })
}

function openRelated({ kind, id }: WorldEndpoint) {
  return selectKnowledge(kind === 'character' ? 'characters' : 'world', false, id)
}

function revealResources(mode: 'scenes' | 'characters' | 'world' | 'analysis' | 'knowledge' | 'creation') {
  rememberWritingPosition()
  layout.value = { ...layout.value, focused: false, resources: true }
  if (compactDirectory.value) directoryRevealed.value = false
  resourceMode.value = mode
  return nextTick()
}

function showAnalysis(mode: 'analysis' | 'knowledge' = 'analysis') {
  if (!canLeaveResources()) return
  void useResources(async () => {
    if (!await resources.value?.flush()) {
      notice.value = outlineSaveNotice
      resources.value?.focus()
      return
    }
    await revealResources(mode)
    focusResources()
  })
}

async function saveForKnowledge() {
  if (!await afterSave(async () => {})) throw new Error('当前正文或大纲尚未保存，请完成保存后重试。')
  return queue.savedRevision
}

function currentWritingScope(scope: WritingScope) {
  const field = textarea.value
  return !!field && !composing.value && chapter.value.workId === scope.workId && chapter.value.volumeId === scope.volumeId &&
    chapter.value.chapterId === scope.chapterId && queue.savedRevision === scope.revision && normalizeBody(field.value) === scope.body &&
    field.selectionStart === scope.start && field.selectionEnd === scope.end
}

function showWritingTools(task: WritingTask = 'brainstorm') {
  const field = textarea.value
  if (!field || composing.value || !canLeaveResources()) return
  const position = { ...readPosition(field), direction: field.selectionDirection }
  void afterSave(async () => {
    resourcesPosition = position
    await revealResources('creation')
    const { workId, volumeId, chapterId } = chapter.value
    void creation.value?.open({ workId, volumeId, chapterId, revision: queue.savedRevision,
      body: body.value, start: position.selectionStart, end: position.selectionEnd }, task)
  })
}

function closeWritingTools() {
  resourceMode.value = 'chapter'
  layout.value = { ...layout.value, resources: false }
  void nextTick(resumeWriting)
}

async function adoptWriting(adoption: WritingAdoption, scope: WritingScope) {
  if (!currentWritingScope(scope)) throw new Error(staleWriting)
  let result: LibraryWrite<WritingApplied> | undefined
  let failure: unknown
  const ready = await afterSave(async () => {
    try {
      if (!currentWritingScope(scope)) throw new Error(staleWriting)
      result = await api.writingTools.apply(adoption)
      const { value, dailyBackupWarning: warning } = result
      if (value.type === 'chapter') {
        const position = { selectionStart: value.start, selectionEnd: value.end, scrollTop: textarea.value?.scrollTop ?? 0 }
        await applyChapter({ ...chapter.value, body: value.body, revision: value.revision, position })
        notice.value = '已采用片段，采用前正文已留存。'
      } else {
        outlines.value = { ...(resources.value?.snapshot() ?? outlines.value), [value.level]: value.outline }
        outlineVersion.value++
        notice.value = `已保存到${resourceLabels[value.level]}。`
      }
      if (warning) dailyBackupWarning.value = warning
    } catch (error) { failure = error }
  })
  if (failure) throw failure
  if (!ready || !result) throw new Error('当前稿尚未保存，请完成保存后重试。')
  return result
}

function knowledgeChanged() {
  characterRefresh.value++
  worldRefresh.value++
  referenceRefresh.value++
}

function rememberAnalysisPosition() {
  const field = textarea.value
  if (field) analysisPosition = resourcesPosition ?? { ...readPosition(field), direction: field.selectionDirection }
}

function restoreAnalysisPosition() {
  const position = analysisPosition
  analysisPosition = undefined
  const field = textarea.value
  if (!field) return
  void nextTick(() => {
    field.focus({ preventScroll: true })
    if (position) restorePosition(field, position, position.direction)
    schedulePosition()
  })
}

function showModelSettings(purpose?: ModelPurpose) {
  if (busy.value || exporting.value) return
  if (!composing.value) rememberAnalysisPosition()
  void useResources(async () => {
    if (!analysisPosition) rememberAnalysisPosition()
    try {
      await analysisDialogs.value?.openSettings(purpose)
    } catch {
      notice.value = '模型设置无法打开，请重试。'
      restoreAnalysisPosition()
    }
  })
}

function analyzeChapter() {
  if (busy.value || exporting.value || !canLeaveResources()) return
  if (!composing.value) rememberAnalysisPosition()
  void afterSave(async () => {
    try {
      if (!analysisPosition) rememberAnalysisPosition()
      const preview = await api.prepareAnalysis({ ...analysisOwner.value, revision: queue.savedRevision })
      if (preview) await analysisDialogs.value?.confirmSend(preview)
      else await analysisDialogs.value?.openSettings()
    } catch (error) {
      notice.value = error instanceof Error ? error.message : '请重试分析本章。'
      restoreAnalysisPosition()
    }
  }).then((opened) => { if (!opened) analysisPosition = undefined })
}

async function decideAnalysis(decision: AnalysisDecision) {
  if (busy.value || exporting.value) throw new Error('写作台正在处理操作，请稍候。')
  if (!composing.value) recordInput()
  if (composing.value || queue.status !== 'saved' || queue.savedRevision !== decision.revision ||
      chapter.value.chapterId !== decision.chapterId || chapter.value.workId !== decision.workId) {
    throw new Error('当前稿已变化，请按当前版本重新分析。')
  }
  busy.value = frozen.value = true
  try {
    const result = await api.decideAnalysis(decision)
    if (result.value === 'accepted') {
      characterRefresh.value++
      referenceRefresh.value++
    }
    dailyBackupWarning.value = result.dailyBackupWarning ?? ''
    return result
  } finally {
    busy.value = frozen.value = false
  }
}

async function showScenes() {
  await revealResources('scenes')
  focusResources()
}

function selectedText() {
  const field = textarea.value
  if (!field) return
  const { selectionStart: start, selectionEnd: end } = field
  const quote = field.value.slice(start, end)
  if (!quote.trim()) return
  return { quote, selection: { chapterId: chapter.value.chapterId, revision: queue.savedRevision, start, end } }
}

function openScenes(fromSelection = false) {
  if (fromSelection && !canLeaveScene()) return
  return afterSave(async () => {
    const selected = fromSelection ? selectedText() : undefined
    if (fromSelection && !selected) {
      notice.value = '请先在正文中选中一段原文。'
      textarea.value?.focus({ preventScroll: true })
      return
    }
    await showScenes()
    if (selected) await scenePanel.value?.start(undefined, selected)
  }, '本章场景未能打开，请重试。')
}

function canLeaveScene() {
  if (!scenePanel.value?.editing) return true
  notice.value = '场景有未保存的编辑，请在资料中保存场景或放弃编辑。'
  if (!busy.value && !exporting.value) void useResources(showScenes)
  return false
}

function canLeaveResources() {
  if (desk.value?.isBusy() || notebook.value?.isBusy()) return false
  if (desk.value?.hasDraft()) {
    notice.value = '参考草稿有未保存的改动。请在案头保存或放弃改动。'
    return false
  }
  const mode = editingResource.value
  if (!mode) return canLeaveScene()
  notice.value = resourceEditNotices[mode]
  if (!busy.value && !exporting.value) void useResources(async () => {
    await revealResources(mode)
    focusResources()
  })
  return false
}

function openIdeaChapter(idea: Idea, makeScene: boolean) {
  const { workId, chapterId } = idea
  if (!workId || !chapterId || !canLeaveResources()) return
  return afterSave(async () => {
    if (chapter.value.chapterId !== chapterId || chapter.value.workId !== workId) {
      await applyOpened(await api.openChapter(workId, chapterId))
    }
    if (makeScene) {
      await showScenes()
      await scenePanel.value?.start(idea)
    } else {
      layout.value = { ...layout.value, resources: false }
      resumeWriting()
    }
  }, '未能打开灵感归属章，请在收集箱中核对归属。')
}

function jumpToScene(id: string) {
  return afterSave(async () => {
    const cards = await api.listScenes({ workId: chapter.value.workId, chapterId: chapter.value.chapterId })
    const source = cards.find((card) => card.id === id)?.source
    const field = textarea.value
    const location = source?.location
    if (!field || !location || location.revision !== queue.savedRevision ||
        field.value.slice(location.start, location.end) !== source.quote) {
      sceneRefresh.value++
      notice.value = '关联正文已变动，场景卡仍保留原摘录。'
      return
    }
    if (window.matchMedia('(max-width: 960px)').matches) layout.value = { ...layout.value, resources: false }
    await nextTick()
    field.focus({ preventScroll: true })
    resourcesPosition = undefined
    field.setSelectionRange(location.start, location.end)
    scrollToSource(field, location.start)
  }, '关联正文未能打开，请重试。')
}

function retryOutline() {
  return useResources(async () => {
    if (await resources.value?.retry() && notice.value === outlineSaveNotice) notice.value = ''
  })
}

function onCompactChange() {
  compactDirectory.value = compact.matches
  directoryRevealed.value = false
}

async function exportDraft() {
  if (composing.value || busy.value || exporting.value) return
  exporting.value = true
  try {
    const result = await api.exportDraft(chapter.value.chapterId, body.value)
    if (result === 'saved') notice.value = '草稿已另存为 TXT。'
    if (result === 'invalid-target') notice.value = '请选择独立的 .txt 文件。草稿仍在编辑器中。'
  } catch {
    notice.value = 'TXT 未能写入，草稿仍在编辑器中。'
  } finally {
    exporting.value = false
  }
}

async function reloadChapter() {
  if (composing.value || busy.value || exporting.value) return
  if (!window.confirm('重读会替换编辑器中的草稿。如需保留，请先另存 TXT。确定重读吗？')) return
  busy.value = true
  frozen.value = true
  clearTimeout(positionTimer)
  try {
    const opened = await api.readChapter(chapter.value.chapterId)
    await applyChapter(opened)
  } catch {
    notice.value = '重读失败，草稿仍在编辑器中。'
  } finally {
    frozen.value = false
    busy.value = false
  }
}

async function applyOpened(opened: OpenedDesk) {
  // 同一作品的切章在窄窗收起浮动目录，作品切换读取各自的显示方式。
  if (opened.chapter.workId !== chapter.value.workId) {
    resourceMode.value = 'chapter'
    sourceVisit.value = reselecting.value = undefined
    plotWork.value = ''
  } else if (resourceMode.value !== 'characters' && resourceMode.value !== 'world' &&
    resourceMode.value !== 'analysis' && resourceMode.value !== 'knowledge') {
    resourceMode.value = 'chapter'
  }
  directoryRevealed.value = false
  directory.value = opened.directory
  outlines.value = opened.outlines
  outlineVersion.value++
  layout.value = savedLayout = opened.layout
  await applyChapter(opened.chapter)
}

async function applyChapter(opened: Chapter) {
  queue.stopTimer()
  clearTimeout(positionTimer)
  dialogPosition = undefined
  resourcesPosition = undefined
  chapter.value = opened
  queue = newQueue(opened)
  body.value = opened.body
  saveStatus.value = 'saved'
  characterRefresh.value++
  sceneRefresh.value++
  worldRefresh.value++
  notice.value = ''
  // 章节 ID 变化时重建文本框，等新节点挂载后再恢复正文、焦点和位置。
  await nextTick()
  restore(opened)
}

async function afterSave(action?: () => Promise<void>, actionFailure = '', fromDesk = false): Promise<boolean> {
  if (busy.value || exporting.value) return false
  if (!fromDesk && desk.value?.isBusy()) return false
  if (desk.value?.hasDraft()) {
    notice.value = '请先在案头保存参考草稿或放弃改动。'
    return false
  }
  busy.value = true
  confirmingSave.value = true
  notice.value = ''
  let ready = false
  let outlineFailed = false
  try {
    await Promise.all([compositionDone, resources.value?.waitForComposition()])
    // 先结束组合输入，再锁定正文并捕获同一个编辑器内的最后一次修改。
    const position = currentPosition()
    frozen.value = true
    recordInput()
    clearTimeout(positionTimer)
    const confirmed = await queue.flush()
    // 在途排队可能因组合输入暂时停止；最终文字已提交给队列后继续冲刷。
    if (!confirmed && !(queue.status === 'pending' && await queue.flush())) {
      notice.value = action ? '当前稿尚未保存，操作未执行。' : '窗口已保留。请重试保存或另存草稿。'
      return false
    }
    await savePosition(position)
    if (!await resources.value?.flush()) {
      outlineFailed = true
      notice.value = outlineSaveNotice
      return false
    }
    if (layout.value !== savedLayout) {
      try {
        await api.saveWritingLayout(chapter.value.workId, layout.value)
        savedLayout = layout.value
      } catch {
        notice.value = '写作显示方式未能保存，请重试当前操作。'
        return false
      }
    }
    confirmingSave.value = false
    await action?.()
    ready = true
    return true
  } catch {
    notice.value = actionFailure || '窗口已保留。请重试保存或另存草稿。'
    return false
  } finally {
    confirmingSave.value = false
    if (action || !ready) {
      frozen.value = false
      busy.value = false
    }
    if (!ready && !dialog.value?.open) {
      await nextTick()
      if (outlineFailed) resources.value?.focus()
      else textarea.value?.focus({ preventScroll: true })
    }
  }
}

function openChapter(chapterId: string) {
  if (chapterId === chapter.value.chapterId || !canLeaveResources()) return
  void afterSave(async () => {
    await applyOpened(await api.openChapter(chapter.value.workId, chapterId))
    reselecting.value = undefined
  }, '无法打开所选章节，请重试。')
}

function saveEvidence(target: { characterId: string; kind: OccurrenceKind } | { entryId: string } | SourceVisit) {
  void afterSave(async () => {
    const selected = selectedText()
    if (!selected) {
      notice.value = '请先在正文中选中要登记的原文。'
      textarea.value?.focus({ preventScroll: true })
      return
    }
    const workId = chapter.value.workId
    const { selection } = selected
    if ('owner' in target) {
      const { owner, source: { id } } = target
      const result = owner.kind === 'character'
        ? await api.changeOccurrence({ action: 'reselect', workId, id, selection })
        : await api.changeWorldSource({ action: 'reselect', workId, id, entryId: owner.id, selection })
      dailyBackupWarning.value = result.dailyBackupWarning ?? ''
      reselecting.value = undefined
      notice.value = owner.kind === 'character' ? '已更新人物出处。' : '已更新设定出处。'
      await refreshSource(owner.kind)
    } else if ('entryId' in target) {
      const result = await api.changeWorldSource({ action: 'register', workId, ...target, selection })
      dailyBackupWarning.value = result.dailyBackupWarning ?? ''
      notice.value = '已登记设定出处。'
      await refreshSource('entry')
    } else {
      const result = await api.changeOccurrence({ action: 'register', workId, ...target, selection })
      dailyBackupWarning.value = result.dailyBackupWarning ?? ''
      notice.value = '已登记人物记录。'
      await refreshSource('character')
    }
  }, '出处未能保存，请确认正文及选区后重试。')
}

function refreshSource(kind: WorldEndpoint['kind']) {
  return kind === 'entry' ? worldPanel.value?.refreshCard() : characterPanel.value?.refreshCard()
}

function scrollToSource(field: HTMLTextAreaElement, offset: number) {
  // 用相同排版测量选区所在行，正文仍由原生文本框选中。
  const mirror = document.createElement('div')
  mirror.className = 'chapter-text'
  mirror.style.cssText = `position:fixed;top:0;left:0;visibility:hidden;width:${field.clientWidth}px`
  const text = document.createTextNode(field.value)
  mirror.append(text)
  document.body.append(mirror)
  const caret = document.createRange()
  caret.setStart(text, offset)
  caret.collapse(true)
  field.scrollTop = caret.getBoundingClientRect().top - mirror.getBoundingClientRect().top - field.clientHeight / 2
  mirror.remove()
}

function showPlot(history = false) {
  if (busy.value || exporting.value || !canLeaveResources()) return
  void afterSave(async () => {
    const wasOpen = plotWork.value === chapter.value.workId
    plotStart.value = history ? `history:${chapter.value.chapterId}` : undefined
    plotWork.value = chapter.value.workId
    plotDialog.value?.showModal()
    if (wasOpen) {
      if (history) plotPanel.value?.showHistory(plotStart.value)
      await plotPanel.value?.refresh()
    }
  }, '未能打开剧情资料，请重试。')
}

function showSandbox() {
  if (busy.value || exporting.value || !canLeaveResources()) return
  sandboxReload = false
  void afterSave(async () => { await sandbox.value?.show() }, '未能打开剧情沙盘，请重试。')
}

function sandboxApplied(ids: string[]) {
  sandboxReload ||= ids.includes(chapter.value.chapterId)
  notice.value = '已按项合入正式稿。'
}

async function closeSandbox() {
  if (!sandboxReload) { continueWriting(); return }
  busy.value = true
  frozen.value = true
  try {
    await applyChapter(await api.readChapter(chapter.value.chapterId))
    notice.value = '正式正文已更新，合入前正文可在历史中查看。'
  } catch {
    notice.value = '正式正文已合入，编辑器暂未重读。请从目录重新打开该章。'
  } finally {
    frozen.value = false
    busy.value = false
    continueWriting()
  }
}

function closePlot() {
  if (plotPanel.value?.canLeave() !== false) plotDialog.value?.close()
}

async function plotSelection() {
  const field = textarea.value
  if (!field) throw new Error('找不到当前正文。')
  const { start, end } = paragraphSelection(field.value, field.selectionStart, field.selectionEnd)
  if (!field.value.slice(start, end).trim()) throw new Error('请将光标放在正文段落内，或先选中原句。')
  if (!await afterSave(async () => {})) throw new Error('请先保存正文，再登记原文。')
  return { chapterId: chapter.value.chapterId, revision: queue.savedRevision, start, end }
}

const jumpKnowledge = (item: ChapterSource) => jumpEvidence(item, false)
const jumpPlot = (id: string, item: ChapterSource) => jumpEvidence(item, true, id.startsWith('secrets:') ? id : undefined)
const jumpTestimony = (item: ChapterSource) => jumpEvidence(item, false, undefined, true)

async function testimonySelection() {
  const item = selectedText()
  if (!item) throw new Error('请先在正文中选中记录的原句。')
  if (!await afterSave(async () => {})) throw new Error('请先保存正文，再登记出处。')
  return { ...item.selection, revision: queue.savedRevision }
}

async function jumpEvidence(item: ChapterSource, plot: boolean, plotRoute?: string, testimony = false) {
  if (!await afterSave(async () => {
    const field = textarea.value
    const position = currentPosition()
    const at = item.location
    if (!field || !position || (!testimony && (!at || !plot && item.chapterId !== chapter.value.chapterId))) {
      notice.value = '正文已变化，出处待定位。'
      return
    }
    const origin = { chapterId: chapter.value.chapterId, position,
      direction: resourcesPosition?.direction ?? field.selectionDirection, resources: layout.value.resources, plot, plotRoute }
    if (item.chapterId !== chapter.value.chapterId) await applyOpened(await api.openChapter(chapter.value.workId, item.chapterId))
    const target = textarea.value
    const verified = target && at && at.revision === queue.savedRevision && target.value.slice(at.start, at.end) === item.quote
    if (!verified) {
      notice.value = '正文已变化，出处待定位。'
      if (!testimony) return
    }
    sourceVisit.value ??= origin
    if (plot) plotDialog.value?.close()
    if (window.matchMedia('(max-width: 960px)').matches) layout.value = { ...layout.value, resources: false }
    resourcesPosition = undefined
    await nextTick()
    target?.focus({ preventScroll: true })
    if (verified) {
      target.setSelectionRange(at.start, at.end)
      scrollToSource(target, at.start)
    }
  })) throw new Error('请先保存正文，再打开出处。')
}

function jumpToSource(owner: WorldEndpoint, requested: ChapterSource, reselect: boolean) {
  if (requested.chapterId !== chapter.value.chapterId && !canLeaveResources()) return
  void afterSave(async () => {
    const field = textarea.value
    const position = currentPosition()
    if (!field || !position) return
    const workId = chapter.value.workId
    const records = owner.kind === 'character'
      ? (await api.readCharacter(workId, owner.id)).occurrences
      : (await api.readWorldEntry(workId, owner.id)).sources
    const item = records.find(({ id }) => id === requested.id)
    if (!item || (!reselect && !item.location)) {
      notice.value = '出处已变动，请在资料中重新核对。'
      await refreshSource(owner.kind)
      return
    }
    const origin = {
      chapterId: chapter.value.chapterId, position,
      direction: resourcesPosition?.direction ?? field.selectionDirection, resources: layout.value.resources,
    }
    if (item.chapterId !== chapter.value.chapterId) await applyOpened(await api.openChapter(workId, item.chapterId))
    sourceVisit.value ??= origin
    reselecting.value = reselect ? { owner, source: item } : undefined
    if (window.matchMedia('(max-width: 960px)').matches) layout.value = { ...layout.value, resources: false }
    await nextTick()
    const source = textarea.value
    if (!source) return
    resourcesPosition = undefined
    source.focus({ preventScroll: true })
    const location = item.location
    if (location && location.revision === queue.savedRevision && source.value.slice(location.start, location.end) === item.quote) {
      source.setSelectionRange(location.start, location.end)
      scrollToSource(source, location.start)
    } else if (!reselect) {
      notice.value = '出处已变动，请在资料中重新核对。'
      await refreshSource(owner.kind)
    }
  }, '无法打开出处章节，请重试。')
}

function returnToWriting() {
  const origin = sourceVisit.value
  if (!origin || (origin.chapterId !== chapter.value.chapterId && !canLeaveResources())) return
  void afterSave(async () => {
    if (origin.chapterId !== chapter.value.chapterId) await applyOpened(await api.openChapter(chapter.value.workId, origin.chapterId))
    sourceVisit.value = reselecting.value = undefined
    if (layout.value.resources !== origin.resources) layout.value = { ...layout.value, resources: origin.resources }
    await nextTick()
    const field = textarea.value
    if (!field) return
    field.focus({ preventScroll: true })
    restorePosition(field, origin.position, origin.direction)
    await savePosition(readPosition(field))
    if (origin.plot) {
      plotDialog.value?.showModal()
      if (origin.plotRoute) plotPanel.value?.showSecrets(origin.plotRoute)
    }
  }, '未能回到写作，请重试。')
}

function openWork(event: Event) {
  const select = event.target as HTMLSelectElement
  const workId = select.value
  select.value = chapter.value.workId
  if (workId === chapter.value.workId || !canLeaveResources()) return
  void afterSave(async () => {
    await applyOpened(await api.openWork(workId))
  }, '无法打开所选作品，请重试。')
}

function exportWork(format: 'txt' | 'zip') {
  void afterSave(async () => {
    const result = await api.exportWork(chapter.value.workId, format)
    if (result === 'saved') notice.value = `《${chapter.value.bookTitle}》已导出为 ${format.toUpperCase()}。`
    if (result === 'canceled') notice.value = '已取消整本导出。'
    if (result === 'invalid-target') notice.value = `请选择独立的 .${format} 文件。`
  }, '作品导出失败，请检查目标位置后重试。')
}

function showHistory() {
  if (busy.value || exporting.value || !history.value) return
  if (textarea.value && !composing.value) dialogPosition = resourcesPosition ?? readPosition(textarea.value)
  void afterSave(async () => {
    await history.value?.open(chapter.value.chapterId)
  }, '章节历史未能打开，请重试。').then((opened) => {
    if (!opened) clearDialogPosition()
  })
}

function showOverview() {
  if (!canLeaveResources()) return
  void afterSave(async () => {
    const field = textarea.value
    if (field) {
      dialogPosition = currentPosition()
      overviewDirection = resourcesPosition?.direction ?? field.selectionDirection
    }
    await overview.value?.open({ id: chapter.value.workId, title: chapter.value.bookTitle })
  }, '作品概览未能打开，请重试。')
}

function continueWriting() {
  const position = dialogPosition
  dialogPosition = undefined
  const field = textarea.value
  if (!field) return
  const direction = overviewDirection
  // 原生对话框先归还焦点，再把焦点交回本章正文。
  void nextTick(() => {
    field.focus({ preventScroll: true })
    if (position) restorePosition(field, position, direction)
    schedulePosition()
  })
}

async function applyRollback(rolledBack: Chapter, warning?: string) {
  await applyChapter(rolledBack)
  dailyBackupWarning.value = warning ?? ''
  notice.value = '已回滚。回滚前的正文仍保留在章节历史。'
}

function showCollaboration() {
  if (sourceVisit.value) return
  dialogPosition = currentPosition()
  overviewDirection = textarea.value?.selectionDirection
  collaboration.value?.open()
}

function showFormatPreview() {
  dialogPosition = currentPosition()
  overviewDirection = textarea.value?.selectionDirection
  void formatPreview.value?.open(chapter.value.workId, chapter.value.chapterId)
}

function openPublication(view: 'marks' | 'buffer') {
  const field = textarea.value
  if (!field || sourceVisit.value || composing.value || !canLeaveResources()) return
  dialogPosition = currentPosition()
  overviewDirection = field.selectionDirection
  void publication.value?.open(chapter.value.workId,
    { id: chapter.value.chapterId, title: chapter.value.chapterTitle, body: normalizeBody(field.value) }, view)
}

function jumpToPublicationGap(id: string) {
  dialogPosition = undefined
  openChapter(id)
}

function openRecords(mode: 'feedback' | 'ledger') {
  if (sourceVisit.value || !canLeaveResources()) return
  void afterSave(async () => {
    dialogPosition = currentPosition()
    overviewDirection = textarea.value?.selectionDirection
    recordsDialog.value?.open(chapter.value.workId, mode)
  }, '请先保存当前正文，再打开核对。')
}

function openCommunity(mode: 'rooms' | 'discussion') {
  const field = textarea.value
  if (!field || sourceVisit.value || composing.value || !canLeaveResources()) return
  dialogPosition = currentPosition()
  overviewDirection = resourcesPosition?.direction ?? field.selectionDirection
  void community.value?.open(mode)
}

function openStoryWorkbench(view: 'release' | 'route') {
  if (sourceVisit.value || !canLeaveResources()) return
  void afterSave(async () => {
    if (view === 'release') await releasePath.value?.open(chapter.value.chapterId)
    else await storyRoute.value?.open()
  }, '请先保存当前正文，再打开核对。')
}

async function showReadingProof() {
  if (sourceVisit.value || !canLeaveResources()) return
  await afterSave(async () => {
    const field = textarea.value
    if (!field) return
    dialogPosition = currentPosition()
    overviewDirection = field.selectionDirection
    await readingProof.value?.open(chapter.value.workId, chapter.value.chapterId, field.selectionStart)
  }, '阅读与听校暂时无法打开。')
}

async function showChapterFlow(tab: 'cut' | 'replay') {
  const field = textarea.value
  if (!field || sourceVisit.value || composing.value || busy.value || exporting.value || !canLeaveResources()) return
  const position = currentPosition()
  dialogPosition = position
  overviewDirection = field.selectionDirection
  await chapterFlow.value?.open({ workId: chapter.value.workId, chapterId: chapter.value.chapterId,
    body: normalizeBody(field.value), offset: position?.selectionStart ?? 0 }, tab)
}

async function saveChapterFlowDraft<T>(draft: FlowDraft, apply: (revision: number) => Promise<T>): Promise<T> {
  const matches = () => chapter.value.workId === draft.workId && chapter.value.chapterId === draft.chapterId && !!textarea.value &&
    normalizeBody(textarea.value.value) === draft.body
  if (!matches()) throw new Error(staleChapterFlow)
  let commit: PromiseSettledResult<T> | undefined
  const ready = await afterSave(async () => {
    if (!matches()) throw new Error(staleChapterFlow)
    const [outcome] = await Promise.allSettled([apply(queue.savedRevision)])
    commit = outcome
  }, staleChapterFlow)
  if (!ready || !commit) throw new Error(notice.value || staleChapterFlow)
  if (commit.status === 'rejected') throw commit.reason
  return commit.value
}

function checkChapterFlowSource(id: string) {
  if (id === chapter.value.chapterId) {
    notice.value = '请结合留版和当前正文核对出处。'
    return
  }
  void afterSave(() => reloadChapterFlow(id), '未能打开核对章节。')
}

async function reloadChapterFlow(id: string, warning?: string, range?: { start: number; end: number }, changed = false) {
  const workId = chapter.value.workId
  try {
    const opened = await api.openChapter(workId, id)
    if (range) opened.chapter.position = { selectionStart: range.start, selectionEnd: range.end, scrollTop: 0 }
    await applyOpened(opened)
    if (changed || range) {
      dailyBackupWarning.value = warning ?? ''
      emit('saved', workId)
      notice.value = range ? '已取回一句。' : '章序已更新，原稿可在拆并留版中查看。'
    } else notice.value = '请结合留版和当前正文核对出处。'
  } catch {
    notice.value = '未能重开章节，请从目录打开后核对。'
  }
}

async function navigateReading(target: ProofTarget, reselect: boolean, leave: () => void) {
  const workId = chapter.value.workId
  const current = await api.readChapter(target.chapter.id)
  if (current.workId !== workId) throw new Error('原章不在当前作品中。')
  const range = reselect ? undefined : await locateProofing(current.body, target)
  if (!reselect && !range) return false
  const opened = await api.openChapter(workId, current.chapterId)
  if (opened.chapter.body !== current.body) return false
  leave()
  await applyOpened(opened)
  const field = textarea.value
  if (field && range && field.value === current.body) showHandoffSelection(field, range)
  else if (field) {
    field.focus({ preventScroll: true })
    notice.value = staleProof
  }
  schedulePosition()
  return true
}

function collaborationApplied(id: string, warning?: string) {
  if (id === chapter.value.chapterId) reviewedChapter = { id, warning }
}

async function closeCollaboration() {
  const applied = reviewedChapter
  reviewedChapter = undefined
  if (applied) {
    try {
      await applyChapter(await api.readChapter(applied.id))
      dailyBackupWarning.value = applied.warning ?? ''
      notice.value = '已采纳建议。采纳前正文可在章节历史找回。'
    } catch {
      notice.value = '正式稿已采纳建议，编辑器暂未重读。请重新打开该章。'
    }
  }
  continueWriting()
}

function withSavedDraft(action: () => Promise<void>) {
  return canLeaveResources() ? afterSave(action) : Promise.resolve(false)
}

function showTitleForm(form: TitleForm) {
  const formDialog = dialog.value
  if (busy.value || exporting.value || !formDialog || formDialog.open) return
  if (form.kind === 'create-work' && !canLeaveResources()) return
  // 标题对话框会转移焦点，打开期间继续使用原稿的写作位置。
  if (textarea.value) dialogPosition = resourcesPosition ?? readPosition(textarea.value)
  titleForm.value = form
  formTitle.value = form.kind === 'create-work' ? '' : form.title
  firstVolume.value = ''
  firstChapter.value = ''
  formError.value = ''
  formDialog.showModal()
  void nextTick(() => formDialog.querySelector('input')?.select())
}

function closeTitleForm() {
  dialog.value?.close()
  clearDialogPosition()
}

function clearDialogPosition() {
  const position = dialogPosition
  dialogPosition = undefined
  if (position && textarea.value) restorePosition(textarea.value, position)
}

function cancelTitleForm(event: Event) {
  event.preventDefault()
  if (!busy.value) closeTitleForm()
}

async function submitTitleForm() {
  const form = titleForm.value
  if (!form || busy.value) return
  const title = formTitle.value.trim()
  const volumeTitle = firstVolume.value.trim()
  const chapterTitle = firstChapter.value.trim()
  if (!title || (form.kind === 'create-work' && (!volumeTitle || !chapterTitle))) {
    formError.value = form.kind === 'create-work' ? '请填写书名、初始卷名和首章章题。' : '请填写标题。'
    return
  }
  formError.value = ''
  if (form.kind === 'create-work') {
    if (!await afterSave(async () => {
      const opened = await api.createWork({ bookTitle: title, volumeTitle, chapterTitle })
      dialog.value?.close()
      await applyOpened(opened)
    }, '作品未能创建，请重试。')) {
      formError.value = hasIssue.value ? '当前稿尚未保存。请取消后处理保存问题。' : notice.value
    }
    return
  }
  await changeDirectory({ ...form, title }, true)
}

async function changeDirectory(change: DirectoryChange, fromDialog = false) {
  if (busy.value || exporting.value) return
  busy.value = true
  notice.value = ''
  try {
    directory.value = await api.changeDirectory(change)
    characterRefresh.value++
    worldRefresh.value++
    if (fromDialog) closeTitleForm()
  } catch {
    if (fromDialog) formError.value = '目录未能更新，请检查标题后重试。'
    else notice.value = '目录或进度未能更新，请重试。'
  } finally {
    busy.value = false
    if (change.kind === 'move-chapter') {
      await nextTick()
      document.querySelector<HTMLButtonElement>('.chapter-link[aria-current="page"]')?.focus()
    }
  }
}

async function transferChapter(change: ChapterTransfer): Promise<ChapterTransfer> {
  if (busy.value || exporting.value) throw new Error('目录正在更新，请稍后重试。')
  busy.value = frozen.value = true
  notice.value = ''
  try {
    const movingCurrent = change.chapterId === chapter.value.chapterId
    if (movingCurrent && resources.value && !await resources.value.flush()) throw new Error(outlineSaveNotice)
    const updated = await api.changeDirectory({ ...change, kind: 'transfer-chapter' })
    const { chapterMove, ...next } = updated
    if (!chapterMove) throw new Error('未能确认移章结果，请重新打开作品。')
    directory.value = next
    const volume = next.volumes.find(({ chapters }) => chapters.some(({ id }) => id === chapter.value.chapterId))
    const entry = volume?.chapters.find(({ id }) => id === chapter.value.chapterId)
    if (volume && entry) {
      chapter.value = { ...chapter.value, volumeId: volume.id, volumeTitle: volume.title, chapterOrder: entry.order }
    }
    if (movingCurrent) {
      outlines.value = { ...(resources.value?.snapshot() ?? outlines.value), volume: chapterMove.volumeOutline }
      outlineVersion.value++
      await nextTick()
      if (resourceMode.value === 'volume' || resourceMode.value === 'work') await resources.value?.select(resourceMode.value)
    }
    characterRefresh.value++
    worldRefresh.value++
    emit('saved', change.workId)
    return chapterMove.undo
  } finally {
    busy.value = frozen.value = false
  }
}

async function applySyncedDesk(opened: OpenedDesk, warning?: string) {
  await applyOpened(opened)
  if (warning) dailyBackupWarning.value = warning
}

const handoffNotes = ref<HandoffNote[]>([])
const noteId = ref('')
const unlocatedNote = ref(false)
const currentNote = computed(() => handoffNotes.value.find((note) =>
  note.id === noteId.value && !note.done && note.source.chapterId === chapter.value.chapterId))
let notesRequest = 0

async function refreshNotes() {
  const workId = chapter.value.workId
  const request = ++notesRequest
  const notes = await api.webdav.notes(workId)
  if (request === notesRequest && workId === chapter.value.workId) handoffNotes.value = notes
}

watch(() => chapter.value.workId, (id) => {
  handoffNotes.value = []
  noteId.value = ''
  emit('work', id)
  void refreshNotes().catch(() => undefined)
}, { immediate: true })

async function openHandoff(note: HandoffNote) {
  if (!await withSavedDraft(async () => {
    if (note.source.chapterId !== chapter.value.chapterId) {
      await applyOpened(await api.openChapter(chapter.value.workId, note.source.chapterId))
    }
    const location = await locateHandoff(body.value, note.source)
    noteId.value = note.id
    unlocatedNote.value = !location
    if (location && textarea.value) showHandoffSelection(textarea.value, location)
  })) throw new Error('请先处理当前编辑，再打开停笔便签。')
}

async function writeHandoff(text: string, expected?: HandoffNote, done = false) {
  const field = textarea.value
  if (!field) return
  const position = readPosition(field)
  if (expected && !done && position.selectionStart === position.selectionEnd) throw new Error('请先选中新原句。')
  // 通过预加载桥传递普通对象，保留原便签用于并发核对。
  const original = expected && { ...expected, source: { ...expected.source } }
  let saved = false
  let failure: unknown
  if (await withSavedDraft(async () => {
    try {
      const source = done ? original!.source : await handoffSource(chapter.value.chapterId, body.value, position)
      const note = { id: original?.id ?? crypto.randomUUID(), text, createdAt: original?.createdAt ?? Date.now(), done, source }
      await api.webdav.write(chapter.value.workId, { expected: original, note, revision: queue.savedRevision })
      await refreshNotes()
      noteId.value = done ? '' : note.id
      unlocatedNote.value = false
      saved = true
      emit('saved', chapter.value.workId)
    } catch (error) { failure = error }
  }) && saved) {
    if (!done) field.focus({ preventScroll: true })
    return
  }
  throw failure ?? new Error('请先处理当前编辑，再保存便签。')
}

function hasUnsavedDraft() { return queue.status !== 'saved' || composing.value }

function canAutoSync(id: string) {
  return chapter.value.workId === id && queue.status === 'saved' && !composing.value && !busy.value && !exporting.value &&
    !deskOpen.value && !notebookOpen.value && !editingResource.value && !sourceVisit.value && !document.querySelector('dialog[open]')
}

defineExpose({ prepareToClose: () => !overview.value?.saving && !collaboration.value?.busy && canLeaveResources() && afterSave(),
  withSavedDraft, openIdeaChapter, openNotebookIdea, applySyncedDesk, canAutoSync, hasUnsavedDraft, refreshNotes })
onMounted(() => {
  compact.addEventListener('change', onCompactChange)
  restore(chapter.value)
})
onBeforeUnmount(() => {
  compact.removeEventListener('change', onCompactChange)
  queue.stopTimer()
  clearTimeout(positionTimer)
  clearTimeout(compositionTimer)
})
const typography = ref<InstanceType<typeof EditorTypography>>()
</script>

<template>
  <div class="writing-desk" @keydown="shortcut">
    <header class="topbar desk-topbar">
      <span class="bookmark" aria-hidden="true"></span>
      <div class="desk-titles">
        <span class="book-title" :title="chapter.bookTitle">{{ chapter.bookTitle }}</span>
        <span class="volume-title" :title="currentVolume?.title ?? chapter.volumeTitle">{{ currentVolume?.title ?? chapter.volumeTitle }}</span>
      </div>
      <div class="desk-actions">
        <select aria-label="切换作品" :value="chapter.workId" :disabled="busy || exporting" @change="openWork">
          <option v-for="work in directory.works" :key="work.id" :value="work.id">{{ work.title }}</option>
        </select>
        <button type="button" :disabled="busy || exporting" @click="showOverview">作品概览</button>
        <button type="button" :disabled="busy || exporting" @click="emit('plan', { id: chapter.workId, title: chapter.bookTitle })">作品策划</button>
        <ActionMenu label="作品工具">
          <button type="button" :disabled="busy || exporting" @click="showTitleForm({ kind: 'create-work' })">新建作品</button>
          <button type="button" :disabled="busy || exporting" @click="showPlot()">剧情资料</button>
          <button type="button" :disabled="busy || exporting" aria-haspopup="dialog" @click="openStoryWorkbench('route')">日期与地图</button>
          <button type="button" :disabled="busy || exporting" @click="showSandbox">剧情沙盘</button>
          <button type="button" :disabled="busy || exporting" @click="showPlot(true)">章末快照</button>
          <button type="button" :title="`导出《${chapter.bookTitle}》为 TXT`" :disabled="busy || exporting" @click="exportWork('txt')">导出整本 TXT</button>
          <button type="button" title="分卷正文、大纲、人物卡和伏笔表" :disabled="busy || exporting" @click="exportWork('zip')">导出作品 ZIP</button>
        </ActionMenu>
        <button type="button" :aria-expanded="showDirectory" aria-controls="work-directory"
          :disabled="busy || exporting" @click="toggleDirectory">目录</button>
        <button type="button" :aria-expanded="showResources" aria-controls="writing-resources"
          :disabled="busy || exporting" @click="toggleResources">资料</button>
        <button type="button" :aria-pressed="layout.focused" :disabled="busy || exporting"
          @click="toggleFocus">{{ layout.focused ? '退出专注' : '专注写作' }}</button>
        <ActionMenu label="书库工具">
          <slot name="library-tools" :disabled="busy || exporting" />
          <button type="button" :disabled="busy || exporting" @click="showModelSettings()">模型设置</button>
        </ActionMenu>
      </div>
    </header>
    <EditorTypography ref="typography" :default-size="20" :default-spacing="1.9" :excerpt="body" />
    <slot name="sync-status" />
    <div class="desk-body" :class="{ 'with-resources': showResources }">
      <Directory
        v-show="showDirectory" :directory="directory" :work-id="chapter.workId" :chapter-id="chapter.chapterId"
        :busy="busy || exporting" :publication="!sourceVisit" :transfer="transferChapter" @open="openChapter" @edit="showTitleForm"
        @change="changeDirectory($event)" @scenes="openScenes()" @publication-view="openPublication" @release-path="openStoryWorkbench('release')" @records="openRecords" @community="openCommunity"
      />
      <div class="writing-area" :class="{ 'has-writing-desk': deskOpen || notebookOpen }">
        <main class="manuscript" aria-labelledby="chapter-title">
          <div class="chapter-heading">
            <div>
              <p class="chapter-order">{{ chapterLabel }}</p>
              <h1 id="chapter-title" :title="chapterTitle">{{ chapterTitle }}</h1>
            </div>
            <div class="chapter-actions">
              <button v-if="sourceVisit" class="source-link" type="button" :disabled="busy || exporting" @click="returnToWriting">{{ sourceVisit.plot ? '返回剧情资料' : '回到写作' }}</button>
              <button type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="openBookSearch">查全书</button>
              <button v-if="!sourceVisit" type="button" :aria-expanded="deskOpen" :disabled="busy || exporting"
                @pointerdown.prevent @click="openWritingDesk">写作案头</button>
              <button v-if="!sourceVisit" type="button" :aria-expanded="notebookOpen" :disabled="busy || exporting"
                @pointerdown.prevent @click="openNotebook()">待补与弃稿</button>
              <button type="button" class="source-link" :disabled="busy || exporting" @pointerdown.prevent @click="showWritingTools()">AI 创作</button>
              <ActionMenu label="章节工具" class="chapter-tool-menu">
                <button type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="typography?.open()">正文排版</button>
                <section class="action-menu-group" aria-label="资料与分析">
                  <h2>资料与分析</h2>
                  <button type="button" :disabled="busy || exporting" @click="selectKnowledge('characters', true)">查人物</button>
                  <button type="button" :disabled="busy || exporting" @click="selectKnowledge('world', true)">查设定</button>
                  <button type="button" :disabled="busy || exporting" @click="openScenes(true)">选段补场景</button>
                  <button type="button" :disabled="busy || exporting" @click="analyzeChapter">分析本章</button>
                  <button type="button" :disabled="busy || exporting" @click="showAnalysis()">分析结果</button>
                  <button type="button" :disabled="busy || exporting" @click="showAnalysis('knowledge')">章节知识</button>
                </section>
                <section class="action-menu-group" aria-label="审查与修订">
                  <h2>审查与修订</h2>
                  <button type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="openWorkReview">作品审查</button>
                  <button type="button" :disabled="busy || exporting" @click="showHistory">章节历史</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showCollaboration">协作审阅</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showFormatPreview">格式预览</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showReadingProof">阅读与听校</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showChapterFlow('cut')">章节试切</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showRevisionImpact">改稿影响</button>
                  <button v-if="!sourceVisit" type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="showChapterFlow('replay')">码字回放</button>
                  <button type="button" aria-haspopup="dialog" :disabled="busy || exporting" @pointerdown.prevent @click="workflow?.open()">AI 工作流</button>
                </section>
              </ActionMenu>
            </div>
          </div>
          <HandoffPanel v-if="!sourceVisit" :notes="handoffNotes" :current="currentNote" :unlocated="unlocatedNote"
            :disabled="busy || exporting" :leave="writeHandoff" :open="openHandoff"
            :done="(note) => writeHandoff(note.text, note, true)" :reselect="(note) => writeHandoff(note.text, note)"
            @dismiss="noteId = ''" />
          <div v-if="reselecting" class="source-reselect">
            <p>在本章选中新的出处原文。</p>
            <button class="source-link" type="button" :disabled="busy || exporting"
              @click="saveEvidence(reselecting)">用所选原文修正出处</button>
            <button type="button" :disabled="busy || exporting" @click="reselecting = undefined">取消重选</button>
          </div>
          <textarea
            :key="chapter.chapterId"
            ref="textarea"
            tabindex="0"
            class="chapter-text"
            aria-label="章节正文"
            :readonly="frozen"
            lang="zh-CN"
            spellcheck="false"
            @input="input"
            @focus="leaveResourcesPosition(); desk?.manuscriptFocused()"
            @compositionstart="startComposition"
            @compositionend="endComposition"
            @select="schedulePosition"
            @pointerup="schedulePosition"
            @keyup="schedulePosition"
            @scroll.passive="schedulePosition"
          ></textarea>
        </main>
        <WritingDesk v-if="!sourceVisit" ref="desk" :api="deskApi" :work-id="chapter.workId" :chapter-id="chapter.chapterId"
          :blocked="busy || exporting" :manuscript="() => textarea" :current="() => ({ body, revision: queue.savedRevision })"
          :prepare="() => afterSave(async () => {}, '', true)" :input-ready="deskInputReady" :commit="commitDesk"
          @visibility="deskVisibility" @saved="deskSaved" />
        <DraftNotebook v-if="!sourceVisit" ref="notebook" :api="api.draftNotebook" :work-id="chapter.workId"
          :blocked="busy || exporting" :chapter="(id) => api.bookSearchChapter(chapter.workId, id)" :selection="notebookSelection"
          :ideas="() => api.listIdeas(chapter.workId)" :people="async () => (await api.listIdeaTargets(chapter.workId)).characters"
          :commit="commitNotebook" :jump="jumpNotebook" @visibility="notebookVisibility" @close="resumeWriting" />
      </div>
      <BookSearch ref="bookSearch" :work-id="chapter.workId" :work-title="chapter.bookTitle" :qa="api.bookQa" :blind="api.blindReading"
        :chapters="(query) => api.bookSearchChapters(chapter.workId, query)"
        :chapter="(id) => api.bookSearchChapter(chapter.workId, id)" @close="closeBookSearch" @settings="showModelSettings" />
      <WorkReviewPanel ref="workReview" :work-id="chapter.workId" :chapter-id="chapter.chapterId" :volume-id="chapter.volumeId"
        :api="api.workReview" :chapter="(id) => api.bookSearchChapter(chapter.workId, id)"
        @close="closeBookSearch" @settings="showModelSettings" @unblock="showWritingTools('unblock')" @warning="dailyBackupWarning = $event" />
      <aside v-show="showResources" id="writing-resources" class="writing-resources" :class="{ 'creation-sidebar': resourceMode === 'creation' }"
        :aria-labelledby="resourceMode === 'creation' ? 'creation-title' : 'resources-title'">
        <div v-show="resourceMode !== 'creation'" class="resources-heading">
          <h2 id="resources-title">资料</h2>
          <button type="button" aria-label="收起资料" :disabled="busy || exporting" @click="toggleResources">收起</button>
        </div>
        <div v-show="resourceMode !== 'creation'" class="outline-levels" role="group" aria-label="写作资料">
          <button v-for="level in outlineLevels" :key="level" type="button" :aria-pressed="resourceMode === level"
            :disabled="busy || exporting" @click="selectOutline(level)">{{ resourceLabels[level] }}</button>
          <button type="button" :aria-pressed="resourceMode === 'characters'" :disabled="busy || exporting"
            @click="selectKnowledge('characters')">人物</button>
          <button type="button" :aria-pressed="resourceMode === 'world'" :disabled="busy || exporting"
            @click="selectKnowledge('world')">设定</button>
          <button type="button" :aria-pressed="resourceMode === 'scenes'" :disabled="busy || exporting"
            @click="openScenes()">场景</button>
          <button type="button" :aria-pressed="resourceMode === 'analysis'" :disabled="busy || exporting"
            @click="showAnalysis()">分析</button>
          <button type="button" :aria-pressed="resourceMode === 'knowledge'" :disabled="busy || exporting"
            @click="showAnalysis('knowledge')">章节知识</button>
        </div>
        <WritingResources v-show="isOutline" :key="`${chapter.chapterId}-${outlineVersion}`" ref="resources"
          :chapter="chapter" :chapter-title="chapterTitle" :volume-title="currentVolume?.title ?? chapter.volumeTitle"
          :initial="outlines" :busy="busy || exporting" :readonly="frozen"
          @retry="retryOutline" @warning="dailyBackupWarning = $event"
        />
        <CharacterPanel v-show="resourceMode === 'characters'" :key="chapter.workId" ref="characterPanel"
          :work-id="chapter.workId" :chapter-id="chapter.chapterId" :selection="testimonySelection" :visit-evidence="jumpTestimony"
          :busy="busy || exporting"
          :active="showResources && resourceMode === 'characters'" :refresh="characterRefresh" :run="useResources"
          :reference-refresh="referenceRefresh"
          @register="(characterId, kind) => saveEvidence({ characterId, kind })"
          @jump="(id, item, reselect) => jumpToSource({ kind: 'character', id }, item, reselect)"
          @warning="dailyBackupWarning = $event" @open="openRelated" @changed="referenceRefresh++"
        />
        <WorldPanel v-show="resourceMode === 'world'" :key="'world-' + chapter.workId" ref="worldPanel"
          :work-id="chapter.workId" :busy="busy || exporting" :active="showResources && resourceMode === 'world'"
          :refresh="worldRefresh" :reference-refresh="referenceRefresh" :run="useResources"
          @register="entryId => saveEvidence({ entryId })"
          @jump="(id, item, reselect) => jumpToSource({ kind: 'entry', id }, item, reselect)"
          @warning="dailyBackupWarning = $event" @open="openRelated" @changed="referenceRefresh++"
        />
        <ScenePanel v-show="resourceMode === 'scenes'" :key="'scenes-' + chapter.chapterId" ref="scenePanel"
          :owner="{ workId: chapter.workId, chapterId: chapter.chapterId }" :chapter-title="chapterTitle"
          :busy="busy || exporting" :active="showResources && resourceMode === 'scenes'" :refresh="sceneRefresh"
          :run="afterSave" :selected-text="selectedText"
          @jump="jumpToScene" @warning="dailyBackupWarning = $event"
        />
        <AnalysisPanel v-show="resourceMode === 'analysis'" ref="analysisPanel"
          :owner="analysisOwner" :title="chapterTitle" :revision="queue.savedRevision" :dirty="saveStatus !== 'saved' || composing"
          :active="showResources && resourceMode === 'analysis'" :busy="busy || exporting" :decide="decideAnalysis"
          @analyze="analyzeChapter"
        />
        <KnowledgePanel v-if="showResources && resourceMode === 'knowledge'" :key="outlineVersion" ref="knowledgePanel"
          :api="api.knowledge" :owner="analysisOwner" :title="chapterTitle" :revision="queue.savedRevision"
          :dirty="saveStatus !== 'saved' || composing" :active="true" :save="saveForKnowledge" :settings="showModelSettings"
          :jump="jumpKnowledge" @change="knowledgeChanged" @warning="dailyBackupWarning = $event" />
        <WritingToolsPanel v-if="showResources && resourceMode === 'creation'" :key="chapter.chapterId" ref="creation"
          :api="api.writingTools" :work-title="chapter.bookTitle" :volume-title="currentVolume?.title ?? chapter.volumeTitle"
          :current="currentWritingScope" :adopt="adoptWriting"
          :chapters="(query) => api.bookSearchChapters(chapter.workId, query)"
          :chapter="(id) => api.bookSearchChapter(chapter.workId, id)"
          @close="closeWritingTools" @applied="closeWritingTools" @settings="showModelSettings" />
      </aside>
    </div>
    <footer class="statusbar">
      <div class="save-controls">
        <span class="save-status" :data-state="composing ? 'composing' : saveStatus" role="status">
          {{ statusText }}
        </span>
        <template v-if="hasIssue">
          <button v-if="saveStatus === 'failed'" type="button" :disabled="composing || busy || exporting" @click="saveNow">重试</button>
          <button v-else type="button" :disabled="composing || busy || exporting" @click="reloadChapter">重读</button>
          <button type="button" :disabled="composing || busy || exporting" @click="exportDraft">另存 TXT</button>
        </template>
        <small v-if="notice" class="notice" role="status">{{ notice }}</small>
        <small v-if="dailyBackupWarning" class="backup-warning" role="alert">{{ dailyBackupWarning }}</small>
      </div>
      <span class="word-count">本章 {{ wordCount }} 字</span>
    </footer>
    <WorkOverview ref="overview" :api="api" @closed="continueWriting" @warning="dailyBackupWarning = $event" />
    <StorySandbox ref="sandbox" :api="sandboxApi" :chapter-id="chapter.chapterId" @closed="closeSandbox"
      @applied="sandboxApplied" @warning="dailyBackupWarning = $event" />
    <dialog ref="plotDialog" class="plot-dialog" aria-labelledby="plot-heading" @cancel.prevent="closePlot">
      <header><h2 id="plot-heading">剧情资料</h2><button type="button" @click="closePlot">返回正文</button></header>
      <PlotPanel v-if="plotWork === chapter.workId" ref="plotPanel" :key="plotWork" :api="plotApi" :chapter-id="chapter.chapterId"
        :continuity="historyApi" :secrets="secretsApi" :read-chapter="(id) => api.bookSearchChapter(chapter.workId, id)"
        :read-reference="readPlotReference" :initial-id="plotStart" :selection="plotSelection" :jump="jumpPlot" @warning="dailyBackupWarning = $event" />
    </dialog>
    <WorkflowPanel ref="workflow" :definitions="api.workflows" :models="api.models" :knowledge="api.knowledge" :review="api.workReview"
      :owner="analysisOwner" :title="chapterTitle" :volume-id="chapter.volumeId" :save="saveForKnowledge"
      :chapter="(id) => api.bookSearchChapter(chapter.workId, id)" @settings="(purpose) => analysisDialogs?.openSettings(purpose)"
      @roleplay="showWritingTools('roleplay')" @change="knowledgeChanged" @warning="dailyBackupWarning = $event" />
    <AnalysisDialogs ref="analysisDialogs" @closed="restoreAnalysisPosition(); workflow?.refreshModels()" @started="notice = '已开始分析，可在分析结果中查看进度。'" />
    <CollaborationDialog ref="collaboration" :api="api.collaboration"
      :local-work="{ id: chapter.workId, title: chapter.bookTitle, chapterId: chapter.chapterId }"
      :run-after-save="withSavedDraft" @applied="collaborationApplied" @closed="closeCollaboration" />
    <FormatPreview ref="formatPreview" :api="api.collaboration" :records="api.draftNotebook.records" :publication="api.publication"
      @closed="continueWriting" @retained="deskSaved" />
    <PublicationDesk ref="publication" :api="api.publication" @closed="continueWriting" @saved="deskSaved" @jump="jumpToPublicationGap" />
    <ReaderRecordsDialog ref="recordsDialog" :feedback="api.feedback" :ledger="api.ledger" @closed="continueWriting" @saved="deskSaved" />
    <CommunityDialog ref="community" :api="api.community" :chapter-id="chapter.chapterId" :word-count="wordCount" @closed="continueWriting" />
    <ReleasePathDialog ref="releasePath" :state="() => api.chapterFlow.state(chapter.workId)"
      :rescue="async (request) => { await revisionImpact?.showReadingRescue(request) }" />
    <StoryRouteDialog ref="storyRoute" :state="() => api.chapterFlow.state(chapter.workId)" :api="api.storyRoute" @saved="deskSaved" />
    <RevisionImpactDialog ref="revisionImpact" :state="() => api.chapterFlow.state(chapter.workId)"
      :chapter="(id) => api.bookSearchChapter(chapter.workId, id)" :jump="jumpNotebook"
      :save="(record) => api.revisionImpact.save(chapter.workId, record)" @saved="deskSaved" />
    <ChapterFlow ref="chapterFlow" :api="api.chapterFlow" :desk="deskApi" :voice="api.proofVoice" :save-draft="saveChapterFlowDraft" @close="continueWriting"
      @applied="result => reloadChapterFlow(result.chapterId, result.warning, undefined, true)"
      @recovered="result => reloadChapterFlow(chapter.chapterId, result.warning, result)" @check="checkChapterFlowSource" />
    <ReadingProof ref="readingProof" :api="api.collaboration" :desk="deskApi" :voice="api.proofVoice"
      :people="() => api.listCharacters(chapter.workId)" :scenes="(id) => api.listScenes({ workId: chapter.workId, chapterId: id })"
      :current="(id) => api.bookSearchChapter(chapter.workId, id)" :navigate="navigateReading"
      @closed="continueWriting" @saved="deskSaved" />
    <ChapterHistory ref="history" :api="api" :run-after-save="withSavedDraft" :apply-rollback="applyRollback"
      @closed="clearDialogPosition" />
    <dialog ref="dialog" class="title-dialog" aria-labelledby="title-form-heading" @cancel="cancelTitleForm">
      <form v-if="titleForm" class="new-work" @submit.prevent="submitTitleForm">
        <h2 id="title-form-heading">{{ formLabels[titleForm.kind] }}</h2>
        <template v-if="titleForm.kind === 'create-work'">
          <label>书名<input v-model="formTitle" required maxlength="160" autocomplete="off"></label>
          <label>初始卷名<input v-model="firstVolume" required maxlength="160" autocomplete="off"></label>
          <label>首章章题<input v-model="firstChapter" required maxlength="160" autocomplete="off"></label>
        </template>
        <label v-else>标题<input v-model="formTitle" required maxlength="160" autocomplete="off"></label>
        <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>
        <div class="dialog-actions">
          <button type="button" :disabled="busy" @click="closeTitleForm">取消</button>
          <button class="primary" type="submit" :disabled="busy">{{ busy ? '正在处理…' : '确定' }}</button>
        </div>
      </form>
    </dialog>
  </div>
</template>
