<script setup lang="ts">
import ActionMenu from '../shared/ActionMenu.vue'
import { App as AndroidApp } from '@capacitor/app'
import type { PluginListenerHandle } from '@capacitor/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { ChapterTransfer, Idea, TitledItem, WritingPosition } from '../shared/library'
import type { SavedSearchChapter } from '../shared/book-search'
import { locateProofing, staleProof } from '../shared/reading-proof'
import type { ProofTarget, TextRange } from '../shared/reading-proof'
import { collaboration, deviceFeedback, draftImports, handoffApi, local, message, pickRecordFile, screenshotShare, workReview } from './device'
import { useAutomaticReview } from '../shared/automatic-review-runner'
import type { Chapter, Directory, ImportedDraft, Recent, SourceRequest } from './device'
import { mobileSync as sync } from './sync'
import TitleDialog from './TitleDialog.vue'
import BookDirectory from './BookDirectory.vue'
import LibrarySettings from './LibrarySettings.vue'
import SyncPage from './SyncPage.vue'
import WritingPage from './WritingPage.vue'
import ReaderRecordsDialog from '../shared/ReaderRecordsDialog.vue'
import PlanningSheet from './PlanningSheet.vue'
import ImportDraft from '../shared/ImportDraft.vue'
import CollaborationDialog from '../shared/CollaborationDialog.vue'
import { useAutomaticSync } from '../shared/automatic-sync'
import { activeHandoffs, syncLabels } from '../shared/handoff'
import type { HandoffNote, HandoffWrite, WorkSyncState } from '../shared/handoff'
import type { SyncResult } from '../shared/webdav'

const page = ref<'shelf' | 'directory' | 'writing' | 'sync' | 'library'>('shelf')
const shelf = ref<TitledItem[]>([])
const generation = ref('')
const reviewInbox = ref<InstanceType<typeof CollaborationDialog>>()
const collaborationApi = collaboration(() => generation.value)
useAutomaticReview(workReview(() => generation.value))
const recent = ref<Recent>()
const work = ref<Directory>()
const records = ref<InstanceType<typeof ReaderRecordsDialog>>()
const feedbackApi = deviceFeedback(() => generation.value)
const ledgerApi = sync.ledgerApi(() => generation.value)
const sharedCount = ref(0)
const sharedWork = ref('')
const sharedBusy = ref(false)

async function checkScreenshotShare() {
  sharedCount.value = await screenshotShare.count()
  if (sharedCount.value && !shelf.value.some((item) => item.id === sharedWork.value)) {
    sharedWork.value = work.value?.id ?? shelf.value[0]?.id ?? ''
  }
}

async function openSharedRecords(mode: 'feedback' | 'ledger') {
  if (!sharedWork.value || sharedBusy.value || document.querySelector('dialog[open]')) return
  sharedBusy.value = true
  const files: File[] = []
  try {
    const count = sharedCount.value
    for (let i = 0; i < count; i++) {
      const file = await screenshotShare.read(i)
      if (file) files.push(file)
    }
    if (files.length) records.value?.open(sharedWork.value, mode, files)
  } catch (failure) {
    error.value = message(failure, '无法读取分享截图。')
    if (files.length) records.value?.open(sharedWork.value, mode, files)
  } finally {
    sharedBusy.value = false
    await checkScreenshotShare().catch(() => {})
  }
}

async function discardSharedRecords() {
  await screenshotShare.discard()
  sharedCount.value = 0
}

