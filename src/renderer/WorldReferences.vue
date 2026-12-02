<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { worldKinds } from '../shared/library'
import type { WorldEndpoint, WorldReferenceChange, WorldReferenceView } from '../shared/library'

const props = defineProps<{
  workId: string
  endpoint: WorldEndpoint
  active: boolean
  busy: boolean
  refresh: number
  run: (action: () => Promise<void>) => Promise<boolean>
}>()
const emit = defineEmits<{ open: [endpoint: WorldEndpoint]; changed: []; warning: [message: string] }>()
const api = window.workbench
const records = shallowRef<WorldReferenceView[]>([])
const options = shallowRef<{ key: string; endpoint: WorldEndpoint; label: string }[]>([])
const draft = ref<{ id: string; label: string; other: string; incoming: boolean }>()
const labelField = ref<HTMLInputElement>()
const heading = ref<HTMLElement>()
const error = ref('')
const receipt = ref('')
const pending = ref(false)
const editable = computed(() => props.endpoint.kind === 'entry')
const editing = computed(() => Boolean(draft.value))
let request = 0
const keyOf = ({ kind, id }: WorldEndpoint) => `${kind}:${id}`
const opposite = (record: WorldReferenceView): WorldEndpoint => record.incoming ? { kind: 'entry', id: record.fromId } : record.to

async function load() {
  const token = ++request
  pending.value = true
  try {
    const result = await api.listWorldReferences(props.workId, props.endpoint)
    if (token === request) records.value = result
  } catch {
    if (token === request) error.value = '双向引用未能读取。'
  } finally {
    if (token === request) pending.value = false
  }
}
watch([() => props.active, () => props.refresh], ([active]) => { if (active) void load() }, { immediate: true })

async function edit(record?: WorldReferenceView) {
  if (pending.value || props.busy || draft.value) return
  error.value = receipt.value = ''
  const current = {
    id: record?.id ?? crypto.randomUUID(), label: record?.label ?? '',
    other: record ? keyOf(opposite(record)) : '', incoming: record?.incoming ?? false,
  }
  draft.value = current
  options.value = []
  await nextTick()
  labelField.value?.focus()
  try {
    const [entries, people] = await Promise.all([
      api.listWorldEntries(props.workId),
      current.incoming ? Promise.resolve([]) : api.listCharacters(props.workId),
    ])
    if (draft.value?.id !== current.id) return
    const choices = [
      ...entries.filter(({ id }) => id !== props.endpoint.id).map((entry) => ({
        endpoint: { kind: 'entry' as const, id: entry.id },
        label: [entry.name, worldKinds[entry.kind], entry.aliases.join('、'), entry.description.trim().split('\n')[0]].filter(Boolean).join(' · '),
      })),
      ...people.map((person) => ({
        endpoint: { kind: 'character' as const, id: person.id },
        label: [person.name, '人物', person.aliases.join('、'), person.notes.trim().split('\n')[0]].filter(Boolean).join(' · '),
      })),
    ]
    options.value = choices.map(({ endpoint, label }) => ({
      endpoint, key: keyOf(endpoint),
      label: choices.some((other) => other.endpoint.id !== endpoint.id && other.label === label) ? `${label} · ${endpoint.id.slice(0, 8)}` : label,
    }))
  } catch {
    if (draft.value?.id === current.id) error.value = '引用选项未能读取，请取消后重试。'
  }
}

function cancel() {
  draft.value = undefined
  error.value = ''
  void nextTick(() => heading.value?.focus())
}

async function change(remove?: WorldReferenceView) {
  const values = draft.value
  const other = options.value.find(({ key }) => key === values?.other)?.endpoint
  const workId = props.workId
  let change: WorldReferenceChange
  if (remove) {
    if (!window.confirm('从两端移除这条引用？')) return
    change = { action: 'remove', workId, id: remove.id }
  } else if (values && other && values.label.trim()) {
    const { id, label, incoming } = values
    change = {
      action: 'save', workId, reference: {
        id, label, fromId: incoming ? other.id : props.endpoint.id, to: incoming ? props.endpoint : other,
      },
    }
  } else return
  error.value = receipt.value = ''
  await props.run(async () => {
    try {
      const { dailyBackupWarning } = await api.changeWorldReference(change)
      cancel()
      emit('warning', dailyBackupWarning ?? '')
      emit('changed')
      receipt.value = remove ? '引用已移除。' : '引用已保存。'
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : '引用未能保存。'
    }
  })
}

function focus() {
  if (editing.value) labelField.value?.focus()
  else heading.value?.focus()
}

defineExpose({ editing, focus })
</script>

<template>
  <section class="character-first world-references" aria-label="双向引用">
    <div class="character-card-heading">
      <h4 ref="heading" tabindex="-1">双向引用</h4>
      <button v-if="editable" type="button" :disabled="busy || pending || editing" @click="edit()">添加引用</button>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="receipt" class="character-meta" role="status">{{ receipt }}</p>
    <form v-if="draft" class="character-form" @submit.prevent="change()">
      <label>关系名称<input ref="labelField" v-model="draft.label" required maxlength="160" :readonly="busy" /></label>
      <label>{{ draft.incoming ? '引用来源' : '引用目标' }}
        <select v-model="draft.other" required :disabled="busy || !options.length">
          <option disabled value="">请选择</option>
          <option v-for="option in options" :key="option.key" :value="option.key">{{ option.label }}</option>
        </select>
      </label>
      <div class="character-actions">
        <button class="primary" type="submit" :disabled="busy || !draft.label.trim() || !draft.other || !options.length">保存引用</button>
        <button type="button" :disabled="busy" @click="cancel">取消</button>
      </div>
    </form>
    <p v-else-if="pending && !records.length" class="character-meta" role="status">正在读取引用…</p>
    <p v-else-if="!records.length && !error" class="character-meta">暂无引用</p>
    <ul v-if="records.length">
      <li v-for="record in records" :key="record.id" class="world-reference">
        <button class="occurrence-link" type="button" :disabled="busy || pending || editing" @click="emit('open', opposite(record))">
          <small>{{ record.incoming ? '被引用' : '引用至' }} · {{ record.label }}</small>
          <strong>{{ record.otherName }}</strong><span v-if="record.otherAliases.length">{{ record.otherAliases.join('、') }}</span>
        </button>
        <div v-if="editable" class="character-actions">
          <button type="button" :aria-label="`更正引用 · ${record.otherName} · ${record.label}`"
            :disabled="busy || pending || editing" @click="edit(record)">更正</button>
          <button type="button" :aria-label="`移除引用 · ${record.otherName} · ${record.label}`"
            :disabled="busy || pending || editing" @click="change(record)">移除</button>
        </div>
      </li>
    </ul>
  </section>
</template>
