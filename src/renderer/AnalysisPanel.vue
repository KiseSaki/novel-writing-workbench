<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type {
  AnalysisBatch, AnalysisCandidate, AnalysisCandidateRef, AnalysisDecision, AnalysisDisposition, AnalysisFailure, AnalysisReview,
} from '../shared/chapter-analysis'
import type { ChapterOwner, CharacterProfile, LibraryWrite, OccurrenceKind } from '../shared/library'
import AnalysisPositionExcerpt from './AnalysisPositionExcerpt.vue'

const props = defineProps<{
  owner: ChapterOwner; title: string; revision: number; dirty: boolean; active: boolean; busy: boolean
  decide: (decision: AnalysisDecision) => Promise<LibraryWrite<AnalysisDisposition>>
}>()
const emit = defineEmits<{ analyze: [] }>()
const api = window.workbench
const heading = ref<HTMLElement>()
const batches = ref<AnalysisBatch[]>([])
const selected = ref('')
const batch = computed(() => batches.value.find(({ id }) => id === selected.value))
const loading = ref(false)
const failed = ref(false)
let loadId = 0
type Acceptance = Extract<AnalysisDecision, { action: 'accept' }>
const review = shallowRef<{ ref: AnalysisCandidateRef; candidate: AnalysisCandidate; details?: AnalysisReview }>()
const reviewHeading = ref<HTMLElement>()
const reviewError = ref('')
const reviewTrigger = shallowRef<HTMLElement>()
const confirmed = shallowRef<Acceptance>()
const name = ref('')
const kind = ref<OccurrenceKind>('mention')
const targetId = ref('')
const alias = ref('')
const writeAlias = ref(false)
const start = ref<number>()
const submitting = ref(false)
const selectedPosition = computed(() => review.value?.details?.positions.find((p) => p.start === start.value))
const sourceDialog = ref<HTMLDialogElement>()
const sourceMark = ref<HTMLElement>()
const original = shallowRef<{ before: string; after: string; quote: string; line: number; column: number }>()
const readingOriginal = ref(false)
const person = computed(() => review.value?.details?.people.find(({ id }) => id === targetId.value))
const blocked = computed(() => props.dirty || batch.value?.stale || batch.value?.revision !== props.revision)
const validName = (text: string) => !!text.trim() && !/[\u0000-\u001f]/u.test(text.trim())
const canConfirm = computed(() => !!selectedPosition.value && validName(name.value) && (targetId.value === 'new' || !!person.value) &&
  (!writeAlias.value || validName(alias.value)))
const kinds = { mention: '提及', appearance: '出场' }

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
const statuses: Record<AnalysisBatch['status'], string> = {
  running: '正在分析', complete: '已完成', failed: '分析失败', interrupted: '已中断',
}
const failures: Record<AnalysisFailure, string> = {
  timeout: '模型服务响应超时。可以稍后重试。',
  service: '模型服务未接受请求。请检查模型设置或稍后重试。',
  network: '无法连接模型服务。请检查网络和 HTTPS 接口地址。',
  structure: '服务返回的格式无法读取。请检查接口和模型设置后重试。',
  local: '分析结果未能保存在本机。请检查本机存储后重试。',
}

async function load(reset = false) {
  const id = ++loadId
  if (reset) {
    batches.value = []
    selected.value = ''
  }
  if (!props.active) return
  loading.value = !selected.value
  failed.value = false
  try {
    const rows = await api.listAnalysis(props.owner)
    if (id !== loadId) return
    const latest = rows[0]?.id
    if (latest !== batches.value[0]?.id || !rows.some((row) => row.id === selected.value)) selected.value = latest ?? ''
    batches.value = rows
  } catch {
    if (id === loadId) failed.value = true
  } finally {
    if (id === loadId) loading.value = false
  }
}

watch([() => props.owner.chapterId, () => props.owner.workId, () => props.revision, () => props.active],
  ([chapterId, workId, , active], [previousChapter, previousWork]) => {
    const reset = chapterId !== previousChapter || workId !== previousWork
    if (reset || !active) clearReview()
    void load(reset)
  }, { immediate: true })
watch(selected, () => {
  if (review.value && review.value.ref.batchId !== selected.value) clearReview()
})
const stop = api.onAnalysisChanged(({ workId, chapterId }) => {
  if (workId === props.owner.workId && chapterId === props.owner.chapterId) void load()
})
onBeforeUnmount(() => { stop(); loadId++; clearReview() })

