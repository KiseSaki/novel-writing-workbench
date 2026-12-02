<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { normalizeBody } from './library'
import type { TitledItem } from './library'
import type { SavedSearchChapter } from './book-search'
import {
  chineseCorrections, deskExcerpt, deskPosition, editedDeskText, literalDeskHits, readDeskRecord, referenceId, referenceKinds, validDeskText, wordKinds,
} from './writing-desk'
import type { Correction, DeskApi, DeskChange, DeskChapter, DeskEdits, DeskHit, DeskRecord, DeskReference, DeskWord, ReferenceKind, WordKind } from './writing-desk'

type Tool = 'reference' | 'proof' | 'input' | 'replace'
type Scope = 'chapter' | 'selected' | 'work'
type Selection = { body: string; start: number; end: number }
type Match = { hit: DeskHit; enabled: boolean; excerpt: ReturnType<typeof deskExcerpt> }
type MatchChapter = { chapter: SavedSearchChapter; matches: Match[] }

const props = defineProps<{
  api: DeskApi; mobile?: boolean; workId: string; chapterId: string; blocked?: boolean
  manuscript: () => HTMLTextAreaElement | null | undefined
  current: () => { body: string; revision: number }
  prepare: () => Promise<boolean>
  inputReady: () => boolean
  commit: (changes: DeskChange[], edits: DeskEdits, undo: boolean) => Promise<DeskChange[]>
}>()
const emit = defineEmits<{ visibility: [visible: boolean]; saved: [warning?: string] }>()
const tabs = { reference: '固定参考', proof: '中文纠错', input: '词典与快捷输入', replace: '查找替换' } as const
const punctuation = ['，', '。', '、', '？', '！', '；', '：', '……', '——', '“”', '《》'] as const
const visible = ref(false)
const tool = ref<Tool>('reference')
const busy = ref(false)
const notice = ref('')
const records = ref<DeskRecord[]>([])
const chapters = ref<DeskChapter[]>([])
const materials = ref<TitledItem[]>([])
const personNames = ref<string[]>([])
const references = computed(() => records.value.filter((record): record is DeskReference => record.kind === 'reference'))
const words = computed(() => records.value.filter((record): record is DeskWord => record.kind === 'word'))
const active = ref<DeskReference>()
const reference = ref<HTMLTextAreaElement>()
const referenceBody = ref('')
const referenceComposing = ref(false)
const referenceDirty = computed(() => !!active.value && (referenceComposing.value || referenceBody.value !== active.value.body))
const discard = ref(false)
const picking = ref(false)
const sourceKind = ref<ReferenceKind>('chapter')
const sourceId = ref('')
const target = ref<'manuscript' | 'reference'>('manuscript')
const sourceOptions = computed(() => sourceKind.value === 'material' ? materials.value : chapters.value)
const word = ref('')
const group = ref<WordKind>('term')
const approve = ref(false)

const correction = ref<{ scope: Selection; revision: number; hits: Correction[] }>()
const providedSelection = ref<Selection>()
const query = ref('')
const replacement = ref('')
const range = ref<Scope>('chapter')
const selected = ref<string[]>([])
const preview = ref<MatchChapter[]>()
const marked = computed(() => (preview.value ?? []).reduce((sum, { matches }) => sum + matches.filter((match) => match.enabled).length, 0))
const undoBatch = ref<{ changes: DeskChange[]; edits: DeskEdits }>()

function selection() {
  const field = props.manuscript()
  if (!field || field.selectionStart === field.selectionEnd) return
  return { body: field.value, start: field.selectionStart, end: field.selectionEnd }
}

function show() {
  visible.value = true
  emit('visibility', true)
}

function focusManuscript() {
  const field = props.manuscript()
  if (!field) return
  const position = { selectionStart: field.selectionStart, selectionEnd: field.selectionEnd, scrollTop: field.scrollTop }
  const direction = field.selectionDirection
  target.value = 'manuscript'
  field.focus({ preventScroll: true })
  field.setSelectionRange(position.selectionStart, position.selectionEnd, direction)
  void nextTick(() => { if (document.activeElement === field) field.scrollTop = position.scrollTop })
}