function recordsSaved(warning?: string) {
  if (warning) error.value = warning
  savedWork()
}
const chapter = ref<Chapter>()
const sourceVisit = ref<{ request: SourceRequest; originalId: string; position: WritingPosition; focused: boolean }>()
const restoredPosition = ref(false)
const restoredFocus = ref(false)
const sourceSaved = ref(false)
const syncFrom = ref<Directory>()
const titleDialog = ref<InstanceType<typeof TitleDialog>>()
const importDialog = ref<{ open: () => void }>()
const writing = ref<InstanceType<typeof WritingPage>>()
const planning = ref<InstanceType<typeof PlanningSheet>>()
const initialScene = ref<Idea>()
const initialPlot = ref<string>()
const syncPage = ref<InstanceType<typeof SyncPage>>()
const directoryPage = ref<InstanceType<typeof BookDirectory>>()
const chapterMoveUndo = ref<ChapterTransfer>()
const libraryPage = ref<InstanceType<typeof LibrarySettings>>()
const error = ref('')
const busy = ref(true)
const notes = handoffApi(() => generation.value)
const bookNotes = ref<Record<string, HandoffNote[]>>({})
const bookStates = ref<Record<string, WorkSyncState>>({})
const bookFailures = ref<Record<string, string>>({})
const handoffFocus = ref<HandoffNote>()
const automaticWork = ref('')
const syncCommitting = ref(false)
const activeState = computed(() => work.value && bookStates.value[work.value.id])
const noteRequests = new Map<string, number>()
const stateRequests = new Map<string, number>()
const editorEpoch = ref(0)
const writingReceipt = ref<{ notice?: string; warning?: string; readingFocus?: TextRange | null }>()
const handles: PluginListenerHandle[] = []
const scheduleSync = useAutomaticSync(checkWork, checkForeground)

function checkForeground() {
  if (page.value === 'shelf') {
    for (const { id } of shelf.value) scheduleSync(id)
  } else if (page.value === 'directory' || page.value === 'writing') scheduleSync(work.value?.id)
}

async function refreshNotes(id: string) {
  const current = generation.value
  const request = (noteRequests.get(id) ?? 0) + 1
  noteRequests.set(id, request)
  const entries = await notes.notes(id)
  if (current !== generation.value || noteRequests.get(id) !== request) return
  bookNotes.value[id] = entries
  if (work.value?.id === id && handoffFocus.value && !entries.some(({ id, done }) => id === handoffFocus.value!.id && !done)) {
    handoffFocus.value = undefined
  }
}

async function refreshBookState(id: string) {
  const current = generation.value
  const request = (stateRequests.get(id) ?? 0) + 1
  stateRequests.set(id, request)
  const state = await sync.state(id)
  if (current !== generation.value || stateRequests.get(id) !== request) return
  bookStates.value[id] = state.status === 'synced' && chapter.value?.workId === id && writing.value?.hasUnsavedDraft()
    ? { ...state, status: 'local' } : state
  return state
}

async function retryWriting() {
  const id = work.value?.id
  if (!id) return
  if (bookStates.value[id]?.status === 'conflict') await writing.value?.backToSync()
  else scheduleSync(id, 0, true)
}

function preference(id: string, state: WorkSyncState) { bookStates.value[id] = state }

async function checkWork(id: string, manual: boolean) {
  const current = generation.value
  const ready = () => current === generation.value && !busy.value && !document.querySelector('dialog[open]') &&
    (manual || document.visibilityState === 'visible') &&
    (page.value === 'shelf' && shelf.value.some((item) => item.id === id) ||
      work.value?.id === id && (page.value === 'directory' && !directoryPage.value?.isBusy() ||
        page.value === 'writing' && writing.value?.canAutoSync()))
  if (!ready()) return
  try {
    const state = await refreshBookState(id)
    if (!state?.bound || (!manual && !state.enabled) || !ready()) return
    automaticWork.value = id
    bookFailures.value[id] = ''
    const preview = await sync.preview({ id, from: 'local' })
    if (preview.direction === 'paused') {
      bookFailures.value[id] = preview.message ?? '同步已暂停。'
      return
    }
    if (preview.needsFollowup) scheduleSync(id, 100, manual)
    if (preview.direction === 'none' || !ready()) return
    const result = await sync.transfer(preview.token, undefined, async (apply) => {
      if (!ready()) return { kind: 'pending', message: '本机正在编辑或已切换作品。' }
      const writer = page.value === 'writing' ? writing.value : undefined
      const commit = async (): Promise<SyncResult> => {
        const position = writer?.livePosition()
        const result = await apply()
        if (result.updated) {
          if (work.value?.id === id) work.value = await readWork(id)
          if (writer && chapter.value?.workId === id) {
            const found = await local.chapter(chapter.value.id, false)
            if (found && (found.revision !== chapter.value.revision || found.volumeId !== chapter.value.volumeId)) {
              chapter.value = position ? { ...found, position } : found
              restoredPosition.value = Boolean(position)
              editorEpoch.value++
            }
          }
          await refreshNotes(id)
        }
        return result
      }
      syncCommitting.value = true
      try { return writer ? await writer.withAutoCommit(commit) : await commit() }
      finally { syncCommitting.value = false }
    })
    if (result.needsFollowup) scheduleSync(id, 100, manual)
    else if (result.kind === 'pending') bookFailures.value[id] = result.message
  } catch (failure) {
    bookFailures.value[id] = message(failure, '同步未能完成，请重试。')
  } finally {
    if (automaticWork.value === id) automaticWork.value = ''
    await refreshBookState(id).catch(() => undefined)
  }
}

