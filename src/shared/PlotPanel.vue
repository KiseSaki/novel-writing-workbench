<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import ContinuityPanel from './ContinuityPanel.vue'
import SecretKnowledgePanel from './SecretKnowledgePanel.vue'
import type { SecretApi } from './secret-knowledge'
import type { SavedSearchChapter } from './book-search'
import type { ContinuityApi } from './continuity'
import type { CharacterCard, SceneCard, WorldCard } from './library'
import type { ChapterSource, TextSelection } from './library'
import { compareEventRevelation, eventRevealChapter as revealChapter, newPlotRecord, plotKinds, readPlotDraft } from './plot'
import type { PlotApi, PlotDraft, PlotEvent, PlotKind, PlotRecord, PlotSource, PlotState } from './plot'

const props = defineProps<{
  api: PlotApi; continuity: ContinuityApi; secrets: SecretApi
  readChapter: (id: string) => Promise<SavedSearchChapter | null>
  readReference: (kind: 'person' | 'entry' | 'scene', id: string, chapterId?: string) => Promise<CharacterCard | WorldCard | SceneCard | undefined>
  chapterId: string; selection: () => Promise<TextSelection>; mobile?: boolean; initialId?: string
  jump: (id: string, source: ChapterSource) => Promise<void>
}>()
const emit = defineEmits<{ warning: [message: string]; change: [] }>()
const data = ref<PlotState>({ records: [], chapters: [], people: [], entries: [], scenes: [], eventPositions: {} })
const history = ref(props.initialId?.startsWith('history:') ? props.initialId : '')
const secretRoute = ref(props.initialId?.startsWith('secrets:') ? props.initialId : '')
const secretPanel = ref<InstanceType<typeof SecretKnowledgePanel>>()
const historyBack = ref('')
const historyPanel = ref<InstanceType<typeof ContinuityPanel>>()
const reference = ref<CharacterCard | WorldCard | SceneCard>()
const section = ref<PlotKind>('event')
const order = ref<'story' | 'narrative'>('story')
const line = ref('')
const clueFilter = ref('all')
const selected = ref<PlotRecord>()
const draft = ref<PlotDraft>()
const sources = ref<PlotSource[]>([])
const chosen = ref<TextSelection>()
const payoffChosen = ref<TextSelection>()
const registeringPayoff = ref(false)
const sourceLabels = { event: '事件出处', setup: '埋设出处', payoff: '回收出处', related: '补充出处' }
const error = ref('')
const busy = ref(false)
const chapters = computed(() => new Map(data.value.chapters.map(({ id, title, volume }, index) => [id, { title, volume, index }])))
const lines = computed(() => data.value.records.filter((item) => item.kind === 'thread')
  .sort((a, b) => Number(a.role === 'side') - Number(b.role === 'side') || a.name.localeCompare(b.name, 'zh-CN')))
const allEvents = computed(() => data.value.records.filter((item) => item.kind === 'event'))
const onLine = (item: PlotRecord) => !line.value || 'threadIds' in item && item.threadIds.includes(line.value)
const chapterIndex = (id: string | null) => (id ? chapters.value.get(id)?.index : undefined) ?? Infinity
const chapterName = (id: string | null) => (id ? chapters.value.get(id)?.title : undefined) ?? '未定章节'
const narrative = (a: PlotEvent, b: PlotEvent) => compareEventRevelation(a, b, chapterIndex, data.value.eventPositions)
const events = computed(() => allEvents.value.filter(onLine).sort((a, b) => order.value === 'story'
  ? ((a.storyOrder ?? Infinity) - (b.storyOrder ?? Infinity)) || narrative(a, b) : narrative(a, b)))