function close(force = false) {
  if (!visible.value) return false
  if (busy.value) return true
  if (!force && referenceDirty.value) {
    discard.value = true
    notice.value = '参考草稿还有改动。请保存或确认放弃后收起。'
    return true
  }
  referenceBody.value = active.value?.body ?? ''
  visible.value = discard.value = false
  emit('visibility', false)
  focusManuscript()
  return true
}

function resetChapter() {
  active.value = undefined
  referenceBody.value = ''
  referenceComposing.value = false
  providedSelection.value = undefined
  correction.value = undefined
  preview.value = undefined
  selected.value = []
  query.value = replacement.value = ''
  range.value = 'chapter'
  target.value = 'manuscript'
  if (visible.value) {
    visible.value = false
    emit('visibility', false)
  }
}

watch(() => props.chapterId, resetChapter)
watch(() => props.workId, () => { undoBatch.value = undefined; resetChapter() })
watch([query, replacement, range, selected], () => { preview.value = undefined })
watch(sourceKind, () => { sourceId.value = '' })
watch(group, (value) => { if (value === 'phrase') approve.value = false })

async function perform(action: () => Promise<void>) {
  if (busy.value || props.blocked) return
  notice.value = ''
  busy.value = true
  try { await action() }
  catch (error) {
    const message = error instanceof Error ? error.message : (error as { message?: string })?.message
    notice.value = message?.replace(/^Error invoking remote method '[^']+': Error: /u, '') || '案头暂时无法读写，请重试。'
  } finally { busy.value = false }
}

function chooseReference(record: DeskReference | undefined) {
  active.value = record
  referenceBody.value = record?.body ?? ''
  picking.value = !record
  if (!record) target.value = 'manuscript'
}

async function open(mode: Tool = 'reference', fromSelection = false) {
  if (busy.value || props.blocked || !props.inputReady()) return
  const picked = fromSelection ? selection() : undefined
  if (fromSelection && !picked) return
  if (mode === 'proof') providedSelection.value = picked
  if (mode === 'replace' && picked) {
    query.value = picked.body.slice(picked.start, picked.end)
    range.value = 'chapter'
  }
  const first = !visible.value
  show()
  tool.value = mode
  discard.value = false
  if (first) {
    const { api, workId, chapterId } = props
    await perform(async () => {
      const previous = active.value?.id
      const [saved, scope, sources, people] = await Promise.all([
        api.records(), api.chapters(), api.materials(), api.people(),
      ])
      if (props.workId !== workId || props.chapterId !== chapterId) return
      records.value = saved
      chapters.value = scope
      materials.value = sources
      personNames.value = people
      chooseReference(references.value.find(({ id }) => id === previous) ?? references.value[0])
    })
  }
  if (!picked) return
  if (mode === 'proof') await checkCorrections()
  if (mode === 'replace') await previewMatches()
}

function switchTool(mode: Tool) {
  tool.value = mode
  discard.value = false
  notice.value = ''
  if (mode === 'proof' && providedSelection.value) {
    providedSelection.value = undefined
    correction.value = undefined
  }
}

function updateRecord(record: DeskRecord) {
  records.value = [...records.value.filter(({ id }) => id !== record.id), record]
}

function pin() {
  return perform(async () => {
    const { api, workId } = props
    const source = sourceOptions.value.find(({ id }) => id === sourceId.value)
    if (!source) return
    const id = referenceId(sourceKind.value, source.id)
    const existing = references.value.find((record) => record.id === id)
    if (existing) { chooseReference(existing); return }
    const record: DeskReference = { id, kind: 'reference', sourceId: source.id, source: sourceKind.value,
      title: source.title, body: await api.source(sourceKind.value, source.id) }
    if (props.workId !== workId) return
    const result = await api.write(record, null)
    updateRecord(record)
    chooseReference(record)
    emit('saved', result.dailyBackupWarning)
  })
}

