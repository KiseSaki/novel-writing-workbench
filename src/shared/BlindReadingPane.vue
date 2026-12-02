<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { blindCategories, blindFailure, blindItems, blindStale } from './blind-reading'
import type { BlindCategory, BlindChapter, BlindExcerpt, BlindPreview, BlindReadingApi, BlindRound, BlindSource } from './blind-reading'
import type { SavedSearchChapter } from './book-search'

const props = defineProps<{ api: BlindReadingApi; workId: string; mobile?: boolean
  chapter: (id: string) => Promise<SavedSearchChapter | null> }>()
const emit = defineEmits<{
  read: [source: Exclude<BlindSource, { status: 'missing' }>, button: HTMLButtonElement]
  settings: []
}>()
const chapters = shallowRef<BlindChapter[]>([])
const rounds = shallowRef<BlindRound[]>([])
const question = ref(''), startId = ref(''), cutoffId = ref(''), fixedId = ref('')
const olderId = ref(''), newerId = ref('')
const judgment = ref(''), category = ref<BlindCategory>('unknown')
const checked = ref<string[]>([])
const preview = shallowRef<Extract<BlindPreview, { status: 'ready' }>>()
const answered = shallowRef<typeof preview.value>()
const candidates = shallowRef<ReturnType<typeof blindItems>>()
const warning = ref(''), needsSettings = ref(false)
const pending = ref(false)
const missing = ref<string[]>([])
const confirmTitle = ref<HTMLElement>()
let token: string | undefined
let request = 0

const roots = computed(() => rounds.value.filter((round) => round.id === round.fixedId)
  .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id)))
const selected = computed(() => rounds.value.filter((round) => round.fixedId === fixedId.value)
  .sort((left, right) => Number(right.id === fixedId.value) - Number(left.id === fixedId.value) ||
    left.createdAt - right.createdAt || left.id.localeCompare(right.id)))
const label = (chapter: BlindChapter) => `${chapter.volumeTitle} ／ ${chapter.chapterTitle}`
const orderedLabel = (chapter: BlindChapter, index: number) => `第 ${index + 1} 章 · ${label(chapter)}`
const chapterLabel = (id: string) => {
  const index = chapters.value.findIndex(({ chapterId }) => id === chapterId)
  return index < 0 ? '章节已移出生效目录' : orderedLabel(chapters.value[index]!, index)
}
const cutoffIndex = computed(() => chapters.value.findIndex(({ chapterId }) => cutoffId.value === chapterId))
const startIndex = computed(() => chapters.value.findIndex(({ chapterId }) => startId.value === chapterId))
const categories = Object.entries(blindCategories) as [BlindCategory, string][]
const excerptKey = ({ chapterId, start, quote }: BlindExcerpt) => JSON.stringify([chapterId, start, quote])
const citations = computed(() => new Map(candidates.value?.flatMap(({ evidence }) =>
  evidence.map((excerpt) => [excerptKey(excerpt), excerpt] as const))))
const compared = computed(() => [olderId.value, newerId.value].flatMap((id) => selected.value.find((round) => round.id === id) ?? []))
const canSave = computed(() => !!answered.value && !!judgment.value.trim() && checked.value.length <= 20 &&
  (category.value === 'unknown' || !!checked.value.length))
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const roundLabel = (round: BlindRound, index: number) => `第 ${index + 1} 轮 · ${dates.format(round.createdAt)}`

function discard() {
  request++
  if (token) void props.api.cancel(token).catch(() => {})
  token = undefined
  preview.value = answered.value = candidates.value = undefined
  warning.value = judgment.value = ''
  category.value = 'unknown'
  checked.value = []
  pending.value = needsSettings.value = false
}

function clearPreview() {
  if (!preview.value) return false
  discard()
  return true
}

async function refresh() {
  const here = request, work = props.workId
  try {
    const state = await props.api.state(work)
    if (here !== request || work !== props.workId) return
    chapters.value = state.chapters
    rounds.value = state.rounds
    if (fixedId.value && !roots.value.some(({ id }) => id === fixedId.value)) load()
    missing.value = []
  } catch (error) { if (here === request) warning.value = feedback(error) }
}

function load(round?: BlindRound) {
  discard()
  fixedId.value = round?.id ?? ''
  question.value = round?.question ?? ''
  startId.value = round?.startId ?? ''
  cutoffId.value = round?.cutoffId ?? ''
  snapComparison()
}

function snapComparison() {
  olderId.value = selected.value[0]?.id ?? ''
  newerId.value = selected.value.length > 1 ? selected.value.at(-1)!.id : ''
}

