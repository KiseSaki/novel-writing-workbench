<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { factKey, factsThrough, itemFields, personFields, readContinuityDraft } from './continuity'
import type { ContinuityApi, ContinuityDraft, ContinuityFact, ContinuityField, ContinuityState } from './continuity'
import type { ChapterSource, TextSelection } from './library'
import { compareEventRevelation, eventRevealChapter } from './plot'
import type { PlotRecord } from './plot'

const props = defineProps<{
  api: ContinuityApi; chapterId: string; records: PlotRecord[]; eventPositions: Record<string, number>; initial?: string; mobile?: boolean
  selection: () => Promise<TextSelection>; jump: (id: string, source: ChapterSource) => Promise<void>
  openEvent: (id: string, from: string) => void
}>()
const emit = defineEmits<{ warning: [message: string] }>()
type View = 'snapshot' | 'person' | 'item' | 'relation'
const views = { snapshot: '章末快照', person: '人物时间列表', item: '物品流转', relation: props.mobile ? '邻接关系' : '人物关系图' } as const
const fields = { ...personFields, ...itemFields, relationship: '人物关系', question: '未决问题' } as const
const parts = props.initial?.split(':')
const target = ref(parts?.[1] || props.chapterId)
const view = ref<View>(parts?.[2] && Object.hasOwn(views, parts[2]) ? parts[2] as View : 'snapshot')
const subject = ref(parts?.[3] || '')
const selected = ref(parts?.[4] || '')
const data = ref<ContinuityState>({ people: [], entries: [], scenes: [], chapters: [], facts: [], sources: [], summaries: [] })
const draft = ref<ContinuityDraft>()
const attached = ref<TextSelection>()
const correcting = ref(false)
const valueText = ref('')
const error = ref('')
const busy = ref(false)
const visible = computed(() => factsThrough(data.value.chapters, target.value, data.value.facts))
const latest = computed(() => new Map(visible.value.map((fact) => [factKey(fact), fact])))
const current = computed(() => visible.value.find(({ id }) => id === selected.value))
const source = computed(() => data.value.sources.find(({ id }) => id === selected.value))
const items = computed(() => data.value.entries.filter(({ kind }) => kind === 'item'))
const eventChoices = computed(() => props.records.filter((record) => record.kind === 'event'))
const targetEvents = computed(() => eventChoices.value.filter((record) => record.state === 'realized' && eventRevealChapter(record) === target.value)
  .sort((a, b) => compareEventRevelation(a, b, () => 0, props.eventPositions)))
const targetSummaries = computed(() => data.value.summaries.filter(({ chapterId }) => chapterId === target.value))
const questions = computed(() => visible.value.filter(({ field }) => field === 'question'))
const plotQuestions = computed(() => {
  const known = new Set(data.value.chapters.slice(0, data.value.chapters.findIndex(({ id }) => id === target.value) + 1).map(({ id }) => id))
  return props.records.filter((record) => record.kind === 'question' && record.state === 'open' && record.eventIds.length &&
    record.eventIds.every((id) => {
      const event = eventChoices.value.find((item) => item.id === id)
      return event?.state === 'realized' && known.has(eventRevealChapter(event) ?? '')
    }))
})
const personName = (id: string | null) => data.value.people.find((person) => person.id === id)?.title ?? '人物不可用'
const chapterName = (id: string) => data.value.chapters.find((chapter) => chapter.id === id)?.title ?? '章节不可用'
const name = (fact: ContinuityFact) => fact.field === 'question' ? '未决问题'
  : Object.hasOwn(itemFields, fact.field) ? items.value.find(({ id }) => id === fact.subjectId)?.title ?? '物品不可用'
    : fact.field === 'relationship' ? `${personName(fact.subjectId)} → ${personName(fact.relatedId)}` : personName(fact.subjectId)
const isItem = computed(() => draft.value && Object.hasOwn(itemFields, draft.value.field))
const quantity = (field: ContinuityField) => field === 'quantity' || field === 'consumption'
const personValue = (field: ContinuityField) => field === 'owner' || field === 'holder'
const visibleHistory = computed(() => visible.value.filter((fact) => {
  if (view.value === 'snapshot') return fact.effectiveChapterId === target.value || fact.revealChapterId === target.value
  if (view.value === 'relation') return fact.field === 'relationship' && (!subject.value || fact.subjectId === subject.value || fact.relatedId === subject.value)
  if (view.value === 'person') return Object.hasOwn(personFields, fact.field) && (!subject.value || fact.subjectId === subject.value)
  return Object.hasOwn(itemFields, fact.field) && (!subject.value || fact.subjectId === subject.value)
}))
const relations = computed(() => [...latest.value.values()].filter(({ field, subjectId, relatedId }) =>
  field === 'relationship' && (!subject.value || view.value === 'snapshot' || subjectId === subject.value || relatedId === subject.value)))