function saveReference() {
  return perform(async () => {
    const expected = active.value
    if (!expected || referenceComposing.value || !referenceDirty.value) return
    const record = { ...expected, body: normalizeBody(referenceBody.value) }
    const result = await props.api.write(record, expected)
    updateRecord(record)
    active.value = record
    discard.value = false
    notice.value = '参考草稿已保存。'
    emit('saved', result.dailyBackupWarning)
  })
}

function selectTarget(next: typeof target.value) {
  if (referenceComposing.value || !props.inputReady()) return
  if (next === 'manuscript') { focusManuscript(); return }
  if (!reference.value) return
  target.value = 'reference'
  reference.value.focus({ preventScroll: true })
}

function manuscriptFocused() { target.value = 'manuscript' }

function insert(value: string) {
  if (busy.value || props.blocked || referenceComposing.value || !props.inputReady()) return
  const inReference = target.value === 'reference' && active.value
  const field = inReference ? reference.value : props.manuscript()
  if (!field || field.readOnly) return
  const at = field.selectionEnd
  // 保留已选文字。插入从选区末尾开始。
  field.setRangeText(value, at, at, 'end')
  field.dispatchEvent(new Event('input', { bubbles: true }))
  if (inReference) {
    tool.value = 'reference'
    void nextTick(() => field.focus({ preventScroll: true }))
  } else focusManuscript()
}

function saveWord() {
  return perform(async () => {
    const text = word.value.trim()
    const expected = words.value.find((item) => item.text === text && item.group === group.value) ?? null
    if (expected) {
      if (approve.value && !expected.approved) await writeWord({ ...expected, approved: true }, expected)
    } else {
      const record = readDeskRecord({ id: crypto.randomUUID(), kind: 'word', group: group.value, text, approved: approve.value })
      if (record.kind === 'word') await writeWord(record, null)
    }
    word.value = ''
    approve.value = false
    notice.value = '已加入本书' + (group.value === 'phrase' ? '短语。' : '词典。')
  })
}

async function writeWord(record: DeskWord, expected: DeskWord | null) {
  const result = await props.api.write(record, expected)
  updateRecord(record)
  correction.value = undefined
  emit('saved', result.dailyBackupWarning)
}

function toggleApproval(event: Event, word: DeskWord) {
  // 写入确认后再显示新的白名单状态，失败时保留原状态。
  const input = event.target as HTMLInputElement
  input.checked = word.approved
  return perform(() => writeWord({ ...word, approved: !word.approved }, word))
}

function checkCorrections() {
  return perform(async () => {
    if (!await props.prepare()) throw new Error('请先确认输入并保存当前正文。')
    const current = props.current()
    const scope = providedSelection.value ?? { body: current.body, start: 0, end: current.body.length }
    if (scope.body !== current.body) throw new Error('正文已变化，请重新选中文字后检查。')
    correction.value = { scope, revision: current.revision, hits: chineseCorrections(scope.body, words.value, scope.start, scope.end) }
  })
}

function accept(hit: Correction) {
  return perform(async () => {
    const viewed = correction.value
    if (!viewed) return
    const { body, start, end } = viewed.scope
    const after = editedDeskText(body, [hit])
    const changes = await props.commit([{ chapterId: props.chapterId, revision: viewed.revision, before: body, after }],
      new Map([[props.chapterId, [hit]]]), false)
    const delta = hit.text.length - (hit.end - hit.start)
    const scope = { body: after, start, end: end + delta }
    if (providedSelection.value) providedSelection.value = scope
    correction.value = { scope, revision: changes[0]!.revision, hits: viewed.hits.flatMap((old) => {
      if (old.end <= hit.start) return [old]
      return old.start >= hit.end ? [{ ...old, start: old.start + delta, end: old.end + delta }] : []
    }) }
    notice.value = '已采纳一处。'
  })
}

