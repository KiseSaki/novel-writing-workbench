<script setup lang="ts">
import { computed, inject, nextTick, ref } from 'vue'
import { reunion } from './character-card'
import type { ChapterSource, CharacterCard, TextSelection } from './library'
import { chapterOrder, viewpointLabels } from './secret-knowledge'
import { readTestimonyDraft, testimonyLabels } from './testimony'
import { previewFactImpact } from './revision-impact'
import type { Claim, ClaimDraft, ClaimKind, EventDraft, TestimonyApi, TestimonyState, TestimonyWrite } from './testimony'

const props = defineProps<{
  api: TestimonyApi; card: CharacterCard; chapterId: string; mobile?: boolean; blocked?: boolean
  selection: () => Promise<TextSelection>; jump: (source: ChapterSource) => Promise<void>
}>()
const emit = defineEmits<{ change: []; warning: [value: string] }>()
const previewImpact = inject(previewFactImpact, undefined)
const panel = ref<HTMLElement>()
const view = ref<'claims' | 'reunion'>()
const state = ref<TestimonyState>()
const eventId = ref('')
const tab = ref<ClaimKind>('fact')
const form = ref<EventDraft | ClaimDraft>()
const replaceSource = ref(false)
const error = ref('')
const receipt = ref('')
const busy = ref(false)
const composing = ref(false)
let trigger: HTMLElement | undefined

const kinds = Object.keys(testimonyLabels) as ClaimKind[]
const events = computed(() => (state.value?.records ?? []).filter((record) => record.kind === 'event')
  .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN')))
const names = computed(() => viewpointLabels(state.value?.people ?? []))
const chapterNames = computed(() => new Map(state.value?.chapters.map((item) => [item.id, `《${item.title}》`]) ?? []))
const sources = computed(() => new Map(state.value?.sources.map((item) => [item.id, item]) ?? []))
const claims = computed(() => {
  const order = chapterOrder(state.value?.chapters ?? [])
  return (state.value?.records ?? []).filter((item): item is Claim => item.kind !== 'event' && item.eventId === eventId.value)
    .sort((a, b) => order(a.chapterId) - order(b.chapterId))
})
const differs = computed(() => new Set(claims.value.map(({ text }) => text)).size > 1)
const originalFact = computed(() => {
  const current = form.value
  return current?.kind === 'fact' ? claims.value.find((item): item is Claim & { kind: 'fact' } =>
    item.kind === 'fact' && item.id === current.id) : undefined
})
const changedFact = computed(() => {
  const current = form.value, original = originalFact.value
  return !!previewImpact && current?.kind === 'fact' && !!original &&
    (original.text !== current.text.trim() || original.chapterId !== current.chapterId)
})
const reunionHint = computed(() => reunion(props.card.occurrences, state.value?.activeChapterIds ?? [], props.chapterId))

async function perform(action: () => Promise<void>) {
  if (busy.value || props.blocked) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) {
    error.value = failure instanceof Error
      ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : '未能完成证词操作，请重试。'
  } finally { busy.value = false }
}

async function refresh() {
  state.value = await props.api.state()
  if (events.value.some(({ id }) => id === eventId.value)) return
  const related = state.value.records.find((item) => item.kind !== 'event' && item.kind !== 'fact' && item.personId === props.card.id)
  eventId.value = related && related.kind !== 'event' ? related.eventId : events.value[0]?.id ?? ''
}

async function open(kind: NonNullable<typeof view.value>, event: MouseEvent) {
  trigger = event.currentTarget as HTMLElement
  view.value = kind
  await nextTick()
  if (panel.value instanceof HTMLDialogElement && !panel.value.open) panel.value.showModal()
  await perform(refresh)
  panel.value?.querySelector<HTMLElement>('.testimony-heading h4')?.focus()
}

function canLeave() {
  return !busy.value && !composing.value && (!form.value || window.confirm('放弃尚未保存的证词编辑？'))
}

function close() {
  if (panel.value instanceof HTMLDialogElement) panel.value.close()
  view.value = form.value = undefined
  void nextTick(() => trigger?.focus())
}

