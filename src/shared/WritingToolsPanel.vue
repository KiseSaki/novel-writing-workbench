<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef } from 'vue'
import BookSearch from './BookSearch.vue'
import StyleProfilePane from './StyleProfilePane.vue'
import type { SavedSearchChapter } from './book-search'
import type { ModelPurpose } from './model-catalog'
import { outlineLevels } from './library'
import type { LibraryWrite, OutlineLevel } from './library'
import { viewpointLabels } from './secret-knowledge'
import { stylePeopleLimit } from './style-profile'
import { failedWriting, invalidConstraints, outlineNames, readWritingConstraints, staleWriting, writingClueMaterials, writingFragment, writingTasks } from './writing-tools'
import type { WritingAdoption, WritingApplied, WritingCatalog, WritingCheck, WritingChoice, WritingDestination, WritingExcerpt,
  WritingOption, WritingPreview, WritingScope, WritingTask, WritingToolsApi } from './writing-tools'

const props = defineProps<{
  api: WritingToolsApi; workTitle: string; volumeTitle: string; mobile?: boolean
  current: (scope: WritingScope) => boolean
  adopt: (adoption: WritingAdoption, scope: WritingScope) => Promise<LibraryWrite<WritingApplied>>
  chapters: (query: string) => Promise<SavedSearchChapter[]>
  chapter: (id: string) => Promise<SavedSearchChapter | null>
}>()
const emit = defineEmits<{
  close: []; settings: [purpose: ModelPurpose]; applied: [result: LibraryWrite<WritingApplied>]
}>()
const sheet = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const search = ref<InstanceType<typeof BookSearch>>()
const stylePane = ref<InstanceType<typeof StyleProfilePane>>()
const searchButton = ref<HTMLButtonElement>()
const task = ref<WritingTask>('brainstorm')
const inCharacter = computed(() => task.value === 'dialogue' || task.value === 'roleplay')
const modelReady = computed(() => task.value === 'roleplay' ? catalog.value?.roleplayReady : !!catalog.value?.service)
const targetChapter = ref('')
const viewpoint = ref('')
const instruction = ref('')
const required = ref('')
const forbidden = ref('')
const chosen = ref<string[]>([])
const useStyle = ref(false)
const stylePeople = ref<string[]>([])
const styleBusy = ref(false)
const styleOpened = ref(false)
const sources = ref<{ source: WritingExcerpt; title: string }[]>([])
const catalog = shallowRef<WritingCatalog>()
const personLabels = computed(() => viewpointLabels(catalog.value?.perspectiveOptions.people ?? []))
const canUseStyle = computed(() => (task.value === 'continue' || task.value === 'polish') &&
  catalog.value?.styleVoices != null)
const profilePeople = computed(() => catalog.value?.perspectiveOptions.people.filter(({ id }) => catalog.value?.styleVoices?.includes(id)) ?? [])
const preview = shallowRef<WritingPreview>()
const options = shallowRef<WritingOption[]>([])
const generatedFrom = shallowRef<WritingPreview>()
const scope = shallowRef<WritingScope>()
const busy = ref<'open' | 'prepare' | 'generate' | 'apply'>()
const error = ref('')
const section = ref<'create' | 'saved' | 'style'>('create')
const viewing = ref<number | OutlineLevel>()
const range = ref<{ start: number; end: number }>()
const destination = ref<WritingDestination | ''>('')
const reviewing = ref(false)
let searching = false
let epoch = 0