function ignore(hit: Correction) {
  if (correction.value) correction.value.hits = correction.value.hits.filter((item) => item !== hit)
}

function previewMatches() {
  return perform(async () => {
    preview.value = undefined
    const term = normalizeBody(query.value), text = normalizeBody(replacement.value)
    if (!term || !validDeskText(term) || !validDeskText(text)) throw new Error('请输入有效的查找和替换文字。')
    const scope = range.value, chosen = new Set(selected.value)
    if (scope === 'selected' && !chosen.size) throw new Error('请先选择章节。')
    if (!await props.prepare()) throw new Error('请先确认输入并保存当前正文。')
    const chapters = await props.api.search(term)
    preview.value = chapters.filter((chapter) => scope === 'work' ||
      (scope === 'chapter' ? chapter.chapterId === props.chapterId : chosen.has(chapter.chapterId))).map((chapter) => ({
      chapter, matches: literalDeskHits(chapter.body, term, text).map((hit) => ({
        hit, enabled: text !== term, excerpt: deskExcerpt(chapter.body, hit.start, hit.end),
      })),
    }))
  })
}

function applyReplacement() {
  return perform(async () => {
    const edits: DeskEdits = new Map()
    const changes = (preview.value ?? []).flatMap(({ chapter, matches }) => {
      const hits = matches.filter(({ enabled, hit }) => enabled && hit.text !== hit.original).map(({ hit }) => hit)
      if (!hits.length) return []
      edits.set(chapter.chapterId, hits)
      return [{ chapterId: chapter.chapterId, revision: chapter.revision, before: chapter.body, after: editedDeskText(chapter.body, hits) }]
    })
    if (!changes.length) return
    const count = marked.value
    const saved = await props.commit(changes, edits, false)
    undoBatch.value = { edits, changes: saved.map(({ chapterId, revision, before, after }) => ({ chapterId, revision, before: after, after: before })) }
    preview.value = undefined
    notice.value = '已替换 ' + count + ' 处，可撤回本批。'
  })
}

function undo() {
  return perform(async () => {
    const batch = undoBatch.value
    if (!batch) return
    await props.commit(batch.changes, batch.edits, true)
    undoBatch.value = undefined
    preview.value = undefined
    notice.value = '已撤回本批替换。'
  })
}

function closeFromKey(event: KeyboardEvent) {
  if (!event.isComposing && !referenceComposing.value && event.keyCode !== 229) {
    event.stopPropagation()
    event.preventDefault()
    close()
  }
}

defineExpose({ open, close, manuscriptFocused, hasDraft: () => referenceDirty.value, isBusy: () => busy.value })
</script>

