<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { activeChapters } from './chapter-flow'
import { validTitle } from './library'
import { bufferCalendar, copySection, publicationBuffer, publicationDifferences, validDailyChapters } from './publication'
import type { CleanCopy, Destination, PublicationApi, PublicationMark, PublicationRecord, PublicationState } from './publication'

type Tab = 'marks' | 'buffer'
type ChapterDraft = { id: string; title: string; body: string }
const props = defineProps<{ api: PublicationApi; mobile?: boolean }>()
const emit = defineEmits<{ closed: []; jump: [id: string]; saved: [warning?: string] }>()
const dialog = ref<HTMLDialogElement>()
const tab = ref<Tab>('marks')
const workId = ref('')
const chapter = shallowRef<ChapterDraft>()
const state = shallowRef<PublicationState>()
const busy = ref(false)
const error = ref('')
const notice = ref('')
const filter = ref('')
const destinationId = ref('')
const selectedMark = ref('')
const markForm = shallowRef<{ previous: PublicationMark | null }>()
const markDestination = ref('')
const markCopy = ref('')
const draftDestination = shallowRef<{ previous: Destination | null }>()
const destinationName = ref('')
const startId = ref('')
const rate = ref<number | string>(1)
const changesOnly = ref(false)
let jumping = false

const entries = computed(() => state.value?.publication ?? [])
const chapters = computed(() => state.value ? activeChapters(state.value) : [])
const destinations = computed(() => entries.value.filter((item): item is Destination => item.kind === 'destination')
  .sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.id.localeCompare(b.id)))
const byDestination = computed(() => new Map(destinations.value.map((item) => [item.id, item])))
const copies = computed(() => entries.value.filter((item): item is CleanCopy => item.kind === 'copy' &&
  item.sections.some(({ chapterId }) => chapterId === chapter.value?.id)).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)))
const byCopy = computed(() => new Map(copies.value.map((item) => [item.id, item])))
const marks = computed(() => entries.value.filter((item): item is PublicationMark => item.kind === 'sent' &&
  item.chapterId === chapter.value?.id && (!filter.value || filter.value === item.destinationId))
  .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)))
const selected = computed(() => marks.value.find(({ id }) => id === selectedMark.value))
const rhythm = computed(() => entries.value.find((item) => item.kind === 'rhythm'))
const daily = computed(() => rhythm.value?.chaptersPerDay ?? 1)
const destination = computed(() => byDestination.value.get(destinationId.value))
const buffer = computed(() => state.value && destination.value ? publicationBuffer(state.value, destination.value, daily.value) : undefined)
const calendar = computed(() => bufferCalendar(buffer.value?.ready ?? [], daily.value))
const originalCopy = computed(() => selected.value?.copyId && byCopy.value.get(selected.value.copyId))
const original = computed(() => originalCopy.value && chapter.value && copySection(originalCopy.value, chapter.value.id))
const proposed = computed(() => {
  const copy = byCopy.value.get(markCopy.value)
  return copy && chapter.value && copySection(copy, chapter.value.id)
})
const differences = computed(() => original.value && chapter.value ? publicationDifferences(original.value.body, chapter.value.body) : [])
const visibleDifferences = computed(() => changesOnly.value ? differences.value.filter(({ kind }) => kind !== 'same') : differences.value)
const hasChanges = computed(() => differences.value.some(({ kind }) => kind !== 'same'))
const differenceLabels = { same: '保留', change: '改写', remove: '删去', add: '新增' }
const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

function copyLabel(copy: CleanCopy) {
  const section = chapter.value && copySection(copy, chapter.value.id)
  const opening = section?.body.trimStart().split('\n', 1)[0] || section?.heading || ''
  return `${formatTime.format(copy.at)} · ${[...opening].slice(0, 28).join('')}`
}