function savedWork() {
  const id = work.value?.id
  if (!id) return
  void refreshBookState(id).catch(() => undefined)
  scheduleSync(id, 1500)
}

function directoryChanged(updated: Directory) {
  const { chapterMove, ...next } = updated
  work.value = next
  if (chapterMove) savedWork()
}

async function openHandoff(note: HandoffNote) {
  const found = await local.chapter(note.source.chapterId)
  if (!found || found.draft) throw new Error('原句所在章节无法打开。请从目录检查章节和待处理草稿。')
  if (work.value?.id !== found.workId) work.value = await readWork(found.workId)
  showChapter(found)
  // 同章打开同一张便签也要触发一次定位，按刚保存的正文重新核对原句。
  handoffFocus.value = { ...note }
}

async function writeHandoff(write: HandoffWrite) {
  const id = work.value?.id
  if (!id || chapter.value?.id !== write.note.source.chapterId) throw new Error('便签所在章节已切换，请重试。')
  await notes.write(id, write)
  await refreshNotes(id)
  handoffFocus.value = write.note.done ? undefined : write.note
  savedWork()
}

async function act(action: () => Promise<void>) {
  if (busy.value || syncCommitting.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, '无法读取本机书库，请重试。') }
  finally { busy.value = false }
}

async function refreshShelf() {
  const result = await local.shelf()
  shelf.value = result.works
  recent.value = result.recent
  generation.value = result.generation
  await Promise.allSettled(result.works.map(({ id }) => refreshNotes(id)))
}

async function readWork(id: string) {
  const found = await local.directory(id)
  if (!found) throw new Error('这部作品已找不到，请返回书架。')
  return found
}

async function focusPage() {
  await nextTick()
  document.querySelector<HTMLElement>('.page-heading h1')?.focus({ preventScroll: true })
}

function create() {
  void titleDialog.value?.open({ heading: '新建作品', label: '书名', save: async (title) => {
    const created = await local.structure({ action: 'create', title, workId: crypto.randomUUID() })
    work.value = created
    shelf.value = [{ id: created.id, title: created.title }, ...shelf.value]
    page.value = 'directory'
    void focusPage()
  } })
}

async function saveBeforeImport(action: () => Promise<void>) {
  if (busy.value || page.value !== 'shelf') return false
  await action()
  return true
}

function showImported(result: ImportedDraft) {
  work.value = result.directory
  showChapter(result.chapter, { warning: result.dailyBackupWarning })
}

function applyRollback(selected: Chapter, warning?: string) {
  markChanged()
  chapter.value = selected
  writingReceipt.value = { notice: '已回滚，回滚前稿已留存。', warning }
  editorEpoch.value++
  savedWork()
}

function applyWritingAdoption(selected: Chapter, notice: string, warning?: string) {
  markChanged()
  chapter.value = selected
  restoredPosition.value = true
  writingReceipt.value = { notice, warning }
  editorEpoch.value++
  savedWork()
  void nextTick(() => writing.value?.focusManuscript())
}

const openWork = (id: string) => act(async () => {
  work.value = await readWork(id)
  page.value = 'directory'
  scheduleSync(id)
  void focusPage()
})

