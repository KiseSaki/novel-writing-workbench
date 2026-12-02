<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { normalizeBody } from '../shared/library'
import type { Chapter, OpenedDesk, Outline, OutlineLevel, OutlineOwner } from '../shared/library'
import { SaveQueue } from './save-queue'
import type { SaveStatus } from './save-queue'

const props = defineProps<{
  chapter: Chapter
  chapterTitle: string
  volumeTitle: string
  initial: OpenedDesk['outlines']
  busy: boolean
  readonly: boolean
}>()
const emit = defineEmits<{
  retry: []
  warning: [message: string]
}>()
const api = window.workbench
const level = ref<OutlineLevel>('chapter')
const field = ref<HTMLTextAreaElement>()
const composing = ref(false)
const status = ref<SaveStatus>('saved')
const saved = { ...props.initial }
const labels: Record<OutlineLevel, string> = { chapter: '章纲', volume: '卷纲', work: '总纲' }
const statusLabels: Record<SaveStatus, string> = {
  saved: '大纲已保存',
  pending: '大纲待保存',
  saving: '正在保存大纲…',
  failed: '大纲保存失败',
  conflict: '书库中的大纲已更新',
}
let compositionDone: Promise<void> | undefined
let finishComposition: (() => void) | undefined
let compositionTimer: ReturnType<typeof setTimeout> | undefined

function owner(current: OutlineLevel): OutlineOwner {
  const { workId, volumeId, chapterId } = props.chapter
  return { workId, volumeId, chapterId, level: current }
}

function newQueue(current: OutlineLevel, initial: Outline) {
  const target = owner(current)
  return new SaveQueue(target.chapterId, initial, async ({ body, revision }) => {
    const result = await api.saveOutline({ ...target, body, revision })
    if (result.kind === 'saved') saved[current] = { body, revision: result.revision }
    emit('warning', result.dailyBackupWarning ?? '')
    return result
  }, (state) => { status.value = state })
}

let queue = newQueue(level.value, saved.chapter)

function recordInput() {
  if (field.value) queue.edit(normalizeBody(field.value.value))
}

function input(event: Event) {
  if (!composing.value && !(event as InputEvent).isComposing) recordInput()
}

function startComposition() {
  clearTimeout(compositionTimer)
  composing.value = true
  compositionDone ??= new Promise<void>((resolve) => { finishComposition = resolve })
  queue.setComposing(true)
}

function endComposition() {
  compositionTimer = setTimeout(() => {
    recordInput()
    composing.value = false
    queue.setComposing(false)
    finishComposition?.()
    finishComposition = undefined
    compositionDone = undefined
  }, 0)
}

async function flush(retry = false): Promise<boolean> {
  if (composing.value) return false
  recordInput()
  const confirmed = await queue.flush(retry)
  return confirmed || (queue.status === 'pending' && await queue.flush())
}

async function select(current: OutlineLevel) {
  if (current === level.value) return true
  if (!await flush()) return false
  queue.stopTimer()
  level.value = current
  queue = newQueue(current, saved[current])
  status.value = 'saved'
  await nextTick()
  restoreText()
  return true
}

function restoreText() {
  if (field.value) field.value.value = saved[level.value].body
}

async function retry() {
  if (queue.status === 'conflict') {
    if (!window.confirm('用资料栏中的当前输入覆盖这份大纲吗？')) return false
    try {
      const latest = await api.readOutline(owner(level.value))
      queue = newQueue(level.value, latest)
      status.value = 'saved'
    } catch {
      return false
    }
  }
  const confirmed = await flush(true)
  focus()
  return confirmed
}

function focus() {
  field.value?.focus({ preventScroll: true })
}

onMounted(restoreText)
onBeforeUnmount(() => {
  clearTimeout(compositionTimer)
  queue.stopTimer()
})
defineExpose({ composing, waitForComposition: () => compositionDone, flush, select, retry, focus, snapshot: () => ({ ...saved }) })
</script>

<template>
  <div class="outline-editor">
    <div class="outline-owner" id="outline-owner">
      <strong>{{ level === 'chapter' ? chapterTitle : level === 'volume' ? volumeTitle : chapter.bookTitle }}</strong>
      <small v-if="level === 'chapter'">{{ chapter.bookTitle }} · {{ volumeTitle }}</small>
      <small v-if="level === 'volume'">{{ chapter.bookTitle }}</small>
    </div>
    <textarea
      :key="level" ref="field" class="outline-text" :aria-label="labels[level]" aria-describedby="outline-owner"
      :readonly="readonly" placeholder="可留空" lang="zh-CN" spellcheck="false"
      @input="input" @compositionstart="startComposition" @compositionend="endComposition"
    ></textarea>
    <div class="outline-save">
      <span class="save-status" :data-state="composing ? 'composing' : status" role="status">
        {{ composing ? '正在组词…' : statusLabels[status] }}
      </span>
      <button v-if="status === 'failed' || status === 'conflict'" type="button" :disabled="busy || composing"
        @click="emit('retry')">重试</button>
    </div>
  </div>
</template>
