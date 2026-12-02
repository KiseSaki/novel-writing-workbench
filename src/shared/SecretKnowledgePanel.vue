<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import type { SavedSearchChapter } from './book-search'
import type { ChapterSource, TextSelection } from './library'
import { chapterOrder, knowledgeLabels, readerClues, readSecretDraft, secretHistory, secretKinds, viewpointLabels } from './secret-knowledge'
import type { Reveal, Secret, SecretApi, SecretDraft, SecretRecord, SecretState } from './secret-knowledge'
import SecretSource from './SecretSource.vue'

const props = defineProps<{
  api: SecretApi; chapterId: string; mobile?: boolean; initial?: string
  chapter: (id: string) => Promise<SavedSearchChapter | null>
  jump: (route: string, source: ChapterSource) => Promise<void>
}>()
const emit = defineEmits<{ warning: [message: string] }>()
const [, initialTarget, initialSecret, initialPerson, initialMode] = (props.initial ?? '').split(':')
const data = shallowRef<SecretState>({ records: [], chapters: [], people: [], sources: [] })
const target = ref(initialTarget || props.chapterId)
const selected = ref(initialSecret ?? '')
const person = ref(initialPerson ?? '')
const reader = ref(initialMode === 'reader')
const draft = ref<SecretDraft>()
const pendingSelection = shallowRef<TextSelection>()
const pendingQuote = ref('')
const clearEvidence = ref(false)
const picker = shallowRef<SavedSearchChapter>()
const pickerText = ref<HTMLTextAreaElement>()
const busy = ref(false)
const error = ref('')

const order = computed(() => chapterOrder(data.value.chapters))
const titles = computed(() => new Map(data.value.chapters.map(({ id, title }) => [id, title])))
const sources = computed(() => new Map(data.value.sources.map((source) => [source.id, source])))
const secrets = computed(() => data.value.records.filter((item): item is Secret & SecretRecord =>
  item.kind === 'secret').sort((a, b) => a.title.localeCompare(b.title, 'zh-CN')))
const secret = computed(() => secrets.value.find(({ id }) => id === selected.value))
const currentPerson = computed(() => data.value.people.find(({ id }) => id === person.value))
const personLabels = computed(() => viewpointLabels(data.value.people))
const asOf = computed(() => {
  const bySecret = new Map<string, Map<string, Extract<SecretDraft, { kind: 'knowledge' }>>>()
  const end = order.value(target.value)
  const eligible = new Set(secrets.value.filter((row) => order.value(row.chapterId) <= end).map(({ id }) => id))
  for (const row of data.value.records) {
    if (row.kind !== 'knowledge' || !eligible.has(row.secretId) || order.value(row.chapterId) > end) continue
    const people = bySecret.get(row.secretId) ?? new Map()
    const prior = people.get(row.personId)
    if (!prior || order.value(row.chapterId) > order.value(prior.chapterId)) people.set(row.personId, row)
    bySecret.set(row.secretId, people)
  }
  return bySecret
})
const status = (secretId: string, personId: string) => {
  const row = asOf.value.get(secretId)?.get(personId)
  return row ? knowledgeLabels[row.status] : '尚无记录'
}
const clues = computed(() => readerClues(data.value.records, order.value, target.value))
const allReveals = computed(() => data.value.records.filter((row): row is Reveal & SecretRecord => row.kind === 'reveal' && row.secretId === selected.value)
  .sort((a, b) => order.value(a.chapterId) - order.value(b.chapterId)))
const history = computed(() => secretHistory(data.value.records, order.value, selected.value, person.value)
  .filter((row) => order.value(row.chapterId) <= order.value(target.value)))
