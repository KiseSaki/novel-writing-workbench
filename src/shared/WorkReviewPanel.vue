<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { inspectEditorial, inspectWork, ReviewManuscript } from './review-rules'
import { editorialLabels, reviewActions, reviewDecisionVersion, reviewDimensions, reviewInput, reviewPresentation, reviewTones, ruleLabels } from './work-review'
import type { ReviewDecision, ReviewFinding, ReviewFocus, ReviewPreview, ReviewScope, ReviewSource, WorkReviewApi } from './work-review'
import { reviewChangeLabels } from './auto-review'
import type { LocalReviewStatus } from './auto-review'
import type { SavedSearchChapter } from './book-search'
import type { WorkSnapshot } from './webdav'
import { materialFields } from './ai-workflows'
import type { WorkflowAudit } from './ai-workflows'

const props = defineProps<{
  workId: string; chapterId: string; volumeId: string; mobile?: boolean; api: WorkReviewApi
  chapter: (id: string) => Promise<SavedSearchChapter | null>
  workflow?: WorkflowAudit
  workflowModel?: { endpoint: string; model: string }
}>()
const emit = defineEmits<{ close: []; settings: []; unblock: []; completed: []; warning: [value: string] }>()
const dialog = ref<HTMLDialogElement>()
const mark = ref<HTMLElement>()
const work = shallowRef<WorkSnapshot>()
const manuscript = shallowRef<ReviewManuscript>()
const selection = ref('chapter')
const targeted = ref(false)
const rangeFrom = ref('')
const rangeTo = ref('')
const tone = ref<ReviewFocus['tone']>('neutral')
const dimension = ref<ReviewFocus['dimension']>('dialogue')
const instruction = ref('')
const selectedId = ref('')
const findings = shallowRef<ReviewFinding[]>([])
const suggestions = shallowRef<ReviewFinding[]>([])
const resolved = shallowRef<ReviewSource[]>([])
const preview = shallowRef<Extract<ReviewPreview, { status: 'ready' }>>()
const reader = shallowRef<{ label: string; before: string; quote: string; after: string }>()
const busy = ref(false)
const message = ref('')
const problem = ref('')
const checked = ref(false)
const workflowComplete = ref(false)
const sourceIndex = ref(0)
const settingsAfterClose = ref(false)
let unblockAfterClose = false
const modelMissing = ref(false)
const action = ref<ReviewDecision['action']>('explanation')
const note = ref('')
let run = 0
let evidenceRun = 0
let token: string | undefined
let returnFocus: HTMLElement | undefined
let progressTimer: ReturnType<typeof setTimeout>
let progressEpoch = 0
const automatic = shallowRef<LocalReviewStatus | null>(null)
const useAutomatic = ref(true)
const automaticProblem = ref('')
const published = computed(() => work.value?.autoReview ?? [])
const official = computed(() => !props.workflow && useAutomatic.value ?
  published.value.flatMap(({ targets }) => targets.flatMap(({ findings }) => findings)) : [])
const running = computed(() => automatic.value?.checkpoint)
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

const labels = { ...ruleLabels, ...editorialLabels }
const scope = computed<ReviewScope>(() => targeted.value ? { kind: 'range', from: rangeFrom.value, to: rangeTo.value } :
  selection.value === 'work' ? { kind: 'work' } :
  selection.value === 'chapter' ? { kind: 'chapter', id: props.chapterId } : { kind: 'volume', id: selection.value })
const chapters = computed(() => [...(manuscript.value?.chapters.values() ?? [])])
const targetIds = computed(() => new Set(work.value ? reviewInput(work.value, scope.value).chapters.map(({ id }) => id) : []))
const officialIds = computed(() => new Set(official.value.map(({ id }) => id)))
const decisions = computed(() => new Map((work.value?.reviews ?? []).filter((decision) => targeted.value ?
  targetIds.value.has(decision.targetId) && !!reviewPresentation(decision).heading :
  targetIds.value.has(decision.targetId) || officialIds.value.has(decision.id))
  .map((decision) => [decision.id, decision])))