async function open(id: string, current: ChapterDraft, view: Tab) {
  if (!dialog.value || dialog.value.open) return
  if (workId.value !== id) destinationId.value = ''
  workId.value = id
  state.value = undefined
  chapter.value = current
  tab.value = view
  filter.value = selectedMark.value = ''
  changesOnly.value = false
  markForm.value = draftDestination.value = undefined
  error.value = notice.value = ''
  busy.value = true
  dialog.value.showModal()
  try {
    state.value = await props.api.state(id)
    destinationId.value = destination.value?.id ?? destinations.value[0]?.id ?? ''
    selectedMark.value = marks.value[0]?.id ?? ''
    rate.value = daily.value
  } catch { error.value = '发稿记录暂时无法读取，请关闭后重试。' }
  finally { busy.value = false }
}

function close(event?: Event) {
  event?.preventDefault()
  if (!busy.value) dialog.value?.close()
}

function closed() {
  if (!jumping) emit('closed')
  jumping = false
}

function jump(id: string) {
  jumping = id !== chapter.value?.id
  close()
  if (jumping) emit('jump', id)
}

function changeTab(view: Tab) {
  tab.value = view
  error.value = notice.value = ''
}

function selectFilter() {
  selectedMark.value = marks.value[0]?.id ?? ''
  markForm.value = undefined
}

function editMark(previous: PublicationMark | null) {
  markForm.value = { previous }
  markDestination.value = previous?.destinationId ?? (filter.value || destination.value?.id || '')
  markCopy.value = previous ? previous.copyId ?? 'unknown' : ''
  error.value = notice.value = ''
}

function editDestination(previous: Destination | null) {
  draftDestination.value = { previous }
  destinationName.value = previous?.name ?? ''
  startId.value = previous?.startId ?? chapter.value?.id ?? ''
  error.value = notice.value = ''
}

async function write(record: PublicationRecord, expected: PublicationRecord | null, message: string) {
  if (!state.value || busy.value) return false
  busy.value = true
  error.value = notice.value = ''
  try {
    const { warning } = await props.api.write(workId.value, record, expected)
    state.value = { ...state.value, publication: [...entries.value.filter(({ id }) => id !== record.id), record] }
    notice.value = message
    emit('saved', warning)
    return true
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '发稿记录未能保存，请重试。'
    return false
  } finally { busy.value = false }
}

async function saveMark() {
  if (!chapter.value || !markForm.value || !markDestination.value || !markCopy.value) return
  const previous = markForm.value.previous
  const record: PublicationMark = { id: previous?.id ?? crypto.randomUUID(), kind: 'sent', chapterId: chapter.value.id,
    copyId: markCopy.value === 'unknown' ? null : markCopy.value, destinationId: markDestination.value, at: previous?.at ?? Date.now() }
  if (!await write(record, previous, previous ? '已更正这次发稿记录。' : '已登记这次发稿。')) return
  markForm.value = undefined
  if (filter.value) filter.value = record.destinationId
  selectedMark.value = record.id
}

async function saveDestination() {
  if (!draftDestination.value || !validTitle(destinationName.value.trim()) || !startId.value) return
  const previous = draftDestination.value.previous
  const record: Destination = { id: previous?.id ?? crypto.randomUUID(), kind: 'destination',
    name: destinationName.value.trim(), startId: startId.value }
  if (await write(record, previous, previous ? '已更新目的地。' : '已新增目的地。')) {
    destinationId.value = record.id
    draftDestination.value = undefined
  }
}

