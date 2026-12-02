<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import type { SavedSearchChapter } from './book-search'
import { activeChapters } from './chapter-flow'
import { normalizeBody } from './library'
import { copySection } from './publication'
import { findRescues, impactTextLimit, inspectRevision, matchesImpactQuote, paragraphKey, publishedBoundary,
  readExplanation, rescueParagraphs, rescueReasons, sameImpact, staleImpact } from './revision-impact'
import type { ImpactFinding, ImpactQuote, RescueParagraph, RevisionChange, SavedExplanation } from './revision-impact'
import type { WorkSnapshot } from './webdav'

const props = defineProps<{
  mobile?: boolean; state: () => Promise<WorkSnapshot>; chapter: (id: string) => Promise<SavedSearchChapter | null>
  jump: (chapter: SavedSearchChapter, range: { start: number; end: number }) => Promise<void>
  save: (record: SavedExplanation) => Promise<{ warning?: string }>
}>()
const emit = defineEmits<{ saved: [warning?: string] }>()
const dialog = ref<HTMLDialogElement>()
const heading = ref<HTMLElement>()
const reader = ref<HTMLTextAreaElement>()
const work = shallowRef<WorkSnapshot>()
const change = shallowRef<RevisionChange>()
type ReadingRescue = { after: ImpactQuote; destinationId: string; reason: string }
const comparison = shallowRef<ReadingRescue>()
const impacts = shallowRef<ImpactFinding[]>([])
const paragraphs = shallowRef<RescueParagraph[]>([])
const chosen = ref(0)
const side = ref<'before' | 'after'>('before')
const busy = ref(false)
const error = ref('')
const status = ref('')
const explanation = ref('')
const editingExplanation = ref(false)
const rescuesOpen = ref(false)
const boundary = ref(0)
const latest = ref(0)
const required = ref<string[]>([])
const forbidden = ref<string[]>([])
const allowed = shallowRef(new Set<string>())
const scopeChapter = ref('')
const sourceView = shallowRef<{ body: string; start: number; end: number; label: string }>()
let confirmChange: (() => Promise<void>) | undefined
let trigger: HTMLElement | undefined

const chapters = computed(() => work.value ? activeChapters(work.value) : [])
const byId = computed(() => new Map(chapters.value.map(({ id, title }, i) => [id, { title, number: i + 1 }])))
const people = computed(() => work.value?.characters?.people ?? [])
const saved = computed(() => work.value?.revisionExplanations ?? [])
const entries = computed(() => change.value || comparison.value ? impacts.value : saved.value.map((item) => ({ ...item, related: [] })))
const finding = computed(() => entries.value[chosen.value])
const marks = computed(() => finding.value ? saved.value.filter((row) => sameImpact(row, finding.value)) : [])
const published = computed(() => work.value ? publishedBoundary(work.value, comparison.value?.destinationId) : 0)
const results = computed(() => rescuesOpen.value && work.value && finding.value ? findRescues(work.value, finding.value, paragraphs.value,
  { boundary: boundary.value, latest: latest.value, required: required.value, forbidden: forbidden.value, allowed: allowed.value },
  comparison.value?.destinationId) : undefined)
const groups = computed(() => {
  const grouped = new Map<string, RescueParagraph[]>()
  for (const paragraph of paragraphs.value) {
    const rows = grouped.get(paragraph.chapterId) ?? []
    rows.push(paragraph)
    grouped.set(paragraph.chapterId, rows)
  }
  return grouped
})
const labels = { before: '改动前的出处', after: '受影响的后文' } as const
const sides = ['before', 'after'] as const
const claimLabels = { fact: '同事件的世界事实', belief: '人物所信', speech: '人物所说' } as const
const chapterLabel = (id: string) => byId.value.has(id) ? `第 ${byId.value.get(id)!.number} 章 · ${byId.value.get(id)!.title}` : '原章节不可用'
const personName = (id: string) => people.value.find((person) => person.id === id)?.name ?? '人物不可用'

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '改稿检查未能完成，请重试。' }
  finally { busy.value = false }
}

function select(index: number) {
  chosen.value = index
  side.value = 'before'
  editingExplanation.value = false
  explanation.value = status.value = ''
  latest.value = finding.value ? byId.value.get(finding.value.after.chapterId)?.number ?? chapters.value.length : chapters.value.length
}

