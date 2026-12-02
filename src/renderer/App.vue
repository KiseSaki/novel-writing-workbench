<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import type { Idea, ImportedDraft, LibraryFileResult, OpenedDesk, RestorePreview, RestoredLibrary } from '../shared/library'
import { useAutomaticSync } from '../shared/automatic-sync'
import { syncLabels } from '../shared/handoff'
import type { WorkSyncState } from '../shared/handoff'
import type { SyncPullResult } from '../shared/webdav'
import Editor from './Editor.vue'
import { useAutomaticReview } from '../shared/automatic-review-runner'
import ImportDraft from '../shared/ImportDraft.vue'
import PlanningDialog from './PlanningDialog.vue'
import WebDavDialog from './WebDavDialog.vue'
import CollaborationDialog from '../shared/CollaborationDialog.vue'

const api = window.workbench
useAutomaticReview(api.workReview)
const desk = ref<OpenedDesk | null>(null)
const editor = ref<InstanceType<typeof Editor> | null>(null)
const importDialog = ref<{ open: () => void; busy: boolean } | null>(null)
const planning = ref<InstanceType<typeof PlanningDialog> | null>(null)
const syncDialog = ref<InstanceType<typeof WebDavDialog> | null>(null)
const collaboration = ref<InstanceType<typeof CollaborationDialog>>()
const syncStatus = ref('')
const activeWork = ref('')
const workState = ref<WorkSyncState>()
const automaticBusy = ref(false)
const syncFailure = ref('')
let stateRequest = 0
const importWarning = ref('')
const pending = ref(true)
const error = ref('')
const startupFailed = ref(false)
const bookTitle = ref('')
const volumeTitle = ref('')
const chapterTitle = ref('')
const deskVersion = ref(0)
const toolsDialog = ref<HTMLDialogElement | null>(null)
const toolsBusy = ref(false)
const toolsError = ref('')
const toolsReceipt = ref('')
const restorePreview = ref<RestorePreview>()
const fileTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
let activity: Promise<void> | undefined

const scheduleSync = useAutomaticSync(checkWork, () => scheduleSync(activeWork.value))

async function refreshSyncState(id = activeWork.value) {
  if (!id || id !== activeWork.value) return
  const request = ++stateRequest
  const next = await api.webdav.state(id).catch(() => undefined)
  if (request === stateRequest && id === activeWork.value && next) {
    workState.value = next.status === 'synced' && editor.value?.hasUnsavedDraft() ? { ...next, status: 'local' } : next
  }
  return next
}

function selectWork(id: string) {
  if (id === activeWork.value) return
  activeWork.value = id
  workState.value = undefined
  syncFailure.value = syncStatus.value = ''
  void refreshSyncState(id)
  scheduleSync(id)
}

function savedWork(id: string) {
  if (id !== activeWork.value) return
  void refreshSyncState(id)
  scheduleSync(id, 1500)
}

function dirtyWork(id: string) {
  if (id === activeWork.value && workState.value?.status === 'synced') {
    stateRequest++
    workState.value = { ...workState.value, status: 'local' }
  }
}

function changedPreference(id: string, state: WorkSyncState) {
  if (id === activeWork.value) workState.value = state
}

function manualStatus(message: string) {
  syncStatus.value = message
  syncFailure.value = ''
  void refreshSyncState()
}

async function checkWork(id: string, manual: boolean) {
  const target = editor.value
  const ready = () => target === editor.value && id === activeWork.value && !toolsBusy.value &&
    (manual || document.visibilityState === 'visible') &&
    !syncDialog.value?.busy && Boolean(target?.canAutoSync(id))
  if (!ready()) return
  const state = await refreshSyncState(id)
  if (!state?.bound || (!manual && !state.enabled) || !ready()) return
  automaticBusy.value = true
  syncFailure.value = ''
  try {
    const preview = await api.webdav.preview({ id, from: 'local' })
    if (preview.direction === 'paused') {
      if (id === activeWork.value) syncFailure.value = preview.message ?? '同步已暂停。'
      return
    }
    if (preview.needsFollowup) scheduleSync(id, 100, manual)
    if (preview.direction === 'none' || !ready()) return
    let result = await api.webdav.transfer(preview.token)
    if (result.kind === 'ready' && ready()) {
      await target!.withSavedDraft(async () => {
        const applied = await api.webdav.apply(preview.token)
        result = applied
        if (applied.opened) await target!.applySyncedDesk(applied.opened, applied.dailyBackupWarning)
        await target!.refreshNotes()
      })
    }
    if (result.needsFollowup) scheduleSync(id, 100, manual)
    else if (result.kind === 'pending' && id === activeWork.value) syncFailure.value = result.message
  } catch (error) {
    if (id === activeWork.value) syncFailure.value = error instanceof Error ? error.message : '同步未能完成，请重试。'
  } finally {
    automaticBusy.value = false
    await refreshSyncState(id)
  }
}