const eligibleChapters = computed(() => data.value.chapters.filter(({ id }) => !secret.value || order.value(id) >= order.value(secret.value.chapterId)))
const onOrAfterOccurrence = computed(() => !!secret.value && order.value(target.value) >= order.value(secret.value.chapterId))
const existing = computed(() => !!draft.value && data.value.records.some(({ id }) => id === draft.value?.id))
const oldSource = computed(() => draft.value && sources.value.get(draft.value.id))

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error && failure.message ? failure.message : '秘密操作失败，请重试。' }
  finally { busy.value = false }
}
const refresh = () => run(async () => { data.value = await props.api.state() })
function open(id: string, personId = '') {
  selected.value = id
  person.value = personId
  error.value = ''
}
function edit(record: SecretDraft) {
  const { id, chapterId, kind } = record
  const base = { id, chapterId }
  draft.value = kind === 'secret' ? { ...base, kind, title: record.title, answer: record.answer } :
    kind === 'reveal' ? { ...base, kind, secretId: record.secretId, text: record.text } :
      { ...base, kind, secretId: record.secretId, personId: record.personId, status: record.status, text: record.text }
  pendingSelection.value = picker.value = undefined
  pendingQuote.value = error.value = ''
  clearEvidence.value = false
}
function addSecret() {
  edit({ id: crypto.randomUUID(), kind: 'secret', chapterId: target.value, title: '', answer: '' })
}
function addReveal() {
  const at = eligibleChapters.value.find(({ id }) => id === target.value)?.id ?? secret.value!.chapterId
  const current = allReveals.value.find(({ chapterId }) => chapterId === at)
  edit(current ?? { id: crypto.randomUUID(), chapterId: at, kind: 'reveal', secretId: selected.value, text: '' })
}
function addKnowledge() {
  const current = history.value.find(({ chapterId }) => chapterId === target.value)
  edit(current ?? { id: crypto.randomUUID(), chapterId: target.value, kind: 'knowledge', secretId: selected.value,
    personId: person.value, status: 'known', text: '' })
}
function chapterChanged() {
  pendingSelection.value = picker.value = undefined
  pendingQuote.value = ''
}
function pickSource() {
  return run(async () => {
    if (!draft.value) return
    const found = await props.chapter(draft.value.chapterId)
    if (!found?.body.trim()) throw new Error('该章暂无可用的已保存原文。')
    picker.value = found
  })
}
function acceptSource() {
  const chapter = picker.value, field = pickerText.value
  if (!chapter || !field) return
  const { selectionStart: start, selectionEnd: end } = field
  const quote = chapter.body.slice(start, end)
  if (!quote.trim()) { error.value = '请在正文中选取原句。'; return }
  pendingSelection.value = { chapterId: chapter.chapterId, revision: chapter.revision, start, end }
  pendingQuote.value = quote
  clearEvidence.value = false
  picker.value = undefined
  error.value = ''
}
function removeSource() {
  clearEvidence.value = true
  pendingSelection.value = undefined
  pendingQuote.value = ''
}
function save() {
  return run(async () => {
    const value = draft.value
    if (!value) return
    const record = readSecretDraft(value.kind === 'secret' ? { ...value, title: value.title.trim() } :
      value.kind === 'knowledge' && value.status === 'unknown' ? { ...value, text: '' } : value)
    if (oldSource.value && record.chapterId !== oldSource.value.chapterId && !pendingSelection.value && !clearEvidence.value) {
      throw new Error('发生章已改变，请为新发生章选择原句，或移除现有出处。')
    }
    const result = await props.api.save({ record, selection: pendingSelection.value, clearEvidence: clearEvidence.value })
    if (result.warning) emit('warning', result.warning)
    draft.value = undefined
    picker.value = undefined
    if (record.kind === 'secret') open(record.id)
    if (record.kind === 'knowledge') target.value = record.chapterId
    data.value = await props.api.state()
  })
}
function jump(request: ChapterSource) {
  return run(async () => {
    data.value = await props.api.state()
    const source = sources.value.get(request.id)
    if (!source?.location || source.quote !== request.quote) throw new Error('正文已变化，出处待定位。请重新选择原句。')
    const route = ['secrets', target.value, selected.value, person.value, reader.value ? 'reader' : 'author'].join(':')
    await props.jump(route, source)
  })
}
function canLeave() {
  if (busy.value) return false
  if (draft.value) { error.value = '请先保存或放弃这次编辑。'; return false }
  return true
}
function back() {
  if (!canLeave()) return true
  if (reader.value) { reader.value = false; return true }
  if (person.value) { person.value = ''; return true }
  if (selected.value) { open(''); return true }
  return false
}
onMounted(refresh)
defineExpose({ refresh, canLeave, back })
</script>