async function saveRhythm() {
  if (validDailyChapters(rate.value)) await write({ id: 'rhythm', kind: 'rhythm', chaptersPerDay: rate.value }, rhythm.value ?? null, '已保存日更章数。')
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="publication-desk" :class="{ 'publication-mobile': mobile }" aria-label="发稿留版与存稿" @cancel="close" @close="closed">
    <header class="publication-head">
      <div><h2>{{ tab === 'marks' ? '发稿留版' : '存稿日历' }}</h2><p v-if="tab === 'marks'">{{ chapter?.title }}</p></div>
      <button type="button" :disabled="busy" @click="close()">返回写作</button>
    </header>
    <nav class="publication-tabs" aria-label="发稿视图">
      <button type="button" :aria-pressed="tab === 'marks'" :disabled="busy" @click="changeTab('marks')">发稿留版</button>
      <button type="button" :aria-pressed="tab === 'buffer'" :disabled="busy" @click="changeTab('buffer')">存稿日历</button>
    </nav>
    <p v-if="error" class="publication-error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="busy && !state" role="status">正在读取发稿记录…</p>
    <div v-if="state && tab === 'marks'" class="publication-content">
      <div class="publication-fields">
        <label>发稿目的地<select v-model="filter" :disabled="busy" @change="selectFilter">
          <option value="">所有目的地</option><option v-for="item in destinations" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select></label>
        <button v-if="destinations.length" type="button" class="publication-primary" :disabled="busy" @click="editMark(null)">标记已发</button>
        <button v-else type="button" :disabled="busy" @click="changeTab('buffer'); editDestination(null)">设置发稿目的地</button>
      </div>
      <p v-if="!copies.length" class="publication-muted">本章暂无复制留版。可在格式预览中复制净稿。</p>
      <form v-if="markForm" class="publication-form" @submit.prevent="saveMark">
        <h3>{{ markForm.previous ? '更正发稿记录' : '登记发稿' }}</h3>
        <div class="publication-fields">
          <label>实际发到<select v-model="markDestination" :disabled="busy" required>
            <option value="" disabled>选择目的地</option>
            <option v-for="item in destinations" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select></label>
          <label class="publication-copy-picker">复制留版<select v-model="markCopy" :disabled="busy" required>
            <option value="" disabled>选择当次复制的净稿</option>
            <option v-for="item in copies" :key="item.id" :value="item.id">{{ copyLabel(item) }}</option>
            <option value="unknown">未知 · 没有当次留版</option>
          </select></label>
        </div>
        <details v-if="proposed"><summary>查看所选复制原文</summary><pre>{{ proposed.text }}</pre></details>
        <div class="publication-actions">
          <button type="submit" class="publication-primary" :disabled="busy || !markCopy || !markDestination">{{ markForm.previous ? '保存更正' : '登记已发' }}</button>
          <button type="button" :disabled="busy" @click="markForm = undefined">取消登记</button>
        </div>
      </form>
      <p v-if="!marks.length && copies.length" class="publication-muted">这里暂无已发记录。已有 {{ copies.length }} 次本章复制留版。</p>
      <ol v-if="marks.length" class="publication-marks" aria-label="本章已发记录">
        <li v-for="item in marks" :key="item.id">
          <button type="button" :aria-pressed="item.id === selectedMark" :disabled="busy" @click="selectedMark = item.id; markForm = undefined">
            <strong>{{ byDestination.get(item.destinationId)?.name }}</strong><span>{{ formatTime.format(item.at) }} 登记</span>
            <small v-if="item.copyId && byCopy.has(item.copyId)">{{ copyLabel(byCopy.get(item.copyId)!) }}</small>
            <small v-else>发稿原文未知</small>
          </button>
        </li>
      </ol>
      <section v-if="selected && original" class="publication-comparison" aria-label="发稿原文与现稿">
        <div class="publication-heading"><h3>发稿原文与现稿</h3>
          <button type="button" :disabled="busy" @click="editMark(selected)">更正这条记录</button>
        </div>
        <details><summary>查看本章原样留版</summary><pre data-publication-original>{{ original.text }}</pre></details>
        <details v-if="originalCopy && originalCopy.sections.length > 1"><summary>查看整次剪贴板文字</summary><pre>{{ originalCopy.text }}</pre></details>
        <p v-if="original.heading !== chapter?.title" class="publication-muted">留版标题 {{ original.heading }} · 现稿章名 {{ chapter?.title }}</p>
        <p v-if="!hasChanges" class="publication-muted">正文逐句一致。</p>
        <label v-if="hasChanges" class="publication-check"><input v-model="changesOnly" type="checkbox">只看变动句</label>
        <div class="publication-columns" v-if="visibleDifferences.length"><strong>发稿原句</strong><strong>当前章稿</strong></div>
        <ol class="publication-differences">
          <li v-for="(row, index) in visibleDifferences" :key="index" :data-change="row.kind">
            <span class="publication-difference-kind">{{ differenceLabels[row.kind] }}</span>
            <div><span class="publication-mobile-label">发稿原句</span><span>{{ row.before ?? '—' }}</span></div>
            <div><span class="publication-mobile-label">当前章稿</span><span>{{ row.after ?? '—' }}</span></div>
          </li>
        </ol>
      </section>
      <section v-else-if="selected" class="publication-comparison" aria-label="发稿原文未知">
        <div class="publication-heading"><h3>发稿原文未知</h3>
          <button type="button" :disabled="busy" @click="editMark(selected)">更正这条记录</button>
        </div>
      </section>
    </div>
    <div v-else-if="state" class="publication-content">
      <div class="publication-fields">
        <label v-if="destinations.length">存稿目的地<select v-model="destinationId" :disabled="busy" @change="draftDestination = undefined">
          <option v-for="item in destinations" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select></label>
        <button type="button" :disabled="busy" @click="editDestination(null)">新增目的地</button>
        <button v-if="destination" type="button" :disabled="busy" @click="editDestination(destination)">调整起发章</button>
      </div>
      <form v-if="draftDestination" class="publication-form" @submit.prevent="saveDestination">
        <h3>{{ draftDestination.previous ? '调整发稿目的地' : '新增发稿目的地' }}</h3>
        <div class="publication-fields">
          <label>目的地名称<input v-model="destinationName" :disabled="busy" maxlength="160" required></label>
          <label class="publication-copy-picker">从哪一章开始发<select v-model="startId" :disabled="busy" required>
            <option value="" disabled>选择起发章</option>
            <option v-if="startId && !chapters.some(({ id }) => id === startId)" :value="startId">已并入其他章的原起发章</option>
            <option v-for="item in chapters" :key="item.id" :value="item.id">{{ item.title }}</option>
          </select></label>
        </div>
        <div class="publication-actions">
          <button class="publication-primary" type="submit" :disabled="busy || !destinationName.trim() || !startId">保存目的地</button>
          <button type="button" :disabled="busy" @click="draftDestination = undefined">取消</button>
        </div>
      </form>
      <p v-if="!destination && !draftDestination" class="publication-muted">先设置一个目的地和起发章，即可从下一待发章查看存稿余量。</p>
      <template v-if="destination && buffer">
        <form class="publication-fields publication-rhythm" @submit.prevent="saveRhythm">
          <label>日更章数<input v-model.number="rate" type="number" min="1" max="999" step="1" required :disabled="busy"></label>
          <button type="submit" :disabled="busy || !validDailyChapters(rate)">保存日更章数</button>
        </form>
        <dl class="publication-buffer">
          <div><dt>可撑</dt><dd data-buffer-days>{{ buffer.days }} 天</dd></div>
          <div><dt>连续已完成</dt><dd data-buffer-ready>{{ buffer.ready.length }} 章</dd></div>
          <div><dt>下一待发章</dt><dd data-buffer-next>{{ buffer.next?.title ?? '起发章之后均已登记发出' }}</dd></div>
          <div><dt>第一处缺口</dt><dd><button v-if="buffer.gap" type="button" data-buffer-gap @click="jump(buffer.gap.id)">{{ buffer.gap.title }} · 去补稿</button><span v-else>当前目录内无缺口</span></dd></div>
        </dl>
        <ol v-if="calendar.length" class="publication-calendar" aria-label="按日更章数排开的存稿">
          <li v-for="day in calendar" :key="day.date">
            <time :datetime="day.date">{{ day.date }}</time>
            <span>{{ day.chapters.map(({ title }) => title).join('、') }}</span><small v-if="!day.full">不足一天</small>
          </li>
        </ol>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.publication-desk { width: min(860px, calc(100% - 32px)); max-height: min(86dvh, 980px); overflow: auto;
  color: var(--ink); background: var(--paper); border: 1px solid var(--rule); border-radius: 12px; padding: 20px 24px; }
.publication-desk::backdrop { background: var(--dialog-shade, #272c2a58); }
.publication-head, .publication-heading { display: flex; align-items: start; justify-content: space-between; gap: 12px; }
.publication-head h2, .publication-heading h3, .publication-form h3 { margin: 0; }
.publication-head p { margin: 4px 0 0; }
.publication-head p, .publication-muted, .publication-marks small, .publication-calendar small { color: var(--pencil); }
.publication-tabs, .publication-fields, .publication-actions { display: flex; align-items: end; flex-wrap: wrap; gap: 8px; }
.publication-tabs { margin: 16px 0; padding-bottom: 10px; border-bottom: 1px solid var(--rule); }
.publication-tabs button[aria-pressed='true'], .publication-primary { background: var(--ink); color: var(--paper); border-color: var(--ink); }
.publication-desk :is(button, select, input:not([type='checkbox'])) { min-height: 34px; max-width: 100%; }
.publication-content, .publication-form { display: grid; gap: 12px; }
.publication-form { padding: 12px; border: 1px solid var(--rule); border-radius: 8px; }
.publication-fields label { display: grid; gap: 4px; min-width: 0; font-size: .9em; }
.publication-copy-picker { flex: 1 1 14rem; }
.publication-error { color: var(--failed); }
.publication-marks, .publication-calendar, .publication-differences { list-style: none; padding: 0; margin: 0; }
.publication-marks { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 210px), 1fr)); gap: 8px; }
.publication-marks button { width: 100%; display: grid; text-align: start; gap: 3px; padding: 8px 12px; white-space: normal; }
.publication-marks button[aria-pressed='true'] { box-shadow: inset 3px 0 var(--ink); border-color: var(--ink); }
.publication-marks span, .publication-calendar small { font-size: .82em; }
.publication-comparison { display: grid; gap: 8px; border-top: 1px solid var(--rule); padding-top: 12px; }
.publication-comparison p, .publication-content > p { margin: 0; }
.publication-desk summary { cursor: pointer; }
.publication-desk pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 20rem; overflow: auto;
  border: 1px solid var(--rule); padding: 12px; margin: 6px 0; font: inherit; }