function show(next?: RevisionChange, apply?: () => Promise<void>, from?: HTMLElement, read?: ReadingRescue) {
  if (!dialog.value || dialog.value.open) return
  trigger = from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
  confirmChange = apply
  work.value = undefined
  change.value = next
  comparison.value = read
  sourceView.value = undefined
  impacts.value = []
  required.value = []
  forbidden.value = []
  rescuesOpen.value = false
  scopeChapter.value = ''
  select(0)
  dialog.value.showModal()
  heading.value?.focus()
  return run(async () => {
    const snapshot = await props.state()
    const found = next ? await inspectRevision(snapshot, next) : []
    if (read) {
      const body = activeChapters(snapshot).find(({ id }) => id === read.after.chapterId)?.body
      const start = body?.indexOf(read.after.quote)
      const offset = start !== undefined && start === body?.lastIndexOf(read.after.quote) ? Math.max(0, start) : 0
      found.push({ kind: 'fact', before: read.after, after: { ...read.after, start: offset }, reason: read.reason, related: [] })
    }
    work.value = snapshot
    impacts.value = found
    paragraphs.value = []
    boundary.value = published.value
    select(0)
  })
}

async function showReadingRescue(read: ReadingRescue) {
  await show(undefined, undefined, undefined, read)
  if (finding.value) await openRescues()
}

function close() {
  dialog.value?.close()
  trigger?.focus({ preventScroll: true })
}

function back() {
  if (!dialog.value?.open) return false
  if (busy.value) return true
  if (sourceView.value) sourceView.value = undefined
  else close()
  return true
}

function confirm() {
  return run(async () => {
    if (!confirmChange || !work.value || !change.value) return
    const latestWork = await props.state()
    if (JSON.stringify(await inspectRevision(latestWork, change.value)) !== JSON.stringify(impacts.value)) throw new Error(staleImpact)
    await confirmChange()
    close()
  })
}

function openRescues() {
  return run(async () => {
    if (!work.value) return
    paragraphs.value = await rescueParagraphs(work.value)
    allowed.value = new Set(paragraphs.value.map(paragraphKey))
    rescuesOpen.value = true
  })
}

function allow(rows: RescueParagraph[], on: boolean) {
  const next = new Set(allowed.value)
  for (const row of rows) on ? next.add(paragraphKey(row)) : next.delete(paragraphKey(row))
  allowed.value = next
}

function mark() {
  return run(async () => {
    if (!finding.value || !work.value) return
    const { related: _related, ...item } = finding.value
    const record = readExplanation({ kind: item.kind, before: item.before, after: item.after, reason: item.reason,
      ...(item.next ? { next: item.next, factId: item.factId } : {}), ...(item.copyId ? { copyId: item.copyId } : {}),
      id: crypto.randomUUID(), explanation: normalizeBody(explanation.value).trim() })
    const result = await props.save(record)
    work.value = { ...work.value, revisionExplanations: [...saved.value, record] }
    editingExplanation.value = false
    explanation.value = ''
    status.value = '已保存合理解释。'
    emit('saved', result.warning)
  })
}

function readSource(source: ImpactQuote, copyId?: string) {
  return run(async () => {
    let start = source.start
    let body: string | undefined
    let label = chapterLabel(source.chapterId)
    if (copyId) {
      const copy = work.value?.publication?.find((item) => item.kind === 'copy' && item.id === copyId)
      body = copy?.kind === 'copy' ? copySection(copy, source.chapterId)?.body : undefined
      start = body?.indexOf(source.quote) ?? -1
      if (start !== body?.lastIndexOf(source.quote)) start = -1
      label += ` · 已发留版 ${copyId}`
    } else {
      body = (await props.chapter(source.chapterId))?.body
      if (!body || !matchesImpactQuote(body, source)) {
        const version = work.value?.history?.find((entry) => entry.chapterId === source.chapterId && matchesImpactQuote(entry.body, source))
        body = version?.body
        label += ' · 历史正文'
      }
    }
    if (body === undefined || start < 0) throw new Error('当前正文的出处已变化，可继续核对保存时的摘录。')
    sourceView.value = { body, start, end: start + source.quote.length, label }
    await nextTick()
    reader.value?.focus()
    reader.value?.setSelectionRange(start, start + source.quote.length)
  })
}

