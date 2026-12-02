<script setup lang="ts" generic="T">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { maximumTitleLength, validTitle } from './library'
import type { ImportPreview, LibraryFileResult } from './library'

const props = defineProps<{
  runAfterSave: (action: () => Promise<void>) => Promise<boolean>
  api: {
    selectImport: () => Promise<LibraryFileResult<ImportPreview>>
    cancelImport: (id: string) => Promise<void>
    confirmImport: (id: string, title: string) => Promise<LibraryFileResult<T>>
  }
}>()
const emit = defineEmits<{ imported: [draft: T] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const bookInput = ref<HTMLInputElement | null>(null)
const preview = shallowRef<ImportPreview>()
const bookTitle = ref('')
const selected = ref(0)
const busy = ref(false)
const error = ref('')
const chapter = computed(() => preview.value?.chapters[selected.value])

async function chooseFile() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await props.api.selectImport()
    if (result.kind === 'canceled') {
      dialog.value?.close()
    } else if (result.kind === 'error') {
      error.value = result.message
    } else {
      preview.value = result.value
      bookTitle.value = result.value.bookTitle
      selected.value = 0
      await nextTick()
      bookInput.value?.focus()
    }
  } catch {
    error.value = '未能打开旧稿，请重试。'
  } finally {
    busy.value = false
  }
}

function open() {
  if (!dialog.value || dialog.value.open) return
  error.value = ''
  dialog.value.showModal()
  void chooseFile()
}

async function cancel(event?: Event) {
  event?.preventDefault()
  if (busy.value) return
  const id = preview.value?.id
  if (!id) {
    dialog.value?.close()
    return
  }
  busy.value = true
  try {
    await props.api.cancelImport(id)
    preview.value = undefined
    dialog.value?.close()
  } catch {
    error.value = '未能关闭这份预览，请重试。'
  } finally {
    busy.value = false
  }
}

async function confirm() {
  const id = preview.value?.id
  const title = bookTitle.value.trim()
  if (busy.value || !id || !title) return
  if (!validTitle(title)) {
    error.value = `作品名须为 1–${maximumTitleLength} 个字符，且不能包含控制字符（表情等字符可能按两个计）。`
    return
  }
  busy.value = true
  error.value = ''
  try {
    const completed = await props.runAfterSave(async () => {
      const result = await props.api.confirmImport(id, title)
      if (result.kind === 'error') error.value = result.message
      if (result.kind === 'ok') {
        preview.value = undefined
        dialog.value?.close()
        emit('imported', result.value)
      }
    })
    if (!completed) error.value = '当前稿尚未保存。请关闭预览，确认保存后再试。'
  } catch {
    error.value = '导入未完成，请重试。'
  } finally {
    busy.value = false
  }
}

defineExpose({ open, busy })
</script>

<template>
  <dialog ref="dialog" class="title-dialog manuscript-dialog" aria-labelledby="import-heading" @cancel="cancel">
    <h2 id="import-heading">导入旧稿</h2>
    <form v-if="preview" class="new-work manuscript-form" @submit.prevent="confirm">
      <label>作品名<input ref="bookInput" v-model="bookTitle" required :maxlength="maximumTitleLength" autocomplete="off"></label>
      <p class="manuscript-meta">{{ preview.fileName }} · {{ preview.chapters.length }} 章 · 将新建作品</p>
      <div class="import-layout">
        <nav class="import-index" aria-label="分章预览">
          <ol>
            <li v-for="(entry, index) in preview.chapters" :key="index">
              <button type="button" :aria-current="index === selected ? 'true' : undefined"
                :disabled="busy" @click="selected = index">
                <span>{{ index + 1 }}</span>{{ entry.title }}
              </button>
            </li>
          </ol>
        </nav>
        <section v-if="chapter" class="manuscript-pane" aria-labelledby="import-chapter-title">
          <h3 id="import-chapter-title">{{ chapter.title }}</h3>
          <pre v-if="chapter.body" :key="selected" class="manuscript-preview" tabindex="0">{{ chapter.body }}</pre>
          <p v-else class="manuscript-meta">本章没有正文。</p>
        </section>
      </div>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="cancel()">取消导入</button>
        <button class="primary" type="submit" :disabled="busy || !bookTitle.trim()">
          {{ busy ? '正在导入…' : '确认导入' }}
        </button>
      </div>
    </form>
    <div v-else class="manuscript-form">
      <p v-if="busy" class="manuscript-meta" role="status">正在读取旧稿…</p>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="cancel()">取消导入</button>
        <button class="primary" type="button" :disabled="busy" @click="chooseFile">选择 TXT</button>
      </div>
    </div>
  </dialog>
</template>