const compare = computed(() => {
  if (typeof viewing.value === 'number') return options.value[viewing.value]
  if (!viewing.value || !catalog.value) return
  return { title: outlineNames[viewing.value], text: catalog.value.outlines[viewing.value].body }
})
const directionReport = computed(() => typeof viewing.value === 'number' ? options.value[viewing.value]?.report : undefined)
const clueMaterials = computed(() => generatedFrom.value ? writingClueMaterials(generatedFrom.value) : [])
const conditions = computed(() => {
  const values = generatedFrom.value?.constraints
  return values ? [...values.required.map((text) => `必须 · ${text}`), ...values.forbidden.map((text) => `禁止 · ${text}`)] : []
})
const checkLabels = { met: '满足', unmet: '未满足', uncertain: '待核对' }
function conditionSummary(checks: WritingCheck[]) {
  const unmet = checks.filter(({ status }) => status === 'unmet').length
  const uncertain = checks.filter(({ status }) => status === 'uncertain').length
  return [unmet ? `${unmet} 条未满足` : '', uncertain ? `${uncertain} 条待核对` : ''].filter(Boolean).join(' · ') || '模型判断满足全部条件'
}
const savedLevels = computed(() => outlineLevels.filter((level) => catalog.value?.outlines[level].body.trim()))
const fragment = computed(() => compare.value && range.value
  ? writingFragment(compare.value.text, range.value.start, range.value.end) ?? '' : '')
const chunks = computed(() => {
  const text = compare.value?.text
  if (!text) return []
  const breaks = /\n[\t \u3000]*\n+/gu
  const parts: { start: number; end: number; text: string }[] = []
  let start = 0
  for (const match of text.matchAll(breaks)) {
    const end = match.index!
    if (text.slice(start, end).trim()) parts.push({ start, end, text: text.slice(start, end) })
    start = end + match[0].length
  }
  if (text.slice(start).trim()) parts.push({ start, end: text.length, text: text.slice(start) })
  return parts
})
const targetName = computed(() => {
  if (!catalog.value || !destination.value) return ''
  if (destination.value === 'insert' || destination.value === 'replace')
    return `《${catalog.value.chapterTitle}》 · ${destination.value === 'insert' ? '在选区末尾插入' : '替换选区'}`
  const level = destination.value
  const owner = level === 'chapter' ? catalog.value.chapterTitle : level === 'volume' ? props.volumeTitle : props.workTitle
  return `${outlineNames[level]} · 《${owner}》 · 追加`
})
const targetOutline = computed(() => {
  const level = destination.value
  return level === 'chapter' || level === 'work' || level === 'volume' ? catalog.value?.outlines[level] : undefined
})
const title = computed(() => reviewing.value ? '核对采用范围' : preview.value ? '核对发送范围' :
  compare.value ? '对照与选段' : options.value.length ? '可选走向' : task.value === 'unblock' && section.value === 'create' ? '带条件解卡' : 'AI 创作')

function modal() { return props.mobile ? sheet.value as HTMLDialogElement | undefined : undefined }
async function focus() {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
  if (modal()) modal()?.scrollTo(0, 0)
  else sheet.value?.closest('.writing-resources')?.scrollTo(0, 0)
}

function discard() {
  epoch++
  const id = catalog.value?.id
  catalog.value = preview.value = scope.value = undefined
  generatedFrom.value = undefined
  busy.value = undefined
  styleBusy.value = false
  styleOpened.value = false
  if (id) void props.api.cancel(id).catch(() => {})
}

function close() {
  if (busy.value === 'apply' || styleBusy.value) return
  if (searching) {
    searching = false
    search.value?.close()
  }
  discard()
  modal()?.close()
  emit('close')
}

async function open(input: WritingScope, initialTask: WritingTask = 'brainstorm') {
  discard()
  scope.value = input
  const operation = epoch
  task.value = initialTask
  targetChapter.value = input.chapterId
  viewpoint.value = ''
  instruction.value = error.value = ''
  required.value = forbidden.value = ''
  chosen.value = []
  useStyle.value = false
  stylePeople.value = []
  sources.value = []
  options.value = []
  viewing.value = range.value = undefined
  destination.value = ''
  reviewing.value = false
  section.value = 'create'
  busy.value = 'open'
  if (modal() && !modal()?.open) modal()?.showModal()
  void focus()
  try {
    const value = await props.api.open(input)
    if (epoch === operation) catalog.value = value
    else void props.api.cancel(value.id).catch(() => {})
  } catch (failure) {
    if (epoch === operation) report(failure)
  } finally {
    if (epoch === operation) busy.value = undefined
  }
}