async function matchIdea(idea: Idea) {
  if (editor.value) return editor.value.openNotebookIdea(idea)
  if (!idea.workId || pending.value) return
  pending.value = true
  error.value = ''
  try {
    const workId = idea.workId
    const chapterId = idea.chapterId ?? (await api.listIdeaTargets(workId)).chapters[0]?.id
    if (!chapterId) throw new Error('此作品没有可打开的章节。')
    desk.value = await api.openChapter(workId, chapterId)
    await nextTick(() => editor.value?.openNotebookIdea(idea))
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '未能打开灵感所属作品。'
  } finally { pending.value = false }
}

function openRecent() {
  pending.value = true
  error.value = ''
  activity = api.openRecent().then((opened) => {
    desk.value = opened
    startupFailed.value = false
  }).catch(() => {
    startupFailed.value = true
    error.value = '书库暂时无法读取。'
  }).finally(() => {
    pending.value = false
  })
}

function createWork() {
  if (pending.value) return
  const titles = {
    bookTitle: bookTitle.value.trim(),
    volumeTitle: volumeTitle.value.trim(),
    chapterTitle: chapterTitle.value.trim(),
  }
  if (!titles.bookTitle || !titles.volumeTitle || !titles.chapterTitle) {
    error.value = '请填写书名、初始卷名和首章章题。'
    return
  }
  pending.value = true
  error.value = ''
  activity = api.createWork(titles).then((created) => {
    desk.value = created
  }).catch(() => {
    error.value = '作品未能创建，请重试。'
  }).finally(() => {
    pending.value = false
  })
}

async function saveBeforeImport(action: () => Promise<void>) {
  if (editor.value) return editor.value.withSavedDraft(action)
  await action()
  return true
}

function showImported(draft: ImportedDraft) {
  importWarning.value = draft.dailyBackupWarning ?? ''
  desk.value = draft.desk
  deskVersion.value++
}

async function applyDownloaded(token: string): Promise<SyncPullResult> {
  await activity
  await nextTick()
  const currentEditor = editor.value
  let result: SyncPullResult = {
    kind: 'pending', message: '本机当前编辑尚未完成保存。远端稿暂未应用，请重新预览。',
  }
  if (currentEditor) {
    await currentEditor.withSavedDraft(async () => {
      try {
        result = await api.webdav.apply(token)
      } catch (error) {
        result = { kind: 'pending', message: error instanceof Error ? error.message : '远端稿未能应用到本机书库。请重试。' }
        return
      }
      if (result.opened) await currentEditor.applySyncedDesk(result.opened, result.dailyBackupWarning)
    })
  } else {
    pending.value = true
    try {
      result = await api.webdav.apply(token)
      if (result.opened) {
        desk.value = result.opened
        importWarning.value = result.dailyBackupWarning ?? ''
      }
    } finally { pending.value = false }
  }
  return result
}

function openTools() {
  toolsError.value = ''
  toolsReceipt.value = ''
  toolsDialog.value?.showModal()
}

async function useTools(action: () => Promise<void>) {
  if (toolsBusy.value) return
  toolsBusy.value = true
  toolsError.value = ''
  toolsReceipt.value = ''
  try {
    await action()
  } catch {
    toolsError.value = '书库操作未能完成，请重试。'
  } finally {
    toolsBusy.value = false
  }
}

async function withSavedDraft(action: () => Promise<void>) {
  if (!editor.value) {
    await action()
    return true
  }
  // 文件操作已有可见反馈，保留编辑器自身的保存失败处理。
  let completed = false
  if (!await editor.value.withSavedDraft(async () => {
    try {
      await action()
      completed = true
    } catch {
      toolsError.value = '书库操作未能完成，请重试。'
    }
  })) {
    toolsError.value = '请关闭面板，确认正文和资料中的编辑已处理后再试。'
  }
  return completed
}