const displayed = computed(() => [...new Map([...(useAutomatic.value ? official.value : findings.value), ...suggestions.value].map((row) => [row.id, row])).values()])
const currentIds = computed(() => new Set(displayed.value.map(({ id }) => id)))
const rows = computed(() => [...displayed.value,
  ...[...decisions.value.values()].filter(({ id }) => !currentIds.value.has(id))])
const active = computed(() => rows.value.find(({ id }) => id === selectedId.value))
const saved = computed(() => decisions.value.get(selectedId.value))
const visibleSources = computed(() => props.mobile ? resolved.value.slice(sourceIndex.value, sourceIndex.value + 1) : resolved.value)
const chapterLabel = (id: string) => {
  const chapter = manuscript.value?.chapters.get(id)
  return chapter ? `第 ${chapter.number} 章 · ${chapter.title}` : '原章节不可用'
}
const isEditorial = (finding: ReviewFinding) => Object.hasOwn(editorialLabels, finding.category)
const findingHeading = (finding: ReviewFinding) => reviewPresentation(finding).heading ??
  `${isEditorial(finding) ? 'AI 建议' : '规则疑点'} · ${labels[finding.category]}`

async function load(id: number) {
  const stored = await props.api.state(props.workId)
  if (id !== run) return
  work.value = stored
  return manuscript.value = new ReviewManuscript(stored)
}

function cancelSend() {
  if (token) void props.api.cancel(token).catch(() => {})
  token = undefined
  preview.value = undefined
}

function resetResults() {
  ++run
  cancelSend()
  selectedId.value = ''
  reader.value = undefined
  findings.value = suggestions.value = []
  message.value = problem.value = ''
  checked.value = busy.value = modelMissing.value = workflowComplete.value = false
}

watch([selection, rangeFrom, rangeTo, tone, dimension, instruction], () => {
  useAutomatic.value = false
  resetResults()
}, { flush: 'sync' })
watch(() => [props.workId, props.chapterId], () => {
  dialog.value?.close()
  resetResults()
  work.value = manuscript.value = undefined
  selection.value = 'chapter'
  automatic.value = null
})

async function operate(task: (id: number) => Promise<void>) {
  if (busy.value) return
  const id = ++run
  busy.value = true
  message.value = problem.value = ''
  try { await task(id) }
  catch (error) {
    if (id === run) problem.value = error instanceof Error ? error.message : '审查操作未完成，请重试。'
  } finally { if (id === run) busy.value = false }
}

async function refreshProgress() {
  if (props.workflow || targeted.value || !dialog.value?.open) return
  const workId = props.workId
  const epoch = ++progressEpoch
  try {
    const status = await props.api.automatic(workId)
    if (epoch !== progressEpoch || !dialog.value?.open || workId !== props.workId) return
    if (automatic.value && !status) {
      const fresh = await props.api.state(workId)
      if (epoch !== progressEpoch || !dialog.value?.open || workId !== props.workId) return
      work.value = fresh
      manuscript.value = new ReviewManuscript(fresh)
    }
    automatic.value = status
  } catch {
    if (epoch === progressEpoch && dialog.value?.open && workId === props.workId) automaticProblem.value = '暂时无法读取自动审查进度。'
  }
  if (epoch === progressEpoch && dialog.value?.open && workId === props.workId) progressTimer = setTimeout(() => void refreshProgress(), 590)
}

async function changePause(paused: boolean) {
  automaticProblem.value = ''
  try {
    await props.api.pause(props.workId, paused)
    clearTimeout(progressTimer)
    await refreshProgress()
  } catch { automaticProblem.value = '暂时无法更改自动审查进度，请重试。' }
}

function startTargeted() {
  ++progressEpoch
  clearTimeout(progressTimer)
  targeted.value = true
  rangeFrom.value = rangeTo.value = props.chapterId
  tone.value = 'neutral'
  dimension.value = 'dialogue'
  instruction.value = ''
  useAutomatic.value = false
  resetResults()
  void nextTick(() => dialog.value?.querySelector<HTMLSelectElement>('.review-focus select')?.focus())
}

function show(mode: 'standard' | 'targeted' = 'standard') {
  if (!dialog.value || dialog.value.open) return false
  settingsAfterClose.value = false
  unblockAfterClose = false
  const nextTargeted = mode === 'targeted'
  if (nextTargeted) startTargeted()
  else {
    if (props.workflow || targeted.value) resetResults()
    targeted.value = false
  }
  dialog.value.showModal()
  useAutomatic.value = !nextTargeted
  automaticProblem.value = ''
  void refreshProgress()
  void operate(async (id) => { await load(id) })
  return true
}

