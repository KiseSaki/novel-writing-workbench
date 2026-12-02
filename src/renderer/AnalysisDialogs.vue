<script setup lang="ts">
import { nextTick, ref, shallowRef } from 'vue'
import type { AnalysisPreview } from '../shared/chapter-analysis'
import type { ModelPurpose } from '../shared/model-catalog'
import ModelSettingsDialog from '../shared/ModelSettingsDialog.vue'

const emit = defineEmits<{ closed: []; started: [] }>()
const api = window.workbench
const settingsDialog = ref<InstanceType<typeof ModelSettingsDialog>>()
const confirmDialog = ref<HTMLDialogElement>()
const sendScope = ref<HTMLElement>()
const confirmError = ref('')
const starting = ref(false)
const preview = shallowRef<AnalysisPreview>()

function message(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}

const openSettings = (purpose?: ModelPurpose) => settingsDialog.value?.open(purpose)

async function confirmSend(value: AnalysisPreview) {
  preview.value = value
  confirmError.value = ''
  await nextTick()
  confirmDialog.value?.showModal()
  sendScope.value?.focus({ preventScroll: true })
}

async function start() {
  if (starting.value || !preview.value || confirmError.value) return
  starting.value = true
  try {
    await api.startAnalysis(preview.value.id)
    emit('started')
    confirmDialog.value?.close()
  } catch (error) {
    confirmError.value = message(error, '未能开始分析，请重新分析本章。')
  } finally {
    starting.value = false
  }
}

function confirmClosed() {
  const id = preview.value?.id
  preview.value = undefined
  if (id) void api.cancelAnalysis(id).catch(() => {})
  emit('closed')
}

defineExpose({ openSettings, confirmSend })
</script>

<template>
  <ModelSettingsDialog ref="settingsDialog" :api="api.models" @closed="emit('closed')" />
  <dialog ref="confirmDialog" class="title-dialog analysis-dialog analysis-confirm" aria-labelledby="analysis-confirm-heading"
    @cancel="starting && $event.preventDefault()" @close="confirmClosed">
    <template v-if="preview">
      <h2 id="analysis-confirm-heading">确认分析本章</h2>
      <section ref="sendScope" class="analysis-scope" aria-labelledby="send-scope" tabindex="-1" autofocus>
        <h3 id="send-scope">发送范围</h3>
        <p>向以下服务发送本章已保存的全文，以及本章涉及的 {{ preview.characterCount }} 位人物的本名和别名。</p>
      </section>
      <dl class="analysis-destination">
        <dt>章节</dt><dd>《{{ preview.bookTitle }}》· {{ preview.chapterTitle }} · 修订 {{ preview.revision }}</dd>
        <dt>服务地址</dt><dd>{{ preview.endpoint }}</dd>
        <dt>模型</dt><dd>{{ preview.model }}</dd>
      </dl>
      <p v-if="confirmError" class="form-error" role="alert">{{ confirmError }}</p>
      <div class="dialog-actions">
        <button type="button" :disabled="starting" @click="confirmDialog?.close()">取消</button>
        <button class="primary" type="button" :disabled="starting || !!confirmError" @click="start">
          {{ starting ? '正在开始…' : '确认发送并分析' }}
        </button>
      </div>
    </template>
  </dialog>
</template>
