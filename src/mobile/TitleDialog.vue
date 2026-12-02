<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { validTitle } from '../shared/work-snapshot'
import { message } from './device'

const dialog = ref<HTMLDialogElement>()
const field = ref<HTMLInputElement>()
const heading = ref('')
const label = ref('')
const title = ref('')
const error = ref('')
const saving = ref(false)
let save: ((title: string) => Promise<void>) | undefined

async function open(options: { heading: string; label: string; title?: string; save: (title: string) => Promise<void> }) {
  heading.value = options.heading
  label.value = options.label
  title.value = options.title ?? ''
  error.value = ''
  save = options.save
  dialog.value?.showModal()
  await nextTick()
  field.value?.select()
}

async function confirm() {
  if (!save || saving.value) return
  const value = title.value.trim()
  if (!validTitle(value)) {
    error.value = '请输入 1–160 个字符的名称。'
    return
  }
  saving.value = true
  error.value = ''
  try {
    await save(value)
    dialog.value?.close()
  } catch (failure) { error.value = message(failure, '无法保存名称，请重试。') }
  finally { saving.value = false }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" aria-labelledby="title-dialog-heading" @cancel="saving && $event.preventDefault()">
    <form @submit.prevent="confirm">
      <h2 id="title-dialog-heading">{{ heading }}</h2>
      <label for="directory-title">{{ label }}</label>
      <input id="directory-title" ref="field" v-model="title" required maxlength="160" autocomplete="off" autofocus>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <div class="actions">
        <button type="button" :disabled="saving" @click="dialog?.close()">取消</button>
        <button type="submit" class="ink-button" :disabled="saving">{{ saving ? '保存中…' : '确认' }}</button>
      </div>
    </form>
  </dialog>
</template>