function report(failure: unknown) {
  error.value = failure instanceof Error && failure.message ? failure.message : failedWriting
}

function verifyCurrent() {
  if (scope.value && props.current(scope.value)) return true
  error.value = staleWriting
  return false
}

function openSearch() {
  if (busy.value || !verifyCurrent()) return
  searching = true
  modal()?.close()
  if (!search.value?.show()) returnFromSearch()
}

function returnFromSearch() {
  if (!searching) return
  searching = false
  if (modal() && !modal()?.open) modal()?.showModal()
  void nextTick(() => searchButton.value?.focus({ preventScroll: true }))
}

function addSource(source: WritingExcerpt, title: string) {
  if (sources.value.some((item) => item.source.chapterId === source.chapterId && item.source.start === source.start &&
      item.source.end === source.end)) return
  sources.value = [...sources.value, { source, title }]
}

function updateStyle(voices: string[] | null) {
  if (catalog.value) catalog.value = { ...catalog.value, styleVoices: voices }
  stylePeople.value = stylePeople.value.filter((id) => voices?.includes(id))
  if (voices === null) useStyle.value = false
}

function openStyle() {
  styleOpened.value = true
  section.value = 'style'
}

async function prepare() {
  const current = catalog.value
  if (!current || busy.value || !verifyCurrent()) return
  const operation = epoch
  busy.value = 'prepare'
  error.value = ''
  try {
    const lines = (text: string) => text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
    const constraints = task.value === 'unblock' ?
      readWritingConstraints({ required: lines(required.value), forbidden: lines(forbidden.value) }) : undefined
    const candidate = await props.api.prepare({ id: current.id, task: task.value, instruction: instruction.value,
      materials: inCharacter.value ? [] : [...chosen.value],
      sources: inCharacter.value ? [] : sources.value.map(({ source }) => ({ ...source })),
      ...(constraints ? { constraints } : {}),
      ...(canUseStyle.value && useStyle.value ? { stylePeople: [...stylePeople.value] } : {}),
      ...(inCharacter.value ? { perspective: { chapterId: targetChapter.value, personId: viewpoint.value } } : {}) })
    if (epoch !== operation) return
    preview.value = candidate
    void focus()
  } catch (failure) { if (epoch === operation) report(failure) }
  finally { if (epoch === operation) busy.value = undefined }
}

async function generate() {
  const current = catalog.value, checked = preview.value
  if (!current || !checked || busy.value || !verifyCurrent()) return
  const operation = epoch
  preview.value = undefined
  busy.value = 'generate'
  error.value = ''
  void focus()
  try {
    const result = await props.api.generate(current.id, checked.token)
    if (epoch !== operation) return
    generatedFrom.value = checked
    options.value = result
    void focus()
  } catch (failure) { if (epoch === operation) report(failure) }
  finally { if (epoch === operation) busy.value = undefined }
}

function view(choice: number | OutlineLevel) {
  viewing.value = choice
  range.value = undefined
  destination.value = ''
  reviewing.value = false
  error.value = ''
  void focus()
}

function useSelection(event: Event) {
  const field = event.target as HTMLTextAreaElement
  const { selectionStart: start, selectionEnd: end } = field
  if (start !== end && compare.value && writingFragment(compare.value.text, start, end)?.trim()) range.value = { start, end }
}

function back() {
  if (busy.value === 'apply' || styleBusy.value) return
  error.value = ''
  if (section.value === 'style') {
    if (stylePane.value?.back()) return
    section.value = 'create'
  } else if (reviewing.value) reviewing.value = false
  else if (viewing.value !== undefined) viewing.value = undefined
  else if (preview.value) preview.value = undefined
  else { close(); return }
  void focus()
}

function review() {
  if (!fragment.value.trim() || !destination.value || !verifyCurrent()) return
  reviewing.value = true
  error.value = ''
  void focus()
}