function close() {
  ++progressEpoch
  clearTimeout(progressTimer)
  ++run
  cancelSend()
  busy.value = false
  reader.value = undefined
  emit('close')
  if (settingsAfterClose.value) emit('settings')
  if (unblockAfterClose) emit('unblock')
}

function openUnblock() {
  unblockAfterClose = true
  dialog.value?.close()
}

onBeforeUnmount(() => {
  ++progressEpoch
  clearTimeout(progressTimer)
  ++run
  ++evidenceRun
  cancelSend()
})

function backToEvidence() {
  reader.value = undefined
  void nextTick(() => {
    dialog.value?.querySelectorAll<HTMLElement>('.review-evidence article')[props.mobile ? 0 : sourceIndex.value]
      ?.querySelector<HTMLElement>('button')?.focus()
  })
}

function cancelDialog(event: Event) {
  if (!reader.value) return
  event.preventDefault()
  backToEvidence()
}

function modelSettings() {
  settingsAfterClose.value = true
  dialog.value?.close()
}

function runRules() {
  void operate(async (id) => {
    modelMissing.value = false
    const selected = scope.value
    const book = await load(id)
    if (!book || !work.value) return
    const results = await inspectWork(work.value, selected, book)
    if (id !== run) return
    useAutomatic.value = false
    findings.value = results
    checked.value = true
    if (!rows.value.some(({ id: key }) => key === selectedId.value)) selectedId.value = ''
    message.value = results.length ? `发现 ${results.length} 项规则疑点。` : '本次规则审查未发现可用两处原句核对的疑点。'
  })
}

function prepare() {
  void operate(async (id) => {
    modelMissing.value = false
    const focus = targeted.value ? { tone: tone.value, dimension: dimension.value, instruction: instruction.value.trim() } : undefined
    const result = await props.api.prepare({ workId: props.workId, scope: scope.value, workflow: props.workflow, ...(focus ? { focus } : {}) })
    if (id !== run) {
      if (result.status === 'ready') void props.api.cancel(result.token).catch(() => {})
      return
    }
    if (result.status === 'ready') {
      if (props.workflowModel && (props.workflowModel.model !== result.model || props.workflowModel.endpoint !== result.endpoint)) {
        void props.api.cancel(result.token).catch(() => {})
        throw new Error('本机模型已变化。返回工作流刷新模型，再继续本步。')
      }
      preview.value = result
      token = result.token
    } else if (result.status === 'settings') {
      modelMissing.value = true
      problem.value = '请先设置模型，再预览要发送的稿件。'
    } else message.value = '所选范围没有已保存的正文。'
  })
}

function send() {
  const request = preview.value
  if (!request) return
  void operate(async (id) => {
    preview.value = undefined
    if (targeted.value) suggestions.value = []
    const result = await props.api.send(request.token)
    if (id !== run) return
    token = undefined
    if (result.status !== 'ready') {
      problem.value = result.status === 'stale' ? '选区稿件或模型设置已变化，请重新预览。' : '模型返回了无效结果。'
      return
    }
    const book = await load(id)
    const stored = work.value
    if (!book || !stored) return
    if (JSON.stringify(reviewInput(stored, scope.value, request.input.focus)) !== JSON.stringify(request.input)) {
      problem.value = '选区稿件已变化，请重新预览。'
      return
    }
    const report = await inspectEditorial(stored, result.content, request.input, book)
    if (id !== run) return
    if (report.invalid) {
      problem.value = report.rejected ? `模型返回的 ${report.rejected} 项建议均无法核对。` : '模型返回了无效结果。'
      return
    }
    suggestions.value = report.findings
    workflowComplete.value = !!props.workflow
    emit('completed')
    message.value = `收到 ${report.findings.length} 项${targeted.value ? '定向点评' : ' AI 建议'}。${report.rejected ? `已过滤 ${report.rejected} 项越范围或无法核对的建议。` : ''}`
  })
}