<template>
  <aside v-show="visible" class="writing-desk" :class="{ 'is-mobile': mobile }" aria-label="写作案头"
    @keydown.esc="closeFromKey">
    <div class="desk-bar">
      <nav aria-label="案头工具">
        <button v-for="(name, mode) in tabs" :key="mode" type="button" :aria-pressed="tool === mode"
          :disabled="busy || blocked" @click="switchTool(mode)">{{ name }}</button>
      </nav>
      <button type="button" aria-label="收起写作案头" :disabled="busy" @pointerdown.prevent @click="close()">收起</button>
    </div>
    <div v-if="notice || discard" class="desk-notice">
      <p v-if="notice" role="status">{{ notice }}</p>
      <button v-if="discard" type="button" :disabled="referenceComposing" @pointerdown.prevent @click="close(true)">放弃参考改动并收起</button>
    </div>

    <section v-show="tool === 'reference'" class="desk-reference" aria-label="固定参考">
      <div v-if="picking || references.length > 1 || !active" class="desk-source-picker">
        <label v-if="references.length">已存参考
          <select aria-label="已存参考" :value="active?.id ?? ''" :disabled="busy || referenceDirty"
            @change="chooseReference(references.find(({ id }) => id === ($event.target as HTMLSelectElement).value))">
            <option value="">选择参考</option>
            <option v-for="entry in references" :key="entry.id" :value="entry.id">{{ referenceKinds[entry.source] }}／{{ entry.title }}</option>
          </select>
        </label>
        <template v-if="picking || !active">
          <label>来源类型 <select v-model="sourceKind" :disabled="busy">
            <option v-for="(label, kind) in referenceKinds" :key="kind" :value="kind">{{ label }}</option>
          </select></label>
          <label>选取来源 <select v-model="sourceId" :disabled="busy">
            <option value="">{{ sourceOptions.length ? '请选择' : '暂无此类资料' }}</option>
            <option v-for="entry in sourceOptions" :key="entry.id" :value="entry.id">{{ 'volume' in entry ? entry.volume + '／' : '' }}{{ entry.title }}</option>
          </select></label>
          <button type="button" :disabled="busy || blocked || referenceDirty || !sourceId" @click="pin">固定为参考</button>
        </template>
      </div>
      <div v-if="active" class="desk-reference-heading">
        <p :title="active.title"><strong>{{ active.title }}</strong> <small>{{ referenceKinds[active.source] }}</small></p>
        <button v-if="!picking" type="button" :disabled="busy || blocked || referenceDirty" @click="picking = true">换参考</button>
        <button type="button" :disabled="busy || blocked || referenceComposing || !referenceDirty" @pointerdown.prevent @click="saveReference">保存参考</button>
      </div>
      <div v-if="active" class="desk-target" role="group" aria-label="编辑目标">
        <button type="button" :aria-pressed="target === 'manuscript'" @pointerdown.prevent @click="selectTarget('manuscript')">编辑正文</button>
        <button type="button" :aria-pressed="target === 'reference'" @pointerdown.prevent @click="selectTarget('reference')">编辑参考</button>
      </div>
      <textarea v-if="active" ref="reference" v-model="referenceBody" class="desk-reference-text" aria-label="参考草稿"
        :readonly="busy || blocked" spellcheck="false" @focus="target = 'reference'"
        @compositionstart="referenceComposing = true" @compositionend="referenceComposing = false"
        @keydown.ctrl.s.prevent.stop="saveReference()" @keydown.meta.s.prevent.stop="saveReference()"></textarea>
    </section>

    <section v-show="tool === 'proof'" class="desk-tool" aria-label="中文纠错结果">
      <div class="desk-controls">
        <button type="button" :disabled="busy || blocked" @click="checkCorrections">{{ providedSelection ? '检查选中文字' : '检查本章正文' }}</button>
        <button v-if="providedSelection" type="button" :disabled="busy || blocked"
          @click="providedSelection = undefined; checkCorrections()">改查整章</button>
      </div>
      <p v-if="correction && !correction.hits.length" role="status">当前范围没有待处理的建议。</p>
      <article v-for="hit in correction?.hits ?? []" :key="hit.category + hit.start + ':' + hit.end" class="desk-finding">
        <p class="desk-sentence">{{ deskExcerpt(correction!.scope.body, hit.start, hit.end).before }}<mark>{{ hit.original }}</mark>{{ deskExcerpt(correction!.scope.body, hit.start, hit.end).after }}</p>
        <p class="desk-note">{{ hit.category }} · 建议改为「{{ hit.text }}」。{{ hit.explanation }}</p>
        <div class="desk-controls">
          <button type="button" :aria-label="'采纳 ' + hit.text" :disabled="busy || blocked" @click="accept(hit)">采纳</button>
          <button type="button" :aria-label="'忽略 ' + hit.original" :disabled="busy" @click="ignore(hit)">忽略</button>
        </div>
      </article>
    </section>

    <section v-show="tool === 'input'" class="desk-tool" aria-label="本书词典与快捷输入">
      <form class="desk-word-form" @submit.prevent="saveWord">
        <label>类别 <select v-model="group" :disabled="busy || blocked">
          <option v-for="(name, kind) in wordKinds" :key="kind" :value="kind">{{ name }}</option>
        </select></label>
        <label>词条 <input v-model="word" maxlength="160" :list="group === 'person' ? 'desk-people' : undefined" :disabled="busy || blocked"></label>
        <datalist id="desk-people"><option v-for="name in personNames" :key="name" :value="name" /></datalist>
        <label v-if="group !== 'phrase'" class="desk-check"><input v-model="approve" type="checkbox" :disabled="busy || blocked"> 加入纠错白名单</label>
        <button type="submit" :disabled="busy || blocked || !word.trim()">{{ group === 'phrase' ? '添加短语' : '添加词条' }}</button>
      </form>
      <div class="desk-controls" role="group" aria-label="快捷输入目标">
        <button type="button" :aria-pressed="target === 'manuscript'" @pointerdown.prevent @click="target = 'manuscript'">输入到正文</button>
        <button v-if="active" type="button" :aria-pressed="target === 'reference'" @pointerdown.prevent @click="target = 'reference'">输入到参考</button>
      </div>
      <div class="desk-insert-list" aria-label="常用标点">
        <button v-for="value in punctuation" :key="value" type="button" :aria-label="'插入 ' + value"
          :disabled="busy || blocked" @pointerdown.prevent @click="insert(value)">{{ value }}</button>
      </div>
      <ul v-if="words.length" class="desk-words">
        <li v-for="entry in words" :key="entry.id">
          <span>{{ wordKinds[entry.group] }}</span>
          <button type="button" :aria-label="'插入 ' + entry.text" :disabled="busy || blocked"
            @pointerdown.prevent @click="insert(entry.text)">{{ entry.text }}</button>
          <span v-if="entry.pronunciation">读作 {{ entry.pronunciation }}</span>
          <label v-if="entry.group !== 'phrase'" class="desk-check"><input type="checkbox" :checked="entry.approved" :disabled="busy || blocked"
            :aria-label="entry.text + ' 白名单'" @change="toggleApproval($event, entry)">白名单</label>
        </li>
      </ul>
    </section>

    <section v-show="tool === 'replace'" class="desk-tool" aria-label="查找替换">
      <form class="desk-replace-form" @submit.prevent="previewMatches">
        <label>查找 <textarea v-model="query" rows="1" :disabled="busy || blocked"></textarea></label>
        <label>替换为 <textarea v-model="replacement" rows="1" :disabled="busy || blocked"></textarea></label>
        <label>查找范围 <select v-model="range" :disabled="busy || blocked">
          <option value="chapter">本章</option><option value="selected">选定章节</option><option value="work">全书</option>
        </select></label>
        <fieldset v-if="range === 'selected'" class="desk-chapter-picker" :disabled="busy || blocked">
          <legend>选择章节</legend>
          <label v-for="chapter in chapters" :key="chapter.id" class="desk-check">
            <input v-model="selected" type="checkbox" :value="chapter.id"> {{ chapter.volume }}／{{ chapter.title }}
          </label>
        </fieldset>
        <div class="desk-controls">
          <button type="submit" :disabled="busy || blocked || !query">预览命中</button>
          <button v-if="undoBatch" type="button" :disabled="busy || blocked" @click="undo">撤回本批替换</button>
        </div>
      </form>
      <template v-if="preview">
        <p v-if="!preview.length" role="status">这个范围没有匹配项。</p>
        <template v-else>
          <div class="desk-controls desk-apply">
            <button type="button" :disabled="busy || blocked || !marked" @click="applyReplacement">替换选中的 {{ marked }} 处</button>
            <span role="status">共 {{ preview.reduce((sum, row) => sum + row.matches.length, 0) }} 处</span>
          </div>
          <section v-for="{ chapter, matches } in preview" :key="chapter.chapterId" class="desk-finding">
            <h3>{{ chapter.volumeTitle }}／{{ chapter.chapterTitle }}</h3>
            <label v-for="({ hit, excerpt }, index) in matches" :key="hit.start" class="desk-match">
              <input v-model="matches[index]!.enabled" type="checkbox" :disabled="busy || blocked || hit.text === hit.original"
                :aria-label="chapter.chapterTitle + ' 第 ' + (index + 1) + ' 处'">
              <span><span class="desk-sentence">{{ excerpt.before }}<mark>{{ hit.original }}</mark>{{ excerpt.after }}</span>
                <small>替换为「{{ hit.text }}」</small></span>
            </label>
          </section>
        </template>
      </template>
    </section>
  </aside>