async function apply() {
  const current = catalog.value, owner = scope.value, target = destination.value
  if (!current || !owner || !target || !range.value || viewing.value === undefined || busy.value || !verifyCurrent()) return
  const { start, end } = range.value
  const choice: WritingChoice = typeof viewing.value === 'number'
    ? { option: viewing.value, start, end } : { level: viewing.value, start, end }
  const operation = epoch
  error.value = ''
  busy.value = 'apply'
  try {
    const result = await props.adopt({ id: current.id, choice, destination: target }, owner)
    if (epoch === operation) {
      closeApplied()
      emit('applied', result)
    }
  } catch (failure) { if (epoch === operation) report(failure) }
  finally { if (epoch === operation) busy.value = undefined }
}

function closeApplied() {
  discard()
  modal()?.close()
}
function settings(purpose: ModelPurpose) {
  close()
  emit('settings', purpose)
}
onBeforeUnmount(discard)
defineExpose({ open, focus, back })
</script>

<template>
  <component :is="mobile ? 'dialog' : 'section'" ref="sheet" class="creation-sheet"
    :class="{ 'creation-mobile': mobile }" aria-labelledby="creation-title" @cancel.prevent="back">
    <header class="creation-heading">
      <div>
        <p v-if="title !== 'AI 创作'" class="creation-label">AI 创作 · {{ catalog?.chapterTitle }}</p>
        <h2 id="creation-title" ref="heading" tabindex="-1">{{ title }}</h2>
      </div>
      <button type="button" class="creation-quiet" :disabled="busy === 'apply' || styleBusy" @click="close">返回正文</button>
    </header>

    <div v-if="busy === 'open'" class="creation-label" role="status">正在读取本章…</div>
    <p v-if="error" class="creation-error" role="alert">{{ error }}</p>

    <template v-if="catalog">
      <div v-if="!compare && !preview" class="creation-tabs" role="group" aria-label="创作来源">
        <button type="button" :aria-pressed="section === 'create'" :disabled="styleBusy" @click="section = 'create'">新建任务</button>
        <button type="button" :aria-pressed="section === 'saved'" :disabled="!!busy || styleBusy" @click="section = 'saved'">已保存方案</button>
        <button type="button" :aria-pressed="section === 'style'" :disabled="!!busy || styleBusy" @click="openStyle">文风档案</button>
      </div>
      <StyleProfilePane v-if="styleOpened" v-show="section === 'style' && !compare && !preview" ref="stylePane" :api="api" :id="catalog.id"
        :people="catalog.perspectiveOptions.people" :model-ready="catalog.styleReady"
        @available="updateStyle" @busy="styleBusy = $event" @settings="settings('style')" />
      <template v-if="reviewing && compare">
        <dl class="creation-destination"><dt>采用目标</dt><dd>{{ targetName }}</dd></dl>
        <div class="creation-compare">
          <section v-if="!targetOutline"><h3>原段</h3><blockquote v-if="catalog.original">{{ catalog.original }}</blockquote><p v-else>当前光标处</p></section>
          <section v-else><h3>目标现有大纲</h3><blockquote v-if="targetOutline.body">{{ targetOutline.body }}</blockquote><p v-else>空白大纲</p></section>
          <section><h3>拟采用片段</h3><blockquote class="creation-proposed">{{ fragment }}</blockquote></section>
        </div>
        <p v-if="!targetOutline" class="creation-label">采用前正文会留存在章节历史中。</p>
        <p v-if="directionReport?.checks.some(({ status }) => status !== 'met')" class="creation-constraint-warning">
          所选走向 {{ conditionSummary(directionReport.checks) }}。
        </p>
        <div class="creation-actions">
          <button type="button" :disabled="busy === 'apply'" @click="back">返回选段</button>
          <button type="button" class="creation-primary" :disabled="busy === 'apply'" @click="apply">
            {{ busy === 'apply' ? '正在保存…' : targetOutline ? '确认保存到大纲' : '确认采用片段' }}
          </button>
        </div>
      </template>
      <template v-else-if="compare">
        <section v-if="directionReport" class="creation-constraint-report" aria-label="走向核对">
          <h3>依赖的已有线索</h3>
          <div v-for="clue in directionReport.clues" :key="clue.ref">
            <p>{{ clue.use }}</p>
            <details><summary>{{ clueMaterials[clue.ref - 1]?.label }}</summary><blockquote>{{ clueMaterials[clue.ref - 1]?.text }}</blockquote></details>
          </div>
          <p v-if="!directionReport.clues.length" class="creation-label">模型未指出可核对的已有线索。</p>
          <h3>人物代价</h3>
          <ul><li v-for="(cost, index) in directionReport.costs" :key="index"><strong>{{ cost.person }}</strong> · {{ cost.price }}</li></ul>
          <h3>硬条件核对 · {{ conditionSummary(directionReport.checks) }}</h3>
          <ul><li v-for="(check, index) in directionReport.checks" :key="index" :class="{ 'creation-constraint-warning': check.status !== 'met' }">
            <strong>{{ checkLabels[check.status] }} · {{ conditions[index] }}</strong><p>{{ check.reason }}</p>
          </li></ul>
        </section>
        <div class="creation-compare">
          <section><h3>原段 · {{ catalog.chapterTitle }}</h3><blockquote v-if="catalog.original">{{ catalog.original }}</blockquote><p v-else>当前光标处</p></section>
          <section>
            <h3>{{ compare.title }}</h3>
            <textarea class="creation-candidate" :value="compare.text" rows="7" readonly aria-label="候选全文"
              @select="useSelection" @pointerup="useSelection" @keyup="useSelection"></textarea>
            <div class="creation-paragraphs" role="group" aria-label="选择段落">
              <button v-for="(part, index) in chunks" :key="part.start" :aria-pressed="range?.start === part.start && range.end === part.end"
                type="button" @click="range = part">第 {{ index + 1 }} 段</button>
            </div>
          </section>
        </div>
        <section v-if="fragment"><h3>拟采用片段</h3><blockquote class="creation-proposed">{{ fragment }}</blockquote></section>
        <label class="creation-field">采用目标
          <select v-model="destination" aria-label="采用目标">
            <option disabled value="">选择正文位置或大纲层级</option>
            <option value="insert">{{ catalog.original ? '在正文选区末尾插入' : '在正文光标处插入' }}</option>
            <option v-if="catalog.original" value="replace">替换正文选区</option>
            <optgroup v-if="typeof viewing === 'number'" label="保存为正式策划">
              <option value="chapter">追加到章纲 · {{ catalog.chapterTitle }}</option>
              <option value="volume">追加到卷纲 · {{ volumeTitle }}</option>
              <option value="work">追加到总纲 · {{ workTitle }}</option>
            </optgroup>
          </select>
        </label>
        <div class="creation-actions">
          <button type="button" @click="back">{{ section === 'saved' ? '返回已保存方案' : '返回走向' }}</button>
          <button type="button" class="creation-primary" :disabled="!fragment.trim() || !destination" @click="review">核对采用范围</button>
        </div>
      </template>
      <template v-else-if="preview">
        <dl class="creation-destination">
          <dt>任务</dt><dd>{{ writingTasks[preview.task] }}</dd>
          <template v-if="preview.perspective">
            <dt>目标章</dt><dd>{{ preview.perspective.chapter }}</dd>
            <dt>视角人物</dt><dd>{{ personLabels.get(viewpoint) ?? preview.perspective.person }}</dd>
          </template>
          <dt>服务</dt><dd>{{ preview.endpoint }}</dd>
          <dt>模型</dt><dd>{{ preview.model }}</dd>
        </dl>
        <section v-if="!preview.perspective"><h3>当前正文选区</h3><blockquote v-if="preview.original">{{ preview.original }}</blockquote><p v-else>未选正文</p></section>
        <p v-else-if="!preview.materials.length" class="creation-label">该人物截至目标章暂无已确认掌握的内容。</p>
        <section v-if="preview.instruction"><h3>创作要求</h3><blockquote>{{ preview.instruction }}</blockquote></section>
        <section v-if="preview.constraints" aria-label="将发送的硬条件">
          <h3>必须发生</h3><ul v-if="preview.constraints.required.length"><li v-for="line in preview.constraints.required" :key="line">{{ line }}</li></ul><p v-else>未填写</p>
          <h3>禁止发生</h3><ul v-if="preview.constraints.forbidden.length"><li v-for="line in preview.constraints.forbidden" :key="line">{{ line }}</li></ul><p v-else>未填写</p>
        </section>
        <section v-for="(item, index) in [...preview.sources, ...preview.materials, ...(preview.style ?? [])]" :key="index">
          <h3>{{ item.label }}</h3><blockquote>{{ item.text }}</blockquote>
        </section>
        <div class="creation-actions">
          <button type="button" @click="back">返回修改</button>
          <button type="button" class="creation-primary" @click="generate">确认发送</button>
        </div>
      </template>
      <template v-else>
        <section v-if="section === 'saved'" class="creation-list">
          <p v-if="!savedLevels.length">当前作品、卷和章还没有大纲文字。</p>
          <p v-else class="creation-label">从正式大纲中打开已保存的文字。</p>
          <button v-for="level in savedLevels" :key="level" type="button" @click="view(level)">
            <strong>{{ outlineNames[level] }}</strong><span>{{ catalog.outlines[level].body.slice(0, 96) }}</span>
          </button>
        </section>
        <p v-else-if="section === 'create' && busy === 'generate'" role="status">正在等待模型回复…</p>
        <template v-else-if="section === 'create' && options.length">
          <section class="creation-list">
            <p class="creation-label">本机候选 · {{ options.length }} 种走向</p>
            <button v-for="(option, index) in options" :key="index" type="button" @click="view(index)">
              <strong>{{ option.title }}</strong><span v-if="option.report" :class="{ 'creation-constraint-warning': option.report.checks.some(({ status }) => status !== 'met') }">{{ conditionSummary(option.report.checks) }}</span>
              <span>{{ option.text.slice(0, 96) }}</span>
            </button>
          </section>
          <button type="button" class="creation-quiet" @click="close">放弃候选</button>
        </template>
        <form v-else-if="section === 'create'" class="creation-form" @submit.prevent="prepare">
          <label class="creation-field">创作任务
            <select v-model="task" aria-label="创作任务" :disabled="!!busy">
              <option v-for="(label, value) in writingTasks" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <template v-if="inCharacter">
            <label class="creation-field">目标章
              <select v-model="targetChapter" aria-label="目标章" required :disabled="!!busy">
                <option v-for="chapter in catalog.perspectiveOptions.chapters" :key="chapter.id" :value="chapter.id">
                  {{ chapter.volume }} / {{ chapter.title }}
                </option>
              </select>
            </label>
            <label class="creation-field">视角人物
              <select v-model="viewpoint" aria-label="视角人物" required :disabled="!!busy">
                <option value="" disabled>选择人物</option>
                <option v-for="person in catalog.perspectiveOptions.people" :key="person.id" :value="person.id">{{ personLabels.get(person.id) }}</option>
              </select>
            </label>
            <p class="creation-label">{{ catalog.perspectiveOptions.people.length
              ? '发送创作要求和该人物截至目标章已确认掌握的内容。'
              : '请先在人物资料中建立人物。' }}</p>
          </template>
          <section v-else><h3>当前正文选区</h3><blockquote v-if="catalog.original">{{ catalog.original }}</blockquote>
            <p v-else class="creation-label">当前在光标处。需要原段时可回正文选段，或加入检索原句。</p>
          </section>
          <label class="creation-field">创作要求 <span class="creation-label">{{ task === 'roleplay' ? '可加入当下的动机、语气或口头禅' : '可选' }}</span>
            <textarea v-model="instruction" rows="3" maxlength="2000" :disabled="!!busy" aria-label="创作要求"></textarea>
          </label>
          <fieldset v-if="task === 'unblock'" class="creation-constraints" :disabled="!!busy">
            <legend>硬条件</legend>
            <p class="creation-label">{{ invalidConstraints }}每行填一条。</p>
            <label class="creation-field">必须发生 <textarea v-model="required" rows="2" maxlength="1607"></textarea></label>
            <label class="creation-field">禁止发生 <textarea v-model="forbidden" rows="3" maxlength="1607"></textarea></label>
          </fieldset>
          <fieldset v-if="canUseStyle" class="creation-materials creation-style-picker" :disabled="!!busy">
            <legend>文风档案</legend>
            <label><input v-model="useStyle" type="checkbox" @change="!useStyle && (stylePeople = [])" />使用本作品已确认的文风档案</label>
            <template v-if="useStyle && profilePeople.length">
              <p class="creation-label">选用本段涉及的人物对白风格。</p>
              <label v-for="person in profilePeople" :key="person.id">
                <input v-model="stylePeople" type="checkbox" :value="person.id"
                  :disabled="stylePeople.length >= stylePeopleLimit && !stylePeople.includes(person.id)" />{{ personLabels.get(person.id) }}
              </label>
            </template>
          </fieldset>
          <section v-if="!inCharacter" class="creation-list">
            <div class="creation-source-heading"><h3>原文出处</h3>
              <button ref="searchButton" type="button" class="creation-quiet" :disabled="!!busy || sources.length >= 12" @click="openSearch">全书检索选段</button></div>
            <div v-for="({ source, title: sourceTitle }, index) in sources" :key="index" class="creation-source">
              <div><span class="creation-label">{{ sourceTitle }}</span><blockquote>{{ source.quote }}</blockquote></div>
              <button type="button" :disabled="!!busy" @click="sources.splice(index, 1)">移除</button>
            </div>
          </section>
          <details v-if="!inCharacter" class="creation-materials">
            <summary>已确认资料 · 已选 {{ chosen.length }} 项</summary>
            <p v-if="!catalog.materials.length" class="creation-label">此处暂无可选资料。</p>
            <label v-for="item in catalog.materials" :key="item.id">
              <input v-model="chosen" type="checkbox" :value="item.id" :disabled="!!busy" />
              <span>{{ item.label }}<small>{{ item.text.slice(0, 96) }}</small></span>
            </label>
          </details>
          <p v-if="!modelReady" class="creation-error">请先设置 HTTPS 服务与本机密钥。</p>
          <div class="creation-actions">
            <button v-if="!modelReady" type="button" @click="settings(task === 'roleplay' ? 'roleplay' : 'writing')">打开模型设置</button>
            <button v-else type="submit" class="creation-primary" :disabled="!!busy || inCharacter && !viewpoint">{{ busy === 'prepare' ? '正在核对…' : '预览发送范围' }}</button>
          </div>
        </form>
      </template>
    </template>
  </component>
  <BookSearch ref="search" :mobile="mobile" :work-id="scope?.workId ?? ''" :work-title="workTitle" select-source
    :chapters="chapters" :chapter="chapter" @close="returnFromSearch" @select="addSource" />
