<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { isFactCandidate, isPlotCandidate, knowledgeKinds } from './chapter-knowledge'
import type { KnowledgeAcceptance, KnowledgeApi, KnowledgeBatch, KnowledgeCandidate, KnowledgeKind, KnowledgeOwner, KnowledgePlan,
  KnowledgePreview, KnowledgeRef, KnowledgeReview, KnowledgeState } from './chapter-knowledge'
import type { ChapterSource } from './library'
import { itemFields, personFields, readContinuityDraft } from './continuity'
import type { ContinuityField } from './continuity'
import { validTitle } from './work-snapshot'
import AnalysisPositionExcerpt from '../renderer/AnalysisPositionExcerpt.vue'

const props = defineProps<{
  api: KnowledgeApi; owner: KnowledgeOwner; title: string; revision: number; active: boolean; dirty?: boolean; mobile?: boolean
  save: () => Promise<number>; settings: () => void; jump?: (source: ChapterSource) => void | Promise<void>; onlyBatch?: string
}>()
const emit = defineEmits<{ expand: []; started: []; change: []; warning: [string] }>()
const root = ref<HTMLElement>()
const main = ref<HTMLButtonElement>()
const sendDialog = ref<HTMLDialogElement>()
const autoDialog = ref<HTMLDialogElement>()
const autoConsent = shallowRef<KnowledgeState['automation']['connection']>()
const detailHeading = ref<HTMLElement>()
const data = shallowRef<KnowledgeState>()
const confirmation = shallowRef<KnowledgePreview>()
const detail = shallowRef<{ ref: KnowledgeRef; item: KnowledgeCandidate; review: KnowledgeReview }>()
const selectedBatch = ref('')
const first = ref('')
const last = ref('')
const choosingRange = ref(false)
const busy = ref(false)
const error = ref('')
const kind = ref<KnowledgeKind>('summary')
const text = ref('')
const alias = ref('')
const target = ref('')
const position = ref(-1)
const factField = ref<ContinuityField>('age')
const factSubject = ref('')
const factRelated = ref('')
const factValue = ref('')
const relationType = ref('')
const effectiveChapter = ref('')
const linkedCandidate = ref<number>()
const staged = shallowRef<KnowledgeAcceptance[]>([])
const batch = computed(() => props.onlyBatch ? data.value?.batches.find(({ id }) => id === props.onlyBatch)
  : data.value?.batches.find(({ id }) => id === selectedBatch.value) ?? data.value?.batches[0])
const queue = computed(() => data.value?.queue)
const done = computed(() => queue.value?.chapters.filter(({ done }) => done).length ?? 0)
const targets = computed(() => kind.value === 'person' ? detail.value?.review.people ?? []
  : detail.value?.review.entries.filter((entry) => entry.kind === kind.value) ?? [])
const targetRecord = computed(() => targets.value.find(({ id }) => id === target.value))
const targetName = computed(() => kind.value === 'clue' ? detail.value?.review.clues.find(({ id }) => id === target.value)?.title
  : targetRecord.value?.name)
const rangeCount = computed(() => {
  const chapters = data.value?.chapters ?? []
  const a = chapters.findIndex(({ id }) => id === first.value), b = chapters.findIndex(({ id }) => id === last.value)
  return a < 0 || b < a ? 0 : b - a + 1
})
const factOptions = computed(() => kind.value === 'itemState' ? itemFields : personFields)
const factPeople = computed(() => detail.value?.review.people ?? [])
const factSubjects = computed(() => kind.value === 'itemState' ? detail.value?.review.entries.filter((entry) => entry.kind === 'item') ?? [] : factPeople.value)
const isPersonValue = computed(() => factField.value === 'holder' || factField.value === 'owner')
const isNumeric = computed(() => factField.value === 'quantity' || factField.value === 'consumption')
const relatedEvents = computed(() => (batch.value?.candidates ?? []).flatMap((item, index) =>
  item.kind === 'event' && item.disposition !== 'ignored' ? [{ index, text: item.resolution?.text ?? item.text }] : []))