function jump(source: ImpactQuote) {
  return run(async () => {
    const chapter = await props.chapter(source.chapterId)
    if (!chapter || !matchesImpactQuote(chapter.body, source)) throw new Error(staleImpact)
    dialog.value?.close()
    try { await props.jump(chapter, { start: source.start, end: source.start + source.quote.length }) }
    catch (failure) { dialog.value?.showModal(); throw failure }
  })
}

defineExpose({ show, back, showReadingRescue })
</script>

<template>
  <dialog ref="dialog" class="revision-dialog" :class="{ 'revision-mobile': mobile }" aria-labelledby="revision-impact-heading"
    @cancel.prevent="back">
    <header class="revision-heading">
      <h2 id="revision-impact-heading" ref="heading" tabindex="-1">{{ comparison ? '对照稿的补救位置' : change?.kind === 'scene' ? '试删场景' : change?.kind === 'fact' ? '改事实前检查' : '改稿影响' }}</h2>
      <button type="button" :disabled="busy" @click="back">{{ sourceView ? '返回影响项' : '关闭' }}</button>
    </header>
    <p v-if="error" class="revision-error" role="alert">{{ error }}</p>
    <p v-if="busy && !work" role="status">正在核对正文与出处…</p>
    <template v-if="sourceView">
      <h3>{{ sourceView.label }}</h3>
      <textarea ref="reader" class="revision-reader" aria-label="原章正文" readonly :value="sourceView.body" />
    </template>
    <template v-else-if="work">
      <p v-if="change?.kind === 'scene'">请核对拟删正文选区。确认后只从当前草稿删去这段。<br />已发留版仍可回读。</p>
      <p v-else-if="change?.kind === 'fact'">拟改世界事实为「{{ change.next }}」。</p>
      <p v-else-if="!entries.length">尚无已标记的合理解释。选中正文场景可试删，或从「证词与事实」更正世界事实。</p>
      <p v-if="change && !entries.length">本次没有找到能用原文核对的后文依赖。仍可回读拟改出处。</p>
      <div v-if="change && !entries.length" class="revision-actions">
        <button type="button" :disabled="busy" @click="readSource(change.kind === 'scene' ? change.source : change.fact.evidence)">回读改动出处</button>
      </div>
      <label v-if="entries.length > 1" class="revision-label">影响项
        <select :value="chosen" :disabled="busy" @change="select(Number(($event.target as HTMLSelectElement).value))">
          <option v-for="(item, i) in entries" :key="i" :value="i">{{ chapterLabel(item.after.chapterId) }} · {{ item.after.quote.slice(0, 42) }}</option>
        </select>
      </label>
      <template v-if="finding">
        <p class="revision-reason">{{ finding.reason }}</p>
        <blockquote v-if="comparison">{{ comparison.after.quote }}</blockquote>
        <div v-if="mobile && !comparison" class="revision-actions" role="group" aria-label="切换前后摘录">
          <button v-for="key in sides" :key="key" type="button" :aria-pressed="side === key" @click="side = key">{{ labels[key] }}</button>
        </div>
        <div v-if="!comparison" class="revision-excerpts">
          <section v-for="key in sides" v-show="!mobile || side === key" :key="key" :aria-label="labels[key]" class="revision-excerpt">
            <h3>{{ labels[key] }}</h3>
            <p>{{ chapterLabel(finding[key].chapterId) }}</p>
            <blockquote>{{ finding[key].quote }}</blockquote>
            <div class="revision-actions">
              <button type="button" :disabled="busy" @click="readSource(finding[key])">回读{{ key === 'before' ? '前文' : '后文' }}原句</button>
              <button v-if="key === 'before' && finding.copyId" type="button" :disabled="busy" @click="readSource(finding.before, finding.copyId)">回读已发留版</button>
            </div>
          </section>
        </div>
        <details v-if="finding.related.length" class="revision-related">
          <summary>核对同事件的证词</summary>
          <p v-for="item in finding.related" :key="item.id">{{ claimLabels[item.kind] }}<template v-if="item.kind !== 'fact'"> · {{ personName(item.personId) }}</template>：{{ item.text }}</p>
        </details>
        <div v-for="item in comparison ? [] : marks" :key="item.id" class="revision-mark">
          <strong>合理解释</strong><p>{{ item.explanation }}</p>
        </div>
        <div v-if="!editingExplanation && !comparison" class="revision-actions">
          <button type="button" :disabled="busy" @click="editingExplanation = true">标记合理解释</button>
          <button v-if="!rescuesOpen" type="button" :disabled="busy" @click="openRescues">查找补救位置</button>
        </div>
        <form v-else-if="!comparison" class="revision-mark" @submit.prevent="mark">
          <label class="revision-label">合理解释<textarea v-model="explanation" required :maxlength="impactTextLimit" rows="3" /></label>
          <div class="revision-actions">
            <button type="submit" :disabled="busy || !explanation.trim()">保存合理解释</button>
            <button type="button" :disabled="busy" @click="editingExplanation = false">取消标记</button>
          </div>
        </form>
        <p v-if="status" role="status">{{ status }}</p>
        <section v-if="results" class="revision-rescue" aria-label="补救位置">
          <h3>补救位置</h3>
          <div class="revision-limits">
            <label class="revision-label">已发边界
              <select v-model.number="boundary" :disabled="busy" aria-label="已发边界">
                <option v-if="!published" :value="0">尚未发章</option>
                <option v-for="(chapter, i) in chapters.slice(Math.max(0, published - 1))" :key="chapter.id"
                  :value="i + Math.max(1, published)">{{ chapterLabel(chapter.id) }}</option>
              </select>
            </label>
            <label class="revision-label">最晚揭晓章
              <select v-model.number="latest" :disabled="busy" aria-label="最晚揭晓章">
                <option v-for="(chapter, i) in chapters" :key="chapter.id" :value="i + 1">{{ chapterLabel(chapter.id) }}</option>
              </select>
            </label>
          </div>
          <details class="revision-scope">
            <summary>可改章段 · 已选 {{ allowed.size }} 段</summary>
            <div class="revision-actions">
              <button type="button" @click="allow(paragraphs, true)">全选章段</button>
              <button type="button" @click="allow(paragraphs, false)">清空可改范围</button>
            </div>
            <div v-for="[id, rows] in groups" :key="id" class="revision-scope-row">
              <label><input type="checkbox" :checked="rows.every((item) => allowed.has(paragraphKey(item)))"
                :indeterminate="rows.some((item) => allowed.has(paragraphKey(item))) && !rows.every((item) => allowed.has(paragraphKey(item)))"
                @change="allow(rows, ($event.target as HTMLInputElement).checked)" />{{ chapterLabel(id) }}</label>
              <button type="button" :aria-expanded="scopeChapter === id" @click="scopeChapter = scopeChapter === id ? '' : id">{{ scopeChapter === id ? '收起段落' : '选具体段落' }}</button>
              <div v-if="scopeChapter === id" class="revision-paragraphs">
                <label v-for="item in rows" :key="item.start"><input type="checkbox" :checked="allowed.has(paragraphKey(item))"
                  @change="allow([item], ($event.target as HTMLInputElement).checked)" />第 {{ item.number }} 段 · {{ item.quote.slice(0, 72) }}</label>
              </div>
            </div>
          </details>
          <div v-if="people.length" class="revision-limits">
            <details><summary>须在场{{ required.length ? ` · ${required.map(personName).join('、')}` : '' }}</summary>
              <label v-for="person in people" :key="person.id"><input v-model="required" type="checkbox" :value="person.id" />{{ person.name }}</label>
            </details>
            <details><summary>不能在场{{ forbidden.length ? ` · ${forbidden.map(personName).join('、')}` : '' }}</summary>
              <label v-for="person in people" :key="person.id"><input v-model="forbidden" type="checkbox" :value="person.id" />{{ person.name }}</label>
            </details>
          </div>
          <p class="revision-basis">在场按定位到该段的场景名单和出场登记判断。</p>
          <p role="status"><strong>{{ results.candidates.length ? `${results.candidates.length} 个可补段落` : '没有符合条件的补救位置' }}</strong></p>
          <p v-if="results.conflicts.length" class="revision-error">{{ results.conflicts.map(personName).join('、') }}同时被设为须在场和不能在场。</p>
          <details v-if="results.excluded.size" :open="!results.candidates.length">
            <summary>排除原因</summary>
            <ul class="revision-exclusions"><li v-for="[reason, count] in results.excluded" :key="reason">{{ rescueReasons[reason] }} · {{ count }} 段</li></ul>
          </details>
          <article v-for="item in results.candidates" :key="paragraphKey(item)" class="revision-candidate">
            <h4>{{ chapterLabel(item.chapterId) }} · 第 {{ item.number }} 段</h4>
            <p v-if="item.before" class="revision-context">{{ item.before }}</p>
            <blockquote>{{ item.quote }}</blockquote>
            <p v-if="item.after" class="revision-context">{{ item.after }}</p>
            <p>改动代价 · 补写 1 个段落，比现有后文{{ item.chaptersEarly ? `提前 ${item.chaptersEarly} 章交代` : '在同章提前交代' }}。</p>
            <p v-if="item.people.length">已登记在场 · {{ item.people.map(personName).join('、') }}</p>
            <button type="button" :disabled="busy" @click="jump(item)">跳到可补原段</button>
          </article>
        </section>
      </template>
      <footer v-if="change" class="revision-actions revision-footer">
        <button type="button" :disabled="busy" @click="close">{{ change.kind === 'scene' ? '取消试删' : '返回事实编辑' }}</button>
        <button type="button" :disabled="busy" @click="confirm">{{ change.kind === 'scene' ? '确认从当前草稿删除' : '确认保存事实' }}</button>
      </footer>
    </template>
  </dialog>
