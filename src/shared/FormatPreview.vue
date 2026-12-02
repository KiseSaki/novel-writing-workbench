<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { manuscriptPreview, previewTargets } from './collaboration'
import type { CollaborationApi, Manuscript, PreviewTarget } from './collaboration'
import type { DraftRecord } from './draft-notebook'
import { captureCleanCopy } from './publication'
import type { CleanCopy, PublicationApi } from './publication'

const props = defineProps<{ api: CollaborationApi; records: (workId: string) => Promise<DraftRecord[]>; publication: PublicationApi }>()
const emit = defineEmits<{ closed: []; retained: [warning?: string] }>()
const dialog = ref<HTMLDialogElement>()
const manuscript = shallowRef<Manuscript>()
const target = ref<PreviewTarget>('manuscript')
const chinesePunctuation = ref(false)
const pendingTasks = ref(0)
const busy = ref(false)
const error = ref('')
const copied = ref(false)
const currentChapter = ref('')
const scope = ref<'work' | 'chapter'>('work')
const unsavedCopy = shallowRef<CleanCopy>()
const preview = computed(() => manuscriptPreview(manuscript.value?.chapters ?? [], target.value,
  chinesePunctuation.value, scope.value === 'chapter' ? currentChapter.value : undefined))

async function open(workId: string, chapterId: string) {
  if (!dialog.value || dialog.value.open) return
  manuscript.value = undefined
  currentChapter.value = chapterId
  unsavedCopy.value = undefined
  error.value = ''
  copied.value = false
  busy.value = true
  dialog.value.showModal()
  try {
    const [saved, records] = await Promise.all([props.api.manuscript(workId), props.records(workId)])
    pendingTasks.value = records.filter((record) => record.kind === 'task' && record.state !== 'filled').length
    manuscript.value = saved
  }
  catch { error.value = '正式稿暂时无法读取，请关闭后重试。' }
  finally { busy.value = false }
}

function close(event?: Event) {
  event?.preventDefault()
  if (!busy.value) dialog.value?.close()
}

async function copy() {
  if (!manuscript.value || !preview.value.sections.length) return
  busy.value = true
  error.value = ''
  copied.value = false
  const record = captureCleanCopy(preview.value, crypto.randomUUID(), Date.now())
  try {
    await props.api.copy(record.text)
    unsavedCopy.value = record
    await retain()
  } catch { error.value = '净稿未能复制，请重试。' }
  finally { busy.value = false }
}

async function retain() {
  if (!manuscript.value || !unsavedCopy.value) return
  busy.value = true
  error.value = ''
  try {
    const { warning } = await props.publication.write(manuscript.value.id, unsavedCopy.value, null)
    copied.value = true
    unsavedCopy.value = undefined
    emit('retained', warning)
  } catch { error.value = '净稿已复制，留版保存失败。可以重试保留刚才复制的原文。' }
  finally { busy.value = false }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="review-desk format-preview" aria-label="格式预览" @cancel="close" @close="emit('closed')">
    <header class="review-head"><h2>格式预览</h2><button type="button" :disabled="busy" @click="close()">返回写作</button></header>
    <p v-if="error" class="review-error" role="alert">{{ error }}</p>
    <p v-if="busy && !manuscript" class="review-meta" role="status">正在读取正式稿…</p>
    <template v-if="manuscript">
      <div class="review-toolbar preview-controls">
        <label>复制范围
          <select v-model="scope" :disabled="busy || !!unsavedCopy" @change="copied = false">
            <option value="work">整本正式稿</option><option value="chapter">当前章</option>
          </select>
        </label>
        <label>目标格式
          <select v-model="target" :disabled="busy || !!unsavedCopy" @change="copied = false">
            <option v-for="(label, value) in previewTargets" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <label>中文标点<input v-model="chinesePunctuation" type="checkbox" :disabled="busy || !!unsavedCopy" @change="copied = false"></label>
        <button v-if="unsavedCopy" class="review-primary" type="button" :disabled="busy" @click="retain">重试留版</button>
        <button v-else class="review-primary" type="button" :disabled="busy || !preview.sections.length" @click="copy">复制净稿</button>
      </div>
      <p class="review-meta">{{ manuscript.title }} · 已保存正式稿 · {{ preview.sections.length }} 章 · {{ preview.words }} 字</p>
      <p v-if="pendingTasks" class="review-error" role="status">还有 {{ pendingTasks }} 处待补。复制前请核对相应原句。</p>
      <p v-if="copied" role="status">净稿已复制。已留存本次原文。</p>
      <ol class="preview-pages">
        <li v-for="section in preview.sections" :key="section.id">
          <header><h3>{{ section.heading }}</h3><p class="review-meta">{{ section.words }} 字</p></header>
          <pre>{{ section.body }}</pre>
        </li>
      </ol>
    </template>
  </dialog>
</template>

<style src="./collaboration.css"></style>