function backupLibrary() {
  return useTools(async () => {
    await withSavedDraft(async () => {
      const result = await api.backupLibrary()
      if (result.kind === 'ok') toolsReceipt.value = `书库已备份到 ${result.value}`
      if (result.kind === 'error') toolsError.value = result.message
    })
  })
}

function selectRestore() {
  return useTools(async () => {
    const result = await api.selectRestore()
    if (result.kind === 'ok') restorePreview.value = result.value
    if (result.kind === 'error') toolsError.value = result.message
  })
}

async function clearPreview() {
  if (!restorePreview.value) return
  const { id } = restorePreview.value
  restorePreview.value = undefined
  await api.cancelRestore(id)
}

function closeTools(event?: Event) {
  event?.preventDefault()
  if (toolsBusy.value) return
  toolsDialog.value?.close()
  void useTools(clearPreview)
}

function confirmRestore() {
  return useTools(async () => {
    const preview = restorePreview.value
    if (!preview) return
    let result: LibraryFileResult<RestoredLibrary> | undefined
    if (!await withSavedDraft(async () => { result = await api.restoreLibrary(preview.id) })) return
    await clearPreview()
    if (result?.kind === 'ok') {
      importWarning.value = ''
      activeWork.value = syncFailure.value = syncStatus.value = ''
      workState.value = undefined
      desk.value = result.value.desk
      deskVersion.value++
      toolsReceipt.value = `书库已恢复。恢复前副本保存在 ${result.value.backupPath}。自动同步已关闭，可在作品同步设置重新开启。`
    }
    if (result?.kind === 'error') toolsError.value = result.message
  })
}

function showLibraryFolder() {
  return useTools(async () => {
    const result = await api.showLibraryFolder()
    if (result.kind === 'error') toolsError.value = result.message
  })
}

onMounted(() => {
  api.onCloseRequested(async () => {
    if (toolsBusy.value || importDialog.value?.busy || planning.value?.busy || syncDialog.value?.busy) return false
    await activity
    await nextTick()
    if (planning.value && !await planning.value.prepareToClose()) return false
    return editor.value ? editor.value.prepareToClose() : true
  })
  openRecent()
})
</script>