const showShelf = () => act(async () => {
  await refreshShelf()
  work.value = undefined
  page.value = 'shelf'
  checkForeground()
  void focusPage()
})

const showLibrary = () => act(async () => {
  page.value = 'library'
  void focusPage()
})

function restored() {
  work.value = undefined
  chapter.value = undefined
  sourceVisit.value = undefined
  syncFrom.value = undefined
  recent.value = undefined
  shelf.value = []
  bookNotes.value = {}
  bookStates.value = {}
  bookFailures.value = {}
  handoffFocus.value = undefined
}

const openChapter = (id: string, idea?: Idea) => act(async () => {
  const found = await local.chapter(id)
  if (!found) throw new Error('此章已找不到，请从目录重新选择。')
  if (work.value?.id !== found.workId) work.value = await readWork(found.workId)
  showChapter(found)
  initialScene.value = idea
})

const matchIdea = (idea: Idea) => act(async () => {
  if (!idea.workId) return
  if (page.value !== 'writing' || chapter.value?.workId !== idea.workId) {
    const owner = await readWork(idea.workId)
    const id = idea.chapterId ?? owner.volumes.find((volume) => volume.chapters.length)?.chapters[0].id
    const found = id && await local.chapter(id)
    if (!found || found.workId !== owner.id) throw new Error('此作品没有可打开的章节。')
    work.value = owner
    showChapter(found)
    await nextTick()
  }
  savedWork()
  await writing.value?.openNotebook(false, idea)
})

async function openDraftChapter(target: SavedSearchChapter, range?: { start: number; end: number }) {
  const found = await local.chapter(target.chapterId)
  if (!found || found.workId !== work.value?.id) throw new Error('原章已找不到，请从目录核对。')
  const current = found.draft?.body ?? found.body
  showChapter(found, { readingFocus: current === target.body ? range ?? null : null })
}

async function openReadingChapter(target: ProofTarget, reselect: boolean, leave: () => void) {
  const from = chapter.value
  const found = await local.chapter(target.chapter.id, false)
  if (!from || chapter.value !== from || !found || found.workId !== from.workId || found.generation !== from.generation) {
    throw new Error('原章暂时无法打开，请从目录核对。')
  }
  if (found.draft) throw new Error('原章有待处理草稿。请从目录打开原章后重新选择。')
  const range = reselect ? undefined : await locateProofing(found.body, target)
  if (!reselect && !range) return false
  const reopened = await local.chapter(found.id)
  if (chapter.value !== from || !reopened || reopened.body !== found.body || reopened.draft) return false
  leave()
  if (reopened.id === from.id) editorEpoch.value++
  showChapter(reopened, { notice: reselect ? staleProof : undefined, readingFocus: range ?? null })
  return true
}

function showChapter(found: Chapter, receipt?: typeof writingReceipt.value) {
  initialScene.value = undefined
  chapter.value = found
  writingReceipt.value = receipt
  restoredPosition.value = restoredFocus.value = sourceSaved.value = false
  handoffFocus.value = undefined
  page.value = 'writing'
  scheduleSync(found.workId)
}

const openFlowChapter = (id: string, changed: boolean, warning?: string, range?: TextRange) => act(async () => {
  const from = chapter.value
  if (!from) return
  const found = await local.chapter(id)
  if (!found || found.workId !== from.workId) throw new Error('章节无法重开，请从目录核对。')
  if (changed) {
    work.value = await readWork(found.workId)
    markChanged()
  }
  editorEpoch.value++
  showChapter(found, { notice: range ? '已取回一句。' : changed ? '章序已更新，原稿可在拆并留版中查看。' : '请结合留版和当前正文核对出处。',
    warning, readingFocus: range })
})

function markChanged() {
  const id = chapter.value?.workId
  if (id && bookStates.value[id]?.status === 'synced') {
    stateRequests.set(id, (stateRequests.get(id) ?? 0) + 1)
    bookStates.value[id] = { ...bookStates.value[id], status: 'local' }
  }
  sourceSaved.value = Boolean(sourceVisit.value)
}

