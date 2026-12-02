<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { occurrenceLabels } from '../shared/character-card'
import { isUnicodeText } from '../shared/library'
import type { OccurrenceKind } from '../shared/library'
import type { AnalysisBatch, AnalysisCandidate, AnalysisCandidateRef, AnalysisDecision, AnalysisFailure, AnalysisPosition,
  AnalysisPreview, AnalysisReview } from '../shared/chapter-analysis'
import AnalysisPositionExcerpt from '../renderer/AnalysisPositionExcerpt.vue'
import { analysis, message } from './device'
import type { Chapter } from './device'

const props = defineProps<{ chapter: Chapter; save: () => Promise<number> }>()
const emit = defineEmits<{ expand: []; started: []; change: []; settings: []; warning: [message: string] }>()
type View = 'results' | 'send' | 'candidate' | 'accept'
type Acceptance = Extract<AnalysisDecision, { action: 'accept' }>
const view = ref<View>('results')
const scroll = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const batches = shallowRef<AnalysisBatch[]>()
const error = ref('')
const receipt = ref('')
const busy = ref(false)
const send = shallowRef<AnalysisPreview>()
const active = shallowRef<{ item: AnalysisCandidate; ref: AnalysisCandidateRef; review: AnalysisReview }>()
const form = ref<{ target: string; name: string; alias: string; kind: OccurrenceKind; start?: number }>()
const confirmation = shallowRef<{ decision: Acceptance; position: AnalysisPosition }>()
const owner = { workId: props.chapter.workId, chapterId: props.chapter.id, generation: props.chapter.generation }
const targetPerson = computed(() => active.value?.review.people.find(({ id }) => id === form.value?.target))
const failureText: Record<AnalysisFailure, string> = {
  timeout: '服务等待超时', service: '服务未能完成请求', network: '无法连接 HTTPS 服务',
  structure: '服务返回格式无法读取', local: '结果未能写入本机',
}
let removeListener: (() => Promise<void>) | undefined
let disposed = false
let refreshNumber = 0
let resultsScroll = 0

function show(next: View) {
  if (view.value === 'results') resultsScroll = scroll.value?.scrollTop ?? 0
  view.value = next
  if (next !== 'results') emit('expand')
  void nextTick(() => {
    heading.value?.focus({ preventScroll: true })
    if (scroll.value) scroll.value.scrollTop = next === 'results' ? resultsScroll : 0
  })
}

async function refresh() {
  const request = ++refreshNumber
  const result = await analysis.list(owner)
  if (!disposed && request === refreshNumber) batches.value = result.batches
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, '本机分析暂时无法读写，请重试。') }
  finally { busy.value = false }
}

const prepare = () => run(async () => {
  const revision = await props.save()
  const preview = await analysis.prepare({ ...owner, revision })
  if (!preview) { emit('settings'); return }
  send.value = preview
  show('send')
})

function cancelSend() {
  const id = send.value?.id
  send.value = undefined
  if (id) void analysis.cancel(id).catch(() => {})
}

const start = () => run(async () => {
  if (!send.value) return
  try {
    await analysis.start(send.value.id)
  } catch (failure) {
    cancelSend()
    show('results')
    throw failure
  }
  send.value = undefined
  emit('started')
})

const review = (batch: AnalysisBatch, index: number, item: AnalysisCandidate) => run(async () => {
  const ref = { chapterId: owner.chapterId, workId: owner.workId, revision: batch.revision, batchId: batch.id, candidateIndex: index }
  const review = await analysis.review({ ...ref, generation: owner.generation })
  active.value = { item, ref, review }
  form.value = { target: '', name: item.name, alias: item.aliasSuggestion ?? '', kind: item.kind,
    start: review.positions.length === 1 ? review.positions[0].start : undefined }
  show('candidate')
})

function checkedLabel(value: string) {
  const cleaned = value.trim()
  if (!isUnicodeText(cleaned) || /[\r\n\0]/u.test(cleaned) || cleaned.length > 160) {
    throw new Error('请输入有效的人物本名或称呼。')
  }
  return cleaned
}