function openFinding(finding: ReviewFinding, event: MouseEvent) {
  returnFocus = event.currentTarget as HTMLElement
  selectedId.value = finding.id
  sourceIndex.value = 0
  action.value = saved.value?.action ?? 'explanation'
  note.value = saved.value?.note ?? ''
}

function backToList() {
  selectedId.value = ''
  void nextTick(() => returnFocus?.focus())
}

watch([active, manuscript], async ([finding, book]) => {
  const id = ++evidenceRun
  resolved.value = []
  if (!finding || !book) return
  const sources = await Promise.all(finding.sources.map((source) => book.resolve(source)))
  if (id === evidenceRun) resolved.value = sources
})

async function jump(source: ReviewSource, index: number) {
  if (!props.mobile) sourceIndex.value = index
  const id = ++evidenceRun
  problem.value = ''
  try {
    const [current, fresh] = await Promise.all([props.chapter(source.chapterId), props.api.state(props.workId)])
    if (id !== evidenceRun || !dialog.value?.open) return
    const book = new ReviewManuscript(fresh)
    const checked = await book.resolve(source)
    if (id !== evidenceRun || !dialog.value?.open) return
    const start = checked.position
    if (!current || current.workId !== props.workId || current.body !== book.chapters.get(source.chapterId)?.body ||
      start === null || current.body.slice(start, start + source.quote.length) !== source.quote) {
      manuscript.value = book
      problem.value = '原句已失位。仍可对照保留的摘录。'
      return
    }
    reader.value = { label: checked.chapter, before: current.body.slice(0, start),
      quote: source.quote, after: current.body.slice(start + source.quote.length) }
    await nextTick()
    mark.value?.focus({ preventScroll: true })
    mark.value?.scrollIntoView({ block: 'center' })
  } catch {
    if (id === evidenceRun) problem.value = '暂时无法定位原句。请从这条发现重新打开。'
  }
}

function save() {
  const finding = active.value
  const annotation = note.value.trim() || (targeted.value ? '保留这条点评。' : '')
  if (!finding || !annotation) return
  const decision = { ...finding, action: action.value, note: annotation }
  const expected = reviewDecisionVersion(saved.value)
  void operate(async (id) => {
    const result = await props.api.save(props.workId, { decision, expected })
    if (id !== run) return
    await load(id)
    if (id !== run) return
    if (result.warning) emit('warning', result.warning)
    message.value = targeted.value ? '点评已保存，可随作品同步。' : '作者处置已保存，可随作品同步。'
  })
}

function discardFinding() {
  suggestions.value = suggestions.value.filter(({ id }) => id !== selectedId.value)
  selectedId.value = ''
  message.value = '已放弃这条点评。'
}

defineExpose({ show })
</script>