const rows = computed(() => {
  if (view.value === 'relation') return []
  const people = view.value === 'item' ? [] : data.value.people.filter(({ id }) => !subject.value || view.value === 'snapshot' || id === subject.value)
  const objects = view.value === 'person' ? [] : items.value.filter(({ id }) => !subject.value || view.value === 'snapshot' || id === subject.value)
  return [...people.map((item) => ({ item, fields: Object.keys(personFields) as ContinuityField[] })),
    ...objects.map((item) => ({ item, fields: Object.keys(itemFields) as ContinuityField[] }))]
})
function valueLabel(fact: ContinuityFact | undefined, override?: number | null) {
  if (!fact) return '未知'
  const value = override === undefined ? fact.value : override
  if (value === null) {
    if (fact.field === 'relationship') return '已终止'
    if (fact.field === 'holder') return '无持有人'
    if (fact.field === 'owner') return '无所有者'
    return '已登记为未知'
  }
  if (personValue(fact.field)) return personName(String(value))
  if (fact.field === 'quantity' && value === 0) return '耗尽（0）'
  return String(value)
}
function at(field: ContinuityField, id: string) {
  const base = latest.value.get(factKey({ field, subjectId: id, relatedId: null, relationType: null } as ContinuityDraft))
  if (field !== 'quantity' || typeof base?.value !== 'number') return { fact: base, label: valueLabel(base) }
  const later = visible.value.slice(visible.value.indexOf(base) + 1).filter((record) => record.field === 'consumption' && record.subjectId === id)
  const remaining = later.reduce((total, record) => total - Number(record.value), base.value)
  return { fact: later.at(-1) ?? base, label: remaining < 0 ? '记录存在分歧，需核对数量' : valueLabel(base, remaining) }
}
function location(id = selected.value) { return ['history', target.value, view.value, subject.value, id].join(':') }
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '章节历史操作失败，请重试。' }
  finally { busy.value = false }
}
function refresh() { return run(async () => { data.value = await props.api.state(target.value) }) }
function switchView(next: View) {
  if (!canLeave()) return
  view.value = next
  selected.value = subject.value = ''
}
function edit(existing?: ContinuityFact) {
  correcting.value = !!existing
  attached.value = undefined
  const field = view.value === 'relation' ? 'relationship' : view.value === 'item' ? 'holder' : 'age'
  if (existing) draft.value = readContinuityDraft(existing)
  else {
    const last = Math.max(0, ...data.value.facts.filter(({ effectiveChapterId }) => effectiveChapterId === target.value).map(({ order }) => order))
    draft.value = { id: crypto.randomUUID(), field, subjectId: subject.value || null, relatedId: null, relationType: null,
      value: null, effectiveChapterId: target.value, revealChapterId: target.value, order: last + 1, eventId: null }
  }
  valueText.value = existing?.value == null ? '' : String(existing.value)
}
function changeField() {
  if (!draft.value) return
  draft.value = { ...draft.value, subjectId: null, relatedId: null, relationType: null }
  valueText.value = ''
}
function attach() {
  return run(async () => {
    const at = await props.selection()
    if (at.chapterId !== draft.value?.revealChapterId) throw new Error('请从当前打开的揭示章选取原文。')
    attached.value = at
  })
}
function save() {
  return run(async () => {
    if (!draft.value) return
    const value = String(valueText.value).trim()
    const fact = readContinuityDraft({ ...draft.value,
      relationType: draft.value.relationType?.trim() ?? null,
      value: !value ? null : quantity(draft.value.field) ? Number(value) : value,
    })
    const result = await props.api.save({ fact, selection: attached.value && { ...attached.value } })
    if (result.warning) emit('warning', result.warning)
    draft.value = undefined
    selected.value = fact.id
    data.value = await props.api.state(target.value)
  })
}
function canLeave() {
  if (busy.value) return false
  if (draft.value) { error.value = '请先保存或放弃这次编辑。'; return false }
  return true
}
function back() {
  if (!canLeave()) return true
  if (!selected.value) return false
  selected.value = ''
  return true
}
function openSource(item: ChapterSource) {
  return run(async () => {
    const latest = await props.api.state(target.value)
    const found = [...latest.sources, ...latest.summaries].find(({ id }) => id === item.id)
    if (!found?.location || found.quote !== item.quote) throw new Error('正文已变化，出处需复核。')
    await props.jump(location(), found)
  })
}
watch(target, () => { selected.value = ''; void refresh() })
onMounted(refresh)
defineExpose({ canLeave, back, refresh })
</script>