<template>
  <Editor v-if="desk" :key="deskVersion" ref="editor" :initial="desk" :initial-backup-warning="importWarning"
    @work="selectWork" @saved="savedWork" @dirty="dirtyWork" @plan="planning?.openPlan($event)">
    <template #library-tools="{ disabled }">
      <button type="button" aria-haspopup="dialog" :disabled="disabled" @click="collaboration?.open()">审阅收件箱</button>
      <button type="button" :disabled="disabled" @click="planning?.openInbox()">灵感收集箱</button>
      <button type="button" :disabled="disabled" @click="importDialog?.open()">导入旧稿</button>
      <button type="button" class="sync-entry" :disabled="disabled || syncDialog?.busy || automaticBusy" @click="syncDialog?.open(activeWork)">WebDAV 同步</button>
      <button type="button" class="library-tools-trigger" :disabled="disabled || syncDialog?.busy" @click="openTools">书库与备份</button>
    </template>
    <template #sync-status>
      <div v-if="workState || syncStatus || syncFailure" class="sync-strip">
        <span v-if="workState" role="status">{{ syncLabels[workState.status] }}</span>
        <span v-if="automaticBusy" role="status">正在检查 WebDAV</span>
        <span v-if="syncFailure || syncStatus" role="status">{{ syncFailure || syncStatus }}</span>
        <button v-if="workState?.status === 'conflict'" type="button" :disabled="automaticBusy || syncDialog?.busy"
          @click="syncDialog?.open(activeWork, true)">处理冲突</button>
        <button v-else-if="syncFailure && workState?.bound" type="button" :disabled="automaticBusy || syncDialog?.busy"
          @click="scheduleSync(activeWork, 0, true)">重试同步</button>
        <button v-if="syncStatus && !syncFailure && !syncDialog?.busy && !automaticBusy" type="button" @click="syncDialog?.open()">查看同步结果</button>
      </div>
    </template>
  </Editor>
  <div v-else class="welcome">
    <header class="topbar">
      <span class="bookmark" aria-hidden="true"></span>
      <span class="book-title">网文创作工作台</span>
      <button type="button" aria-haspopup="dialog" @click="collaboration?.open()">审阅收件箱</button>
      <button type="button" :disabled="pending || startupFailed" @click="planning?.openInbox()">灵感收集箱</button>
      <button type="button" class="library-tools-trigger" :disabled="pending || startupFailed || syncDialog?.busy" @click="openTools">书库与备份</button>
      <button type="button" :disabled="pending || startupFailed" @click="importDialog?.open()">导入旧稿</button>
      <button type="button" class="sync-entry" :disabled="pending || startupFailed || syncDialog?.busy" @click="syncDialog?.open()">WebDAV 同步</button>
    </header>
    <div v-if="syncStatus" class="sync-strip">
      <span role="status">{{ syncStatus }}</span>
      <button v-if="!syncDialog?.busy" type="button" @click="syncDialog?.open()">查看同步结果</button>
    </div>
    <main class="opening">
      <p v-if="pending && !bookTitle" role="status">正在打开书库…</p>
      <template v-else-if="startupFailed">
        <h1>无法打开书库</h1>
        <p class="form-error" role="alert">{{ error }}</p>
        <button class="primary" type="button" @click="openRecent">重试</button>
      </template>
      <form v-else class="new-work" @submit.prevent="createWork">
        <h1>新建作品</h1>
        <label>书名<input v-model="bookTitle" required maxlength="160" autocomplete="off"></label>
        <label>初始卷名<input v-model="volumeTitle" required maxlength="160" autocomplete="off"></label>
        <label>首章章题<input v-model="chapterTitle" required maxlength="160" autocomplete="off"></label>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <button class="primary" type="submit" :disabled="pending">{{ pending ? '正在创建…' : '开始写作' }}</button>
      </form>
    </main>
  </div>
  <ImportDraft ref="importDialog" :api="api" :run-after-save="saveBeforeImport" @imported="showImported" />
  <CollaborationDialog ref="collaboration" :api="api.collaboration" />
  <WebDavDialog ref="syncDialog" :run-after-save="saveBeforeImport" :apply-downloaded="applyDownloaded"
    @status="manualStatus" @preference="changedPreference" @closed="scheduleSync(activeWork)" />
  <PlanningDialog ref="planning" @chapter="(idea, makeScene) => editor?.openIdeaChapter(idea, makeScene)" @match="matchIdea" />
  <dialog ref="toolsDialog" class="title-dialog library-tools" aria-labelledby="library-tools-heading" @cancel="closeTools">
    <h2 id="library-tools-heading">{{ restorePreview ? '确认恢复书库' : '书库与备份' }}</h2>
    <template v-if="restorePreview">
      <p class="backup-name">{{ restorePreview.name }}</p>
      <dl class="backup-preview">
        <dt>作品</dt><dd>{{ restorePreview.works }} 部</dd>
        <dt>章节</dt><dd>{{ restorePreview.chapters }} 章</dd>
        <dt>文件时间</dt><dd>{{ fileTime.format(restorePreview.modifiedAt) }}</dd>
      </dl>
      <p class="restore-scope">恢复会替换当前书库中的全部作品。应用会先保存当前正文和大纲，并创建一份恢复前副本。</p>
      <div class="dialog-actions">
        <button type="button" :disabled="toolsBusy" @click="useTools(clearPreview)">取消恢复</button>
        <button type="button" class="restore-confirm" :disabled="toolsBusy" @click="confirmRestore">确认恢复整个书库</button>
      </div>
    </template>
    <template v-else>
      <div class="library-command">
        <p>将全部作品存成一个 SQLite 快照。</p>
        <button type="button" class="primary" :disabled="toolsBusy" @click="backupLibrary">手动备份书库</button>
      </div>
      <div class="library-command">
        <p>从快照恢复整个书库，确认前可查看备份范围。</p>
        <button type="button" :disabled="toolsBusy" @click="selectRestore">选择备份恢复</button>
      </div>
      <div class="dialog-actions">
        <button type="button" :disabled="toolsBusy" @click="showLibraryFolder">打开书库目录</button>
        <button type="button" :disabled="toolsBusy" @click="closeTools()">关闭</button>
      </div>
    </template>
    <p v-if="toolsBusy" class="backup-message" role="status">正在处理…</p>
    <p v-if="toolsReceipt" class="backup-message" role="status">{{ toolsReceipt }}</p>
    <p v-if="toolsError" class="form-error backup-message" role="alert">{{ toolsError }}</p>
  </dialog>
</template>