</template>

<style scoped>
.writing-desk {
  display: flex;
  flex: 0 1 clamp(265px, 40%, 520px);
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-inline-start: 1px solid var(--rule);
  background: var(--field);
  color: var(--ink);
  padding: 12px;
  gap: 8px;
}
.writing-desk.is-mobile {
  flex: 0 0 50%;
  border-inline-start: 0;
  border-block-start: 1px solid var(--annotation);
  padding: 4px 10px 8px;
  gap: 4px;
}
.desk-bar, .desk-bar nav, .desk-target, .desk-controls, .desk-insert-list, .desk-reference-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.desk-bar { justify-content: space-between; flex-wrap: nowrap; }
.desk-bar nav { min-width: 0; flex-wrap: nowrap; overflow: auto; padding: 3px; }
.desk-bar button, .desk-target button { white-space: nowrap; }
.desk-reference, .desk-tool {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  font-size: 14px;
}
.desk-reference { display: flex; flex-direction: column; gap: 6px; }
.desk-source-picker, .desk-word-form, .desk-replace-form { display: grid; gap: 8px; margin-bottom: 8px; }
.desk-source-picker label, .desk-word-form label:not(.desk-check), .desk-replace-form > label {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 8px;
  align-items: center;
}
.desk-source-picker select, .desk-word-form :is(input:not([type]), select), .desk-replace-form :is(textarea, select) {
  width: 100%;
  min-height: 34px;
  padding: 3px 6px;
  border: 1px solid var(--rule);
  background: var(--paper);
  color: var(--ink);
}
.desk-reference-heading { flex: none; }
.desk-reference-heading p { flex: 1; min-width: 65px; margin: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.desk-reference-heading small, .desk-note, .desk-match small { color: var(--pencil); }
.desk-reference-text {
  flex: 1 1 4em;
  min-height: 3em;
  width: 100%;
  resize: none;
  padding: 8px;
  border: 1px solid var(--rule);
  background: var(--paper);
  font: 18px/1.65 var(--song);
}
.desk-notice { color: var(--annotation); overflow-wrap: anywhere; font-size: 13px; }
.desk-notice p, .desk-finding p { margin: 4px 0; }
.desk-finding { padding: 8px 0; border-block-start: 1px solid var(--rule); }
.desk-finding h3 { margin: 0 0 4px; font-size: 14px; }
.desk-sentence { font: 16px/1.6 var(--song); white-space: pre-wrap; overflow-wrap: anywhere; }
.desk-sentence mark { background: var(--soft-annotation); color: var(--annotation); font-weight: 700; text-decoration: underline; }
.desk-note, .desk-match small { overflow-wrap: anywhere; }
.desk-match, .desk-check { display: flex; align-items: baseline; gap: 6px; }
.desk-match { padding: 4px 0; }
.desk-match small { display: block; white-space: pre-wrap; }
.desk-check input, .desk-match input { accent-color: var(--annotation); }
.desk-chapter-picker { display: grid; gap: 4px; max-height: 12em; overflow: auto; border: 1px solid var(--rule); }
.desk-insert-list { margin: 8px 0; }
.desk-words { list-style: none; padding: 0; }
.desk-words li { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 4px 0; border-block-start: 1px solid var(--rule); }
.desk-words li > span { color: var(--pencil); }
.desk-words button { overflow-wrap: anywhere; }
.desk-apply { margin: 8px 0; }
.is-mobile .desk-bar button, .is-mobile .desk-reference-heading button, .is-mobile .desk-target button { min-height: 36px; padding-inline: 8px; font-size: 13px; }
</style>
