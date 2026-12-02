<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ChapterTransfer, TitledItem } from './library'

const props = defineProps<{
  workId: string
  volumes: (TitledItem & { chapters: TitledItem[] })[]
  busy: boolean
  transfer: (change: ChapterTransfer) => Promise<ChapterTransfer>
}>()
const undo = defineModel<ChapterTransfer>('undo')
const emit = defineEmits<{ moved: [volumeId: string] }>()
const dialog = ref<HTMLDialogElement>()
const undoButton = ref<HTMLButtonElement>()
const statusText = ref<HTMLParagraphElement>()
const source = ref<{ volumeId: string; chapterId: string }>()
const targetId = ref('')
const beforeId = ref('')
const submitting = ref(false)
const error = ref('')
const undoError = ref('')
const restored = ref(false)
const activeUndo = computed(() => undo.value?.workId === props.workId ? undo.value : undefined)
const title = computed(() => props.volumes.find(({ id }) => id === source.value?.volumeId)?.chapters
  .find(({ id }) => id === source.value?.chapterId)?.title)
const target = computed(() => props.volumes.find(({ id }) => id === targetId.value))

function open(volumeId: string, chapterId: string) {
  if (props.busy || submitting.value || props.volumes.length < 2) return
  source.value = { volumeId, chapterId }
  targetId.value = props.volumes.find(({ id }) => id !== volumeId)?.id ?? ''
  beforeId.value = ''
  error.value = ''
  dialog.value?.showModal()
}

function failureText(failure: unknown, fallback: string) {
  return failure instanceof Error && failure.message ? failure.message : fallback
}

async function confirm() {
  if (!source.value || !target.value || props.busy || submitting.value) return
  submitting.value = true
  error.value = ''
  try {
    undo.value = await props.transfer({
      workId: props.workId, ...source.value, targetVolumeId: target.value.id, beforeChapterId: beforeId.value || null,
    })
    restored.value = false
    undoError.value = ''
    dialog.value?.close()
    emit('moved', targetId.value)
  } catch (failure) {
    error.value = failureText(failure, '章节未能移到目标卷，请重试。')
    return
  } finally {
    submitting.value = false
  }
  await nextTick()
  undoButton.value?.focus()
}

async function undoMove() {
  const change = activeUndo.value
  if (!change || props.busy || submitting.value) return
  submitting.value = true
  undoError.value = ''
  try {
    await props.transfer(change)
    undo.value = undefined
    restored.value = true
    emit('moved', change.targetVolumeId)
    await nextTick()
    statusText.value?.focus({ preventScroll: true })
  } catch (failure) {
    undoError.value = failureText(failure, '未能撤销移章，请重试。')
  } finally {
    submitting.value = false
  }
}

watch(() => props.workId, () => {
  restored.value = false
  undoError.value = ''
})

defineExpose({ open })
</script>

<template>
  <div v-if="activeUndo || restored" class="chapter-move-feedback">
    <p ref="statusText" role="status" tabindex="-1">{{ restored ? '章节已移回原卷。' : '章节已移到目标卷。' }}</p>
    <button v-if="activeUndo" ref="undoButton" type="button" :disabled="busy || submitting" @click="undoMove">撤销移章</button>
    <p v-if="undoError" role="alert">{{ undoError }}</p>
  </div>
  <dialog ref="dialog" class="title-dialog chapter-move-dialog" aria-labelledby="chapter-move-heading"
    @cancel="submitting && $event.preventDefault()">
    <form @submit.prevent="confirm">
      <h2 id="chapter-move-heading">移动章节到另一卷</h2>
      <p>{{ title }}</p>
      <label for="chapter-move-volume">目标卷</label>
      <select id="chapter-move-volume" v-model="targetId" :disabled="submitting" autofocus @change="beforeId = ''">
        <template v-for="(volume, index) in volumes" :key="volume.id">
          <option v-if="volume.id !== source?.volumeId" :value="volume.id">第{{ index + 1 }}卷 {{ volume.title }}</option>
        </template>
      </select>
      <label for="chapter-move-position">插入位置</label>
      <select id="chapter-move-position" v-model="beforeId" :disabled="submitting">
        <option v-for="(chapter, index) in target?.chapters" :key="chapter.id" :value="chapter.id">
          第{{ index + 1 }}章 {{ chapter.title }}之前
        </option>
        <option value="">{{ target?.chapters.length ? '卷末' : '空卷的第一章' }}</option>
      </select>
      <p v-if="error" class="error form-error" role="alert">{{ error }}</p>
      <div class="actions dialog-actions">
        <button type="button" :disabled="submitting" @click="dialog?.close()">取消</button>
        <button type="submit" class="ink-button" :disabled="busy || submitting || !target">确认移动</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.chapter-move-dialog form { display: grid; gap: 8px; }
.chapter-move-dialog p { margin: 0; overflow-wrap: anywhere; }
.chapter-move-dialog select { box-sizing: border-box; width: 100%; min-width: 0; min-height: 44px; padding-inline: 8px; }
.chapter-move-dialog .dialog-actions { margin-block-start: 8px; }
.chapter-move-feedback { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding-inline: 8px; font-size: 14px; }
.chapter-move-feedback p { margin: 0; }
.chapter-move-feedback [role="alert"] { flex-basis: 100%; color: var(--failed); }
</style>
