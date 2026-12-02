<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { appendScrap, draftChange, draftDigest, draftSource, locateDraft, readDraftWrite, taskKinds } from './draft-notebook'
import type { DraftApi, DraftRecord, DraftScrap, DraftTask, DraftWrite, TaskKind } from './draft-notebook'
import type { SavedSearchChapter } from './book-search'
import type { Idea, IdeaTargets } from './library'

const props = defineProps<{
  workId: string; mobile?: boolean; blocked: boolean; api: DraftApi;
  chapter: (id: string) => Promise<SavedSearchChapter | null>;
  selection: () => Promise<{ chapter: SavedSearchChapter; start: number; end: number }>;
  ideas: () => Promise<Idea[]>; people: () => Promise<IdeaTargets['characters']>;
  commit: (command: DraftWrite) => Promise<void>;
  jump: (chapter: SavedSearchChapter, range?: { start: number; end: number }) => Promise<void>;
}>()
const emit = defineEmits<{ visibility: [visible: boolean]; close: [] }>()
const host = ref<HTMLElement>()
const visible = ref(false)
const busy = ref(false)
const section = ref<'tasks' | 'scraps'>('tasks')
const error = ref('')
const receipt = ref('')
const records = shallowRef<DraftRecord[]>([])
const ideas = shallowRef<Idea[]>([])
const people = shallowRef<IdeaTargets['characters']>([])
const selected = ref('')
const materialId = ref('')
const material = computed(() => ideas.value.find(({ id }) => id === materialId.value))
const text = ref('')
const by = ref<'book' | 'person' | 'place' | 'tag'>('book')
const term = ref('')
const category = ref<TaskKind>('research')
const person = ref('')
const place = ref('')
const tag = ref('')
const capture = shallowRef<Awaited<ReturnType<typeof props.selection>>>()
const tasks = computed(() => records.value.filter((row): row is DraftTask => row.kind === 'task' && row.state !== 'filled'))
const scraps = computed(() => records.value.filter((row): row is DraftScrap => row.kind === 'scrap' && row.state === 'archived'))
const labels = computed(() => {
  const field = by.value
  return field === 'book' ? [] : [...new Set(tasks.value.map((task) => task[field]).filter(Boolean))].sort()
})
const matches = computed(() => tasks.value.filter((row) => by.value === 'book' || row[by.value] === term.value))
const active = computed(() => (section.value === 'tasks' ? matches.value : scraps.value).find(({ id }) => id === selected.value))
const locked = computed(() => busy.value || props.blocked)

async function run(action: () => Promise<void>) {
  if (locked.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '操作未完成，请重试。' }
  finally { busy.value = false }
}

function chooseMaterial(id: string) {
  materialId.value = id
  text.value = material.value?.body ?? ''
  const name = people.value.find((entry) => entry.id === material.value?.characterId)?.name
  by.value = name && tasks.value.some((task) => task.person === name) ? 'person' : 'book'
  term.value = by.value === 'person' ? name! : ''
  selected.value = ''
}

async function open(fromSelection = false, idea?: Idea) {
  if (locked.value) return
  const alreadyVisible = visible.value
  visible.value = true
  emit('visibility', true)
  await run(async () => {
    capture.value = undefined
    if (fromSelection) capture.value = await props.selection()
    records.value = await props.api.records(props.workId)
    const [savedIdeas, savedPeople] = await Promise.all([props.ideas(), props.people()])
    ideas.value = savedIdeas
    people.value = savedPeople
    if (!alreadyVisible || idea || fromSelection) {
      section.value = 'tasks'
      chooseMaterial(idea?.id ?? '')
    }
    await nextTick()
    host.value?.focus({ preventScroll: true })
  })
}

function close(returnFocus = true) {
  if (!visible.value) return
  capture.value = undefined
  visible.value = false
  emit('visibility', false)
  if (returnFocus) emit('close')
}

watch(() => props.workId, () => close(false))
onBeforeUnmount(() => close(false))

async function persist(record: DraftRecord, expected: DraftRecord | null, change?: DraftWrite['change'], manual?: DraftWrite['manual']) {
  await props.commit(readDraftWrite({ record, expected, change, manual }))
  records.value = [...records.value.filter(({ id }) => id !== record.id), record]
}

function register(scrap: boolean) {
  void run(async () => {
    const picked = capture.value ?? await props.selection()
    const { chapter, start, end } = picked
    const source = await draftSource(chapter, start, end)
    const id = crypto.randomUUID()
    if (scrap) {
      if (!window.confirm('将所选文字移入弃稿盒？')) return
      const change = draftChange(chapter, start, end, '')
      await persist({ id, kind: 'scrap', source, remainder: await draftDigest(change.after), state: 'archived' }, null, change)
      section.value = 'scraps'
    } else {
      await persist({ id, kind: 'task', source, category: category.value, person: person.value.trim(), place: place.value.trim(),
        tag: tag.value.trim(), state: 'open', ideaId: null }, null)
      section.value = 'tasks'
      by.value = 'book'
      term.value = ''
      person.value = place.value = tag.value = ''
    }
    selected.value = id
    capture.value = undefined
    receipt.value = scrap ? '已移入弃稿盒。' : '待补处已登记。'
  })
}

