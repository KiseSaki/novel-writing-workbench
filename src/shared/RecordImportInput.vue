<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { importBytesLimit } from './record-import'
import type { ImportMode, ImportPicker, ImportText } from './record-import'

const props = defineProps<{ mode: ImportMode; disabled?: boolean; picker?: ImportPicker }>()
const emit = defineEmits<{ preview: [sources: ImportText[], platform: string]; manual: [platform: string]; images: [urls: string[]] }>()
const imageInput = ref<HTMLInputElement>()
const sheetInput = ref<HTMLInputElement>()
const text = ref('')
const platform = ref('')
const error = ref('')
const busy = ref('')
const source = ref<'paste' | 'image'>('paste')
const urls = ref<string[]>([])
let recognizedInputs: ImportText[] = []
let controller: AbortController | undefined

async function accept(files: FileList | File[], kind?: 'image' | 'file') {
  if (props.disabled || busy.value || !files.length) return
  error.value = ''
  busy.value = '正在读取本机资料…'
  const task = new AbortController()
  controller = task
  try {
    const chosen = Array.from(files)
    if (chosen.length > 8 || chosen.some((file) => file.size > importBytesLimit)) throw new Error('每次最多选 8 份资料，单份应小于 12 MB。')
    const picture = (file: File) => /\.(png|jpe?g|webp|bmp)$/iu.test(file.name) || /^image\//u.test(file.type)
    const images = kind === 'image' || (!kind && chosen.every(picture))
    if (images) {
      if (chosen.some((file) => file.type && !/^image\/(?:png|jpeg|webp|bmp|x-ms-bmp)$/iu.test(file.type))) {
        throw new Error('请选择 PNG、JPEG、WebP 或 BMP 截图。')
      }
      const { recognizeRecordImage } = await import('./record-ocr')
      const recognized: ImportText[] = []
      for (const file of chosen) {
        task.signal.throwIfAborted()
        busy.value = '本机识别截图 ' + (recognized.length + 1) + ' / ' + chosen.length
        const text = await recognizeRecordImage(file, props.mode, task.signal)
        recognized.push({ method: 'image', text })
      }
      task.signal.throwIfAborted()
      source.value = 'image'
      recognizedInputs = recognized
      text.value = recognized.map((item) => item.text).join('\n\n')
      clearPictures()
      urls.value = chosen.map((file) => URL.createObjectURL(file))
      emit('images', urls.value)
    } else {
      if (props.mode !== 'ledger') throw new Error('读者反馈支持粘贴文字、选取截图和手工补录。')
      const { readRecordSheet } = await import('./record-sheet')
      const preview: ImportText[] = []
      for (const file of chosen) {
        preview.push(...await readRecordSheet(file, task.signal))
        task.signal.throwIfAborted()
      }
      reset()
      emit('preview', preview, platform.value.trim())
    }
  } catch (failure) {
    if (!task.signal.aborted) error.value = failure instanceof Error ? failure.message : '无法读取这份资料。'
  } finally {
    busy.value = ''
    controller = undefined
  }
}

async function choose(kind: 'image' | 'file') {
  if (!props.picker) {
    (kind === 'image' ? imageInput.value : sheetInput.value)?.click()
    return
  }
  busy.value = '正在打开系统文件选择器…'
  error.value = ''
  let file: File | undefined
  try { file = await props.picker(kind) }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '无法读取所选文件。' }
  finally { busy.value = '' }
  if (file) await accept([file], kind)
}

function picked(event: Event, kind: 'image' | 'file') {
  const input = event.target as HTMLInputElement
  if (input.files) void accept(Array.from(input.files), kind)
  input.value = ''
}

function preview() {
  error.value = ''
  const original = recognizedInputs.map((input) => input.text).join('\n\n')
  emit('preview', text.value === original && recognizedInputs.length ? recognizedInputs : [{ text: text.value, method: source.value,
    original: recognizedInputs.length ? recognizedInputs.map((input) => input.text) : undefined }], platform.value.trim())
}

function clearPictures() {
  for (const url of urls.value) URL.revokeObjectURL(url)
  urls.value = []
  emit('images', [])
}

function reset() {
  text.value = error.value = ''
  recognizedInputs = []
  clearPictures()
  source.value = 'paste'
}

onBeforeUnmount(() => { controller?.abort(); clearPictures() })
defineExpose({ reset, accept })
</script>

<template>
  <section class="records-import" aria-label="添加来源" @dragover.prevent @drop.prevent="($event.dataTransfer?.files.length) && accept($event.dataTransfer.files)">
    <div class="records-import-actions">
      <button v-if="mode === 'ledger'" type="button" :disabled="disabled || !!busy" @click="choose('file')">导入 CSV / Excel</button>
      <button type="button" :disabled="disabled || !!busy" @click="choose('image')">选截图识别</button>
      <button type="button" :disabled="disabled || !!busy" @click="emit('manual', platform.trim())">手工补录</button>
      <input ref="sheetInput" hidden type="file" accept=".csv,.tsv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" multiple @change="picked($event, 'file')">
      <input ref="imageInput" hidden type="file" accept="image/png,image/jpeg,image/webp,image/bmp" multiple @change="picked($event, 'image')">
    </div>
    <label class="records-form-label records-default-platform">缺省平台 <input v-model="platform" maxlength="160" :disabled="disabled || !!busy" autocomplete="off"></label>
    <p v-if="busy" class="records-job" role="status">{{ busy }}
      <button v-if="controller" type="button" @click="controller.abort()">取消读取</button>
    </p>
    <p v-if="error" class="records-error" role="alert">{{ error }}</p>
    <label class="records-form-label">{{ source === 'image' ? '识别文字 · 可先纠错' : mode === 'ledger' ? '粘贴表格（含列名）' : '粘贴评论或表格' }}
      <textarea v-model="text" :disabled="disabled || !!busy" :maxlength="1000000" rows="4"
        :placeholder="mode === 'ledger' ? '平台　作品　账期　项目　阶段　金额' : '可粘贴含列名的表格，也可用空行分隔多条评论。'"></textarea>
    </label>
    <details v-if="urls.length" class="records-source-image"><summary>对照原图</summary><img v-for="url in urls" :key="url" :src="url" alt="导入原图"></details>
    <div class="records-actions">
      <button type="button" class="records-primary" :disabled="disabled || !!busy || !text.trim()" @click="preview">生成导入预览</button>
      <button v-if="text" type="button" :disabled="disabled || !!busy" @click="reset">清空来源</button>
    </div>
  </section>
</template>