</template>

<style scoped>
.creation-sheet { display: grid; gap: 16px; min-width: 0; color: var(--ink); padding-block: 4px 12px; }
.creation-mobile { width: 100%; max-width: 100%; height: var(--android-vh, 100dvh); max-height: var(--android-vh, 100dvh); inset: 0 0 auto;
  margin: 0; padding: 16px var(--gutter) max(24px, env(safe-area-inset-bottom)); border: 0; border-radius: 0;
  background: var(--paper); overflow: auto; align-content: start; }
.creation-mobile:not([open]) { display: none; }
.creation-heading, .creation-source-heading { display: flex; align-items: start; justify-content: space-between; gap: 8px; }
.creation-heading > div { min-width: 0; }
.creation-heading > button { flex: none; }
.creation-heading h2 { margin: 0; font: 700 21px/1.35 var(--song); overflow-wrap: anywhere; }
.creation-mobile h2 { font-size: 25px; }
.creation-sheet h3 { margin: 0 0 4px; font: 650 13px/1.5 var(--ui, sans-serif); color: var(--annotation); overflow-wrap: anywhere; }
.creation-sheet p { margin: 0; }
.creation-label { color: var(--pencil); font-size: 13px; overflow-wrap: anywhere; }
.creation-error { color: var(--failed); padding: 8px; border-inline-start: 2px solid var(--failed); }
.creation-sheet blockquote { margin: 0; padding: 8px 12px; background: var(--field); border-inline-start: 2px solid var(--rule);
  white-space: pre-wrap; overflow-wrap: anywhere; font: 16px/1.65 var(--song); }