async function current(record: DraftRecord) {
  const chapter = await props.chapter(record.source.chapterId)
  if (!chapter) throw new Error('原章已找不到。仍可在这里查看保存的原文。')
  return chapter
}

function jump(record: DraftRecord) {
  void run(async () => {
    const chapter = await current(record)
    const range = record.kind === 'task' ? await locateDraft(record.source, chapter.body) : undefined
    await props.jump(chapter, range)
    if (record.kind === 'task' && !range) receipt.value = '已打开原章。正文已改动，原选区无法确认，请对照保存的前后文。'
  })
}

function defer(task: DraftTask) {
  void run(async () => {
    await persist({ ...task, state: task.state === 'later' ? 'open' : 'later' }, task)
    receipt.value = task.state === 'later' ? '已列回待补。' : '已标为稍后处理。'
  })
}

function fill(task: DraftTask, reselect = false) {
  void run(async () => {
    const picked = reselect ? await props.selection() : undefined
    const chapter = picked?.chapter ?? await current(task)
    if (chapter.chapterId !== task.source.chapterId) throw new Error('请在待补记录的原章中重新选中要替换的文字。')
    const manual = picked && { start: picked.start, end: picked.end }
    const range = manual ?? await locateDraft(task.source, chapter.body)
    if (!range) throw new Error('正文已改动，无法确认待补原位。请在原章重选后点击「回填到新选区」。')
    if (manual && !window.confirm('用回填文字替换正文中当前所选的原文？')) return
    const change = draftChange(chapter, range.start, range.end, text.value)
    if (change.before === change.after) throw new Error('回填文字与原文相同，请先编辑。')
    await persist({ ...task, state: 'filled', ideaId: material.value?.id ?? null }, task, change, manual)
    receipt.value = '已回填。原文可在章节历史中查看。'
  })
}

function restore(scrap: DraftScrap) {
  void run(async () => {
    const chapter = await current(scrap)
    const atSource = await draftDigest(chapter.body) === scrap.remainder
    const quote = scrap.source.quote
    if (!atSource && !window.confirm('原章已有改动。将这段原文追加到章末？')) return
    const change = atSource ? draftChange(chapter, scrap.source.start, scrap.source.start, quote) :
      { chapterId: chapter.chapterId, revision: chapter.revision, before: chapter.body, after: appendScrap(chapter.body, quote) }
    await persist({ ...scrap, state: 'restored' }, scrap, change)
    receipt.value = atSource ? '已恢复到原处。' : '已恢复到原章末尾。'
  })
}

defineExpose({ open, close, isBusy: () => busy.value })
</script>

