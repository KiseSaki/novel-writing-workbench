<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { worldKinds } from '../shared/library'
import type { ChapterSource, WorldCard, WorldEndpoint, WorldEntry, WorldKind } from '../shared/library'
import WorldReferences from './WorldReferences.vue'
import SeriesPanel from '../shared/SeriesPanel.vue'

const props = defineProps<{
  workId: string
  active: boolean
  busy: boolean
  refresh: number
  referenceRefresh: number
  run: (action: () => Promise<void>) => Promise<boolean>
}>()
const emit = defineEmits<{
  register: [entryId: string]
  jump: [entryId: string, source: ChapterSource, reselect: boolean]
  open: [endpoint: WorldEndpoint]
  changed: []
  warning: [message: string]
}>()
const api = window.workbench
const query = ref('')
const search = ref<HTMLInputElement>()
const nameField = ref<HTMLInputElement>()
const title = ref<HTMLElement>()
const excerpt = ref<HTMLElement>()
const references = ref<InstanceType<typeof WorldReferences>>()
const series = ref<InstanceType<typeof SeriesPanel>>()
const entries = shallowRef<WorldEntry[]>([])
const card = shallowRef<WorldCard>()
const currentId = ref('')
const sourceId = ref('')
const draft = ref<{ id: string; kind: WorldKind; name: string; aliases: string; description: string; created: boolean }>()
const error = ref('')
const receipt = ref('')
const loading = ref(false)
let listRequest = 0
let cardRequest = 0

const editing = computed(() => Boolean(draft.value || references.value?.editing))
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  return entries.value.filter(({ name, aliases }) => [name, ...aliases].some((label) => label.toLowerCase().includes(term)))
})
const reading = computed(() => card.value?.sources.find(({ id }) => id === sourceId.value))

function showError(failure: unknown, fallback: string) {
  error.value = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : fallback
}

async function loadList() {
  const token = ++listRequest
  loading.value = true
  try {
    const result = await api.listWorldEntries(props.workId)
    if (token === listRequest) entries.value = result
  } catch (failure) {
    if (token === listRequest) showError(failure, '设定名录未能读取。')
  } finally {
    if (token === listRequest) loading.value = false
  }
}

async function loadCard(id: string, takeFocus = false) {
  const token = ++cardRequest
  try {
    const result = await api.readWorldEntry(props.workId, id)
    if (token !== cardRequest) return
    card.value = result
    if (takeFocus) {
      await nextTick()
      title.value?.focus()
    }
  } catch (failure) {
    if (token === cardRequest) showError(failure, '设定未能读取。')
  }
}

function select(id: string, reveal = false) {
  if (editing.value) { focus(); return }
  error.value = receipt.value = ''
  if (reveal) query.value = ''
  if (currentId.value !== id) {
    currentId.value = id
    card.value = undefined
    sourceId.value = ''
  }
  return loadCard(id, true)
}

function edit(entry?: WorldEntry) {
  if (editing.value) return
  error.value = receipt.value = ''
  draft.value = {
    id: entry?.id ?? crypto.randomUUID(), kind: entry?.kind ?? 'place', name: entry?.name ?? '',
    aliases: entry?.aliases.join('\n') ?? '', description: entry?.description ?? '', created: !entry,
  }
  void nextTick(() => nameField.value?.focus())
}

function cancel() {
  draft.value = undefined
  error.value = ''
  void nextTick(() => { if (card.value) title.value?.focus(); else focus() })
}

async function save() {
  const form = draft.value
  if (!form?.name.trim()) return
  const { id, kind, name, aliases, description } = form
  error.value = receipt.value = ''
  await props.run(async () => {
    try {
      const { dailyBackupWarning } = await api.saveWorldEntry({
        workId: props.workId, id, kind, name, description, aliases: aliases.split('\n').map((item) => item.trim()).filter(Boolean),
      })
      emit('warning', dailyBackupWarning ?? '')
      draft.value = undefined
      await Promise.all([loadList(), select(id, true)])
      emit('changed')
      receipt.value = '设定已保存。'
    } catch (failure) {
      showError(failure, '设定未能保存。')
    }
  })
}

function read(source: ChapterSource) {
  sourceId.value = source.id
  receipt.value = error.value = ''
  void nextTick(() => excerpt.value?.focus())
}

async function removeSource() {
  const entryId = card.value?.id
  const id = reading.value?.id
  if (!entryId || !id || !window.confirm('移除这条设定出处？')) return
  receipt.value = error.value = ''
  await props.run(async () => {
    try {
      const { dailyBackupWarning } = await api.changeWorldSource({ action: 'remove', workId: props.workId, entryId, id })
      emit('warning', dailyBackupWarning ?? '')
      sourceId.value = ''
      await loadCard(entryId, true)
      receipt.value = '出处已移除。'
    } catch (failure) {
      showError(failure, '出处未能移除。')
    }
  })
}

function focus() {
  if (draft.value) nameField.value?.focus()
  else if (references.value?.editing) references.value.focus()
  else search.value?.focus()
}

function searchSelection(text: string) {
  if (editing.value) { focus(); return }
  query.value = text.trim()
  error.value = receipt.value = currentId.value = sourceId.value = ''
  card.value = undefined
  cardRequest++
  focus()
}

watch([() => props.active, () => props.refresh], ([active], previous) => {
  if (!active) return
  if (!previous?.[0]) void loadList()
  if (currentId.value) void loadCard(currentId.value)
}, { immediate: true })

defineExpose({ focus, select, searchSelection, editing, refreshCard: () => currentId.value && loadCard(currentId.value) })
</script>