.creation-sheet .creation-proposed { border-inline-start-color: var(--annotation); }
.creation-compare, .creation-form, .creation-list, .creation-field { display: grid; gap: 8px; min-width: 0; }
.creation-form { gap: 12px; }
.creation-compare { gap: 12px; }
.creation-field { gap: 4px; }
.creation-source { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; align-items: start; }
.creation-sheet :is(textarea, select) { min-width: 0; width: 100%; border: 1px solid var(--rule); border-radius: 4px;
  padding: 8px; font: inherit; color: var(--ink); background: var(--field); }
.creation-sheet .creation-candidate { resize: vertical; font: 16px/1.65 var(--song); }
.creation-destination { margin: 0; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; padding: 8px 0;
  border-block: 1px solid var(--rule); }
.creation-destination dt { color: var(--pencil); }
.creation-destination dd { margin: 0; overflow-wrap: anywhere; }
.creation-actions, .creation-tabs, .creation-paragraphs { display: flex; flex-wrap: wrap; gap: 4px; }
.creation-actions { justify-content: flex-end; gap: 8px; border-block-start: 1px solid var(--rule); padding-block: 8px; }
.creation-sheet button[aria-pressed='true'] { background: var(--soft-annotation); color: var(--annotation); border-color: var(--annotation); }
.creation-sheet .creation-primary { color: var(--paper); border-color: var(--annotation); background: var(--annotation); }
.creation-sheet .creation-primary:hover:not(:disabled) { color: var(--paper); background: var(--ink); }
.creation-sheet .creation-quiet { color: var(--annotation); border-color: transparent; }
.creation-list > button { text-align: start; padding: 8px; overflow-wrap: anywhere; }
.creation-list > button span { display: block; margin-block-start: 4px; color: var(--pencil); font: 14px/1.5 var(--song); }
.creation-materials summary { cursor: pointer; padding: 8px 0; color: var(--annotation); }
.creation-materials label { min-height: 36px; padding: 4px; display: flex; gap: 8px; align-items: start; overflow-wrap: anywhere; }
.creation-materials input { flex: none; accent-color: var(--annotation); }
.creation-materials small { display: block; color: var(--pencil); }
.creation-style-picker { min-width: 0; margin: 0; border: 1px solid var(--rule); border-radius: 6px; }
.creation-constraints { display: grid; gap: 8px; min-width: 0; margin: 0; border: 1px solid var(--rule); border-radius: 6px; }
.creation-constraint-report { display: grid; gap: 4px; padding-block: 8px; border-block: 1px solid var(--rule); overflow-wrap: anywhere; }
.creation-constraint-report h3 { margin-block-start: 8px; }
.creation-constraint-report ul { margin-block: 0 4px; padding-inline-start: 20px; }
.creation-constraint-report li + li { margin-block-start: 8px; }
.creation-sheet .creation-constraint-warning { color: var(--failed); }
.creation-mobile :is(button, select, summary, .creation-materials label) { min-height: 44px; }
.creation-mobile :deep(.style-pane :is(button, select, summary, .style-choices label)) { min-height: 44px; }
.creation-mobile .creation-paragraphs button { min-width: 48px; }
</style>