const lanes = computed(() => {
  const list = lines.value.filter((item) => !line.value || item.id === line.value).map(({ id, name }) => ({ id, name }))
  if (events.value.some(({ threadIds }) => !threadIds.length) || !list.length) list.push({ id: '', name: '未挂线' })
  return list
})
const lastAdvance = computed(() => {
  const latest = new Map<string, string>()
  for (const item of [...allEvents.value].sort(narrative)) {
    const { state } = item
    const chapterId = revealChapter(item)
    if (chapterId && state === 'realized') for (const id of item.threadIds) latest.set(id, chapterId)
  }
  return latest
})
const clueState = (item: Extract<PlotRecord, { kind: 'clue' }>) => item.payoffChapterId ? 'paid' : item.planChapterId ? 'pending' : 'unplanned'
const clueLabels = { paid: '已回收', pending: '待回收', unplanned: '未规划' }
function chapterDue(item: Extract<PlotRecord, { kind: 'clue' }>) {
  if (!item.planChapterId || item.payoffChapterId) return ''
  const distance = chapterIndex(item.planChapterId) - chapterIndex(props.chapterId)
  if (distance < 0) return '已过计划章'
  if (distance === 0) return '本章到期'
  return distance <= 3 ? `还有 ${distance} 章` : ''
}
const visibleRecords = computed(() => data.value.records.filter((item) => item.kind === section.value && onLine(item) &&
  (item.kind !== 'clue' || clueFilter.value === 'all' || clueFilter.value === clueState(item) || clueFilter.value === 'due' && chapterDue(item)))
  .sort((a, b) => a.kind === 'clue' && b.kind === 'clue'
    ? (chapterIndex(a.planChapterId) - chapterIndex(b.planChapterId)) || a.name.localeCompare(b.name, 'zh-CN')
    : a.name.localeCompare(b.name, 'zh-CN')))
const lineNames = (ids: string[]) => ids.map((id) => lines.value.find((item) => item.id === id)?.name).filter(Boolean).join('、')
const storyLabel = (item: PlotEvent) => item.storyTime || '故事时间未知'
const eventFields = { place: '地点', participants: '参与者', account: '经过', result: '结果', impact: '后续影响' } as const
const clueFields = { description: '描述', readerClue: '读者线索', authorAnswer: '作者答案', method: '计划回收方式',
  effect: '回收效果', impact: '后续影响' } as const
const questionFields = { description: '描述', answer: '已知答案' } as const

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error && failure.message ? failure.message : '剧情资料操作失败，请重试。' }
  finally { busy.value = false }
}

async function loadRecord(item: PlotRecord) {
  reference.value = undefined
  section.value = item.kind
  selected.value = item
  sources.value = []
  if (item.kind === 'event' || item.kind === 'clue') sources.value = await props.api.sources(item.id)
}

function showHistory(route = `history:${props.chapterId}`) {
  if (!canLeave()) return
  selected.value = undefined
  historyBack.value = ''
  history.value = route
  secretRoute.value = ''
  void nextTick(() => historyPanel.value?.$el.querySelector('select')?.focus())
}
function showSecrets(route = `secrets:${props.chapterId}`) {
  if (!canLeave()) return
  selected.value = undefined
  history.value = historyBack.value = ''
  error.value = ''
  secretRoute.value = route
  void nextTick(() => secretPanel.value?.$el.querySelector('select')?.focus())
}
function fromHistory(id: string, route: string) {
  const item = data.value.records.find((record) => record.id === id)
  if (!item) return
  history.value = ''
  historyBack.value = route
  void run(() => loadRecord(item))
}
function linkEvent() {
  const event = draft.value
  if (event?.kind !== 'event') return
  event.links = { revealChapterId: event.chapterId ?? props.chapterId, personIds: [], entryIds: [], placeId: null, sceneId: null }
}
function showReference(kind: 'person' | 'entry' | 'scene', id: string, chapterId?: string) {
  return run(async () => { reference.value = await props.readReference(kind, id, chapterId)
    if (!reference.value) throw new Error('找不到这项关联资料。')
  })
}
async function refresh(initialId = selected.value?.id, refreshHistory = true) {
  await run(async () => {
    data.value = await props.api.state()
    const item = data.value.records.find(({ id }) => id === initialId)
    if (item) await loadRecord(item)
    if (refreshHistory && history.value) await historyPanel.value?.refresh()
    if (secretRoute.value) await secretPanel.value?.refresh()
  })
}

