<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { isUnicodeText, normalizeBody, worldKinds } from '../shared/library'
import type { ChapterSource, TextSelection, WorldCard, WorldEndpoint, WorldEntry, WorldKind, WorldReferenceChange,
  WorldReferenceView, WorldSourceChange } from '../shared/library'
import { validTitle } from '../shared/work-snapshot'
import { local, message } from './device'
import type { SourceRequest } from './device'
import { mobileSync } from './sync'
import SeriesPanel from '../shared/SeriesPanel.vue'

const props = defineProps<{ workId: string; generation: string; selectionText: string; initialId?: string; linkedBackAvailable: boolean;
  selection: () => Promise<TextSelection>; jump: (request: SourceRequest) => Promise<void> }>()
const emit = defineEmits<{ change: []; warning: [message: string]; expand: []; follow: [target: WorldEndpoint, fromId: string]; linkedBack: [] }>()
const { workId, generation } = props
const series = ref<InstanceType<typeof SeriesPanel>>()
const seriesApi = mobileSync.seriesApi(generation)
const entries = ref<WorldEntry[]>([])
const card = ref<WorldCard>()
const references = ref<WorldReferenceView[]>([])
const reading = ref<ChapterSource>()
const query = ref('')
const heading = ref<HTMLElement>()
const busy = ref(false)
const composing = ref(false)
const error = ref('')
const receipt = ref('')
const form = ref<{ id?: string; kind: WorldKind; name: string; aliases: string; description: string }>()
const relation = ref<{ id: string; label: string; other: string; incoming: boolean }>()
const options = ref<{ endpoint: WorldEndpoint; key: string; label: string }[]>([])
let initial = ''
let active = true

const matches = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return entries.value.filter(({ name, aliases }) => [name, ...aliases].some((value) => value.toLowerCase().includes(needle)))
})
const focusHeading = () => void nextTick(() => {
  if (active) heading.value?.focus()
})
const key = ({ kind, id }: WorldEndpoint) => `${kind}:${id}`
const opposite = (record: WorldReferenceView): WorldEndpoint => record.incoming ? { kind: 'entry', id: record.fromId } : record.to