function back() {
  if (!view.value) return false
  if (canLeave()) {
    if (form.value) form.value = undefined
    else close()
  }
  return true
}

function start(kind: ClaimKind, claim?: Claim) {
  replaceSource.value = !claim
  error.value = receipt.value = ''
  const base = { id: claim?.id ?? crypto.randomUUID(), eventId: eventId.value, chapterId: claim?.chapterId ?? props.chapterId,
    text: claim?.text ?? '' }
  form.value = kind === 'fact' ? { ...base, kind } : { ...base, kind,
    personId: claim && claim.kind !== 'fact' ? claim.personId : props.card.id }
  void nextTick(() => panel.value?.querySelector<HTMLElement>('form textarea')?.focus())
}

function newEvent() {
  error.value = receipt.value = ''
  form.value = { id: crypto.randomUUID(), kind: 'event', title: '' }
  void nextTick(() => panel.value?.querySelector<HTMLElement>('form input')?.focus())
}

const save = () => perform(async () => {
  if (!form.value) return
  if (composing.value) throw new Error('请先在键盘上确认输入的候选词。')
  const record = readTestimonyDraft(form.value.kind === 'event' ? { ...form.value, title: form.value.title.trim() } : form.value)
  const write: TestimonyWrite = { record }
  if (record.kind !== 'event' && replaceSource.value) write.selection = await props.selection()
  const original = originalFact.value
  if (record.kind === 'fact' && original && changedFact.value && previewImpact) {
    await previewImpact({ kind: 'fact', fact: original, next: record.text, nextChapterId: record.chapterId }, () => saveRecord(write))
  } else await saveRecord(write)
})

async function saveRecord(write: TestimonyWrite) {
  const { record } = write
  const result = await props.api.save(write)
  form.value = undefined
  emit('change')
  emit('warning', result.warning ?? '')
  await refresh()
  if (record.kind === 'event') {
    eventId.value = record.id
    tab.value = 'fact'
  }
  receipt.value = record.kind === 'event' ? '事件已登记。' : '记录已保存。'
}

const visit = (source: ChapterSource) => perform(async () => {
  if (form.value) return
  await props.jump(source)
  close()
})

defineExpose({ back, canLeave })
</script>