function show(kind: PlotKind) {
  if (!canLeave()) return
  selected.value = undefined
  history.value = historyBack.value = ''
  secretRoute.value = ''
  error.value = ''
  section.value = kind
  if (kind === 'thread') line.value = ''
}

function start(kind: PlotKind, fromParagraph = false) {
  return run(async () => {
    registeringPayoff.value = false
    payoffChosen.value = undefined
    chosen.value = fromParagraph ? await props.selection() : undefined
    const record = newPlotRecord(kind, '', crypto.randomUUID(), props.chapterId)
    if ('threadIds' in record && line.value) record.threadIds = [line.value]
    draft.value = record
  })
}

function edit(payoff = false) {
  if (!selected.value) return
  chosen.value = payoffChosen.value = undefined
  registeringPayoff.value = payoff
  const record = readPlotDraft(selected.value)
  if (payoff && record.kind === 'clue') record.payoffChapterId = props.chapterId
  draft.value = record
}

function attach(payoff = false) {
  return run(async () => {
    const current = draft.value
    if (!current || (current.kind !== 'event' && current.kind !== 'clue')) return
    if (payoff && current.kind !== 'clue') return
    const at = await props.selection()
    if (current.kind === 'clue' && payoff) {
      payoffChosen.value = at
      current.payoffChapterId = at.chapterId
    } else {
      chosen.value = at
      if (current.kind === 'event') current.chapterId = at.chapterId
      else current.setupChapterId = at.chapterId
    }
  })
}

function clearDraft() {
  draft.value = undefined
  chosen.value = payoffChosen.value = undefined
  registeringPayoff.value = false
  error.value = ''
}

function save() {
  return run(async () => {
    if (!draft.value) return
    const record = readPlotDraft({ ...draft.value, name: draft.value.name.trim() })
    const selection = chosen.value && { ...chosen.value }
    const payoffSelection = payoffChosen.value && { ...payoffChosen.value }
    const result = await props.api.save({ record, selection, payoffSelection })
    if (result.warning) emit('warning', result.warning)
    emit('change')
    clearDraft()
    data.value = await props.api.state()
    const saved = data.value.records.find(({ id }) => id === record.id)
    if (saved) await loadRecord(saved)
  })
}

function canLeave() {
  if (busy.value || historyPanel.value?.canLeave() === false || secretPanel.value?.canLeave() === false) return false
  if (!draft.value) return true
  error.value = '请先保存或放弃这次编辑。'
  return false
}

function back() {
  if (draft.value || busy.value) return !canLeave()
  if (historyPanel.value?.back()) return true
  if (history.value) { history.value = ''; return true }
  if (secretPanel.value?.back()) return true
  if (secretRoute.value) { secretRoute.value = ''; return true }
  if (reference.value) { reference.value = undefined; return true }
  if (historyBack.value) { showHistory(historyBack.value); return true }
  if (!selected.value) return false
  selected.value = undefined
  error.value = ''
  return true
}

function openSource(id: string, request: ChapterSource) {
  return run(async () => {
    const latest = (await props.api.sources(id)).find(({ id }) => id === request.id)
    if (!latest?.location || latest.quote !== request.quote) throw new Error('正文已变化，出处待定位。请编辑条目并重新登记。')
    await props.jump(id, latest)
  })
}

onMounted(() => refresh(props.initialId, false))
defineExpose({ refresh, back, canLeave, showHistory, showSecrets })
</script>

