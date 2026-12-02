<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import FeedbackDesk from './FeedbackDesk.vue'
import IncomeLedger from './IncomeLedger.vue'
import type { FeedbackApi } from './reader-feedback'
import type { LedgerApi } from './income-ledger'
import type { ImportMode, ImportPicker } from './record-import'
import './reader-records.css'

defineProps<{ feedback: FeedbackApi; ledger: LedgerApi; mobile?: boolean; picker?: ImportPicker }>()
const emit = defineEmits<{ saved: [warning?: string]; closed: [] }>()
const dialog = ref<HTMLDialogElement>()
const active = shallowRef<{ mode: ImportMode; workId: string; files?: File[] }>()

function open(workId: string, mode: ImportMode, files?: File[]) {
  if (dialog.value?.open) return false
  active.value = { workId, mode, files }
  dialog.value?.showModal()
  return true
}

function closed() {
  active.value = undefined
  emit('closed')
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="reader-records" :class="{ 'reader-records-mobile': mobile }" aria-labelledby="reader-records-heading" @close="closed">
    <header class="reader-records-head">
      <h2 id="reader-records-heading">{{ active?.mode === 'ledger' ? '收入账本' : '读者反馈' }}</h2>
      <button type="button" @click="dialog?.close()">关闭</button>
    </header>
    <div v-if="active" class="reader-records-scroll">
      <IncomeLedger v-if="active.mode === 'ledger'" :api="ledger" :work-id="active.workId" :shared="active.files" :picker="picker" @saved="emit('saved', $event)" />
      <FeedbackDesk v-else :api="feedback" :work-id="active.workId" :shared="active.files" :picker="picker" @saved="emit('saved', $event)" />
    </div>
  </dialog>
</template>