const prepareAcceptance = () => run(async () => {
  if (!active.value || !form.value) return
  const { target, kind, start } = form.value
  const position = active.value.review.positions.find((position) => position.start === start)
  if (!position) throw new Error('请先选定原句在正文中的位置。')
  const person = targetPerson.value
  const name = person?.name ?? checkedLabel(form.value.name)
  if ((!person && target !== 'new') || !name) throw new Error('请先选择人物归属并核对本名。')
  const alias = checkedLabel(form.value.alias)
  confirmation.value = {
    decision: { ...active.value.ref, action: 'accept', kind, start: position.start, end: position.end,
      alias, target: person ? { id: person.id, name } : { name } }, position,
  }
  show('accept')
})

async function decide(decision: AnalysisDecision) {
  const result = await analysis.decide({ ...decision, generation: owner.generation })
  if (result.warning) emit('warning', result.warning)
  if (result.disposition === 'accepted') emit('change')
  active.value = form.value = confirmation.value = undefined
  show('results')
  receipt.value = result.disposition === 'accepted' ? '原句已收入人物档案。' : '已忽略这条候选。'
  await refresh()
}

const accept = () => run(async () => {
  if (confirmation.value) await decide(confirmation.value.decision)
})
const ignore = () => run(async () => {
  if (active.value) await decide({ ...active.value.ref, action: 'ignore' })
})

function back() {
  if (busy.value) return true
  if (view.value === 'results') return false
  error.value = ''
  if (view.value === 'accept') {
    confirmation.value = undefined
    show('candidate')
  } else {
    if (view.value === 'send') cancelSend()
    active.value = form.value = undefined
    show('results')
  }
  return true
}

function batchStatus(batch: AnalysisBatch) {
  switch (batch.status) {
    case 'running': return '正在分析'
    case 'interrupted': return '已中断'
    case 'failed': return failureText[batch.failure]
    case 'complete': return `${batch.candidates.length} 条候选${batch.rejected ? ` · 滤除 ${batch.rejected} 条` : ''}`
  }
}

onMounted(() => run(async () => {
  const listener = await analysis.listen(() => void refresh().catch(() => {}))
  if (disposed) await listener.remove()
  else {
    removeListener = () => listener.remove()
    await refresh()
  }
}))
onBeforeUnmount(() => {
  disposed = true
  cancelSend()
  void removeListener?.()
})
defineExpose({ back, canLeave: () => !busy.value })
</script>