<template>
  <section class="plot-panel" :class="{ 'plot-mobile': mobile }" aria-label="剧情资料">
    <nav v-if="!draft && !selected" class="plot-actions" aria-label="剧情资料类别">
      <button v-for="(label, kind) in plotKinds" :key="kind" :aria-pressed="!history && !secretRoute && section === kind" :disabled="busy" @click="show(kind)">{{ label }}</button>
      <button type="button" :aria-pressed="!!history" :disabled="busy" @click="showHistory()">章节历史</button>
      <button type="button" :aria-pressed="!!secretRoute" :disabled="busy" @click="showSecrets()">秘密</button>
    </nav>
    <ContinuityPanel v-if="history" :key="history" ref="historyPanel" :api="continuity" :chapter-id="chapterId" :records="data.records" :event-positions="data.eventPositions"
      :mobile="mobile" :initial="history" :selection="selection" :jump="jump" :open-event="fromHistory" @warning="emit('warning', $event)" />
    <SecretKnowledgePanel v-if="secretRoute" :key="secretRoute" ref="secretPanel" :api="secrets" :chapter-id="chapterId"
      :mobile="mobile" :initial="secretRoute" :chapter="readChapter" :jump="jump" @warning="emit('warning', $event)" />
    <p v-if="error" role="alert" class="plot-error">{{ error }}</p>
    <form v-if="!history && draft" class="plot-form" @submit.prevent="save">
      <h3>{{ registeringPayoff ? '登记回收' : (selected?.id === draft.id ? '编辑' : '新建') + plotKinds[draft.kind] }}</h3>
      <fieldset :disabled="busy">
        <label>名称 <input v-model="draft.name" required maxlength="160"></label>
        <template v-if="draft.kind === 'thread'">
          <label>剧情线类别 <select v-model="draft.role"><option value="main">主线</option><option value="side">支线</option></select></label>
          <label>描述 <textarea v-model="draft.description" maxlength="8000" /></label>
        </template>
        <template v-else-if="draft.kind === 'event'">
          <label>事件状态 <select v-model="draft.state"><option value="realized">已发生</option><option value="planned">计划</option></select></label>
          <label>故事时间 <input v-model="draft.storyTime" placeholder="留空为未知，也可写入冬后第三日"></label>
          <label>故事顺序 <input :value="draft.storyOrder ?? ''" type="number" step="1"
            @input="draft.storyOrder = ($event.target as HTMLInputElement).value === '' ? null : ($event.target as HTMLInputElement).valueAsNumber"></label>
          <label>叙述章节 <select v-model="draft.chapterId" :disabled="!!chosen || !!(selected?.kind === 'event' && selected.evidence)">
            <option :value="null">未定章节</option>
            <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
          </select></label>
          <label v-for="(label, key) in eventFields" :key="key">{{ label }} <textarea v-model="draft[key]" maxlength="8000" /></label>
          <button v-if="!draft.links" type="button" @click="linkEvent">关联作品资料</button>
          <fieldset v-else class="plot-links">
            <legend>关联作品资料</legend>
            <label>揭示章节 <select v-model="draft.links.revealChapterId" @change="draft.links.sceneId = null">
              <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
            </select></label>
            <label>地点条目 <select v-model="draft.links.placeId">
              <option :value="null">未关联</option>
              <option v-for="item in data.entries.filter(({ kind }) => kind === 'place')" :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
            </select></label>
            <label>揭示场景 <select v-model="draft.links.sceneId">
              <option :value="null">未关联</option>
              <option v-for="item in data.scenes.filter(({ chapterId }) => chapterId === (draft as PlotDraft<PlotEvent>).links?.revealChapterId)"
                :key="item.id" :value="item.id">{{ item.title }} · {{ item.id.slice(0, 8) }}</option>
            </select></label>
            <fieldset class="plot-links"><legend>参与人物</legend>
              <label v-for="item in data.people" :key="item.id"><input v-model="draft.links.personIds" type="checkbox" :value="item.id"> {{ item.title }} · {{ item.id.slice(0, 8) }}</label>
            </fieldset>
            <fieldset class="plot-links"><legend>参与世界条目</legend>
              <label v-for="item in data.entries" :key="item.id"><input v-model="draft.links.entryIds" type="checkbox" :value="item.id"> {{ item.title }} · {{ item.id.slice(0, 8) }}</label>
            </fieldset>
          </fieldset>
        </template>
        <template v-else-if="draft.kind === 'clue'">
          <label>埋设章节 <select v-model="draft.setupChapterId" :disabled="registeringPayoff || !!chosen || !!(selected?.kind === 'clue' && selected.evidence)">
            <option :value="null">未定章节</option>
            <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
          </select></label>
          <label>计划回收章 <select v-model="draft.planChapterId">
            <option :value="null">未定章节</option>
            <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
          </select></label>
          <label>实际回收章 <select v-model="draft.payoffChapterId" :disabled="!!payoffChosen">
            <option :value="null">尚未回收</option>
            <option v-for="item in data.chapters" :key="item.id" :value="item.id">{{ item.volume }} ／ {{ item.title }}</option>
          </select></label>
          <div class="plot-source-edit">
            <button type="button" @click="attach(true)">采用正文选区或当前段落作为回收出处</button>
            <span v-if="payoffChosen">已选取《{{ chapterName(payoffChosen.chapterId) }}》的回收原文</span>
            <span v-else-if="selected?.kind === 'clue' && selected.payoffEvidence && selected.payoffChapterId !== draft.payoffChapterId">
              保存后将清除原回收章的出处
            </span>
          </div>
          <label v-for="(label, key) in clueFields" :key="key">{{ label }} <textarea v-model="draft[key]" maxlength="8000" /></label>
        </template>
        <template v-else>
          <label>状态 <select v-model="draft.state"><option value="open">待解答</option><option value="resolved">已解答</option></select></label>
          <label v-for="(label, key) in questionFields" :key="key">{{ label }} <textarea v-model="draft[key]" maxlength="8000" /></label>
        </template>
        <div v-if="draft.kind === 'event' || (draft.kind === 'clue' && !registeringPayoff)" class="plot-source-edit">
          <button type="button" @click="attach()">{{ draft.kind === 'clue' ? '采用正文选区或当前段落作为埋设出处' : '采用正文选区或当前段落' }}</button>
          <span v-if="chosen">已选取《{{ chapterName(chosen.chapterId) }}》的原文</span>
        </div>
        <fieldset v-if="'threadIds' in draft && lines.length" class="plot-links">
          <legend>所属剧情线</legend>
          <label v-for="item in lines" :key="item.id"><input v-model="draft.threadIds" type="checkbox" :value="item.id"> {{ item.name }}</label>
        </fieldset>
        <fieldset v-if="'eventIds' in draft && allEvents.length" class="plot-links">
          <legend>关联事件</legend>
          <label v-for="item in allEvents" :key="item.id"><input v-model="draft.eventIds" type="checkbox" :value="item.id"> {{ item.name }}</label>
        </fieldset>
      </fieldset>
      <div class="plot-actions">
        <button type="submit" class="plot-primary" :disabled="busy">保存{{ plotKinds[draft.kind] }}</button>
        <button type="button" :disabled="busy" @click="clearDraft">放弃编辑</button>
      </div>
    </form>

    <article v-else-if="selected" class="plot-detail">
      <div class="plot-actions">
        <button type="button" :disabled="busy" @click="back">返回{{ plotKinds[selected.kind] }}列表</button>
        <button type="button" :disabled="busy" @click="edit()">编辑{{ plotKinds[selected.kind] }}</button>
        <button v-if="selected.kind === 'clue' && !selected.payoffChapterId" type="button" :disabled="busy"
          @click="edit(true)">登记回收</button>
      </div>
      <h3>{{ selected.name }}</h3>
      <dl>
        <template v-if="selected.kind === 'thread'">
          <dt>类别</dt><dd>{{ selected.role === 'main' ? '主线' : '支线' }}</dd>
          <dt>描述</dt><dd>{{ selected.description || '—' }}</dd>
          <dt>上次推进</dt><dd>{{ chapterName(lastAdvance.get(selected.id) ?? null) }}</dd>
        </template>
        <template v-else-if="selected.kind === 'event'">
          <dt>状态</dt><dd>{{ selected.state === 'realized' ? '已发生' : '计划' }}</dd>
          <dt>故事时间</dt><dd>{{ storyLabel(selected) }}</dd>
          <dt>故事顺序</dt><dd>{{ selected.storyOrder ?? '未定' }}</dd>
          <dt>叙述章节</dt><dd>{{ chapterName(selected.chapterId) }}</dd>
          <template v-if="selected.links">
            <dt>揭示章节</dt><dd><button type="button" @click="showHistory('history:' + revealChapter(selected as PlotEvent))">{{ chapterName(revealChapter(selected)) }}</button></dd>
            <dt>关联资料</dt><dd class="plot-actions">
              <button v-for="id in selected.links.personIds" :key="id" type="button" @click="showReference('person', id)">
                {{ data.people.find((item) => item.id === id)?.title }} · {{ id.slice(0, 8) }}</button>
              <button v-for="id in selected.links.entryIds" :key="id" type="button" @click="showReference('entry', id)">
                {{ data.entries.find((item) => item.id === id)?.title }} · {{ id.slice(0, 8) }}</button>
              <button v-if="selected.links.placeId" type="button" @click="showReference('entry', selected.links.placeId)">
                地点 · {{ data.entries.find((item) => item.id === (selected as PlotEvent).links?.placeId)?.title }}</button>
              <button v-if="selected.links.sceneId" type="button" @click="showReference('scene', selected.links.sceneId, selected.links.revealChapterId)">
                场景 · {{ data.scenes.find((item) => item.id === (selected as PlotEvent).links?.sceneId)?.title }}</button>
            </dd>
          </template>
          <template v-for="(label, key) in eventFields" :key="key"><dt>{{ label }}</dt><dd>{{ selected[key] || '—' }}</dd></template>
        </template>
        <template v-else-if="selected.kind === 'clue'">
          <dt>回收状态</dt><dd>{{ clueLabels[clueState(selected)] }} {{ chapterDue(selected) }}</dd>
          <dt>埋设章节</dt><dd>{{ chapterName(selected.setupChapterId) }}</dd>
          <dt>计划回收章</dt><dd>{{ chapterName(selected.planChapterId) }}</dd>
          <dt>实际回收章</dt><dd>{{ selected.payoffChapterId ? chapterName(selected.payoffChapterId) : '尚未回收' }}</dd>
          <template v-for="(label, key) in clueFields" :key="key"><dt>{{ label }}</dt><dd>{{ selected[key] || '—' }}</dd></template>
        </template>
        <template v-else>
          <dt>状态</dt><dd>{{ selected.state === 'open' ? '待解答' : '已解答' }}</dd>
          <template v-for="(label, key) in questionFields" :key="key"><dt>{{ label }}</dt><dd>{{ selected[key] || '—' }}</dd></template>
        </template>
        <template v-if="'threadIds' in selected && selected.threadIds.length">
          <dt>所属剧情线</dt><dd>{{ lineNames(selected.threadIds) }}</dd>
        </template>
        <template v-if="'eventIds' in selected && selected.eventIds.length">
          <dt>关联事件</dt>
          <dd class="plot-actions"><button v-for="id in selected.eventIds" :key="id" :disabled="busy"
            @click="run(() => loadRecord(allEvents.find((item) => item.id === id)!))">{{ allEvents.find((item) => item.id === id)?.name }}</button></dd>
        </template>
      </dl>
      <section v-if="reference" class="plot-source" aria-label="关联资料详情">
        <button type="button" @click="reference = undefined">关闭关联资料</button>
        <h4>{{ 'name' in reference ? reference.name : reference.title }}</h4>
        <p v-if="'notes' in reference">{{ reference.notes }}</p>
        <p v-else-if="'description' in reference">{{ reference.description }}</p>
        <dl v-else>
          <dt>地点</dt><dd>{{ reference.place }}</dd><dt>目标</dt><dd>{{ reference.goal }}</dd>
          <dt>冲突</dt><dd>{{ reference.conflict }}</dd><dt>结果</dt><dd>{{ reference.outcome }}</dd>
        </dl>
      </section>
      <div v-for="source in sources" :key="source.id" class="plot-source" :data-role="source.role">
        <span>{{ sourceLabels[source.role] }} · {{ source.chapterTitle }}</span>
        <blockquote>{{ source.quote }}</blockquote>
        <button v-if="source.location" type="button" :aria-label="'跳回' + sourceLabels[source.role] + '原文'" :disabled="busy" @click="openSource(selected.id, source)">跳回原文</button>
        <span v-else>原文已变化，出处待定位</span>
      </div>
    </article>

    <template v-else-if="!history && !secretRoute">
      <div class="plot-actions">
        <button type="button" class="plot-primary" :disabled="busy" @click="start(section)">新建{{ plotKinds[section] }}</button>
        <button v-if="section === 'event' || section === 'clue'" type="button" :disabled="busy"
          @click="start(section, true)">从当前段落登记{{ plotKinds[section] }}</button>
        <label v-if="section !== 'thread'">剧情线 <select v-model="line" :disabled="busy">
          <option value="">全部剧情线</option>
          <option v-for="item in lines" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select></label>
        <label v-if="section === 'clue'">回收筛选 <select v-model="clueFilter">
          <option value="all">全部伏笔</option><option value="due">临近计划章或已逾期</option>
          <option v-for="(label, key) in clueLabels" :key="key" :value="key">{{ label }}</option>
        </select></label>
      </div>
      <template v-if="section === 'event'">
        <div class="plot-actions" role="group" aria-label="事件顺序">
          <button type="button" :aria-pressed="order === 'story'" @click="order = 'story'">故事发生顺序</button>
          <button type="button" :aria-pressed="order === 'narrative'" @click="order = 'narrative'">章节揭示顺序</button>
        </div>
        <p v-if="line && lastAdvance.has(line)" class="plot-meta">上次推进《{{ chapterName(lastAdvance.get(line)!) }}》</p>
        <p v-if="!events.length" class="plot-meta">暂无事件</p>
        <ol v-else-if="mobile" class="plot-list" aria-label="事件时间列表">
          <li v-for="item in events" :key="item.id">
            <button type="button" :disabled="busy" @click="run(() => loadRecord(item))">{{ item.name }}</button>
            <span>{{ storyLabel(item) }} · {{ chapterName(revealChapter(item)) }} · {{ item.state === 'planned' ? '计划' : '已发生' }}</span>
            <span v-if="item.threadIds.length">{{ item.threadIds.length > 1 ? '交汇 · ' : '' }}{{ lineNames(item.threadIds) }}</span>
          </li>
        </ol>
        <div v-else class="plot-tracks">
          <table aria-label="剧情分轨时间轴">
            <thead><tr><th scope="col">{{ order === 'story' ? '故事时间' : '揭示章节' }}</th>
              <th v-for="lane in lanes" :key="lane.id" scope="col">{{ lane.name }}
                <small v-if="lastAdvance.has(lane.id)">上次推进《{{ chapterName(lastAdvance.get(lane.id)!) }}》</small>
              </th>
            </tr></thead>
            <tbody><tr v-for="item in events" :key="item.id">
              <th scope="row">{{ order === 'story' ? storyLabel(item) : chapterName(revealChapter(item)) }}</th>
              <td v-for="lane in lanes" :key="lane.id">
                <button v-if="lane.id ? item.threadIds.includes(lane.id) : !item.threadIds.length" type="button"
                  :disabled="busy" @click="run(() => loadRecord(item))">
                  {{ item.name }}<small>{{ item.state === 'planned' ? '计划' : '已发生' }}{{ item.threadIds.length > 1 ? ' · 交汇' : '' }}</small>
                </button>
              </td>
            </tr></tbody>
          </table>
        </div>
      </template>
      <template v-else>
        <p v-if="!visibleRecords.length" class="plot-meta">暂无{{ plotKinds[section] }}</p>
        <ul v-else class="plot-list">
          <li v-for="item in visibleRecords" :key="item.id">
            <button type="button" :disabled="busy" @click="run(() => loadRecord(item))">{{ item.name }}</button>
            <span v-if="item.kind === 'clue'">{{ clueLabels[clueState(item)] }} {{ chapterDue(item) }}</span>
            <span v-if="item.kind === 'question'">{{ item.state === 'open' ? '待解答' : '已解答' }}</span>
            <span v-if="item.kind === 'thread'">{{ item.role === 'main' ? '主线' : '支线' }}<template
              v-if="lastAdvance.has(item.id)"> · 上次推进《{{ chapterName(lastAdvance.get(item.id)!) }}》</template></span>
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>