.publication-check { display: flex; align-items: center; gap: 6px; }
.publication-columns, .publication-differences li { display: grid; grid-template-columns: 3rem repeat(2, minmax(0, 1fr)); gap: 8px; }
.publication-columns strong:first-child { grid-column: 2; }
.publication-differences li { padding: 7px 0; border-top: 1px solid var(--rule); overflow-wrap: anywhere; }
.publication-differences li[data-change]:not([data-change='same']) { background: color-mix(in srgb, var(--ink) 5%, var(--paper)); }
.publication-difference-kind { padding-inline-start: 4px; font-size: .82em; color: var(--pencil); }
.publication-mobile-label { display: none; }
.publication-rhythm input { width: 5.5rem; }
.publication-buffer { display: grid; grid-template-columns: minmax(4.5rem, .55fr) minmax(5rem, .8fr) repeat(2, minmax(0, 1fr));
  gap: 12px; margin: 0; padding: 12px; border-block: 1px solid var(--rule); }
.publication-buffer dt { font-size: .85em; color: var(--pencil); }
.publication-buffer dd { margin: 4px 0 0; overflow-wrap: anywhere; }
.publication-buffer div:nth-child(-n+2) dd { font-size: 1.4em; font-weight: 650; font-variant-numeric: tabular-nums; }
.publication-buffer button { text-align: start; white-space: normal; }
.publication-calendar li { display: grid; grid-template-columns: 7rem 1fr auto; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--rule); }
.publication-calendar time { font-variant-numeric: tabular-nums; }
.publication-mobile { width: calc(100% - 16px); max-height: 90dvh; padding: 12px; }
.publication-mobile :is(button, select, input:not([type='checkbox'])) { min-height: 42px; }
.publication-mobile .publication-buffer { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.publication-mobile .publication-columns { display: none; }
.publication-mobile .publication-differences li { grid-template-columns: minmax(0, 1fr); gap: 4px; padding: 8px; }
.publication-mobile .publication-difference-kind { padding: 0; }
.publication-mobile .publication-mobile-label { display: block; font-size: .8em; color: var(--pencil); }
@media (max-width: 560px) { .publication-calendar li { grid-template-columns: 6rem minmax(0, 1fr); } .publication-calendar small { grid-column: 2; } }
@media (min-width: 1120px) { .publication-desk:not(.publication-mobile) { margin-inline-start: 244px; } }
</style>