const stagedForBatch = computed(() => staged.value.filter((item) => item.batchId === batch.value?.id))
const canAccept = computed(() => detail.value && position.value >= 0 &&
  (kind.value === 'summary' ? Boolean(text.value.trim()) && text.value.length <= 4000 : validTitle(targetName.value ?? text.value.trim())) &&
  (kind.value !== 'person' || !alias.value.trim() || validTitle(alias.value.trim())) && (!isFactCandidate(kind.value) ||
    (factField.value === 'question' ? !!factValue.value.trim() : !!factSubject.value) &&
    (factField.value !== 'relationship' || !!factRelated.value && !!relationType.value.trim()) &&
    (factField.value !== 'consumption' || Number(factValue.value) > 0)))
const labels = { running: '分析中', complete: '已完成', interrupted: '已中断', failed: '分析失败' }
let refreshId = 0
let timer: ReturnType<typeof setTimeout> | undefined
let returnFocus: HTMLElement | undefined

function describe(error: unknown) { return error instanceof Error ? error.message : '章节知识操作未完成，请重试。' }

async function refresh() {
  clearTimeout(timer)
  const id = ++refreshId
  if (!props.active) return
  try {
    const state = await props.api.state(props.owner)
    if (id !== refreshId) return
    data.value = state
    if (state.running) timer = setTimeout(() => void refresh(), 500)
  } catch (cause) {
    if (id === refreshId) error.value = describe(cause)
  }
}

function focus() { main.value?.focus({ preventScroll: true }) }

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (cause) { error.value = describe(cause) }
  finally { busy.value = false }
}

async function plan(mode: 'single' | 'range' | 'resume') {
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  await run(async () => {
    const owner = props.owner
    const revision = await props.save()
    const base = { ...owner, revision }
    const request: KnowledgePlan = mode === 'range' ? { ...base, mode, first: first.value, last: last.value } :
      mode === 'resume' ? { ...base, mode, queueId: queue.value!.id } : { ...base, mode }
    const preview = await props.api.prepare(request)
    if (!props.active || owner.chapterId !== props.owner.chapterId || owner.workId !== props.owner.workId) {
      if (preview) await props.api.cancel(preview.id)
      return
    }
    if (!preview) { props.settings(); return }
    confirmation.value = preview
    await nextTick()
    sendDialog.value?.showModal()
  })
}

async function cancel() {
  const preview = confirmation.value
  confirmation.value = undefined
  sendDialog.value?.close()
  if (preview) await props.api.cancel(preview.id).catch(() => undefined)
  returnFocus?.focus({ preventScroll: true })
}

async function send() {
  if (busy.value) return
  const preview = confirmation.value
  if (!preview) return
  let started = false
  await run(async () => {
    // 确认前再次完成保存；内核据刚保存的章、版本及指纹核对预览。
    await props.save()
    await props.api.start(preview.id)
    selectedBatch.value = ''
    choosingRange.value = false
    started = true
  })
  await cancel()
  await refresh()
  if (started) emit('started')
}

async function changeAutomation(enabled: boolean) {
  if (!enabled) {
    await run(async () => { await props.api.setAutomation(props.owner, null); await refresh() })
    return
  }
  const connection = data.value?.automation?.connection
  if (!connection) { props.settings(); return }
  autoConsent.value = connection
  await nextTick()
  autoDialog.value?.showModal()
}
function closeAutomation() { autoDialog.value?.close(); autoConsent.value = undefined }
async function authorizeAutomation() {
  const consent = autoConsent.value
  if (!consent) return
  await run(async () => {
    await props.api.setAutomation(props.owner, consent)
    closeAutomation()
    await refresh()
  })
}
async function retryAutomatic(chapterId: string) {
  await run(async () => {
    await props.save()
    await props.api.retryAutomation(props.owner, chapterId)
    await refresh()
  })
}

function pickRange() {
  choosingRange.value = !choosingRange.value
  if (!choosingRange.value) return
  first.value = props.owner.chapterId
  last.value = first.value
  emit('expand')
}

async function pause() {
  await run(async () => {
    await props.api.pause({ ...props.owner, queueId: queue.value!.id })
    await refresh()
  })
}