async function prepare() {
  if (pending.value || !question.value.trim() || cutoffIndex.value < 0) return
  discard()
  const here = request
  pending.value = true
  try {
    const value = await props.api.prepare(props.workId, {
      question: question.value, cutoffId: cutoffId.value, ...(startId.value ? { startId: startId.value } : {}),
    })
    if (request !== here) {
      if (value.status === 'ready') void props.api.cancel(value.token).catch(() => {})
      return
    }
    if (value.status === 'settings') needsSettings.value = true
    else {
      token = value.token
      preview.value = value
      await nextTick()
      confirmTitle.value?.focus()
    }
  } catch (error) { if (request === here) warning.value = feedback(error) }
  finally { if (request === here) pending.value = false }
}

async function send() {
  const confirmed = preview.value
  if (!confirmed || pending.value) return
  const here = request
  preview.value = undefined
  pending.value = true
  try {
    const result = await props.api.send(confirmed.token)
    if (request !== here) return
    if (result.status === 'stale') {
      token = undefined
      warning.value = blindStale
    } else {
      answered.value = confirmed
      const values = blindItems(result.content, confirmed.input)
      candidates.value = values.length ? values : [{ category: 'unknown', text: '模型没有返回可核对的依据。', evidence: [] }]
    }
  } catch (error) { if (request === here) warning.value = feedback(error) }
  finally { if (request === here) pending.value = false }
}

async function save() {
  if (!token || pending.value || !canSave.value) return
  const here = request
  pending.value = true
  warning.value = ''
  try {
    const round = await props.api.save(token, {
      ...(fixedId.value ? { fixedId: fixedId.value } : {}), category: category.value, judgment: judgment.value,
      evidence: checked.value.map((key) => citations.value.get(key)!),
    })
    if (request !== here) return
    token = undefined
    rounds.value = [...rounds.value, round]
    load(roots.value.find(({ id }) => id === round.fixedId))
  } catch (error) { if (request === here) warning.value = feedback(error) }
  finally { if (request === here) pending.value = false }
}

async function readCandidate(excerpt: BlindExcerpt, event: MouseEvent) {
  const confirmed = answered.value?.input.chapters.find(({ chapterId }) => chapterId === excerpt.chapterId)
  const button = event.currentTarget as HTMLButtonElement, here = request
  try {
    const chapter = await props.chapter(excerpt.chapterId)
    if (request !== here) return
    if (!chapter || chapter.body !== confirmed?.body) warning.value = blindStale
    else emit('read', { status: 'current', chapter, start: excerpt.start, end: excerpt.start + excerpt.quote.length }, button)
  } catch (error) { if (request === here) warning.value = feedback(error) }
}

async function readSaved(round: BlindRound, index: number, event: MouseEvent) {
  const here = request, button = event.currentTarget as HTMLButtonElement, key = `${round.id}:${index}`
  try {
    const value = await props.api.source(props.workId, round.id, index)
    if (request !== here) return
    if (value.status === 'missing') missing.value = [...missing.value, key]
    else emit('read', value, button)
  } catch (error) { if (request === here) warning.value = feedback(error) }
}

function feedback(error: unknown) { return error instanceof Error ? error.message : blindFailure }

watch(() => props.workId, () => { load(); chapters.value = []; rounds.value = [] })
onBeforeUnmount(discard)
defineExpose({ refresh, discard, clearPreview })
</script>