<template>
  <section class="testimony" :class="{ 'testimony-mobile': mobile }" aria-label="证词与重逢">
    <div v-show="!mobile || !view" class="testimony-actions">
      <button type="button" :disabled="blocked || busy" @click="open('claims', $event)">证词与事实</button>
      <button type="button" :disabled="blocked || busy" @click="open('reunion', $event)">重逢提示</button>
    </div>
    <component :is="mobile ? 'section' : 'dialog'" v-if="view" ref="panel" class="testimony-panel"
      aria-labelledby="testimony-heading" :aria-busy="busy" @cancel.prevent="canLeave() && close()">
      <header class="testimony-heading">
        <h4 id="testimony-heading" tabindex="-1">{{ card.name }} · {{ view === 'reunion' ? '重逢提示' : '证词与事实' }}</h4>
        <button type="button" :disabled="busy" @click="canLeave() && close()">收起</button>
      </header>
      <p v-if="error || receipt" :class="{ 'testimony-error': error }" role="status">{{ error || receipt }}</p>
      <p v-if="busy && !state" role="status">正在读取人物记录…</p>
      <button v-if="error && !state" type="button" @click="perform(refresh)">重试</button>
      <div v-if="state" class="testimony-layout">
        <section v-if="!mobile || view === 'claims'" class="testimony-claims" aria-label="事件记录">
          <div class="testimony-event">
            <label v-if="events.length">事件<select v-model="eventId" :disabled="busy || !!form">
              <option v-for="event in events" :key="event.id" :value="event.id">{{ event.title }}</option>
            </select></label>
            <p v-else>本作品尚无证词事件。</p>
            <button type="button" :disabled="busy || !!form" @click="newEvent">新建事件</button>
          </div>
          <form v-if="form" class="testimony-form" @submit.prevent="save"
            @compositionstart="composing = true" @compositionend="composing = false">
            <template v-if="form.kind === 'event'">
              <label>事件名称<input v-model="form.title" required maxlength="160" :disabled="busy" /></label>
            </template>
            <template v-else>
              <h5>{{ testimonyLabels[form.kind] }}</h5>
              <label v-if="form.kind !== 'fact'">归属人物<select v-model="form.personId" required :disabled="busy">
                <option v-for="[id, name] in names" :key="id" :value="id">{{ name }}</option>
              </select></label>
              <label>生效章节<select v-model="form.chapterId" required :disabled="busy">
                <option v-for="[id, name] in chapterNames" :key="id" :value="id">{{ name }}</option>
              </select></label>
              <label>记录内容<textarea v-model="form.text" required maxlength="8000" rows="3" :disabled="busy" /></label>
              <label v-if="sources.has(form.id)" class="testimony-check">
                <input v-model="replaceSource" type="checkbox" :disabled="busy" />用当前正文选区更新出处
              </label>
              <p v-else class="testimony-meta">保存时采用当前正文选区作为出处。</p>
            </template>
            <div class="testimony-actions">
              <button type="submit" :disabled="busy">{{ form.kind === 'event' ? '保存事件' : changedFact ? '预览改事实影响' : '保存记录' }}</button>
              <button type="button" :disabled="busy || composing" @click="form = undefined; error = ''">取消</button>
            </div>
          </form>
          <template v-if="eventId">
            <p v-if="differs" class="testimony-disagreement" role="status">各条记载内容有差异，请结合原文核对。</p>
            <div v-if="mobile" class="testimony-actions testimony-tabs" role="group" aria-label="记录类别">
              <button v-for="kind in kinds" :key="kind" type="button" :aria-pressed="tab === kind" :disabled="busy || !!form"
                @click="tab = kind">{{ testimonyLabels[kind] }}</button>
            </div>
            <div class="testimony-columns">
              <section v-for="kind in kinds" v-show="!mobile || tab === kind" :key="kind" :aria-label="testimonyLabels[kind]">
                <h5 v-if="!mobile">{{ testimonyLabels[kind] }}</h5>
                <p v-if="!claims.some((item) => item.kind === kind)" class="testimony-meta">{{ kind === 'fact' ? '事实尚未知' : '暂无记录' }}</p>
                <article v-for="claim in claims.filter((item) => item.kind === kind)" :key="claim.id" class="testimony-record">
                  <p class="testimony-meta"><strong v-if="claim.kind !== 'fact'">{{ names.get(claim.personId) }} · </strong>
                    {{ chapterNames.get(claim.chapterId) }}生效</p>
                  <p>{{ claim.text }}</p>
                  <template v-if="sources.get(claim.id)">
                    <blockquote>{{ sources.get(claim.id)?.quote }}</blockquote>
                    <p class="testimony-meta">{{ chapterNames.get(claim.evidence.chapterId) }}<template v-if="!sources.get(claim.id)?.location"> · 出处待定位</template></p>
                    <button type="button" :disabled="busy || !!form || !state.activeChapterIds.includes(claim.evidence.chapterId)"
                      @click="visit(sources.get(claim.id)!)">{{ sources.get(claim.id)?.location ? '回读原句' : '打开出处章' }}</button>
                  </template>
                  <button type="button" :disabled="busy || !!form" @click="start(kind, claim)">更正记录</button>
                </article>
                <button type="button" :disabled="busy || !!form" @click="start(kind)">登记{{ testimonyLabels[kind] }}</button>
              </section>
            </div>
          </template>
        </section>
        <section v-if="!mobile || view === 'reunion'" class="testimony-reunion" aria-label="出场片段">
          <h5>{{ reunionHint && !reunionHint.last ? '最近实际出场章' : '上次实际出场' }}<span v-if="reunionHint" class="testimony-gap">间隔 {{ reunionHint.gap }} 章</span></h5>
          <template v-if="reunionHint">
            <template v-if="reunionHint.last">
              <p class="testimony-meta">《{{ reunionHint.last.chapterTitle }}》<template v-if="!reunionHint.last.location"> · 出处待定位</template></p>
              <blockquote>{{ reunionHint.last.quote }}</blockquote>
              <button type="button" :disabled="busy || !!form" @click="visit(reunionHint.last!)">{{ reunionHint.last.location ? '回读上次出场' : '打开上次出场章' }}</button>
            </template>
            <template v-else>
              <p class="testimony-meta">《{{ reunionHint.candidates[0]?.chapterTitle }}》 · 章内末次出场待核对</p>
              <article v-for="candidate in reunionHint.candidates" :key="candidate.id" class="testimony-record">
                <blockquote>{{ candidate.quote }}</blockquote>
                <button type="button" :disabled="busy || !!form" @click="visit(candidate)">{{ candidate.location ? '回读出场原句' : '出处待定位 · 打开原章' }}</button>
              </article>
            </template>
            <h5>其间仅被提及</h5>
            <p v-if="!reunionHint.mentions.length" class="testimony-meta">其间没有提及记录。</p>
            <article v-for="mention in reunionHint.mentions" :key="mention.id" class="testimony-record">
              <p class="testimony-meta">《{{ mention.chapterTitle }}》<template v-if="!mention.location"> · 出处待定位</template></p>
              <blockquote>{{ mention.quote }}</blockquote>
              <button type="button" :disabled="busy || !!form" @click="visit(mention)">{{ mention.location ? '回读提及原句' : '打开提及章' }}</button>
            </article>
          </template>
          <p v-else class="testimony-meta">本章以前暂无实际出场记录。</p>
        </section>
      </div>
    </component>
  </section>
