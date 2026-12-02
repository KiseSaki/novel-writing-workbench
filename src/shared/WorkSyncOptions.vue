<script setup lang="ts">
import { ref, watch } from 'vue'
import { syncLabels } from './handoff'
import type { WorkSyncState } from './handoff'

const props = defineProps<{
  workId: string; disabled: boolean; revision: number
  read: (id: string) => Promise<WorkSyncState>
  save: (id: string, enabled: boolean) => Promise<WorkSyncState>
}>()
const emit = defineEmits<{ change: [id: string, state: WorkSyncState] }>()
const state = ref<WorkSyncState>()
const error = ref('')
const updating = ref(false)
let request = 0

watch(() => [props.workId, props.revision], async () => {
  const id = props.workId
  const token = ++request
  state.value = undefined
  error.value = ''
  if (!id) return
  try {
    const read = await props.read(id)
    if (token === request) state.value = read
  } catch {
    if (token === request) error.value = '同步状态暂时无法读取。'
  }
}, { immediate: true })

async function toggle(event: Event) {
  const id = props.workId
  const control = event.target as HTMLInputElement
  const enabled = control.checked
  updating.value = true
  error.value = ''
  try {
    const next = await props.save(id, enabled)
    if (props.workId === id) state.value = next
    emit('change', id, next)
  } catch (failure) {
    control.checked = state.value?.enabled ?? false
    if (props.workId === id) error.value = failure instanceof Error ? failure.message : '自动同步设置未能保存。'
  } finally { updating.value = false }
}
</script>

<template>
  <div v-if="state || error" class="work-sync-options">
    <p v-if="state" role="status">{{ syncLabels[state.status] }}</p>
    <label v-if="state?.bound">
      <input type="checkbox" :checked="state.enabled" :disabled="disabled || updating" @change="toggle"> 在本机为这部作品开启自动同步
    </label>
    <p v-else-if="state">首次手动同步后可开启自动同步。</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.work-sync-options { margin-block: 8px; }
.work-sync-options p { margin-block: 4px; }
.work-sync-options label { display: inline-flex; gap: 6px; align-items: center; }
</style>