<template>
  <section class="character-panel world-panel" aria-label="世界设定">
    <div class="character-search">
      <input ref="search" v-model="query" type="search" aria-label="按名称或别名查设定" placeholder="名称或别名"
        autocomplete="off" :readonly="busy || editing" />
      <button type="button" :disabled="busy || editing" @click="edit()">新建设定</button>
    </div>
    <div class="character-actions">
      <button type="button" :disabled="busy || editing" @click="series?.open()">系列与共享设定</button>
    </div>
    <SeriesPanel ref="series" :work-id="workId" :api="api.series" @warning="emit('warning', $event)" />
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="receipt" class="character-meta" role="status">{{ receipt }}</p>
    <form v-if="draft" class="character-form" @submit.prevent="save">
      <h3>{{ draft.created ? '新建设定' : '编辑设定' }}</h3>
      <label>名称<input ref="nameField" v-model="draft.name" required maxlength="160" :readonly="busy" /></label>
      <label>类别<select v-model="draft.kind" :disabled="busy">
        <option v-for="(label, kind) in worldKinds" :key="kind" :value="kind">{{ label }}</option>
      </select></label>
      <label>别名 <small>每行一个</small><textarea v-model="draft.aliases" rows="2" :readonly="busy" /></label>
      <label>描述<textarea v-model="draft.description" rows="4" :readonly="busy" /></label>
      <div class="character-actions">
        <button class="primary" type="submit" :disabled="busy || !draft.name.trim()">保存设定</button>
        <button type="button" :disabled="busy" @click="cancel">取消</button>
      </div>
    </form>
    <template v-else>
      <p v-if="loading && !entries.length" class="character-meta" role="status">正在读取设定…</p>
      <p v-else-if="!matches.length" class="character-meta">{{ query.trim() ? '没有匹配的设定。' : '此作品尚未建立世界设定。' }}</p>
      <ul v-else class="character-results" aria-label="设定查找结果">
        <li v-for="entry in matches" :key="entry.id">
          <button type="button" :aria-pressed="currentId === entry.id" :disabled="busy || editing" @click="select(entry.id)">
            <strong>{{ entry.name }}</strong><small>{{ worldKinds[entry.kind] }}{{ entry.aliases.length ? ` · ${entry.aliases.join('、')}` : '' }}</small>
            <small v-if="matches.some(other => other.id !== entry.id && other.name === entry.name)" class="character-result-note">
              {{ entry.description.trim() || entry.id.slice(0, 8) }}
            </small>
          </button>
        </li>
      </ul>
      <article v-if="card" class="character-card" aria-labelledby="world-name">
        <div class="character-card-heading">
          <h3 id="world-name" ref="title" tabindex="-1">{{ card.name }}</h3>
          <button type="button" :disabled="busy || editing" @click="edit(card)">编辑设定</button>
        </div>
        <p class="character-meta">{{ worldKinds[card.kind] }}<template v-if="card.aliases.length"> · {{ card.aliases.join('、') }}</template></p>
        <p v-if="card.description" class="character-notes">{{ card.description }}</p>
        <div class="character-actions">
          <button type="button" :disabled="busy || editing" @click="emit('register', card.id)">用所选正文登记出处</button>
        </div>
        <section v-if="reading" ref="excerpt" class="character-excerpt" tabindex="-1" aria-labelledby="world-excerpt-title">
          <div class="character-card-heading">
            <h4 id="world-excerpt-title">《{{ reading.chapterTitle }}》</h4>
            <button type="button" :disabled="busy" @click="sourceId = ''; nextTick(() => title?.focus())">收起引文</button>
          </div>
          <p v-if="!reading.location" class="character-meta">出处待定位 · 保留原摘录</p>
          <blockquote><span>{{ reading.before }}</span><mark>{{ reading.quote }}</mark><span>{{ reading.after }}</span></blockquote>
          <div class="character-actions">
            <button v-if="reading.location" class="source-link" type="button" :disabled="busy || editing"
              @click="emit('jump', card.id, reading, false)">转到该章</button>
            <button class="source-link" type="button" :disabled="busy || editing"
              @click="emit('jump', card.id, reading, true)">打开该章重选</button>
            <button type="button" :disabled="busy || editing" @click="removeSource">移除出处</button>
          </div>
        </section>
        <section class="character-first" aria-label="首次出现">
          <h4>首次出现</h4>
          <button v-if="card.sources[0]" type="button" class="occurrence-link" :disabled="busy || editing" @click="read(card.sources[0])">
            <strong>《{{ card.sources[0].chapterTitle }}》</strong><span>{{ card.sources[0].quote }}</span>
            <small v-if="!card.sources[0].location">出处待定位</small>
          </button>
          <p v-else class="character-meta">暂无章出处</p>
        </section>
        <section v-if="card.sources.length > 1" class="character-all" aria-label="其余出处">
          <h4>其余出处</h4>
          <ul>
            <li v-for="source in card.sources.slice(1)" :key="source.id">
              <button type="button" class="occurrence-link" :disabled="busy || editing" @click="read(source)">
                <strong>《{{ source.chapterTitle }}》</strong><span>{{ source.quote }}</span><small v-if="!source.location">出处待定位</small>
              </button>
            </li>
          </ul>
        </section>
        <WorldReferences :key="card.id" ref="references" :endpoint="{ kind: 'entry', id: card.id }" :work-id="workId"
          :active="active" :busy="busy" :refresh="referenceRefresh" :run="run"
          @open="emit('open', $event)" @changed="emit('changed')" @warning="emit('warning', $event)" />
      </article>
    </template>
  </section>
</template>