<template>
  <section class="secret-panel" :class="{ 'secret-mobile': mobile }" aria-label="人物知情矩阵">
    <header class="secret-tools">
      <label>目标章
        <select v-model="target" aria-label="知情目标章" :disabled="!!draft || busy">
          <option v-for="chapter in data.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.volume }} / {{ chapter.title }}</option>
        </select>
      </label>
      <div class="secret-actions" role="group" aria-label="秘密阅读视图">
        <button type="button" :disabled="!!draft || busy" :aria-pressed="!reader" @click="reader = false">作者记录</button>
        <button type="button" :disabled="!!draft || busy" :aria-pressed="reader" @click="reader = true">读者已知</button>
      </div>
    </header>
    <p v-if="error" role="alert" class="secret-error">{{ error }}</p>
    <form v-if="draft" class="secret-form" @submit.prevent="save">
      <h3>{{ existing ? '编辑' : '登记' }}{{ secretKinds[draft.kind] }}</h3>
      <fieldset :disabled="busy">
        <label>{{ draft.kind === 'secret' ? '发生章' : draft.kind === 'reveal' ? '揭示章' : '知情章' }}
          <select v-model="draft.chapterId" :disabled="existing && draft.kind !== 'secret'" @change="chapterChanged">
            <option v-for="chapter in draft.kind === 'secret' ? data.chapters : eligibleChapters" :key="chapter.id" :value="chapter.id">
              {{ chapter.volume }} / {{ chapter.title }}
            </option>
          </select>
        </label>
        <template v-if="draft.kind === 'secret'">
          <label>秘密名称<input v-model="draft.title" required maxlength="160" /></label>
          <label>作者答案<textarea v-model="draft.answer" maxlength="8000" rows="3"></textarea></label>
        </template>
        <label v-else-if="draft.kind === 'reveal'">已揭示的线索
          <textarea v-model="draft.text" required maxlength="8000" rows="3"></textarea>
        </label>
        <template v-else>
          <label>知情状态
            <select v-model="draft.status">
              <option v-for="(label, value) in knowledgeLabels" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label v-if="draft.status !== 'unknown'">人物确认掌握的内容
            <textarea v-model="draft.text" required maxlength="8000" rows="3"></textarea>
          </label>
        </template>
        <blockquote v-if="pendingQuote || oldSource && !clearEvidence">{{ pendingQuote || oldSource?.quote }}</blockquote>
        <div v-if="picker" class="secret-form">
          <label>在《{{ picker.chapterTitle }}》中选择原句
            <textarea ref="pickerText" readonly rows="7" :value="picker.body"></textarea>
          </label>
          <div class="secret-actions">
            <button type="button" @click="acceptSource">采用所选原句</button>
            <button type="button" @click="picker = undefined">取消选句</button>
          </div>
        </div>
        <div v-else class="secret-actions">
          <button type="button" @click="pickSource">{{ pendingQuote || oldSource && !clearEvidence ? '重选原句' : '选取登记章原句' }}</button>
          <button v-if="pendingQuote || oldSource && !clearEvidence" type="button" @click="removeSource">移除出处</button>
        </div>
      </fieldset>
      <div class="secret-actions">
        <button type="submit" class="secret-primary" :disabled="busy || !!picker">保存{{ secretKinds[draft.kind] }}</button>
        <button type="button" :disabled="busy" @click="draft = undefined; picker = undefined; error = ''">放弃编辑</button>
      </div>
    </form>
    <template v-else-if="reader">
      <p v-if="!clues.length && !busy" class="secret-meta">截至目标章暂无已揭示线索。</p>
      <ul v-else class="secret-list" aria-label="截至目标章的读者线索">
        <li v-for="clue in clues" :key="clue.id">
          <strong>{{ titles.get(clue.chapterId) }}</strong>
          <p>{{ clue.text }}</p>
          <SecretSource :source="sources.get(clue.id)" :busy="busy" @jump="jump" />
        </li>
      </ul>
    </template>
    <template v-else-if="secret">
      <div class="secret-actions">
        <button type="button" :disabled="busy" @click="back">{{ currentPerson ? '返回秘密' : '返回秘密列表' }}</button>
        <button v-if="!currentPerson" type="button" :disabled="busy" @click="edit(secret)">编辑秘密</button>
      </div>
      <h3>{{ secret.title }}</h3>
      <template v-if="currentPerson">
        <h4>{{ personLabels.get(currentPerson.id) }} · {{ status(secret.id, currentPerson.id) }}</h4>
        <div class="secret-actions">
          <button type="button" class="secret-primary" :disabled="busy || !onOrAfterOccurrence" @click="addKnowledge">
            {{ history.some((row) => row.chapterId === target) ? '修正目标章知情' : '登记知情变化' }}
          </button>
        </div>
        <p v-if="!onOrAfterOccurrence" class="secret-meta">登记章从秘密发生章起。</p>
        <p v-else-if="!history.length" class="secret-meta">截至目标章尚无记录。</p>
        <ol v-else class="secret-list" aria-label="人物知情历史">
          <li v-for="row in history" :key="row.id">
            <strong>{{ titles.get(row.chapterId) }} · {{ knowledgeLabels[row.status] }}</strong>
            <p v-if="row.text">{{ row.text }}</p>
            <SecretSource :source="sources.get(row.id)" :busy="busy" @jump="jump" />
            <button type="button" :disabled="busy" @click="edit(row)">修正此条</button>
          </li>
        </ol>
      </template>
      <template v-else>
        <section class="secret-detail" aria-label="作者答案">
          <h4>作者答案</h4>
          <p class="secret-meta">发生于《{{ titles.get(secret.chapterId) }}》</p>
          <p>{{ secret.answer || '尚未填写答案。' }}</p>
          <SecretSource :source="sources.get(secret.id)" :busy="busy" @jump="jump" />
        </section>
        <section class="secret-detail">
          <div class="secret-actions"><h4>人物知情</h4></div>
          <p v-if="!data.people.length" class="secret-meta">请先在人物资料中建立人物。</p>
          <ul v-else class="secret-list people">
            <li v-for="role in data.people" :key="role.id">
              <button type="button" :disabled="busy" @click="open(secret.id, role.id)">
                <span>{{ personLabels.get(role.id) }}</span><span>{{ status(secret.id, role.id) }}</span>
              </button>
            </li>
          </ul>
        </section>
        <section class="secret-detail">
          <div class="secret-actions"><h4>读者线索</h4><button type="button" :disabled="busy" @click="addReveal">登记揭示</button></div>
          <ul v-if="allReveals.length" class="secret-list">
            <li v-for="clue in allReveals" :key="clue.id">
              <strong>{{ titles.get(clue.chapterId) }}</strong>
              <p>{{ clue.text }}</p>
              <SecretSource :source="sources.get(clue.id)" :busy="busy" @jump="jump" />
              <button type="button" :disabled="busy" @click="edit(clue)">编辑线索</button>
            </li>
          </ul>
        </section>
      </template>
    </template>
    <template v-else>
      <div class="secret-actions"><button type="button" class="secret-primary" :disabled="busy || !data.chapters.length" @click="addSecret">新建秘密</button></div>
      <p v-if="!secrets.length && !busy" class="secret-meta">暂无秘密。</p>
      <ul v-else-if="mobile" class="secret-list people" aria-label="秘密列表">
        <li v-for="row in secrets" :key="row.id"><button type="button" :disabled="busy" @click="open(row.id)">{{ row.title }}</button></li>
      </ul>
      <div v-else-if="secrets.length" class="secret-matrix" tabindex="0" aria-label="秘密与人物知情矩阵">
        <table>
          <thead><tr><th scope="col">秘密</th><th v-for="role in data.people" :key="role.id" scope="col">{{ personLabels.get(role.id) }}</th></tr></thead>
          <tbody><tr v-for="row in secrets" :key="row.id">
            <th scope="row"><button type="button" :disabled="busy" @click="open(row.id)">{{ row.title }}</button></th>
            <td v-for="role in data.people" :key="role.id">
              <button type="button" :disabled="busy" :data-status="status(row.id, role.id)"
                :aria-label="`${row.title}，${personLabels.get(role.id)}，${status(row.id, role.id)}`" @click="open(row.id, role.id)">
                {{ status(row.id, role.id) }}
              </button>
            </td>
          </tr></tbody>
        </table>
      </div>
      <p v-if="secrets.length && !data.people.length" class="secret-meta">在人物资料中建立人物后，即可在矩阵中登记知情。</p>
    </template>
  </section>