<template>
  <section ref="scroll" class="mobile-analysis mobile-character" aria-label="章节分析">
    <template v-if="view === 'results'">
      <div class="mobile-analysis-heading">
        <h3 ref="heading" tabindex="-1">分析结果</h3>
        <button type="button" class="quiet-button" :disabled="busy" @click="emit('settings')">模型设置</button>
      </div>
      <p class="mobile-character-meta">{{ chapter.title }}</p>
      <button type="button" class="ink-button" :disabled="busy" @click="prepare">分析本章</button>
      <p v-if="receipt" role="status">{{ receipt }}</p>
      <p v-if="!batches">正在读取分析结果…</p>
      <p v-else-if="!batches.length" class="mobile-character-meta">本章还没有分析结果。</p>
      <article v-for="batch in batches" :key="batch.id" class="mobile-analysis-batch">
        <h4>修订 {{ batch.revision }} <span v-if="batch.stale">· 已过期</span></h4>
        <p class="mobile-character-meta">{{ batch.model }} · {{ batchStatus(batch) }}</p>
        <button v-if="batch.stale || batch.status === 'failed' || batch.status === 'interrupted'"
          type="button" class="quiet-button" :disabled="busy" @click="prepare">{{ batch.stale ? '分析当前版本' : '重试分析' }}</button>
        <template v-if="batch.status === 'complete'">
          <div v-for="(item, index) in batch.candidates" :key="index" class="mobile-analysis-item">
            <blockquote>{{ item.quote }}</blockquote>
            <small>{{ item.name }} · {{ occurrenceLabels[item.kind] }}
              <template v-if="'matches' in item.location"> · {{ item.location.matches }} 处原句</template>
              <template v-if="item.disposition"> · {{ item.disposition === 'accepted' ? '已采纳' : '已忽略' }}</template>
            </small>
            <button v-if="!batch.stale && !item.disposition" type="button" :disabled="busy" @click="review(batch, index, item)">审阅候选</button>
          </div>
        </template>
      </article>
    </template>
    <template v-else>
      <button type="button" class="quiet-button mobile-character-back" :disabled="busy" @click="back">
        ‹ {{ view === 'accept' ? '返回候选' : '返回结果' }}
      </button>
      <template v-if="view === 'send' && send">
        <h3 ref="heading" tabindex="-1">确认分析本章</h3>
        <section class="mobile-analysis-scope" aria-labelledby="mobile-send-scope">
          <h4 id="mobile-send-scope">发送范围</h4>
          <p>本章已保存的全文，以及本章涉及的 {{ send.characterCount }} 位人物的本名和别名。</p>
        </section>
        <dl>
          <dt>章节</dt><dd>《{{ send.bookTitle }}》· {{ send.chapterTitle }} · 修订 {{ send.revision }}</dd>
          <dt>服务地址</dt><dd>{{ send.endpoint }}</dd>
          <dt>模型</dt><dd>{{ send.model }}</dd>
        </dl>
        <div class="actions"><button type="button" :disabled="busy" @click="back">取消</button>
          <button class="ink-button" type="button" :disabled="busy" @click="start">确认发送并分析</button>
        </div>
      </template>
      <form v-else-if="view === 'candidate' && active && form" class="mobile-character-form" @submit.prevent="prepareAcceptance">
        <h3 ref="heading" tabindex="-1">审阅候选</h3>
        <blockquote class="mobile-analysis-scope">{{ active.item.quote }}</blockquote>
        <p v-if="active.item.settingSuggestion" class="mobile-character-meta">设定建议 · {{ active.item.settingSuggestion }}</p>
        <label>人物归属
          <select v-model="form.target">
            <option value="">请选择人物</option>
            <option value="new">新建人物</option>
            <option v-for="(person, index) in active.review.people" :key="person.id" :value="person.id">
              {{ person.name }}{{ person.aliases.length ? ` · ${person.aliases.join('、')}` : '' }}{{ person.notes ? ` · ${person.notes.slice(0, 36)}` : '' }} · 卡片 {{ index + 1 }}
            </option>
          </select>
        </label>
        <p v-if="targetPerson?.notes" class="mobile-character-note mobile-character-meta">{{ targetPerson.notes }}</p>
        <label v-if="form.target === 'new'">人物本名<input v-model="form.name" maxlength="160" required></label>
        <label>称呼或别名<input v-model="form.alias" maxlength="160" placeholder="可留空"></label>
        <label>出现类别
          <select v-model="form.kind">
            <option value="mention">提及</option><option value="appearance">出场</option>
          </select>
        </label>
        <fieldset class="mobile-analysis-positions">
          <legend>原句位置</legend>
          <label v-for="(position, index) in active.review.positions" :key="position.start" class="mobile-analysis-location">
            <input v-model="form.start" type="radio" name="mobile-analysis-position" :value="position.start">
            <AnalysisPositionExcerpt :position="position" :quote="active.item.quote" :ordinal="index + 1" />
          </label>
        </fieldset>
        <div class="actions"><button type="button" :disabled="busy" @click="ignore">忽略候选</button>
          <button class="ink-button" type="submit" :disabled="busy">核对采纳</button>
        </div>
      </form>
      <template v-else-if="view === 'accept' && active && confirmation">
        <h3 ref="heading" tabindex="-1">确认采纳</h3>
        <blockquote class="mobile-analysis-scope">{{ active.item.quote }}</blockquote>
        <dl>
          <dt>人物</dt><dd>{{ confirmation.decision.target.name }} · {{ 'id' in confirmation.decision.target ? '既有人物' : '新建人物' }}</dd>
          <template v-if="targetPerson?.aliases.length"><dt>已有别名</dt><dd>{{ targetPerson.aliases.join('、') }}</dd></template>
          <template v-if="targetPerson?.notes"><dt>身份</dt><dd>{{ targetPerson.notes }}</dd></template>
          <template v-if="confirmation.decision.alias"><dt>称呼</dt><dd>{{ confirmation.decision.alias }}</dd></template>
          <dt>类别</dt><dd>{{ occurrenceLabels[confirmation.decision.kind] }}</dd>
          <dt>位置</dt><dd>{{ chapter.title }} · 第 {{ confirmation.position.line }} 行 · 第 {{ confirmation.position.column }} 列</dd>
        </dl>
        <div class="actions"><button type="button" :disabled="busy" @click="back">取消</button>
          <button class="ink-button" type="button" :disabled="busy" @click="accept">确认收入档案</button>
        </div>
      </template>
    </template>
    <p v-if="error" role="alert" class="error mobile-analysis-error">{{ error }}</p>
  </section>
</template>