<template>
  <dialog ref="dialog" class="work-review" :class="{ mobile }" :aria-label="targeted ? '定向点评' : '作品审查'"
    @close="close" @cancel="cancelDialog">
    <header class="review-heading">
      <h2>{{ reader ? reader.label : targeted ? '定向点评' : '作品审查' }}</h2>
      <button v-if="reader" type="button" @click="backToEvidence">返回证据</button>
      <form v-else method="dialog"><button type="submit">关闭</button></form>
    </header>
    <div v-if="reader" class="review-reader"><span>{{ reader.before }}</span><mark ref="mark" tabindex="-1">{{ reader.quote }}</mark><span>{{ reader.after }}</span></div>
    <template v-else>
      <section v-if="!workflow && !targeted && !preview && !active && (automatic || published.length)" class="review-automatic" aria-label="自动规则审查">
        <h3>自动规则审查</h3>
        <p v-if="automatic" role="status">
          {{ automatic.paused ? '已暂停' : '本机检查中' }} ·
          {{ running ? `已检查 ${running.done.length} / ${running.impacts.length} 章` : '正在确定受影响章节' }}
        </p>
        <button v-if="automatic" type="button" @click="changePause(!automatic.paused)">
          {{ automatic.paused ? '继续自动审查' : '暂停自动审查' }}
        </button>
        <details v-if="running">
          <summary>本机批次影响章（{{ running.impacts.length }}）</summary>
          <ul><li v-for="target in running.impacts" :key="target.chapterId">
            {{ chapterLabel(target.chapterId) }} · {{ target.reasons.join('；') }}
          </li></ul>
        </details>
        <details v-for="report in published" :key="report.id" class="review-completed">
          <summary>已完成 {{ report.targets.length }} 章 · {{ dateTime.format(report.at) }}</summary>
          <ul><li v-for="target in report.targets" :key="target.chapterId">
            第 {{ target.number }} 章 · {{ manuscript?.chapters.get(target.chapterId)?.title }} · {{ target.reasons.join('；') }}
          </li></ul>
          <details>
            <summary>保存变更与版本</summary>
            <ul><li v-for="change in report.changes" :key="change.kind + change.id">
              {{ reviewChangeLabels[change.kind] }}{{ change.chapterId ? ' · ' + chapterLabel(change.chapterId) : '' }}
              <div class="review-version">{{ change.before ?? '新增' }} → {{ change.after ?? '移除' }}</div>
              <div v-if="change.removed?.length">保存前线索 · {{ change.removed.join(' ') }}</div>
              <div v-if="change.added?.length">保存后线索 · {{ change.added.join(' ') }}</div>
            </li></ul>
          </details>
        </details>
        <button v-if="published.length && !useAutomatic" type="button" @click="findings = []; checked = false; useAutomatic = true">查看自动发现</button>
        <p v-if="automaticProblem" role="alert">{{ automaticProblem }}</p>
      </section>
      <form v-if="targeted && !preview && !active" class="review-focus" @submit.prevent="prepare">
        <fieldset :disabled="!work || busy">
          <legend>点评范围与要求</legend>
          <label>起始章 <select v-model="rangeFrom"><option v-for="chapter in chapters" :key="chapter.id" :value="chapter.id">{{ chapterLabel(chapter.id) }}</option></select></label>
          <label>结束章 <select v-model="rangeTo"><option v-for="chapter in chapters" :key="chapter.id" :value="chapter.id">{{ chapterLabel(chapter.id) }}</option></select></label>
          <label>点评口吻 <select v-model="tone"><option v-for="(label, key) in reviewTones" :key="key" :value="key">{{ label }}</option></select></label>
          <label>点评维度 <select v-model="dimension"><option v-for="(label, key) in reviewDimensions" :key="key" :value="key">{{ label }}</option></select></label>
          <label class="review-focus-instruction">点评要求（可选） <textarea v-model="instruction" rows="2" maxlength="1000"></textarea></label>
        </fieldset>
        <p v-if="work && !targetIds.size">结束章需与起始章相同或排在其后。</p>
        <button type="submit" :disabled="busy || !targetIds.size">预览定向点评</button>
      </form>
      <div v-else-if="!targeted && (!mobile || !active)" class="review-toolbar">
        <label v-if="!workflow">审查范围
          <select v-model="selection" :disabled="!work || busy">
            <option value="chapter">当前章</option>
            <option v-for="volume in work?.volumes" :key="volume.id" :value="volume.id">
              {{ volume.id === volumeId ? '本卷' : '指定卷' }} · {{ volume.title }}
            </option>
            <option value="work">全书</option>
          </select>
        </label>
        <button v-if="!workflow" type="button" :disabled="!work || busy || !!preview" @click="runRules">运行规则审查</button>
        <button v-if="!workflowComplete" type="button" :disabled="!work || busy || !!preview" @click="prepare">预览 AI 审稿</button>
        <button v-if="!workflow && !mobile" type="button" :disabled="!work || busy || !!preview" @click="startTargeted">定向点评</button>
        <button v-if="!workflow && !mobile" type="button" :disabled="!work || busy || !!preview" @click="openUnblock">带条件解卡</button>
      </div>
      <p v-if="busy" role="status">正在处理审查…</p>
      <p v-else-if="message" role="status">{{ message }}</p>
      <p v-if="problem" role="alert">{{ problem }}</p>
      <button v-if="modelMissing" type="button" @click="modelSettings">模型设置</button>
      <section v-if="preview" class="review-preview" aria-label="AI 审稿发送预览">
        <h3>确认 AI 发送范围</h3>
        <p>{{ preview.model }} · {{ preview.endpoint }}</p>
        <template v-if="preview.input.focus">
          <p>口吻 · {{ reviewTones[preview.input.focus.tone] }}　维度 · {{ reviewDimensions[preview.input.focus.dimension] }}</p>
          <p v-if="preview.input.focus.instruction" class="review-quote">{{ preview.input.focus.instruction }}</p>
        </template>
        <p>将发送下列 {{ preview.input.chapters.length }} 章的章名、章节标识和已保存正文。</p>
        <div class="review-payload">
          <details v-for="chapter in preview.input.chapters" :key="chapter.id">
            <summary>{{ chapterLabel(chapter.id) }}（{{ chapter.body.length }} 字符）</summary>
            <p class="review-quote">{{ chapter.body || '空章' }}</p>
          </details>
        </div>
        <details v-if="workflow?.template">
          <summary>题材材料</summary>
          <p v-for="(label, field) in materialFields" :key="field"><strong>{{ label }}</strong> {{ workflow.template[field] }}</p>
        </details>
        <details v-if="workflow?.accepted.length">
          <summary>已确认的提取候选（{{ workflow.accepted.length }} 项）</summary>
          <ul><li v-for="(item, index) in workflow.accepted" :key="index">{{ item.text }}<blockquote>{{ item.quote }}</blockquote></li></ul>
        </details>
        <div class="review-toolbar">
          <button type="button" @click="send">确认发送</button>
          <button type="button" @click="cancelSend">取消发送</button>
        </div>
      </section>
      <div v-else class="review-layout" :class="{ 'has-detail': !!active }">
        <nav v-if="rows.length && (!mobile || !active)" aria-label="审查发现">
          <button v-for="finding in rows" :key="finding.id" type="button" class="review-result"
            :aria-pressed="finding.id === selectedId" @click="openFinding(finding, $event)">
            <strong>{{ findingHeading(finding) }}</strong>
            <span>{{ chapterLabel(finding.targetId) }}{{ decisions.has(finding.id) ? ' · 已处置' : '' }}</span>
            <span>{{ reviewPresentation(finding).reason }}</span>
          </button>
        </nav>
        <section v-if="active" class="review-detail" aria-label="发现详情">
          <button v-if="mobile || targeted" type="button" @click="backToList">返回发现列表</button>
          <h3>{{ findingHeading(active) }}</h3>
          <p>{{ reviewPresentation(active).reason }}</p>
          <p v-if="active.gap">证据缺口 · {{ active.gap }}</p>
          <p v-if="saved"><strong>{{ reviewActions[saved.action] }}</strong> · {{ saved.note }}</p>
          <p v-if="saved && checked && !isEditorial(active) && !currentIds.has(active.id)">
            {{ resolved.some(({ position }) => position === null) ? '至少一处原句已失位，无法复核原疑点。' : '本次未再发现同一疑点。' }}
          </p>
          <div v-if="mobile && resolved.length === 2" class="review-toolbar" aria-label="切换证据">
            <button v-for="(_, index) in resolved" :key="index" type="button" :aria-pressed="sourceIndex === index"
              @click="sourceIndex = index">{{ index === 0 ? '第一处证据' : '第二处证据' }}</button>
          </div>
          <div class="review-evidence" :class="{ 'two-sources': visibleSources.length === 2 }">
            <article v-for="(source, index) in visibleSources" :key="index">
              <h4>{{ source.chapter }}</h4>
              <blockquote class="review-quote">{{ source.quote }}</blockquote>
              <p v-if="source.position === null" role="status">原句已失位。摘录仍保留。</p>
              <button v-else type="button" @click="jump(source, index)">跳回原文</button>
            </article>
          </div>
          <form class="review-disposition" @submit.prevent="save">
            <label v-if="!targeted">作者处置
              <select v-model="action">
                <option v-for="(label, value) in reviewActions" :key="value" :value="value">{{ label }}</option>
              </select>
            </label>
            <label>{{ targeted ? '作者备注（可选）' : '处置说明' }} <textarea v-model="note" rows="3" maxlength="4000" :required="!targeted"></textarea></label>
            <div class="review-toolbar">
              <button type="submit" :disabled="busy || !targeted && !note.trim()">{{ targeted ? '保存点评' : '保存处置' }}</button>
              <button v-if="targeted && !saved" type="button" :disabled="busy" @click="discardFinding">放弃点评</button>
              <button v-if="workflow && isEditorial(active) && !saved" type="button" :disabled="busy" @click="suggestions = suggestions.filter(({ id }) => id !== selectedId); selectedId = ''">忽略建议</button>
              <button v-if="!isEditorial(active)" type="button" :disabled="busy" @click="runRules">复核规则疑点</button>
            </div>
          </form>
        </section>
      </div>
    </template>
  </dialog>