</template>

<style scoped>
.revision-dialog { width: min(850px, calc(100% - 36px)); max-height: calc(100% - 32px); padding: 0 20px 20px;
  color: var(--ink, #262b29); background: var(--paper, #f9f7ef); border: 1px solid var(--line, #c5c1b2); border-radius: 8px; }
.revision-dialog::backdrop { background: #242a28a6; }
.revision-mobile { width: calc(100% - 16px); max-height: calc(100% - 18px); padding: 0 13px 14px; }
.revision-heading { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 12px 0; background: inherit; border-bottom: 1px solid var(--line, #c5c1b2); }
.revision-heading h2 { margin: 0; font-size: 1.16rem; }
h3, h4 { margin: 0; font-size: 1rem; }
p { margin: .55em 0; }
button { cursor: pointer; }
button[aria-pressed="true"], .revision-footer button:last-child { font-weight: 700; border-color: currentColor; }
.revision-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
.revision-excerpts, .revision-limits { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 10px 0; }
.revision-mobile .revision-excerpts, .revision-mobile .revision-limits { grid-template-columns: minmax(0, 1fr); }
.revision-excerpt, .revision-candidate { border: 1px solid var(--line, #c5c1b2); padding: 11px 13px; min-width: 0; }
blockquote { margin: 8px 0; padding-inline-start: 10px; border-inline-start: 2px solid currentColor;
  white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.62; }
.revision-reason { overflow-wrap: anywhere; }
.revision-label { display: grid; gap: 5px; min-width: 0; }
.revision-label select, .revision-label textarea { min-width: 0; width: 100%; }
.revision-mark, .revision-rescue, .revision-footer { border-top: 1px solid var(--line, #c5c1b2); padding-top: 10px; margin-top: 12px; }
.revision-mark p { white-space: pre-wrap; overflow-wrap: anywhere; }
.revision-scope, .revision-related { padding: 5px 0; }
.revision-scope-row { margin: 5px 0; display: flex; flex-wrap: wrap; gap: 5px 10px; align-items: center; }
.revision-paragraphs { flex: 0 0 100%; padding-inline-start: 16px; }
.revision-paragraphs label, .revision-limits details label { display: block; }
.revision-context, .revision-basis { font-size: .9em; }
.revision-context { white-space: pre-wrap; overflow-wrap: anywhere; }
.revision-candidate { margin: 8px 0; }
.revision-error { color: var(--danger, #922d2d); }
.revision-reader { width: 100%; min-height: 44vh; white-space: pre-wrap; font: inherit; resize: vertical; }
.revision-mobile button, .revision-mobile summary { min-height: 36px; }
</style>