<template>
  <div class="blind-reading" :class="{ 'blind-mobile': mobile }">
    <template v-if="preview">
      <div class="blind-scroll">
        <h3 ref="confirmTitle" tabindex="-1">核对盲读发送范围</h3>
        <dl class="blind-request">
          <dt>问题</dt><dd>{{ preview.input.question }}</dd>
          <dt>范围</dt><dd>{{ label(preview.input.chapters[0]!) }} 至 {{ label(preview.input.chapters.at(-1)!) }}（含，共 {{ preview.input.chapters.length }} 章）</dd>
          <dt>服务</dt><dd>{{ preview.endpoint }}</dd>
          <dt>模型</dt><dd>{{ preview.model }}</dd>
        </dl>
        <details class="blind-prompt">
          <summary>系统消息</summary>
          <p>{{ preview.prompt }}</p>
        </details>
        <details class="blind-prompt">
          <summary>请求中的章 ID</summary>
          <p>截止章 ID · {{ preview.input.cutoffId }}</p>
          <p v-if="preview.input.startId">起始章 ID · {{ preview.input.startId }}</p>
          <p v-for="chapter in preview.input.chapters" :key="chapter.chapterId">{{ label(chapter) }} · {{ chapter.chapterId }}</p>
        </details>
        <details v-for="chapter in preview.input.chapters" :key="chapter.chapterId" class="blind-chapter" :open="Boolean(chapter.body)">
          <summary>{{ label(chapter) }}</summary>
          <p v-if="chapter.body" class="blind-quote">{{ chapter.body }}</p>
          <p v-else class="blind-muted">本章正文为空。</p>
        </details>
      </div>
      <div class="blind-actions">
        <button type="button" @click="clearPreview">取消发送</button>
        <button type="button" class="blind-primary" :disabled="pending" @click="send">确认发送盲读</button>
      </div>
    </template>
    <div v-else class="blind-scroll">
      <div v-if="roots.length" class="blind-fixed">
        <label for="blind-fixed">固定问题</label>
        <select id="blind-fixed" :value="fixedId" :disabled="pending"
          @change="load(roots.find(({ id }) => id === ($event.target as HTMLSelectElement).value))">
          <option value="">新问题</option>
          <option v-for="root in roots" :key="root.id" :value="root.id">{{ root.question }}</option>
        </select>
      </div>
      <form class="blind-form" @submit.prevent="prepare">
        <label for="blind-question">盲读问题</label>
        <textarea id="blind-question" v-model="question" :readonly="pending || !!fixedId" rows="2" maxlength="500" @input="discard"></textarea>
        <div class="blind-range">
          <label>起始章
            <select v-model="startId" :disabled="pending || !!fixedId" @change="discard">
              <option value="">从本书第一章开始</option>
              <option v-for="(chapter, index) in chapters" :key="chapter.chapterId" :value="chapter.chapterId"
                :disabled="cutoffIndex >= 0 && index > cutoffIndex">{{ orderedLabel(chapter, index) }}</option>
              <option v-if="startId && startIndex < 0" :value="startId">原起始章已移出生效目录</option>
            </select>
          </label>
          <label>截止章（含）
            <select v-model="cutoffId" :disabled="pending || !!fixedId" @change="discard">
              <option value="">选择截止章</option>
              <option v-for="(chapter, index) in chapters" :key="chapter.chapterId" :value="chapter.chapterId"
                :disabled="index < startIndex">{{ orderedLabel(chapter, index) }}</option>
              <option v-if="cutoffId && cutoffIndex < 0" :value="cutoffId">原截止章已移出生效目录</option>
            </select>
          </label>
        </div>
        <button type="submit" :disabled="pending || !question.trim() || cutoffIndex < 0 || (!!startId && startIndex < 0) || startIndex > cutoffIndex">
          {{ fixedId ? '按现稿重问' : '核对盲读发送范围' }}
        </button>
      </form>
      <p v-if="pending" class="blind-muted" role="status">正在处理盲读…</p>
      <p v-if="warning" class="blind-warning" role="alert">{{ warning }}</p>
      <div v-if="needsSettings" class="blind-warning">
        <p>请先为本书问答选择 HTTPS 模型。</p>
        <button type="button" @click="emit('settings')">去模型设置</button>
      </div>
      <div v-if="candidates && answered" class="blind-results" aria-live="polite">
        <h3>本轮盲读</h3>
        <p class="blind-muted">截止 {{ chapterLabel(answered.input.cutoffId) }}</p>
        <section v-for="[kind, name] in categories" :key="kind" class="blind-result">
          <h4>{{ name }}</h4>
          <p v-if="!candidates.some((item) => item.category === kind)" class="blind-muted">本轮无此类判断。</p>
          <div v-for="(item, i) in candidates.filter((entry) => entry.category === kind)" :key="i">
            <p>{{ item.text }}</p>
            <p v-if="item.reason">推测依据 · {{ item.reason }}</p>
            <div v-for="excerpt in item.evidence" :key="excerptKey(excerpt)" class="blind-citation">
              <label><input v-model="checked" type="checkbox" :value="excerptKey(excerpt)" :disabled="pending" /> 选作依据</label>
              <button type="button" @click="readCandidate(excerpt, $event)">
                <span class="blind-muted">{{ chapterLabel(excerpt.chapterId) }}</span>
                <q class="blind-quote">{{ excerpt.quote }}</q>
              </button>
            </div>
          </div>
        </section>
        <form class="blind-form blind-adopt" @submit.prevent="save">
          <h3>作者判断</h3>
          <label>判断类别
            <select v-model="category" :disabled="pending">
              <option v-for="[kind, name] in categories" :key="kind" :value="kind">{{ name }}</option>
            </select>
          </label>
          <label for="blind-judgment">你的判断及理由</label>
          <textarea id="blind-judgment" v-model="judgment" rows="3" maxlength="2000" :readonly="pending"></textarea>
          <p v-if="category !== 'unknown' && !checked.length" class="blind-muted">请勾选至少一处原文依据。</p>
          <p v-if="checked.length > 20" class="blind-warning" role="alert">每轮最多保存 20 处依据。</p>
          <button type="submit" class="blind-primary" :disabled="pending || !canSave">{{ fixedId ? '保存新判断' : '保存固定问题' }}</button>
        </form>
      </div>
      <section v-if="selected.length" class="blind-history">
        <h3>历次判断</h3>
        <div v-if="!mobile && selected.length > 1" class="blind-range">
          <label>左侧轮次
            <select v-model="olderId">
              <option v-for="(round, index) in selected" :key="round.id" :value="round.id"
                :disabled="round.id === newerId">{{ roundLabel(round, index) }}</option>
            </select>
          </label>
          <label>右侧轮次
            <select v-model="newerId">
              <option v-for="(round, index) in selected" :key="round.id" :value="round.id"
                :disabled="round.id === olderId">{{ roundLabel(round, index) }}</option>
            </select>
          </label>
        </div>
        <div class="blind-comparison" :class="{ 'blind-paired': !mobile && compared.length > 1 }">
          <details v-for="round in mobile ? selected : compared" :key="round.id" class="blind-round" :open="!mobile || selected.length === 1">
            <summary>{{ roundLabel(round, selected.indexOf(round)) }} · {{ blindCategories[round.category] }}</summary>
            <p class="blind-judgment">{{ round.judgment }}</p>
            <p v-if="!round.evidence.length" class="blind-muted">本轮未选原文依据。</p>
            <details v-for="(excerpt, index) in round.evidence" :key="index" class="blind-saved-evidence" :open="!mobile">
              <summary>{{ chapterLabel(excerpt.chapterId) }}</summary>
              <q class="blind-quote">{{ excerpt.quote }}</q>
              <p v-if="missing.includes(`${round.id}:${index}`)" class="blind-warning" role="status">历史出处无法定位，以上是保存的原句。</p>
              <button v-else type="button" @click="readSaved(round, index, $event)">回读原句</button>
            </details>
          </details>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.blind-reading { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.blind-scroll { overflow: auto; overscroll-behavior: contain; padding: 12px 16px 20px; flex: 1; }
.blind-reading h3 { margin: 0 0 10px; font: 600 18px var(--song); }
.blind-reading h4 { margin: 0 0 6px; font-size: 14px; }
.blind-reading p { margin: 6px 0; }
.blind-fixed, .blind-form, .blind-range label { display: grid; gap: 7px; min-width: 0; }
.blind-fixed { padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--rule); }
.blind-form label, .blind-fixed label { font-size: 13px; font-weight: 600; }
.blind-reading :is(select, textarea) { width: 100%; min-width: 0; color: var(--ink); background: var(--field); border: 1px solid var(--rule); border-radius: 4px; padding: 7px 9px; font: inherit; }
.blind-reading textarea { resize: vertical; }
.blind-range { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 6px; }
.blind-mobile .blind-range { grid-template-columns: 1fr; }
.blind-form button { justify-self: start; }
.blind-request { display: grid; grid-template-columns: minmax(2.6rem, max-content) minmax(0, 1fr); gap: 5px 9px; margin: 0 0 12px; }
.blind-request dd { margin: 0; overflow-wrap: anywhere; }
.blind-request dt, .blind-muted { color: var(--pencil); font-size: 13px; }
.blind-chapter, .blind-prompt, .blind-result, .blind-saved-evidence { padding: 8px 0; border-top: 1px solid var(--rule); min-width: 0; }
.blind-chapter summary, .blind-prompt summary, .blind-round summary { cursor: pointer; overflow-wrap: anywhere; }
.blind-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 8px 16px; border-top: 1px solid var(--rule); }
.blind-reading .blind-primary { color: var(--paper); background: var(--annotation); border-color: var(--annotation); }
.blind-results, .blind-adopt, .blind-history { border-top: 1px solid var(--rule); margin-top: 16px; padding-top: 12px; }
.blind-round { min-width: 0; border: 1px solid var(--rule); border-radius: 4px; padding: 9px; }
.blind-comparison { display: grid; gap: 10px; align-items: start; }
.blind-paired { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.blind-citation { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: start; padding: 6px 0; gap: 7px; }
.blind-citation button { text-align: start; border: 0; padding: 0 4px; }
.blind-quote { display: block; font: 16px/1.65 var(--song); white-space: pre-wrap; overflow-wrap: anywhere; quotes: none; }
.blind-judgment { white-space: pre-wrap; overflow-wrap: anywhere; }
.blind-warning { color: var(--failed); overflow-wrap: anywhere; }
</style>