</template>

<style scoped>
.work-review {
  width: min(72rem, calc(100vw - 2rem)); max-width: none; max-height: calc(100dvh - 2rem);
  padding: 1rem; box-sizing: border-box; color: var(--ink, #222); background: var(--paper, #fbf8f1);
  border: 1px solid var(--line, #b9b4a8); border-radius: .5rem; overflow: auto;
}
.work-review::backdrop { background: rgb(31 29 24 / 47%); }
.work-review.mobile { width: 100%; height: 100%; max-height: 100dvh; margin: 0; border-radius: 0; }
.review-heading { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
.review-heading h2, .work-review h3, .work-review h4 { margin: .25em 0 .55em; }
.review-toolbar { display: flex; align-items: end; flex-wrap: wrap; gap: .45rem .7rem; margin: .65rem 0; }
.review-toolbar label, .review-disposition label { display: grid; gap: .25rem; }
.work-review select, .work-review button { min-height: 2.25rem; max-width: 100%; }
.work-review.mobile button, .work-review.mobile select { min-height: 44px; }
.review-focus { display: grid; gap: 8px; justify-items: start; margin-block: 8px 16px; }
.review-focus fieldset { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; min-width: 0; width: 100%; margin: 0; }
.review-focus label { display: grid; gap: 4px; min-width: 0; }
.review-focus textarea { width: 100%; min-width: 0; font: inherit; }
.review-focus-instruction { grid-column: 1 / -1; }
.review-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
.work-review:not(.mobile) .review-layout.has-detail:has(nav) { grid-template-columns: minmax(11rem, .38fr) minmax(0, 1fr); }
.review-layout nav { display: grid; align-content: start; max-height: 56dvh; overflow: auto; }
.work-review.mobile .review-layout nav { max-height: none; }
.work-review .review-result {
  text-align: start; display: grid; gap: .2rem; width: 100%; white-space: normal; padding: .55rem .65rem;
  border: none; border-bottom: 1px solid var(--line, #b9b4a8); border-radius: 0; background: transparent; overflow-wrap: anywhere;
}
.review-result[aria-pressed=true], .review-toolbar button[aria-pressed=true] {
  background: var(--accent-soft, #dce5d9);
}
.review-result span { font-size: .92em; }
.review-result span:last-child { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.review-preview, .review-detail { border-top: 1px solid var(--line, #b9b4a8); padding-top: .7rem; overflow-wrap: anywhere; }
.review-automatic { border-bottom: 1px solid var(--line, #b9b4a8); padding-bottom: .55rem; }
.review-automatic details { margin: .4rem 0; }
.review-automatic li, .review-version { overflow-wrap: anywhere; }
.review-version { font-family: monospace; font-size: .85em; }
.review-payload { max-height: 45dvh; overflow: auto; }
.review-payload summary { cursor: pointer; padding: .4rem; }
.review-evidence { display: grid; gap: .6rem; margin: .65rem 0; }
.review-evidence.two-sources { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.review-evidence article { border: 1px solid var(--line, #b9b4a8); padding: .6rem .75rem; min-width: 0; }
.review-quote, .review-reader { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.75; }
.review-evidence blockquote { margin: .45rem 0; }
.review-disposition { display: grid; gap: .65rem; }
.review-disposition textarea { width: 100%; box-sizing: border-box; font: inherit; }
.review-disposition select { justify-self: start; }
.review-reader { height: min(68dvh, 44rem); overflow: auto; padding: 1rem; max-width: 58rem; margin: auto; }
.work-review.mobile .review-reader { height: calc(100dvh - 6rem); padding: .55rem; }
.review-reader mark { background: #f2cf79; color: #2c2213; }
@media (max-width: 760px) {
  .work-review:not(.mobile) .review-layout.has-detail:has(nav) { grid-template-columns: minmax(0, 1fr); }
  .work-review:not(.mobile) .review-layout.has-detail nav { max-height: 22dvh; }
}
</style>