async function perform(action: () => Promise<void>) {
  if (!active || busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { if (active) error.value = message(failure, '世界设定暂时无法读写，请重试。') }
  finally { busy.value = false }
}

async function list() {
  const result = await local.listWorldEntries(workId, generation)
  if (active) entries.value = result.entries
}

async function loadCard(id: string) {
  const [item, links] = await Promise.all([local.readWorldEntry(workId, id, generation),
    local.listWorldReferences(workId, { kind: 'entry', id }, generation)])
  if (!active) return
  card.value = item
  references.value = links.references
}

const open = (id: string) => perform(async () => {
  await loadCard(id)
  if (!active) return
  emit('expand')
  focusHeading()
})

function edit(entry?: WorldEntry) {
  form.value = entry ? { id: entry.id, kind: entry.kind, name: entry.name, aliases: entry.aliases.join('\n'), description: entry.description }
    : { kind: 'place', name: '', aliases: '', description: '' }
  initial = JSON.stringify(form.value)
  error.value = receipt.value = ''
  emit('expand')
  focusHeading()
}

function canLeave() {
  if (busy.value) return false
  if (composing.value) {
    error.value = '请先在键盘上确认输入的候选词。'
    return false
  }
  const draft = form.value ?? relation.value
  return !draft || JSON.stringify(draft) === initial || window.confirm('放弃本次未保存的设定？')
}

function back() {
  if (!canLeave()) return true
  if (form.value) form.value = undefined
  else if (relation.value) relation.value = undefined
  else if (reading.value) reading.value = undefined
  else if (props.linkedBackAvailable) emit('linkedBack')
  else if (card.value) {
    card.value = undefined
    if (props.initialId) void perform(list)
  }
  else return false
  error.value = receipt.value = ''
  focusHeading()
  return true
}

function changed(warning?: string) {
  if (!active) return
  emit('warning', warning ?? '')
  emit('change')
}

const save = () => perform(async () => {
  if (!form.value) return
  if (composing.value) throw new Error('请先在键盘上确认输入的候选词。')
  const { kind, description } = form.value
  const id = form.value.id ?? crypto.randomUUID()
  const name = form.value.name.trim()
  const aliases = [...new Set(form.value.aliases.split(/[\n、，,]/u).map((value) => value.trim()).filter((value) => value && value !== name))]
  if (!validTitle(name) || aliases.length > 100 || !aliases.every(validTitle)) throw new Error('请输入有效的设定名称和别名。')
  if (!isUnicodeText(description) || description.includes('\0')) throw new Error('设定描述含有无效文字。')
  const result = await local.saveWorldEntry({ id, workId, kind, name, aliases, description: normalizeBody(description) }, generation)
  changed(result.warning)
  if (!active) return
  form.value = undefined
  await Promise.all([loadCard(id), list()])
  receipt.value = '设定已保存。'
  focusHeading()
})

const editReference = (record?: WorldReferenceView) => perform(async () => {
  const current = card.value
  if (!current) return
  const [world, people] = await Promise.all([local.listWorldEntries(workId, generation),
    record?.incoming ? undefined : local.listCharacters(workId, generation)])
  if (!active || card.value?.id !== current.id) return
  const choices = [
    ...world.entries.filter(({ id }) => id !== current.id).map((entry) => ({ endpoint: { kind: 'entry' as const, id: entry.id },
      label: [entry.name, worldKinds[entry.kind], entry.aliases.join('、'), entry.description.split('\n')[0]].filter(Boolean).join(' · ') })),
    ...(people?.people ?? []).map((person) => ({ endpoint: { kind: 'character' as const, id: person.id },
      label: [person.name, '人物', person.aliases.join('、'), person.notes.split('\n')[0]].filter(Boolean).join(' · ') })),
  ]
  const counts = new Map<string, number>()
  for (const { label } of choices) counts.set(label, (counts.get(label) ?? 0) + 1)
  options.value = choices.map(({ endpoint, label }) => ({ endpoint, key: key(endpoint),
    label: counts.get(label) === 1 ? label : `${label} · ${endpoint.id.slice(0, 8)}` }))
  relation.value = { id: record?.id ?? crypto.randomUUID(), label: record?.label ?? '',
    other: record ? key(opposite(record)) : '', incoming: record?.incoming ?? false }
  initial = JSON.stringify(relation.value)
  focusHeading()
})

const changeReference = (remove?: WorldReferenceView) => perform(async () => {
  const current = card.value
  if (!current) return
  let change: WorldReferenceChange
  if (remove) {
    if (!window.confirm('从两端移除这条引用？')) return
    change = { action: 'remove', workId, id: remove.id }
  } else {
    if (composing.value) throw new Error('请先在键盘上确认输入的候选词。')
    const draft = relation.value
    const other = options.value.find(({ key }) => key === draft?.other)?.endpoint
    if (!draft || !other) return
    const label = draft.label.trim()
    if (!validTitle(label)) throw new Error('请输入有效的关系名称。')
    const self = { kind: 'entry' as const, id: current.id }
    change = { action: 'save', workId, reference: { id: draft.id, label,
      fromId: draft.incoming ? other.id : self.id, to: draft.incoming ? self : other } }
  }
  const result = await local.changeWorldReference(change, generation)
  changed(result.warning)
  if (!active) return
  relation.value = undefined
  await loadCard(current.id)
  receipt.value = remove ? '引用已移除。' : '引用已保存。'
  focusHeading()
})

function follow(link: WorldReferenceView) {
  if (card.value) emit('follow', opposite(link), card.value.id)
}

function read(source: ChapterSource) {
  reading.value = source
  error.value = receipt.value = ''
  focusHeading()
}

const changeSource = (remove = false) => perform(async () => {
  const entryId = card.value?.id
  if (!entryId) return
  let change: WorldSourceChange
  if (remove) {
    if (!reading.value || !window.confirm('从两端移除这条出处？正文原句仍会保留。')) return
    change = { action: 'remove', workId, entryId, id: reading.value.id }
  } else change = { action: 'register', workId, entryId, selection: await props.selection() }
  if (!active) return
  const result = await local.changeWorldSource(change, generation)
  changed(result.warning)
  if (!active) return
  reading.value = undefined
  await loadCard(entryId)
  receipt.value = remove ? '出处已移除。' : '出处已登记。'
  focusHeading()
})

const visit = (reselect: boolean) => perform(async () => {
  if (card.value && reading.value) await props.jump({ kind: 'world', entryId: card.value.id, source: reading.value, reselect })
})

onMounted(() => void perform(async () => {
  if (!props.initialId) return list()
  await loadCard(props.initialId)
  if (active) { emit('expand'); focusHeading() }
}))
onBeforeUnmount(() => { active = false })
defineExpose({ back, canLeave })
</script>

<template>
  <div class="mobile-character" :aria-busy="busy">
    <p v-if="error || receipt" :class="{ error }" role="status">{{ error || receipt }}</p>
    <form v-if="form" class="mobile-character-form" @submit.prevent="save"
      @compositionstart="composing = true" @compositionend="composing = false">
      <h3 ref="heading" tabindex="-1">{{ form.id ? '编辑设定' : '新建设定' }}</h3>
      <label>类别<select v-model="form.kind" :disabled="busy">
        <option v-for="(label, kind) in worldKinds" :key="kind" :value="kind">{{ label }}</option>
      </select></label>
      <label>名称<input v-model="form.name" required maxlength="160" :disabled="busy" /></label>
      <label>别名<textarea v-model="form.aliases" placeholder="每行一项" rows="2" :disabled="busy" /></label>
      <label>描述<textarea v-model="form.description" rows="4" :disabled="busy" /></label>
      <div class="actions">
        <button type="submit" class="ink-button" :disabled="busy">保存设定</button>
        <button type="button" :disabled="busy" @click="back">取消编辑</button>
      </div>
    </form>
    <form v-else-if="relation" class="mobile-character-form" @submit.prevent="changeReference()"
      @compositionstart="composing = true" @compositionend="composing = false">
      <h3 ref="heading" tabindex="-1">{{ card?.name }}的引用</h3>
      <label>关系名称<input v-model="relation.label" required maxlength="160" :disabled="busy" /></label>
      <label>{{ relation.incoming ? '引用来源' : '引用目标' }}
        <select v-model="relation.other" required :disabled="busy || !options.length">
          <option disabled value="">请选择</option>
          <option v-for="item in options" :key="item.key" :value="item.key">{{ item.label }}</option>
        </select>
      </label>
      <div class="actions">
        <button type="submit" class="ink-button" :disabled="busy || !relation.other">保存引用</button>
        <button type="button" :disabled="busy" @click="back">取消编辑</button>
      </div>
    </form>
    <section v-else-if="reading && card" class="mobile-character-excerpt" aria-label="设定原文摘录">
      <button type="button" class="quiet-button mobile-character-back" :disabled="busy" @click="back">‹ {{ card.name }}</button>
      <h3 ref="heading" tabindex="-1">《{{ reading.chapterTitle }}》</h3>
      <p v-if="!reading.location" class="mobile-character-meta">出处待定位</p>
      <blockquote><span>{{ reading.before }}</span><mark>{{ reading.quote }}</mark><span>{{ reading.after }}</span></blockquote>
      <div class="actions">
        <button type="button" class="ink-button" :disabled="busy || !reading.location" @click="visit(false)">跳到原句</button>
        <button type="button" :disabled="busy" @click="visit(true)">重选出处</button>
        <button type="button" :disabled="busy" @click="changeSource(true)">移除出处</button>
      </div>
    </section>
    <article v-else-if="card" aria-label="设定条目">
      <button type="button" class="quiet-button mobile-character-back" :disabled="busy" @click="back">‹ {{ linkedBackAvailable ? '上一条资料' : '设定名录' }}</button>
      <header class="mobile-character-heading">
        <div><p class="mobile-character-meta world-kind">{{ worldKinds[card.kind] }}</p><h3 ref="heading" tabindex="-1">{{ card.name }}</h3></div>
        <button type="button" :disabled="busy" @click="edit(card)">编辑设定</button>
      </header>
      <p v-if="card.aliases.length" class="mobile-character-meta">别名 · {{ card.aliases.join('、') }}</p>
      <p v-if="card.description" class="mobile-character-note">{{ card.description }}</p>
      <section class="mobile-character-records" aria-label="双向引用">
        <div class="mobile-character-heading"><h4>双向引用</h4><button type="button" :disabled="busy" @click="editReference()">添加引用</button></div>
        <div v-for="link in references" :key="link.id" class="world-link">
          <button type="button" class="mobile-character-row" :disabled="busy" @click="follow(link)">
            <small>{{ link.incoming ? '被引用' : '引用至' }} · {{ link.label }}</small><strong>{{ link.otherName }}</strong>
            <span v-if="link.otherAliases.length">{{ link.otherAliases.join('、') }}</span>
          </button>
          <div class="actions">
            <button type="button" :disabled="busy" :aria-label="`更正引用 · ${link.otherName} · ${link.label}`" @click="editReference(link)">更正</button>
            <button type="button" :disabled="busy" :aria-label="`移除引用 · ${link.otherName} · ${link.label}`" @click="changeReference(link)">移除</button>
          </div>
        </div>
        <p v-if="!references.length" class="mobile-character-meta">暂无引用</p>
      </section>
      <section class="mobile-character-records" aria-label="原文出处">
        <h4>原文出处</h4>
        <div v-if="selectionText" class="mobile-character-register">
          <blockquote>{{ selectionText }}</blockquote>
          <div class="actions"><button type="button" :disabled="busy" @click="changeSource()">登记选区为出处</button></div>
        </div>
        <button v-for="(source, index) in card.sources" :key="source.id" type="button" class="mobile-character-row" :disabled="busy" @click="read(source)">
          <small v-if="!index || !source.location">{{ !index ? '首次出处' : '' }}{{ !index && !source.location ? ' · ' : '' }}{{ !source.location ? '出处待定位' : '' }}</small>
          <strong>《{{ source.chapterTitle }}》</strong><span>{{ source.quote }}</span>
        </button>
        <p v-if="!card.sources.length" class="mobile-character-meta">暂无出处</p>
      </section>
    </article>
    <section v-else aria-label="设定名录">
      <div class="mobile-character-heading">
        <h3 ref="heading" tabindex="-1">世界设定</h3><button type="button" :disabled="busy" @click="edit()">新建设定</button>
      </div>
      <div class="actions"><button type="button" :disabled="busy" @click="series?.open()">系列与共享设定</button></div>
      <SeriesPanel ref="series" mobile :work-id="workId" :api="seriesApi" @warning="emit('warning', $event)" />
      <label class="mobile-character-search">查设定<input v-model="query" type="search" placeholder="名称或别名" :disabled="busy" /></label>
      <button v-for="entry in matches" :key="entry.id" type="button" class="mobile-character-row" :disabled="busy" @click="open(entry.id)">
        <small>{{ worldKinds[entry.kind] }}</small><strong>{{ entry.name }}</strong>
        <span v-if="entry.aliases.length">{{ entry.aliases.join('、') }}</span>
        <small v-if="entry.description" class="mobile-character-result-note">{{ entry.description }}</small>
        <small v-if="matches.some((other) => other.id !== entry.id && other.name === entry.name && other.kind === entry.kind)">{{ entry.id.slice(0, 8) }}</small>
      </button>
      <p v-if="!matches.length && !busy" class="mobile-character-meta">{{ query.trim() ? '没有匹配的设定。' : '此作品尚未建立世界设定。' }}</p>
    </section>
  </div>
</template>
