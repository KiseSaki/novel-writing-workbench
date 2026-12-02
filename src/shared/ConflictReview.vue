<script setup lang="ts">
import { computed, ref } from 'vue'
import type { SyncChoices, SyncConflictItem } from './webdav'

const props = defineProps<{ items: SyncConflictItem[]; busy: boolean; compact?: boolean }>()
const choices = defineModel<SyncChoices>({ required: true })
const selected = ref(props.items[0].id)
const item = computed(() => props.items.find(({ id }) => id === selected.value) ?? props.items[0])
const choice = computed(() => choices.value[item.value.id])
const active = ref<'local' | 'remote'>('local')
const sides = [{ key: 'local', label: '本机稿' }, { key: 'remote', label: '远端稿' }] as const
const manual = computed({
  get: () => choice.value?.side === 'manual' ? choice.value.body : item.value.local,
  set: (body: string) => { choices.value = { ...choices.value, [item.value.id]: { side: 'manual', body } } },
})

function use(side: 'local' | 'remote' | 'manual') {
  choices.value = { ...choices.value, [item.value.id]: side === 'manual' ? { side, body: manual.value } : { side } }
}
</script>

<template>
  <section class="conflict-review" :class="{ compact }" aria-labelledby="conflict-review-heading">
    <label id="conflict-review-heading" class="conflict-picker">待确认的分歧
      <select v-model="selected" :disabled="busy" @change="active = 'local'">
        <option v-for="entry in items" :key="entry.id" :value="entry.id">
          {{ choices[entry.id] ? '已选择 · ' : '' }}{{ entry.title }} · {{ entry.field }}
        </option>
      </select>
    </label>
    <p v-if="item.kind === 'order'" class="conflict-note">两种顺序均保留两端新增的条目。</p>
    <div v-if="compact" class="conflict-actions" role="group" aria-label="阅读稿件">
      <button v-for="side in sides" :key="side.key" type="button" :disabled="busy"
        :aria-pressed="active === side.key" @click="active = side.key">读{{ side.label }}</button>
    </div>
    <div :key="item.id" class="conflict-versions">
      <section v-for="side in sides" v-show="!compact || active === side.key" :key="side.key" class="conflict-version">
        <h3>{{ side.label }}</h3>
        <pre tabindex="0" :aria-label="side.label">{{ item[side.key] || '（无内容）' }}</pre>
      </section>
    </div>
    <details :key="`base-${item.id}`" class="conflict-version">
      <summary>查看共同底稿</summary>
      <pre tabindex="0" aria-label="共同底稿">{{ item.base || '（无内容）' }}</pre>
    </details>
    <details v-if="item.pending !== undefined" :key="`pending-${item.id}`" class="conflict-version">
      <summary>查看待确认上传稿</summary>
      <pre tabindex="0" aria-label="待确认上传稿">{{ item.pending || '（无内容）' }}</pre>
    </details>
    <div class="conflict-actions" role="group" aria-label="选择采用的版本">
      <button v-for="side in sides" :key="side.key" type="button" :aria-pressed="choice?.side === side.key"
        :disabled="busy" @click="use(side.key)">采用{{ side.label }}</button>
      <button v-if="item.kind === 'body' || item.kind === 'outline'" type="button" :aria-pressed="choice?.side === 'manual'"
        :disabled="busy" @click="use('manual')">手工合并</button>
    </div>
    <label v-if="choice?.side === 'manual'" class="conflict-picker">{{ item.kind === 'outline' ? `合并后的${item.field}` : '合并后的正文' }}
      <textarea :key="item.id" v-model="manual" :disabled="busy" rows="7" spellcheck="false"></textarea>
    </label>
  </section>
</template>

<style scoped>
.conflict-review { display: grid; gap: 12px; margin-block: 16px; min-width: 0; }
.conflict-picker { display: grid; gap: 4px; min-width: 0; }
.conflict-picker select, .conflict-picker textarea { width: 100%; }
.conflict-picker select { min-height: 36px; padding-inline: 8px; }
.conflict-note { margin: 0; color: var(--pencil); font-size: 14px; }
.conflict-versions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.compact .conflict-versions { grid-template-columns: minmax(0, 1fr); }
.conflict-version { min-width: 0; padding: 8px 12px; border: 1px solid var(--rule); }
.conflict-version h3, .conflict-version summary { margin: 0; color: var(--pencil); font-size: 14px; font-weight: 600; line-height: 1.5; }
.conflict-version summary { cursor: pointer; }
.conflict-version pre, .conflict-picker textarea {
  overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--ink); font: 400 16px/1.75 var(--song);
}
.conflict-version pre { margin: 8px 0 0; max-height: min(35dvh, 300px); }
.conflict-picker textarea { resize: vertical; min-height: 112px; }
.conflict-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.conflict-actions button[aria-pressed='true'] { color: var(--annotation); background: var(--soft-annotation); border-color: var(--annotation); }
@media (max-width: 640px) { .conflict-versions { grid-template-columns: minmax(0, 1fr); } }
</style>