async function openSource(request: SourceRequest, position: WritingPosition, focused: boolean) {
  const from = chapter.value
  if (!from || sourceVisit.value) return
  const target = await local.chapter(request.source.chapterId, false)
  if (page.value !== 'writing' || chapter.value !== from || sourceVisit.value) return
  if (!target || target.workId !== from.workId || target.generation !== from.generation) {
    throw new Error('原出处章节已找不到，请重新打开资料。')
  }
  if (target.draft) throw new Error('原出处章节有待处理草稿，请先从目录打开该章。')
  const { location, quote } = request.source
  const verified = location && location.chapterId === target.id && location.revision === target.revision &&
    target.body.slice(location.start, location.end) === quote
  if (!verified && !request.reselect && request.kind !== 'testimony') throw new Error('正文已变化，出处待定位。请重选出处。')
  sourceSaved.value = restoredPosition.value = restoredFocus.value = false
  sourceVisit.value = { request: { ...request, source: { ...request.source, location: verified ? location : null } },
    originalId: from.id, position, focused }
  chapter.value = target
}

const leaveChapter = () => act(async () => {
  if (!chapter.value) return
  const visit = sourceVisit.value
  if (visit) {
    const original = await local.chapter(visit.originalId)
    if (!original || original.workId !== chapter.value.workId || original.generation !== chapter.value.generation) {
      throw new Error('原稿已找不到，请从目录重新打开。')
    }
    chapter.value = { ...original, position: visit.position }
    restoredPosition.value = true
    restoredFocus.value = visit.focused
    if (visit.request.kind === 'plot') initialPlot.value = visit.request.plotId
    sourceVisit.value = undefined
    return
  }
  work.value = await readWork(chapter.value.workId)
  chapter.value = undefined
  page.value = 'directory'
  void focusPage()
})

const showSync = (from?: Directory) => act(async () => {
  if (automaticWork.value) return
  await refreshShelf()
  syncFrom.value = from
  page.value = 'sync'
})

const leaveSync = () => act(async () => {
  if (syncFrom.value) {
    work.value = await readWork(syncFrom.value.id)
    page.value = 'directory'
  } else {
    await refreshShelf()
    page.value = 'shelf'
  }
  checkForeground()
  void focusPage()
})

async function imported(id: string) {
  try {
    await refreshShelf()
    if (syncFrom.value?.id === id) syncFrom.value = await readWork(id)
    await refreshBookState(id)
  } catch (failure) { error.value = message(failure, '已下载。请返回书架刷新作品。') }
}

function back() {
  const dialog = document.activeElement?.closest<HTMLDialogElement>('dialog[open]') ??
    [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1)
  if (dialog) {
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close()
    return
  }
  const menu = document.querySelector<HTMLDetailsElement>('.action-menu[open]')
  if (menu) {
    menu.open = false
    return
  }
  if (page.value === 'writing') void writing.value?.back()
  else if (page.value === 'sync') syncPage.value?.back()
  else if (page.value === 'directory') directoryPage.value?.back()
  else if (page.value === 'library') libraryPage.value?.back()
  else void AndroidApp.minimizeApp()
}

function suspend() { void writing.value?.suspend() }
function visibility() { if (document.visibilityState === 'hidden') suspend() }
function viewport() {
  const height = window.visualViewport?.height ?? window.innerHeight
  document.documentElement.style.setProperty('--android-vh', `${Math.round(height)}px`)
}