<template>
  <section aria-label="章节历史" class="continuity">
    <div class="plot-actions" role="group" aria-label="章节历史视图">
      <button v-for="(label, key) in views" :key="key" type="button" :aria-pressed="view === key" :disabled="busy" @click="switchView(key)">{{ label }}</button>
    </div>
    <p v-if="error" class="plot-error" role="alert">{{ error }}</p>
    <div v-if="!draft" class="plot-actions">
      <label>查看章末 <select v-model="target" :disabled="busy">
        <option v-for="chapter in data.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.volume }} ／ {{ chapter.title }}</option>
      </select></label>
      <label v-if="view !== 'snapshot'">{{ view === 'item' ? '物品' : '人物' }} <select v-model="subject" :disabled="busy" @change="selected = ''">
        <option value="">全部</option>
        <option v-for="item in view === 'item' ? items : data.people" :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
      </select></label>
      <button type="button" class="plot-primary" :disabled="busy" @click="edit()">在所查章节登记变化</button>
    </div>
    <form v-if="draft" class="plot-form" @submit.prevent="save">
      <h3>{{ correcting ? '纠正来源事实' : '登记章节变化' }}</h3>
      <fieldset :disabled="busy">
        <label>项目 <select v-model="draft.field" :disabled="correcting" @change="changeField">
          <option v-for="(label, key) in fields" :key="key" :value="key">{{ label }}</option>
        </select></label>
        <label v-if="draft.field !== 'question'">主体 <select v-model="draft.subjectId" required :disabled="correcting && draft.field !== 'relationship'">
          <option :value="null" disabled>请选择</option>
          <option v-for="item in isItem ? items : data.people" :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
        </select></label>
        <template v-if="draft.field === 'relationship'">
          <label>关系指向 <select v-model="draft.relatedId" required>
            <option :value="null" disabled>请选择</option>
            <option v-for="item in data.people.filter(({ id }) => id !== draft?.subjectId)" :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
          </select></label>
          <label>关系类型 <input v-model="draft.relationType" maxlength="160" required></label>
        </template>
        <label v-if="personValue(draft.field)">{{ fields[draft.field] }} <select v-model="valueText">
          <option value="">{{ draft.field === 'holder' ? '无持有人' : '无所有者' }}</option>
          <option v-for="item in data.people" :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
        </select></label>
        <label v-else>{{ fields[draft.field] }}
          <input v-if="quantity(draft.field)" v-model="valueText" type="number" :min="draft.field === 'consumption' ? 1 : 0" step="1" :required="draft.field === 'consumption'">
          <textarea v-else v-model="valueText" maxlength="8000" :required="draft.field === 'question'"
            :placeholder="draft.field === 'relationship' ? '填写关系状态，留空表示终止' : ''" />
        </label>
        <label>生效章 <select v-model="draft.effectiveChapterId">
          <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
        </select></label>
        <label>揭示章 <select v-model="draft.revealChapterId" @change="attached = undefined">
          <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
        </select></label>
        <label>同章顺序 <input v-model.number="draft.order" type="number" min="0" step="1" required></label>
        <label>关联事件 <select v-model="draft.eventId">
          <option :value="null">未关联</option>
          <option v-for="item in eventChoices" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select></label>
        <p v-if="correcting">来源章《{{ chapterName(draft.revealChapterId) }}》。纠正会更新这笔事实及引用它的章末视图。若改动揭示章，请在该章重选原文。</p>
        <div class="plot-actions"><button type="button" @click="attach">采用正文选区或当前段落</button>
          <span v-if="attached">已选取《{{ chapterName(attached.chapterId) }}》的原文</span></div>
      </fieldset>
      <div class="plot-actions"><button type="submit" class="plot-primary" :disabled="busy">确认保存事实</button>
        <button type="button" :disabled="busy" @click="draft = undefined; error = ''">放弃编辑</button></div>
    </form>
    <template v-else>
      <article v-if="current" aria-label="事实详情">
        <h3>{{ name(current) }} · {{ fields[current.field] }}</h3>
        <p>{{ current.relationType ? current.relationType + ' · ' : '' }}{{ valueLabel(current) }}</p>
        <p>生效《{{ chapterName(current.effectiveChapterId) }}》 · 揭示《{{ chapterName(current.revealChapterId) }}》 · 顺序 {{ current.order }}</p>
        <div class="plot-actions">
          <button type="button" :disabled="busy" @click="edit(current)">纠正此项来源事实</button>
          <button v-if="current.eventId" type="button" :disabled="busy" @click="openEvent(current.eventId, location())">打开关联事件</button>
          <button type="button" @click="selected = ''">关闭事实详情</button>
        </div>
        <template v-if="source">
          <blockquote>{{ source.quote }}</blockquote>
          <button v-if="source.location" type="button" :disabled="busy" @click="openSource(source)">跳回原文</button>
          <p v-else>原文已变化，出处需复核。</p>
        </template>
        <p v-else>暂无原文出处。</p>
      </article>
      <template v-if="view === 'snapshot'">
        <h3>已确认摘要</h3>
        <p v-if="!targetSummaries.length">暂无已确认摘要。</p>
        <article v-for="item in targetSummaries" :key="item.id">
          <p>{{ item.text }}</p><blockquote>{{ item.quote }}</blockquote>
          <button v-if="item.location" type="button" :disabled="busy" @click="openSource(item)">跳回摘要原文</button>
          <p v-else>原文已变化，出处需复核。</p>
        </article>
        <h3>本章事件</h3>
        <p v-if="!targetEvents.length">暂无已确认事件。</p>
        <div v-else class="plot-actions"><button v-for="item in targetEvents" :key="item.id" type="button"
          @click="openEvent(item.id, location())">{{ item.name }}</button></div>
        <h3>未决问题</h3>
        <p v-if="!questions.length && !plotQuestions.length">暂无已登记的问题。</p>
        <div class="plot-actions">
          <button v-for="item in questions" :key="item.id" type="button" @click="selected = item.id">{{ item.value }}</button>
          <button v-for="item in plotQuestions" :key="item.id" type="button" @click="openEvent(item.id, location())">{{ item.name }}</button>
        </div>
      </template>
      <div v-if="view === 'relation' || view === 'snapshot'">
        <h3>{{ view === 'snapshot' ? '截至本章的人物关系' : views.relation }}</h3>
        <p v-if="!relations.length">未知 · 未登记有效关系。</p>
        <ul v-else class="continuity-edges" :aria-label="views.relation">
          <li v-for="fact in relations" :key="fact.id">
            <span>{{ personName(fact.subjectId) }}</span>
            <button type="button" :aria-pressed="selected === fact.id" @click="selected = fact.id">
              {{ fact.relationType }} · {{ valueLabel(fact) }} →</button>
            <span>{{ personName(fact.relatedId) }}</span>
          </li>
        </ul>
      </div>
      <section v-for="{ item, fields: itemFields } in rows" :key="item.id">
        <h3>{{ item.title }} <small>{{ item.id.slice(0, 8) }}</small></h3>
        <dl class="continuity-values">
          <template v-for="field in itemFields" :key="field">
            <dt>{{ field === 'consumption' ? '最近消耗' : fields[field] }}</dt>
            <dd v-for="{ fact, label } in [at(field, item.id)]" :key="field">
              <button v-if="fact" type="button" @click="selected = fact.id">{{ label }} · 《{{ chapterName(fact.revealChapterId) }}》</button>
              <span v-else>{{ label }}</span>
            </dd>
          </template>
        </dl>
      </section>
      <h3>{{ view === 'snapshot' ? '本章变化' : '截至本章的变化记录' }}</h3>
      <p v-if="!visibleHistory.length">暂无可回看的变化。</p>
      <ol v-else class="plot-list">
        <li v-for="fact in visibleHistory" :key="fact.id">
          <button type="button" @click="selected = fact.id">{{ name(fact) }} · {{ fields[fact.field] }} · {{ valueLabel(fact) }}</button>
          <span>生效《{{ chapterName(fact.effectiveChapterId) }}》 · 揭示《{{ chapterName(fact.revealChapterId) }}》 · 顺序 {{ fact.order }}</span>
        </li>
      </ol>
    </template>
  </section>
</template>

<style scoped>
.continuity { display: grid; gap: .75rem; }
.continuity h3, .continuity p { margin: .25rem 0; }
.continuity article { border: 1px solid var(--line, #b9b4a8); border-radius: .4rem; padding: .75rem; }
.continuity-values { display: grid; grid-template-columns: minmax(5rem, max-content) 1fr; gap: .35rem .75rem; margin: .5rem 0; }
.continuity-values dd { margin: 0; }
.continuity-values button { text-align: left; }
.continuity-edges { margin: 0; padding: 0; list-style: none; display: grid; gap: .6rem; }
.continuity-edges li { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: .35rem; }
.continuity-edges span { padding: .35rem; border: 1px solid var(--line, #b9b4a8); border-radius: .4rem; text-align: center; overflow-wrap: anywhere; }
.continuity-edges button { border-radius: 0; max-width: min(14rem, 36vw); }
</style>