function clearReview() {
  sourceDialog.value?.close()
  original.value = undefined
  review.value = undefined
  confirmed.value = undefined
  reviewError.value = ''
}

async function showOriginal() {
  const current = review.value
  const position = selectedPosition.value
  if (!current || !position || blocked.value || props.busy || readingOriginal.value) return
  readingOriginal.value = true
  reviewError.value = ''
  try {
    const chapter = await api.readChapter(current.ref.chapterId)
    if (review.value !== current || position !== selectedPosition.value || blocked.value) return
    const { body, workId, revision } = chapter
    const { start, end, line, column } = position
    const quote = body.slice(start, end)
    if (workId !== current.ref.workId || revision !== current.ref.revision || quote !== current.candidate.quote) {
      throw new Error('当前正文已变化，请按当前版本重新分析。')
    }
    original.value = { quote, line, column, before: body.slice(0, start), after: body.slice(end) }
    await nextTick()
    if (review.value !== current || position !== selectedPosition.value || blocked.value) return
    sourceDialog.value?.showModal()
    sourceMark.value?.scrollIntoView({ block: 'center' })
  } catch (error) {
    if (review.value === current) reviewError.value = error instanceof Error ? error.message : '无法读取章内原文。'
  } finally {
    readingOriginal.value = false
  }
}

function back() {
  if (!review.value) return false
  if (submitting.value) return true
  if (confirmed.value) {
    confirmed.value = undefined
    reviewError.value = ''
    void nextTick(() => reviewHeading.value?.focus())
  } else {
    clearReview()
    void nextTick(() => {
      const trigger = reviewTrigger.value
      if (trigger?.isConnected && !blocked.value) trigger.focus()
      else heading.value?.focus()
      reviewTrigger.value = undefined
    })
  }
  return true
}

async function openReview(candidate: AnalysisCandidate, candidateIndex: number, event: MouseEvent) {
  if (!batch.value || blocked.value || props.busy) return
  const ref = { ...props.owner, batchId: batch.value.id, revision: batch.value.revision, candidateIndex }
  name.value = candidate.name
  kind.value = candidate.kind
  targetId.value = ''
  start.value = undefined
  alias.value = candidate.aliasSuggestion ?? ''
  writeAlias.value = false
  reviewTrigger.value = event.currentTarget as HTMLElement
  reviewError.value = ''
  review.value = { ref, candidate }
  await nextTick(() => reviewHeading.value?.focus())
  try {
    const details = await api.reviewAnalysis(ref)
    if (review.value?.ref !== ref) return
    review.value = { ref, candidate, details }
    if (details.positions.length === 1) start.value = details.positions[0].start
  } catch (error) {
    if (review.value?.ref === ref) reviewError.value = error instanceof Error ? error.message : '无法打开候选。'
  }
}

function personLabel(profile: CharacterProfile) {
  const names = profile.aliases.length ? ` · ${profile.aliases.join('、')}` : ''
  const duplicates = review.value?.details?.people.filter(({ name }) => name === profile.name) ?? []
  if (duplicates.length < 2) return `${profile.name}${names}`
  const note = profile.notes.trim().replace(/\s+/gu, ' ').slice(0, 24)
  const order = duplicates.findIndex(({ id }) => id === profile.id) + 1
  return `${profile.name}${names}${note ? ` · ${note}` : ''} · 同名 ${order}`
}

function enableAlias() {
  if (writeAlias.value && !alias.value && person.value && name.value.trim() !== person.value.name) alias.value = name.value.trim()
}

function confirm() {
  const position = selectedPosition.value
  if (!review.value || !position || !canConfirm.value || blocked.value || props.busy) return
  confirmed.value = { ...review.value.ref, action: 'accept', kind: kind.value, start: position.start, end: position.end,
    target: person.value ? { id: person.value.id, name: person.value.name } : { name: name.value.trim() },
    alias: writeAlias.value ? alias.value.trim() : undefined }
  reviewError.value = ''
  void nextTick(() => reviewHeading.value?.focus())
}

