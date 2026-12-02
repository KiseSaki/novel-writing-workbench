<script setup lang="ts" generic="T">
import { nextTick, reactive, ref, shallowRef, watch } from 'vue'
import type { ChapterHistory, ChapterRevision, RetainVersionResult, VersionInfo, VersionKind } from './library'

type History = { current: Pick<ChapterHistory['current'], 'body' | 'chapterId' | 'chapterTitle' | 'revision'>; versions: VersionInfo[] }
type Rollback = { kind: 'saved'; chapter: T; dailyBackupWarning?: string } | { kind: 'conflict' }

const props = defineProps<{
  mobile?: boolean
  runAfterSave: (action: () => Promise<void>) => Promise<boolean>
  applyRollback: (chapter: T, warning?: string) => Promise<void>
  api: {
    chapterHistory: (id: string) => Promise<History>
    readChapterVersion: (chapterId: string, versionId: string) => Promise<string>
    shareChapterVersion?: (chapterId: string, versionId: string) => Promise<void>
    retainVersion: (write: ChapterRevision) => Promise<RetainVersionResult>
    rollbackChapter: (write: ChapterRevision & { versionId: string }) => Promise<Rollback>
  }
}>()
const emit = defineEmits<{ closed: []; retained: [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const confirmCancel = ref<HTMLButtonElement | null>(null)
const history = shallowRef<History>()
const busy = ref(false)
const error = ref('')
const receipt = ref('')
const rollbackTarget = shallowRef<VersionInfo>()
let rollbackTrigger: HTMLButtonElement | undefined
const versionsOn = { left: '左侧版本', right: '右侧版本' }
const sides = ['left', 'right'] as const
const otherSide = { left: 'right', right: 'left' } as const
const choices = reactive({ left: '', right: 'current' })
const texts = shallowRef<{ left: string; right: string }>()
const compareError = ref('')
const versionTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const kinds: Record<VersionKind, string> = {
  import: '导入原稿',
  manual: '手动保留',
  'before-rollback': '回滚前稿',
  rollback: '回滚版本',
}

function label(version: VersionInfo) {
  return `${version.localOnly ? '仅本机保留' : kinds[version.kind]} · 修订 ${version.revision} · ${versionTime.format(version.createdAt)}`
}

function revisionDetails(id: string) {
  if (id === 'current') return `当前修订 ${history.value?.current.revision}`
  const version = history.value?.versions.find((item) => item.id === id)
  return version ? `修订 ${version.revision} · ${versionTime.format(version.createdAt)}` : ''
}

watch([history, () => choices.left, () => choices.right], async ([snapshot, left, right], _previous, onCleanup) => {
  texts.value = undefined
  compareError.value = ''
  if (!snapshot || !left || !right) return
  let active = true
  onCleanup(() => { active = false })
  const read = (id: string) => id === 'current' ? snapshot.current.body : props.api.readChapterVersion(snapshot.current.chapterId, id)
  try {
    const [leftText, rightText] = await Promise.all([read(left), read(right)])
    if (active) texts.value = { left: leftText, right: rightText }
  } catch {
    if (active) compareError.value = '版本正文未能读取，请重新打开章节历史。'
  }
})

async function open(chapterId: string) {
  if (!dialog.value || dialog.value.open) return
  busy.value = true
  error.value = ''
  receipt.value = ''
  dialog.value.showModal()
  try {
    const snapshot = await props.api.chapterHistory(chapterId)
    history.value = snapshot
    choices.left = snapshot.versions[0]?.id ?? ''
    choices.right = 'current'
  } catch {
    error.value = '章节历史未能读取，请重新打开。'
  } finally {
    busy.value = false
  }
}

function closed() {
  history.value = undefined
  rollbackTarget.value = undefined
  rollbackTrigger = undefined
  emit('closed')
}

function cancel(event?: Event) {
  event?.preventDefault()
  if (busy.value) return
  if (rollbackTarget.value) {
    rollbackTarget.value = undefined
    void nextTick(() => rollbackTrigger?.focus())
  } else dialog.value?.close()
}

async function withSavedChapter(action: (snapshot: History) => Promise<void>, failure: string) {
  const snapshot = history.value
  if (busy.value || !snapshot) return
  busy.value = true
  error.value = ''
  receipt.value = ''
  try {
    const completed = await props.runAfterSave(async () => {
      try {
        await action(snapshot)
      } catch {
        error.value = failure
      }
    })
    if (!completed) error.value = '当前稿尚未保存。请关闭历史，确认保存后再试。'
  } finally {
    busy.value = false
  }
}

function retain() {
  return withSavedChapter(async ({ current, versions }) => {
    const result = await props.api.retainVersion({ chapterId: current.chapterId, revision: current.revision })
    if (result.kind === 'conflict') {
      error.value = '书库中的正文已更新。请关闭历史，核对当前稿后再保留版本。'
      return
    }
    const existing = versions.find(({ id }) => id === result.version.id)
    if (!existing) {
      history.value = { current, versions: [result.version, ...versions] }
      if (!choices.left) choices.left = result.version.id
      emit('retained')
    } else if (existing.localOnly) {
      history.value = { current, versions: versions.map((version) => version.id === existing.id ? result.version : version) }
      emit('retained')
    }
    receipt.value = `已保留修订 ${result.version.revision}。`
  }, '版本未能保留，请重试。')
}

function share(id: string) {
  return withSavedChapter(async ({ current, versions }) => {
    if (!props.api.shareChapterVersion) return
    await props.api.shareChapterVersion(current.chapterId, id)
    history.value = { current, versions: versions.map((version) => version.id === id ? { ...version, localOnly: false } : version) }
    receipt.value = '已纳入作品同步，随下次同步发送。'
  }, '未能纳入同步，请重试。')
}

function chooseRollback(id: string, event: Event) {
  rollbackTarget.value = history.value?.versions.find((version) => version.id === id)
  rollbackTrigger = event.currentTarget as HTMLButtonElement
  error.value = ''
  receipt.value = ''
  void nextTick(() => confirmCancel.value?.focus())
}

function rollback() {
  const target = rollbackTarget.value
  if (!target) return
  return withSavedChapter(async ({ current }) => {
    const result = await props.api.rollbackChapter({
      chapterId: current.chapterId, revision: current.revision, versionId: target.id,
    })
    if (result.kind === 'conflict') {
      rollbackTarget.value = undefined
      error.value = '书库中的正文已更新。请关闭历史，核对当前稿后重新选择回滚版本。'
      return
    }
    dialog.value?.close()
    await props.applyRollback(result.chapter, result.dailyBackupWarning)
  }, '回滚未能完成，当前稿和已有历史已保留。')
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="title-dialog manuscript-dialog history-dialog"
    aria-labelledby="history-heading" @cancel="cancel" @close="closed">
    <h2 id="history-heading">章节历史</h2>
    <div class="manuscript-form">
      <template v-if="history">
        <p class="manuscript-meta">{{ history.current.chapterTitle }} · {{ history.versions.length }} 份留存版本</p>
        <template v-if="history.versions.length">
          <div class="history-layout">
            <section v-for="side in sides" :key="side" class="manuscript-pane">
              <label class="version-choice">{{ versionsOn[side] }}
                <select v-model="choices[side]" :disabled="busy || !!rollbackTarget">
                  <option value="current" :disabled="choices[otherSide[side]] === 'current'">
                    已保存的当前稿 · 修订 {{ history.current.revision }}
                  </option>
                  <option v-for="version in history.versions" :key="version.id" :value="version.id"
                    :disabled="choices[otherSide[side]] === version.id">{{ label(version) }}</option>
                </select>
              </label>
              <small v-if="mobile" class="version-details" aria-hidden="true">{{ revisionDetails(choices[side]) }}</small>
              <pre v-if="texts?.[side]" :key="choices[side]" class="manuscript-preview"
                :aria-label="`${versionsOn[side]}正文`" tabindex="0">{{ texts[side] }}</pre>
              <p v-else-if="texts" class="manuscript-meta">本版本没有正文。</p>
              <button v-if="choices[side] !== 'current'" type="button" class="version-rollback"
                :disabled="busy || !!rollbackTarget || !texts" @click="chooseRollback(choices[side], $event)">
                回滚到{{ versionsOn[side] }}
              </button>
              <button v-if="api.shareChapterVersion && history.versions.some(version => version.id === choices[side] && version.localOnly)"
                type="button" :disabled="busy || !!rollbackTarget || !texts" @click="share(choices[side])">纳入同步</button>
            </section>
          </div>
          <p v-if="compareError" class="form-error" role="alert">{{ compareError }}</p>
          <p v-else-if="!texts" class="manuscript-meta" role="status">正在读取版本正文…</p>
        </template>
        <p v-else class="history-empty">此章还没有留存版本。可以先保留一份已保存的当前稿。</p>
      </template>
      <p v-else-if="busy" class="manuscript-meta" role="status">正在打开章节历史…</p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="receipt" class="manuscript-meta" role="status">{{ receipt }}</p>
      <div v-if="rollbackTarget" class="rollback-confirm">
        <p>确认回滚到「{{ label(rollbackTarget) }}」？回滚前的正文会留在章节历史中。</p>
        <div class="dialog-actions">
          <button ref="confirmCancel" type="button" :disabled="busy" @click="cancel()">取消回滚</button>
          <button class="restore-confirm" type="button" :disabled="busy" @click="rollback">确认回滚</button>
        </div>
      </div>
      <div v-else class="dialog-actions">
        <button type="button" :disabled="busy" @click="cancel()">关闭</button>
        <button v-if="history" type="button" class="primary" :disabled="busy" @click="retain">保留版本</button>
      </div>
    </div>
  </dialog>
</template>