function review(result: KnowledgeBatch, item: KnowledgeCandidate, index: number) {
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  void run(async () => {
    const owner = props.owner
    const revision = await props.save()
    const ref = { ...owner, revision, batchId: result.id, candidateIndex: index }
    const choices = await props.api.review(ref)
    if (!props.active || owner.chapterId !== props.owner.chapterId) return
    const saved = staged.value.find((item) => item.batchId === ref.batchId && item.candidateIndex === index)
    kind.value = saved?.kind ?? item.kind
    text.value = saved?.text ?? item.text
    alias.value = saved?.alias ?? item.alias ?? ''
    target.value = saved?.targetId ?? ''
    factField.value = saved?.fact?.field ?? (item.kind === 'itemState' ? 'holder' : item.kind === 'relationship' || item.kind === 'question' ? item.kind : 'age')
    factSubject.value = saved?.fact?.subjectId ?? ''
    factRelated.value = saved?.fact?.relatedId ?? ''
    factValue.value = saved?.fact ? String(saved.fact.value ?? '') : item.kind === 'question' ? item.text : ''
    relationType.value = saved?.fact?.relationType ?? ''
    effectiveChapter.value = saved?.fact?.effectiveChapterId ?? owner.chapterId
    linkedCandidate.value = saved?.eventIndex
    position.value = saved ? choices.positions.findIndex(({ start, end }) => start === saved.start && end === saved.end)
      : choices.positions.length === 1 ? 0 : -1
    detail.value = { ref, item, review: choices }
    emit('expand')
    await nextTick()
    if (root.value) root.value.scrollTop = 0
    detailHeading.value?.focus({ preventScroll: true })
  })
}

function back() {
  if (busy.value) return true
  if (confirmation.value) { void cancel(); return true }
  if (autoConsent.value) { closeAutomation(); return true }
  if (!detail.value) return false
  detail.value = undefined
  error.value = ''
  void nextTick(() => returnFocus?.isConnected ? returnFocus.focus({ preventScroll: true }) : focus())
  return true
}

function accepted(selected: NonNullable<typeof detail.value>, at: KnowledgeReview['positions'][number]): KnowledgeAcceptance {
  const decision: KnowledgeAcceptance = { ...selected.ref, action: 'accept', kind: kind.value, text: targetName.value ?? text.value.trim(),
    targetId: target.value || undefined, alias: kind.value === 'person' ? alias.value.trim() || undefined : undefined,
    start: at.start, end: at.end }
  if (isFactCandidate(kind.value)) {
    const value = String(factValue.value).trim()
    decision.fact = readContinuityDraft({
      id: crypto.randomUUID(), field: factField.value, subjectId: factSubject.value || null,
      relatedId: factField.value === 'relationship' ? factRelated.value : null,
      relationType: factField.value === 'relationship' ? relationType.value.trim() : null,
      value: value ? isNumeric.value ? Number(value) : value : null, revealChapterId: selected.ref.chapterId,
      effectiveChapterId: effectiveChapter.value, order: at.start * 100 + selected.ref.candidateIndex, eventId: null,
    })
    const label = ({ ...personFields, ...itemFields, relationship: '关系', question: '未决问题' })[factField.value]
    const shown = isPersonValue.value ? factPeople.value.find(({ id }) => id === value)?.name : value.replace(/\s+/gu, ' ')
    const explicit = factField.value === 'holder' ? '无持有人' : factField.value === 'owner' ? '无所有者'
      : factField.value === 'relationship' ? '已终止' : '未知'
    decision.text = Array.from(label + ' · ' + (shown || explicit)).slice(0, 80).join('')
    decision.eventIndex = linkedCandidate.value
  }
  return decision
}
function removeStaged(batchId: string, index: number) {
  staged.value = staged.value.filter((item) => item.batchId !== batchId || item.candidateIndex !== index)
}
async function confirmGroup() {
  await run(async () => {
    const decisions = stagedForBatch.value
    if (!decisions.length) return
    if (await props.save() !== decisions[0].revision) throw new Error('正文已变化，候选已过期。')
    const result = await props.api.confirmGroup(decisions)
    emit('warning', result.warning ?? '')
    emit('change')
    for (const item of decisions) removeStaged(item.batchId, item.candidateIndex)
    await refresh()
  })
}
async function decide(action: 'accept' | 'ignore' | 'stage') {
  const selected = detail.value
  if (!selected) return
  let decided = false
  await run(async () => {
    const revision = await props.save()
    if (revision !== selected.ref.revision) throw new Error('正文已变化，候选已过期。')
    const at = selected.review.positions[position.value]
    if (action !== 'ignore' && (!at || !canAccept.value)) return
    if (action === 'stage') {
      const decision = accepted(selected, at!)
      removeStaged(selected.ref.batchId, selected.ref.candidateIndex)
      staged.value = [...staged.value, decision]
      decided = true
      return
    }
    const result = await props.api.decide(action === 'ignore' ? { ...selected.ref, action } : accepted(selected, at!))
    removeStaged(selected.ref.batchId, selected.ref.candidateIndex)
    emit('warning', result.warning ?? '')
    if (result.disposition === 'accepted') emit('change')
    decided = true
  })
  if (decided) { back(); await refresh() }
}