async function submit(action: 'accept' | 'ignore') {
  if (!review.value || blocked.value || props.busy || submitting.value) return
  const decision = action === 'accept' ? confirmed.value : { ...review.value.ref, action } as const
  if (!decision) return
  submitting.value = true
  reviewError.value = ''
  try {
    await props.decide(decision)
    clearReview()
    reviewTrigger.value = undefined
    await load()
    heading.value?.focus()
  } catch (error) {
    reviewError.value = error instanceof Error ? error.message : '候选处置未能完成。'
    await load()
  } finally {
    submitting.value = false
  }
}

defineExpose({ focus: () => heading.value?.focus({ preventScroll: true }), back })
</script>

<template>
  <section class="analysis-panel" aria-labelledby="chapter-analysis-title">
    <h3 id="chapter-analysis-title" ref="heading" tabindex="-1">本章分析</h3>
    <p class="analysis-help">{{ title }}</p>
    <p v-if="failed" role="alert">无法读取本机分析记录。<button type="button" @click="load()">重新读取</button></p>
    <p v-else-if="loading" role="status">正在读取分析记录…</p>
    <p v-else-if="!batch" class="analysis-help">本章暂无分析记录。可从正文上方开始分析。</p>
    <template v-else>
      <label v-if="batches.length > 1" class="analysis-versions">
        分析批次
        <select v-model="selected">
          <option v-for="row in batches" :key="row.id" :value="row.id">
            修订 {{ row.revision }} · {{ statuses[row.status] }} · {{ date.format(row.createdAt) }}
          </option>
        </select>
      </label>
      <div class="analysis-status" role="status">
        <strong>{{ statuses[batch.status] }}</strong>
        <span>修订 {{ batch.revision }} · {{ batch.model }}</span>
        <p v-if="batch.stale" class="analysis-expired">已过期 · 正文版本已变化，仍可回看。</p>
        <p v-else-if="dirty" class="analysis-expired">当前稿有待保存的编辑，暂停采纳。</p>
      </div>
      <p v-if="batch.status === 'running'" class="analysis-help">可以继续写作或切换章节。</p>
      <p v-if="batch.status === 'interrupted'" class="analysis-help">工作台已重新打开，可按当前已保存的正文重试。</p>
      <p v-if="batch.status === 'failed'" class="analysis-help">{{ failures[batch.failure] }}</p>
      <button v-if="batch.stale || batch.status === 'failed' || batch.status === 'interrupted'"
        class="source-link" type="button" :disabled="busy" @click="emit('analyze')">
        {{ batch.stale ? '按当前版本重新分析' : '重试分析' }}
      </button>
      <template v-if="batch.status === 'complete'">
        <p v-if="!batch.candidates.length" class="analysis-help">这次没有找到带可靠原句的候选。</p>
        <ol v-else v-show="!review" class="analysis-candidates" aria-label="人物候选">
          <li v-for="(candidate, index) in batch.candidates" :key="index">
            <blockquote>{{ candidate.quote }}</blockquote>
            <div class="analysis-person">
              <strong>{{ candidate.name }}</strong><span>建议{{ kinds[candidate.kind] }}</span>
            </div>
            <p v-if="'matches' in candidate.location" class="analysis-help">
              发送版有 {{ candidate.location.matches }} 处相同原句，位置待确认。
            </p>
            <dl v-if="candidate.aliasSuggestion || candidate.settingSuggestion">
              <dt v-if="candidate.aliasSuggestion">别名建议</dt><dd v-if="candidate.aliasSuggestion">{{ candidate.aliasSuggestion }}</dd>
              <dt v-if="candidate.settingSuggestion">设定建议</dt><dd v-if="candidate.settingSuggestion">{{ candidate.settingSuggestion }}</dd>
            </dl>
            <p v-if="candidate.disposition" class="analysis-help">{{ candidate.disposition === 'accepted' ? '已采纳入档' : '已忽略' }}</p>
            <button v-else-if="!blocked" class="source-link" type="button" :disabled="busy || submitting"
              @click="openReview(candidate, index, $event)">审阅候选</button>
          </li>
        </ol>
        <section v-if="review" class="analysis-review" aria-labelledby="analysis-review-title">
          <h4 id="analysis-review-title" ref="reviewHeading" tabindex="-1">{{ confirmed ? '确认采纳' : '审阅候选' }}</h4>
          <div class="analysis-review-evidence">
            <strong>《{{ title }}》</strong>
            <blockquote>{{ review.candidate.quote }}</blockquote>
          </div>
          <template v-if="confirmed">
            <dl class="analysis-destination">
              <dt>归属人物</dt><dd>{{ person ? personLabel(person) : confirmed.target.name }} · {{ person ? '已有档案' : '新建档案' }}</dd>
              <dt>类别</dt><dd>{{ kinds[confirmed.kind] }}</dd>
              <dt v-if="confirmed.alias">登记别名</dt><dd v-if="confirmed.alias">{{ confirmed.alias }}</dd>
            </dl>
            <div v-if="selectedPosition && review.details && review.details.positions.length > 1">
              <AnalysisPositionExcerpt :position="selectedPosition" :quote="review.candidate.quote"
                :ordinal="review.details.positions.indexOf(selectedPosition) + 1" />
              <button type="button" class="source-link" :disabled="blocked || busy || readingOriginal" @click="showOriginal">核对章内原文</button>
            </div>
            <div class="analysis-review-actions">
              <button type="button" :disabled="submitting" @click="back">取消</button>
              <button class="primary" type="button" :disabled="blocked || busy || submitting" @click="submit('accept')">
                {{ submitting ? '正在入档…' : '确认采纳入档' }}
              </button>
            </div>
          </template>
          <form v-else-if="review.details" class="analysis-review-fields" @submit.prevent="confirm">
            <label>建议称呼<input v-model="name" maxlength="160" required :disabled="blocked || busy"></label>
            <label>记录类别
              <select v-model="kind" :disabled="blocked || busy">
                <option value="mention">提及</option><option value="appearance">出场</option>
              </select>
            </label>
            <label>归属人物
              <select v-model="targetId" required :disabled="blocked || busy">
                <option value="" disabled>选择人物或新建档案</option>
                <option v-for="item in review.details.people" :key="item.id" :value="item.id">{{ personLabel(item) }}</option>
                <option value="new">新建人物档案</option>
              </select>
            </label>
            <label v-if="targetId" class="analysis-check">
              <input v-model="writeAlias" type="checkbox" :disabled="blocked || busy" @change="enableAlias">登记别名
            </label>
            <label v-if="targetId && writeAlias">别名<input v-model="alias" maxlength="160" required :disabled="blocked || busy"></label>
            <fieldset v-if="review.details.positions.length > 1" class="analysis-positions" :disabled="blocked || busy">
              <legend>选择原句位置</legend>
              <label v-for="(position, index) in review.details.positions" :key="position.start">
                <input v-model="start" type="radio" name="analysis-position" :value="position.start" required>
                <AnalysisPositionExcerpt :position="position" :quote="review.candidate.quote" :ordinal="index + 1" />
              </label>
              <button type="button" class="source-link" :disabled="!selectedPosition || readingOriginal" @click="showOriginal">核对章内原文</button>
            </fieldset>
            <div class="analysis-review-actions">
              <button type="button" :disabled="submitting" @click="back">返回候选</button>
              <button type="button" :disabled="blocked || busy || submitting" @click="submit('ignore')">忽略</button>
              <button class="primary" type="submit" :disabled="blocked || busy || submitting || !canConfirm">核对采纳</button>
            </div>
          </form>
          <template v-else>
            <p v-if="!reviewError" class="analysis-help" role="status">正在读取候选出处…</p>
            <button type="button" @click="back">返回候选</button>
          </template>
          <p v-if="reviewError" class="form-error" role="alert">{{ reviewError }}</p>
        </section>
        <p v-if="batch.rejected" class="analysis-help">已过滤 {{ batch.rejected }} 条未通过本机校验的候选。</p>
      </template>
    </template>
    <dialog ref="sourceDialog" class="title-dialog analysis-dialog analysis-source-dialog"
      aria-labelledby="analysis-source-title" @close="original = undefined">
      <template v-if="original">
        <h2 id="analysis-source-title">《{{ title }}》原文</h2>
        <p class="analysis-help">正文第 {{ original.line }} 行 · 第 {{ original.column }} 列</p>
        <pre class="manuscript-preview" aria-label="章节原文" tabindex="0" autofocus><span>{{ original.before }}</span><mark ref="sourceMark">{{ original.quote }}</mark><span>{{ original.after }}</span></pre>
        <div class="dialog-actions">
          <button type="button" @click="sourceDialog?.close()">返回核对</button>
        </div>
      </template>
    </dialog>
  </section>
</template>