</template>

<style scoped>
.secret-panel { display: grid; align-content: start; gap: 12px; min-width: 0; }
.secret-panel :is(h3, h4, p, blockquote) { margin: 0; }
.secret-panel :is(p, blockquote) { white-space: pre-wrap; overflow-wrap: anywhere; }
.secret-panel :is(button, input, select, textarea), .secret-panel :deep(.secret-source button) {
  min-height: 32px; max-width: 100%; color: var(--ink); background: var(--paper); border: 1px solid var(--rule);
  border-radius: 3px; padding: 4px 8px; font: inherit;
}
.secret-panel :is(button, select) { cursor: pointer; }
.secret-panel :is(button, select, textarea, input):focus-visible, .secret-matrix:focus-visible {
  outline: 2px solid var(--annotation); outline-offset: 2px;
}
.secret-panel button:disabled { opacity: .55; cursor: default; }
.secret-panel button:is([aria-pressed=true], .secret-primary) {
  background: var(--annotation); border-color: var(--annotation); color: var(--paper);
}
.secret-tools, .secret-actions { display: flex; align-items: end; flex-wrap: wrap; gap: 7px; }
.secret-tools { justify-content: space-between; }
.secret-tools label, .secret-form label { display: grid; gap: 4px; min-width: 0; }
.secret-form, .secret-form fieldset, .secret-detail { display: grid; gap: 9px; min-inline-size: 0; }
.secret-form fieldset { border: 0; padding: 0; margin: 0; }
.secret-form textarea { resize: vertical; }
.secret-meta { color: var(--muted, var(--ink)); font-size: .9em; }
.secret-error { color: var(--failed, #8d2f27); }
.secret-list { list-style: none; padding: 0; margin: 0; }
.secret-list li { display: grid; gap: 5px; justify-items: start; padding: 8px 0; border-top: 1px solid var(--rule); }
.secret-list.people button { display: flex; justify-content: space-between; gap: 8px; width: 100%; text-align: start; }
.secret-matrix { overflow: auto; max-block-size: 46vh; border-block: 1px solid var(--rule); }
.secret-matrix table { border-spacing: 0; min-width: 100%; font-size: .92em; }
.secret-matrix :is(th, td) { padding: 6px; border-bottom: 1px solid var(--rule); text-align: start; }
.secret-matrix th { background: var(--paper); white-space: nowrap; }
.secret-matrix thead { position: sticky; top: 0; z-index: 2; }
.secret-matrix tr > th:first-child { position: sticky; inset-inline-start: 0; z-index: 1; border-inline-end: 1px solid var(--rule); }
.secret-matrix td button { min-width: 6em; }
.secret-matrix td button[data-status=知道] { border-color: var(--annotation); font-weight: 650; }
.secret-matrix td button[data-status=部分知道] { border-style: dashed; }
.secret-matrix td button[data-status=尚无记录] { border-color: transparent; color: var(--muted, var(--ink)); }
.secret-mobile :is(button, select, input), .secret-mobile :deep(.secret-source button) { min-height: 44px; }
.secret-mobile .secret-tools label { width: 100%; }
</style>