onMounted(async () => {
  document.addEventListener('visibilitychange', visibility)
  window.visualViewport?.addEventListener('resize', viewport)
  window.addEventListener('resize', viewport)
  viewport()
  busy.value = false
  await act(refreshShelf)
  checkForeground()
  void checkScreenshotShare().catch(() => {})
  for (const handle of await Promise.allSettled([AndroidApp.addListener('backButton', back), screenshotShare.listen(() => { void checkScreenshotShare().catch(() => {}) }),
    AndroidApp.addListener('pause', suspend), AndroidApp.addListener('resume', checkForeground)])) {
    if (handle.status === 'fulfilled') handles.push(handle.value)
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', visibility)
  window.visualViewport?.removeEventListener('resize', viewport)
  window.removeEventListener('resize', viewport)
  for (const handle of handles) void handle.remove()
})
</script>

<template>
  <main class="workbench">
    <div v-if="error" class="global-error">
      <p class="error" role="alert">{{ error }}</p><button type="button" class="quiet-button" @click="error = ''">关闭</button>
    </div>
    <section v-if="sharedCount" class="share-intake" aria-label="已分享截图">
      <strong>已分享 {{ sharedCount }} 张截图到工作台</strong>
      <p v-if="!shelf.length">请先在书架建书或下载作品。</p>
      <div class="actions">
        <label v-if="shelf.length">作品 <select v-model="sharedWork" :disabled="sharedBusy">
          <option v-for="item in shelf" :key="item.id" :value="item.id">{{ item.title }}</option>
        </select></label>
        <button type="button" :disabled="!sharedWork || sharedBusy" @click="openSharedRecords('feedback')">识别为读者反馈</button>
        <button type="button" :disabled="!sharedWork || sharedBusy" @click="openSharedRecords('ledger')">识别为收入账单</button>
        <button type="button" :disabled="sharedBusy" @click="act(discardSharedRecords)">取消分享导入</button>
      </div>
    </section>
    <section v-if="page === 'shelf'" class="reading-page" aria-label="书架">
      <nav class="page-bar" aria-label="页面操作">
        <span class="workbench-label"><i class="bookmark" aria-hidden="true"></i> 网文创作工作台</span>
        <div class="actions">
          <button type="button" class="quiet-button" :disabled="busy || !!automaticWork" @click="showSync()">作品同步</button>
          <ActionMenu label="书架工具">
            <button type="button" class="quiet-button" aria-haspopup="dialog" @click="reviewInbox?.open()">审阅收件箱</button>
            <button type="button" class="quiet-button" :disabled="busy" @click="showLibrary">书库设置</button>
          </ActionMenu>
        </div>
      </nav>
      <div class="page-sheet">
        <header class="page-heading shelf-heading">
          <h1 tabindex="-1">书架</h1>
          <div class="actions">
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="planning?.open()">灵感速记</button>
            <button type="button" class="quiet-button" aria-haspopup="dialog" :disabled="busy" @click="importDialog?.open()">导入旧稿</button>
            <button type="button" class="ink-button" :disabled="busy" @click="create">新建作品</button>
          </div>
        </header>
        <section v-if="recent" class="recent-entry" aria-labelledby="recent-heading">
          <h2 id="recent-heading">继续写作</h2>
          <button type="button" class="recent-chapter" :disabled="busy" @click="openChapter(recent.id)">
            <span><strong>{{ recent.title }}</strong><small>{{ recent.workTitle }}</small></span><span aria-hidden="true">›</span>
          </button>
        </section>
        <ul v-if="shelf.length" class="rule-list shelf-list">
          <li v-for="item in shelf" :key="item.id">
            <button type="button" class="book-row" :disabled="busy" @click="openWork(item.id)">
              <span>{{ item.title }}</span><small v-if="bookStates[item.id]?.bound">{{ syncLabels[bookStates[item.id].status] }}</small>
              <span class="row-arrow" aria-hidden="true">›</span>
            </button>
            <div v-if="activeHandoffs(bookNotes[item.id] ?? []).length || bookFailures[item.id]" class="actions">
              <button v-if="activeHandoffs(bookNotes[item.id] ?? []).length" type="button" class="quiet-button" :disabled="busy"
                :aria-label="`接着写 · ${item.title}`" @click="act(() => openHandoff(activeHandoffs(bookNotes[item.id])[0]))">接着写</button>
              <button v-if="bookFailures[item.id] && bookStates[item.id]?.status !== 'conflict'" type="button" class="quiet-button"
                :disabled="!!automaticWork" @click="scheduleSync(item.id, 0, true)">重试同步</button>
              <small v-if="bookFailures[item.id]" role="status">{{ bookFailures[item.id] }}</small>
            </div>
          </li>
        </ul>
        <p v-else-if="!busy" class="empty-line">可以离线新建作品、导入旧稿，或通过 WebDAV 下载已有稿件。</p>
        <p v-else class="empty-line" role="status">正在读取书架…</p>
      </div>
      <TitleDialog ref="titleDialog" />
      <ImportDraft ref="importDialog" :api="draftImports" :run-after-save="saveBeforeImport" @imported="showImported" />
    </section>
    <template v-else-if="page === 'directory' && work">
      <div v-if="activeState" class="actions work-sync-status">
        <small role="status">{{ syncLabels[activeState.status] }} {{ bookFailures[work.id] }}</small>
        <button v-if="activeState.status === 'conflict'" type="button" :disabled="!!automaticWork" @click="showSync(work)">处理冲突</button>
        <button v-else-if="bookFailures[work.id]" type="button" :disabled="!!automaticWork"
          @click="scheduleSync(work.id, 0, true)">重试同步</button>
      </div>
      <BookDirectory ref="directoryPage" v-model:move-undo="chapterMoveUndo" :work="work" @back="showShelf" @sync="showSync(work)"
        @change="directoryChanged" @open="openChapter" @planning="planning?.open(work)" />
    </template>
    <WritingPage v-else-if="page === 'writing' && chapter && work" ref="writing" :key="`${sourceVisit ? 'source' : editorEpoch}:${chapter.id}`"
      :chapter="chapter" :work-title="work.title" :clean="activeState?.status === 'synced'" :leave="leaveChapter" :jump="openSource"
      :sync-status="activeState?.status" :sync-failure="bookFailures[work.id]" :sync-busy="!!automaticWork" :retry-sync="retryWriting"
      :show-sync="() => showSync(work)" :open-draft-chapter="openDraftChapter" :open-reading-chapter="openReadingChapter"
      :handoff-notes="bookNotes[work.id] ?? []" :handoff-focus="handoffFocus?.source.chapterId === chapter.id ? handoffFocus : undefined"
      :open-handoff="openHandoff" :write-handoff="writeHandoff" @dismiss-handoff="handoffFocus = undefined" @saved="savedWork"
      :source="sourceVisit?.request" :restored-position="restoredPosition" :restored-focus="restoredFocus" :source-saved="sourceSaved"
      :initial-scene="initialScene" @scene-opened="initialScene = undefined" :initial-plot="initialPlot" @plot-opened="initialPlot = undefined"
      :initial-notice="sourceVisit ? undefined : writingReceipt?.notice" :initial-warning="sourceVisit ? undefined : writingReceipt?.warning"
      :initial-reading-focus="sourceVisit ? undefined : writingReceipt?.readingFocus"
      @change="markChanged" @rollback="applyRollback" @adopted="applyWritingAdoption" @flow-opened="openFlowChapter" @publication-jump="openChapter"
      @records="(mode) => { if (work) records?.open(work.id, mode) }" />
    <SyncPage v-else-if="page === 'sync'" ref="syncPage" :works="shelf" :work-id="syncFrom?.id" :service="sync" @back="leaveSync" @imported="imported" @preference="preference" />
    <LibrarySettings v-else-if="page === 'library'" ref="libraryPage" :restore="(token) => sync.restoreLibrary(token)" @back="showShelf" @restored="restored" />
    <PlanningSheet ref="planning" :works="shelf" :generation="generation" @chapter="openChapter" @match="matchIdea" />
    <CollaborationDialog ref="reviewInbox" :api="collaborationApi" />
    <ReaderRecordsDialog ref="records" mobile :feedback="feedbackApi" :ledger="ledgerApi" :picker="pickRecordFile" @saved="recordsSaved" />
  </main>
</template>

<style scoped>
.work-sync-status { padding: 4px 12px; }
.shelf-list .actions { padding-inline: 10px; }
.share-intake { padding: 12px; border-bottom: 1px solid var(--rule); background: var(--surface, var(--paper)); }
.share-intake .actions { margin-top: 8px; }
</style>