</template>

<style scoped>
.testimony-actions, .testimony-heading, .testimony-event { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.testimony-heading { justify-content: space-between; }
.testimony-heading h4, .testimony-panel h5, .testimony-panel p, .testimony-panel blockquote { margin: 0; }
.testimony-panel { color: inherit; }
dialog.testimony-panel { width: min(1080px, 94vw); max-height: 88vh; padding: 24px; }
.testimony-mobile .testimony-panel { padding-block: 12px; }
.testimony-panel h5 { font-size: 1em; }
.testimony-panel :is(select, input:not([type='checkbox']), textarea) { display: block; width: 100%; }
.testimony-panel :is(button, select, input:not([type='checkbox'])) { min-height: 40px; }
.testimony-mobile .testimony-panel :is(button, select, input:not([type='checkbox'])), .testimony-mobile > .testimony-actions button { min-height: 44px; }
.testimony-layout, .testimony-columns { display: grid; gap: 16px; }
dialog .testimony-layout { grid-template-columns: minmax(0, 3fr) minmax(0, 1fr); }
dialog .testimony-columns { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.testimony-panel :is(.testimony-layout, .testimony-heading + p) { margin-top: 16px; }
.testimony-claims, .testimony-reunion, .testimony-columns > section, .testimony-record, .testimony-form { display: grid; align-content: start; gap: 8px; min-width: 0; }
.testimony-event label { flex: 1 1 12rem; }
.testimony-event { align-items: end; }
.testimony-record, .testimony-form { padding-block: 8px; border-block-start: 1px solid var(--line, currentColor); }
.testimony-record button, .testimony-reunion button, .testimony-columns button { justify-self: start; }
.testimony-panel blockquote { padding-inline-start: 8px; border-inline-start: 2px solid var(--line, currentColor); white-space: pre-wrap; }
.testimony-panel :is(p, blockquote) { overflow-wrap: anywhere; }
.testimony-meta, .testimony-gap { font-size: .9em; }
.testimony-gap { display: block; font-weight: normal; margin-top: 4px; font-variant-numeric: tabular-nums; }
.testimony-disagreement, .testimony-error, .testimony-tabs [aria-pressed='true'] { font-weight: 650; }
.testimony-reunion { padding-inline-start: 16px; border-inline-start: 1px solid var(--line, currentColor); }
.testimony-mobile .testimony-reunion { padding-inline-start: 0; border-inline-start: 0; }
.testimony-mobile .testimony-tabs { gap: 4px; }
.testimony-mobile .testimony-tabs button { flex: 1 1 auto; }
@media (max-width: 740px) { dialog .testimony-layout { grid-template-columns: minmax(0, 1fr); } }
</style>