function openQuote() {
  const selected = detail.value
  const at = selected?.review.positions[position.value]
  if (!selected || !at) return
  const { chapterId, revision, batchId } = selected.ref
  void run(async () => props.jump?.({ id: batchId, chapterId, chapterTitle: props.title, quote: selected.item.quote,
    before: at.before, after: at.after, location: { chapterId, revision, start: at.start, end: at.end } }))
}

watch([() => props.active, () => props.owner.workId, () => props.owner.chapterId, () => props.owner.generation, () => props.onlyBatch], () => {
  void cancel()
  closeAutomation()
  detail.value = data.value = undefined
  staged.value = []
  selectedBatch.value = ''
  choosingRange.value = false
  error.value = ''
  void refresh()
}, { immediate: true })
watch(() => props.revision, () => void refresh())
onBeforeUnmount(() => {
  clearTimeout(timer)
  refreshId++
  void cancel()
})
defineExpose({ back, focus, canLeave: () => !busy.value })
</script>

<template>
  <section ref="root" class="knowledge-panel" :class="{ 'mobile-character': mobile }" aria-label="章节知识">
    <template v-if="detail">
      <div class="knowledge-actions">
        <button type="button" :disabled="busy" @click="back">返回章节知识</button>
      </div>
      <h3 ref="detailHeading" tabindex="-1">核对{{ knowledgeKinds[detail.item.kind] }}候选</h3>
      <p class="knowledge-meta">{{ title }} · 保存版本 {{ detail.ref.revision }}</p>
      <blockquote>{{ detail.item.quote }}</blockquote>
      <fieldset class="knowledge-positions">
        <legend>{{ detail.review.positions.length > 1 ? '原句有多处相同文字，请选择出处' : '逐字出处' }}</legend>
        <label v-for="(at, index) in detail.review.positions" :key="at.start">
          <input v-model="position" type="radio" name="knowledge-position" :value="index" :disabled="busy">
          <AnalysisPositionExcerpt :position="at" :ordinal="index + 1" :quote="detail.item.quote" />
        </label>
      </fieldset>
      <button v-if="jump" type="button" :disabled="busy || position < 0" @click="openQuote">打开所选原句</button>
      <label v-if="detail.item.kind === 'summary'" class="knowledge-field">确认的章节摘要
        <textarea v-model="text" maxlength="4000" rows="4" :disabled="busy" />
      </label>
      <template v-else-if="isPlotCandidate(detail.item.kind)">
        <label v-if="kind === 'clue'" class="knowledge-field">伏笔归属
          <select v-model="target" :disabled="busy">
            <option value="">登记新伏笔</option>
            <option v-for="clue in detail.review.clues" :key="clue.id" :value="clue.id">{{ clue.title }}</option>
          </select>
        </label>
        <label v-if="!target" class="knowledge-field">{{ knowledgeKinds[kind] }}名称
          <input v-model="text" maxlength="160" :disabled="busy">
        </label>
      </template>
      <template v-else-if="isFactCandidate(detail.item.kind)">
        <p class="knowledge-meta">模型建议 · {{ detail.item.text }}</p>
        <label v-if="kind === 'personState' || kind === 'itemState'" class="knowledge-field">状态维度
          <select v-model="factField" :disabled="busy" @change="factValue = ''">
            <option v-for="(label, key) in factOptions" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>
        <label v-if="factField !== 'question'" class="knowledge-field">确认主体
          <select v-model="factSubject" :disabled="busy"><option value="">请选择条目</option>
            <option v-for="item in factSubjects" :key="item.id" :value="item.id">{{ item.name }} · {{ item.id.slice(0, 8) }}</option>
          </select>
        </label>
        <template v-if="factField === 'relationship'">
          <label class="knowledge-field">关系指向 <select v-model="factRelated" :disabled="busy"><option value="">请选择人物</option>
            <option v-for="item in factPeople.filter(({ id }) => id !== factSubject)" :key="item.id" :value="item.id">
              {{ item.name }} · {{ item.id.slice(0, 8) }}</option>
          </select></label>
          <label class="knowledge-field">关系类型 <input v-model="relationType" maxlength="160" :disabled="busy"></label>
        </template>
        <label class="knowledge-field">确认值
          <select v-if="isPersonValue" v-model="factValue" :disabled="busy">
            <option value="">{{ factField === 'holder' ? '无持有人' : '无所有者' }}</option>
            <option v-for="person in factPeople" :key="person.id" :value="person.id">{{ person.name }} · {{ person.id.slice(0, 8) }}</option>
          </select>
          <input v-else-if="isNumeric" v-model="factValue" type="number" :min="factField === 'consumption' ? 1 : 0" :disabled="busy">
          <textarea v-else v-model="factValue" maxlength="8000" :disabled="busy" :placeholder="factField === 'relationship' ? '留空表示终止' : ''" />
        </label>
        <label class="knowledge-field">生效章 <select v-model="effectiveChapter" :disabled="busy">
          <option v-for="chapter in data?.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.volume }} ／ {{ chapter.title }}</option>
        </select></label>
        <label v-if="relatedEvents.length" class="knowledge-field">关联本批事件
          <select v-model="linkedCandidate" :disabled="busy"><option :value="undefined">不关联</option>
            <option v-for="event in relatedEvents" :key="event.index" :value="event.index">{{ event.text }}</option>
          </select>
        </label>
      </template>
      <template v-else>
        <label class="knowledge-field">条目类别
          <select v-model="kind" :disabled="busy" @change="target = ''; alias = kind === 'person' ? detail.item.alias ?? '' : ''">
            <option v-for="value in ['person', 'place', 'item'] as const" :key="value" :value="value">{{ knowledgeKinds[value] }}</option>
          </select>
        </label>
        <label class="knowledge-field">归属条目
          <select v-model="target" :disabled="busy">
            <option value="">创建新条目</option>
            <option v-for="record in targets" :key="record.id" :value="record.id">
              {{ record.name }}{{ record.aliases.length ? ' ／ ' + record.aliases.join('、') : '' }} · {{ record.id }}
            </option>
          </select>
        </label>
        <p v-if="targetRecord" class="knowledge-meta">
          {{ ('notes' in targetRecord ? targetRecord.notes : targetRecord.description) || '条目 ID' }} · {{ targetRecord.id }}
        </p>
        <label v-else class="knowledge-field">新条目名称 <input v-model="text" maxlength="160" :disabled="busy"></label>
        <label v-if="kind === 'person'" class="knowledge-field">采纳的人物别名（可留空）
          <input v-model="alias" maxlength="160" :disabled="busy">
        </label>
      </template>
      <div class="knowledge-actions">
        <button type="button" class="knowledge-primary" :disabled="busy || !canAccept" @click="decide('accept')">确认{{ kind === 'summary' || isPlotCandidate(kind) || isFactCandidate(kind) ? knowledgeKinds[kind] : '条目' }}</button>
        <button type="button" :disabled="busy || !canAccept" @click="decide('stage')">加入本组待确认</button>
        <button type="button" :disabled="busy" @click="decide('ignore')">忽略候选</button>
      </div>
    </template>

    <template v-else>
      <h3>{{ title }}</h3>
      <div v-if="!onlyBatch" class="knowledge-actions">
        <button ref="main" type="button" class="knowledge-primary" :disabled="busy || data?.running ||
          (queue?.status === 'paused' && queue.chapters.some(({ id }) => id === owner.chapterId))" @click="plan('single')">
          {{ batch?.status === 'failed' || batch?.status === 'interrupted' ? '重试本章知识分析' : '分析本章知识' }}
        </button>
        <button type="button" :disabled="busy || data?.running || queue?.status === 'paused'" :aria-expanded="choosingRange" @click="pickRange">按章分批</button>
      </div>
      <div v-if="!onlyBatch && data?.automation" class="knowledge-section">
        <h4>完章自动分析</h4>
        <p>{{ data.automation.enabled ? '此作品已开启' : '此作品已关闭' }}</p>
        <button v-if="data.automation.enabled || data.automation.pending.length" type="button" :disabled="busy"
          @click="changeAutomation(false)">{{ data.automation.enabled ? '关闭完章自动分析' : '清除完章待处理任务' }}</button>
        <button v-if="!data.automation.enabled" type="button" :disabled="busy" @click="changeAutomation(true)">开启完章自动分析</button>
        <ul v-if="data.automation.pending.length" aria-label="完章分析待处理">
          <li v-for="chapter in data.automation.pending" :key="chapter.id">
            {{ chapter.title }} · 保存版本 {{ chapter.revision }}
            <button type="button" :disabled="busy || data.running || !data.automation.enabled" @click="retryAutomatic(chapter.id)">重试待处理分析</button>
          </li>
        </ul>
      </div>
      <div v-if="choosingRange" class="knowledge-section">
        <label v-for="edge in ['first', 'last'] as const" :key="edge" class="knowledge-field">{{ edge === 'first' ? '起始章' : '结束章' }}
          <select :value="edge === 'first' ? first : last" :disabled="busy"
            @change="edge === 'first' ? first = ($event.target as HTMLSelectElement).value : last = ($event.target as HTMLSelectElement).value">
            <option v-for="chapter in data?.chapters" :key="chapter.id" :value="chapter.id" :disabled="!chapter.eligible">
              {{ chapter.volume }} ／ {{ chapter.title }}{{ chapter.eligible ? '' : '（无可用正文）' }}
            </option>
          </select>
        </label>
        <p class="knowledge-meta">所选范围 {{ rangeCount }} 章 · 每批最多 50 章</p>
        <button type="button" :disabled="busy || !rangeCount || rangeCount > 50" @click="plan('range')">核对批次发送范围</button>
      </div>
      <div v-if="!onlyBatch && queue" class="knowledge-section">
        <h4>分批进度</h4>
        <p role="status">{{ queue.status === 'running' ? '分析中' : queue.status === 'paused' ? '待继续' : '已完成' }} ·
          {{ done }} / {{ queue.chapters.length }} 章已处理</p>
        <p v-if="queue.message" class="knowledge-meta">{{ queue.message }}</p>
        <details>
          <summary>章节范围和进度</summary>
          <ol><li v-for="chapter in queue.chapters" :key="chapter.id">{{ chapter.title }} · {{ chapter.done ? '已处理' : '未完成' }}</li></ol>
        </details>
        <button v-if="queue.status === 'running'" type="button" :disabled="busy" @click="pause">在章间暂停</button>
        <button v-if="queue.status === 'paused'" type="button" :disabled="busy || data?.running" @click="plan('resume')">核对余下章节并继续</button>
      </div>
      <div v-if="!onlyBatch && data?.summaries.length" class="knowledge-section">
        <h4>已确认摘要</h4>
        <article v-for="summary in data.summaries" :key="summary.id">
          <p class="knowledge-text">{{ summary.text }}</p>
          <blockquote>{{ summary.quote }}</blockquote>
          <p v-if="!summary.location" class="knowledge-meta">{{ summary.stale ? '原稿已变更 · ' : '' }}出处待定位</p>
          <button v-else type="button" :disabled="busy" @click="run(async () => jump?.(summary))">打开摘要原句</button>
        </article>
      </div>
      <div v-if="batch" class="knowledge-section">
        <h4>本机候选</h4>
        <label v-if="!onlyBatch && data!.batches.length > 1" class="knowledge-field">分析记录
          <select :value="batch.id" @change="selectedBatch = ($event.target as HTMLSelectElement).value">
            <option v-for="result in data!.batches" :key="result.id" :value="result.id">
              版本 {{ result.revision }} · {{ labels[result.status] }}{{ result.stale ? ' · 已过期' : '' }}
            </option>
          </select>
        </label>
        <p role="status" class="knowledge-meta">保存版本 {{ batch.revision }} · {{ batch.model }} · {{ labels[batch.status] }}
          <strong v-if="batch.stale || dirty" class="knowledge-expired"> · {{ batch.stale ? '已过期' : '正文待保存' }}</strong>
        </p>
        <p v-if="batch.rejected" class="knowledge-meta">已滤除 {{ batch.rejected }} 条无效或重复建议</p>
        <p v-if="batch.status === 'complete' && !batch.candidates?.length" class="knowledge-meta">这次分析没有可核对的候选。</p>
        <div v-if="stagedForBatch.length" class="knowledge-actions">
          <button type="button" class="knowledge-primary" :disabled="busy || batch.stale || dirty" @click="confirmGroup">
            确认所选 {{ stagedForBatch.length }} 项
          </button>
        </div>
        <article v-for="(item, index) in batch.candidates" :key="index">
          <p class="knowledge-meta">{{ knowledgeKinds[item.kind] }}<template v-if="item.alias"> · 建议别名 {{ item.alias }}</template></p>
          <p class="knowledge-text">{{ item.text }}</p>
          <blockquote>{{ item.quote }}</blockquote>
          <p v-if="item.disposition" class="knowledge-meta">{{ item.disposition === 'accepted' ? '已确认' : '已忽略' }}</p>
          <button v-else-if="!batch.stale && !dirty" type="button" :disabled="busy" @click="review(batch, item, index)">核对{{ knowledgeKinds[item.kind] }}</button>
          <button v-if="stagedForBatch.some((decision) => decision.candidateIndex === index)" type="button" :disabled="busy"
            @click="removeStaged(batch.id, index)">移出本组</button>
          <template v-if="item.resolution && item.resolution.kind !== 'summary'">
            <p>{{ knowledgeKinds[item.resolution.kind] }} · {{ item.resolution.text }}<template v-if="item.resolution.alias"> ／ {{ item.resolution.alias }}</template></p>
            <p class="knowledge-meta">{{ item.resolution.targetId }}</p>
          </template>
        </article>
      </div>
    </template>
    <p v-if="error" class="knowledge-expired" role="alert">{{ error }}</p>
    <dialog ref="autoDialog" class="knowledge-send" aria-label="确认完章自动分析" @cancel.prevent="!busy && closeAutomation()">
      <template v-if="autoConsent">
        <h3>确认开启本作品的完章自动分析</h3>
        <dl><dt>服务地址</dt><dd>{{ autoConsent.endpoint }}</dd><dt>模型</dt><dd>{{ autoConsent.model }}</dd></dl>
        <p>今后标记章节为已完成时，将发送该章已保存的正文全文。分析结果留在本机等待确认，连接失败时可从此处重试。</p>
        <div class="knowledge-actions">
          <button type="button" autofocus :disabled="busy" @click="closeAutomation">取消</button>
          <button type="button" class="knowledge-primary" :disabled="busy" @click="authorizeAutomation">同意并开启</button>
        </div>
      </template>
    </dialog>
    <dialog ref="sendDialog" class="knowledge-send" aria-label="确认章节知识发送范围" @cancel.prevent="!busy && cancel()">
      <template v-if="confirmation">
        <h3>确认章节知识发送范围</h3>
        <p>《{{ confirmation.bookTitle }}》 · {{ confirmation.chapters.length }} 章</p>
        <dl><dt>服务地址</dt><dd>{{ confirmation.endpoint }}</dd><dt>模型</dt><dd>{{ confirmation.model }}</dd></dl>
        <p>逐章发送以下已保存版本的正文全文。候选保存在本机。</p>
        <ol><li v-for="chapter in confirmation.chapters" :key="chapter.id">{{ chapter.title }} · 保存版本 {{ chapter.revision }}</li></ol>
        <div class="knowledge-actions">
          <button type="button" autofocus :disabled="busy" @click="cancel">取消</button>
          <button type="button" class="knowledge-primary" :disabled="busy" @click="send">确认发送</button>
        </div>
      </template>
    </dialog>
  </section>
</template>

<style src="./knowledge.css"></style>