<style scoped>
.plot-panel { display: grid; align-content: start; gap: 12px; color: var(--ink); min-height: 0; }
.plot-panel :is(h3, p, dl, blockquote) { margin: 0; }
.plot-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.plot-panel :is(button, input:not([type=checkbox]), textarea, select) {
  border: 1px solid var(--rule); border-radius: 4px; padding: 6px 9px; color: var(--ink); background: var(--field, var(--paper));
}
.plot-panel button { cursor: pointer; }
.plot-panel button:is([aria-pressed=true], .plot-primary) { background: var(--annotation); color: var(--paper); border-color: var(--annotation); }
.plot-panel button:disabled { opacity: .5; cursor: default; }
.plot-panel :is(select, input, textarea) { min-width: 0; max-width: 100%; font: inherit; }
.plot-panel textarea { min-height: 49px; resize: vertical; }
.plot-panel fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
.plot-form, .plot-form > fieldset, .plot-detail { display: grid; gap: 10px; }
.plot-form > fieldset { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.plot-form :is(label, .plot-source-edit) { display: grid; align-content: start; gap: 4px; font-size: .9em; }
.plot-form .plot-links { display: flex; flex-wrap: wrap; grid-column: 1 / -1; gap: 5px 12px; }
.plot-links label { display: flex; align-items: center; }
.plot-source-edit span, .plot-meta, .plot-list span, th small { color: var(--muted, var(--ink)); font-size: .87em; }
.plot-list { list-style: none; padding: 0; margin: 0; }
.plot-list li { display: grid; justify-items: start; gap: 4px; padding: 9px 0; border-top: 1px solid var(--rule); }
.plot-tracks { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; text-align: left; font-size: .93em; }
:is(th, td) { min-width: 100px; padding: 7px; border: 1px solid var(--rule); vertical-align: top; }
thead { background: var(--field, var(--paper)); }
th small, td small { display: block; font-weight: 400; }
td button { width: 100%; text-align: left; }
.plot-detail dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; }
.plot-detail dt { font-weight: 600; }
.plot-detail dd { margin: 0; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.plot-source { border-inline-start: 2px solid var(--annotation); padding-inline-start: 10px; display: grid; gap: 6px; justify-items: start; }
.plot-source blockquote { white-space: pre-wrap; overflow-wrap: anywhere; }
.plot-error { color: var(--failed, #8d2f27); }
.plot-mobile { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding-block-end: 18px; }
.plot-mobile :is(button, select, input:not([type=checkbox])) { min-height: 44px; }
.plot-mobile .plot-form > fieldset { grid-template-columns: minmax(0, 1fr); }
.plot-mobile .plot-actions > label { display: grid; gap: 3px; }
</style>