<template>
  <aside v-if="visible" ref="host" class="draft-notebook" :class="{ mobile }" aria-label="待补与弃稿" tabindex="-1"
    @keydown.esc.stop="!locked && close()">
    <header><h2>待补与弃稿</h2><button type="button" :disabled="locked" @click="close()">收起</button></header>
    <div class="notebook-tabs" role="group" aria-label="查看记录">
      <button type="button" :disabled="locked" :aria-pressed="section === 'tasks'" @click="section = 'tasks'">正文待补</button>
      <button type="button" :disabled="locked" :aria-pressed="section === 'scraps'" @click="section = 'scraps'">弃稿盒</button>
      <button v-if="!capture" type="button" :disabled="locked" @pointerdown.prevent
        @click="run(async () => { capture = await selection() })">处理正文选区</button>
    </div>
    <p v-if="error" class="notebook-error" role="alert">{{ error }}</p>
    <p v-if="receipt" role="status">{{ receipt }}</p>
    <form v-if="capture" class="notebook-capture" @submit.prevent="register(false)">
      <p class="notebook-quote"><mark>{{ capture.chapter.body.slice(capture.start, capture.end) }}</mark></p>
      <label>待补类型<select v-model="category" :disabled="locked">
        <option v-for="(label, value) in taskKinds" :key="value" :value="value">{{ label }}</option>
      </select></label>
      <div class="notebook-labels">
        <label>人物<input v-model="person" list="notebook-people" maxlength="80" :disabled="locked"></label>
        <datalist id="notebook-people"><option v-for="entry in people" :key="entry.id" :value="entry.name" /></datalist>
        <label>地点<input v-model="place" maxlength="80" :disabled="locked"></label>
        <label>自选标签<input v-model="tag" maxlength="80" :disabled="locked"></label>
      </div>
      <div class="notebook-tabs">
        <button type="submit" :disabled="locked">标为待补</button>
        <button type="button" :disabled="locked" @click="register(true)">移入弃稿盒</button>
        <button type="button" :disabled="locked" @click="capture = undefined">取消选区操作</button>
      </div>
    </form>
    <template v-if="section === 'tasks'">
      <label>本书灵感<select :value="materialId" :disabled="locked" @change="chooseMaterial(($event.target as HTMLSelectElement).value)">
        <option value="">选择一条素材</option>
        <option v-for="idea in ideas" :key="idea.id" :value="idea.id">{{ idea.body.slice(0, 80) }}</option>
      </select></label>
      <p v-if="material" class="notebook-quote notebook-material">{{ material.body }}</p>
      <div class="notebook-labels">
        <label>匹配范围<select v-model="by" :disabled="locked" @change="term = ''; selected = ''">
          <option value="book">本书全部</option><option value="person">人物</option><option value="place">地点</option><option value="tag">自选标签</option>
        </select></label>
        <label v-if="by !== 'book'">匹配值<select v-model="term" :disabled="locked" @change="selected = ''">
          <option value="">请选择</option><option v-for="label in labels" :key="label">{{ label }}</option>
        </select></label>
      </div>
    </template>
    <ul class="notebook-list" :aria-label="section === 'tasks' ? '待补记录' : '弃稿记录'">
      <li v-for="record in section === 'tasks' ? matches : scraps" :key="record.id">
        <button type="button" :disabled="locked" :aria-pressed="record.id === selected" @click="selected = record.id">
          <small>{{ record.source.title }}{{ record.kind === 'task' ? ` · ${taskKinds[record.category]}${record.state === 'later' ? ' · 稍后' : ''}` : '' }}</small>
          <span>{{ record.source.quote }}</span>
        </button>
      </li>
    </ul>
    <p v-if="!(section === 'tasks' ? matches.length : scraps.length)">{{ section === 'tasks' ? '此范围没有待补处。' : '弃稿盒是空的。' }}</p>
    <section v-if="active" class="notebook-detail" aria-label="原文与上下文">
      <p class="notebook-origin">原章《{{ active.source.title }}》</p>
      <p class="notebook-quote">{{ active.source.before }}<mark>{{ active.source.quote }}</mark>{{ active.source.after }}</p>
      <div class="notebook-tabs">
        <button type="button" :disabled="locked" @click="jump(active)">{{ active.kind === 'task' ? '回到待补处' : '打开原章' }}</button>
        <button v-if="active.kind === 'scrap'" type="button" :disabled="locked" @click="restore(active)">恢复原文</button>
        <button v-else type="button" :disabled="locked" @click="defer(active)">{{ active.state === 'later' ? '列回待补' : '稍后处理' }}</button>
      </div>
      <template v-if="active.kind === 'task'">
        <label>回填文字<textarea v-model="text" rows="3" :disabled="locked" /></label>
        <div class="notebook-tabs">
          <button type="button" :disabled="locked || !text.trim()" @click="fill(active)">确认回填</button>
          <button type="button" :disabled="locked || !text.trim()" @pointerdown.prevent @click="fill(active, true)">回填到新选区</button>
          <button v-if="material" type="button" :disabled="locked" @click="chooseMaterial(''); receipt = '已略过这条素材。'">略过本条素材</button>
        </div>
      </template>
    </section>
  </aside>
</template>

<style scoped>
.draft-notebook { flex: 0 0 clamp(245px, 34%, 385px); min-width: 0; overflow: auto; padding: 12px;
  border-inline-start: 1px solid var(--rule); background: var(--paper); color: var(--ink); font-size: 13px; }
.draft-notebook.mobile { flex: 0 1 auto; max-height: 44dvh; border-inline-start: 0; border-block-start: 1px solid var(--rule); }
header, .notebook-tabs, .notebook-labels { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
header { justify-content: space-between; }
h2 { margin: 0; font: 700 16px var(--song); }
.notebook-tabs { margin-block: 7px; }
button { min-height: 29px; }
.mobile button { min-height: 36px; }
button[aria-pressed='true'] { color: var(--annotation); background: var(--soft-annotation); }
label { display: grid; gap: 3px; margin-block: 5px; min-width: 0; }
.notebook-labels label { flex: 1 1 72px; }
select, input, textarea { min-width: 0; max-width: 100%; color: var(--ink); background: transparent;
  border: 1px solid var(--rule); padding: 5px; font: inherit; }
.notebook-list { list-style: none; padding: 0; margin-block: 8px; max-height: 10em; overflow: auto; }
.notebook-list button { display: block; width: 100%; text-align: left; }
.notebook-list span { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.notebook-list small, .notebook-origin { color: var(--pencil); }
.notebook-detail, .notebook-capture { border-block-start: 1px solid var(--rule); padding-block-start: 5px; }
.notebook-quote { white-space: pre-wrap; overflow-wrap: anywhere; font: 15px/1.6 var(--song); margin-block: 5px;
  max-height: 14em; overflow: auto; }
.notebook-material { border-inline-start: 2px solid var(--rule); padding-inline-start: 8px; }
mark { background: var(--soft-annotation); color: var(--annotation); text-decoration: underline; }
.notebook-error { color: var(--annotation); }
</style>
