<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { viewpointLabels } from './secret-knowledge'
import { styleDraftOf, styleFields, styleKeys, stylePeopleLimit, styleSampleLimit, styleTextLimit, styleVoices } from './style-profile'
import type { StyleCandidate, StyleDraft, StylePreview, StyleState } from './style-profile'
import type { TitledItem } from './library'
import type { WritingToolsApi } from './writing-tools'

const props = defineProps<{ api: WritingToolsApi; id: string; people: TitledItem[]; modelReady: boolean }>()
const emit = defineEmits<{ settings: []; available: [value: string[] | null]; busy: [value: boolean] }>()

const state = shallowRef<StyleState>()
const preview = shallowRef<StylePreview>()
const candidate = shallowRef<StyleCandidate>()
const draft = ref<StyleDraft>()
const chapterIds = ref<string[]>([])
const personIds = ref<string[]>([])
const voicePerson = ref('')
const filter = ref('')
const pending = ref(false)
const heading = ref<HTMLElement>()
const error = ref('')
const status = ref('')
const backup = ref('')
let active = true

const names = computed(() => viewpointLabels(props.people))
const visibleChapters = computed(() => {
  const query = filter.value.trim()
  return state.value?.chapters.filter(({ title, volume }) => !query || title.includes(query) || volume.includes(query)) ?? []
})
const voiceRows = computed(() => props.people.filter(({ id }) => draft.value && Object.hasOwn(draft.value.voices, id)))
const remainingPeople = computed(() => props.people.filter(({ id }) => !draft.value || !Object.hasOwn(draft.value.voices, id)))
const populated = computed(() => !!draft.value && [...Object.values(draft.value.fields), ...Object.values(draft.value.voices)].some((value) => value.trim()))

function read(value: StyleState) {
  state.value = value
  emit('available', styleVoices(value.profile))
}

async function perform(action: () => Promise<void>) {
  if (pending.value) return
  pending.value = true
  emit('busy', true)
  error.value = status.value = ''
  try { await action() }
  catch (failure) { if (active) error.value = failure instanceof Error ? failure.message : '文风档案操作未完成，请重试。' }
  finally {
    pending.value = false
    if (active) emit('busy', false)
  }
}

function load() {
  void perform(async () => {
    const result = await props.api.styleState(props.id)
    if (active) read(result)
  })
}

function focusHeading() { void nextTick(() => heading.value?.focus()) }

function prepare() {
  void perform(async () => {
    const result = await props.api.stylePrepare(props.id, [...chapterIds.value], [...personIds.value])
    if (!active) return
    preview.value = result
    focusHeading()
  })
}

function send() {
  const checked = preview.value
  if (!checked) return
  preview.value = undefined
  void perform(async () => {
    const result = await props.api.styleGenerate(props.id, checked.token)
    if (!active) return
    candidate.value = result
    const previous = state.value?.profile
    const existingVoices = previous ? styleDraftOf(previous).voices : {}
    draft.value = { fields: { ...result.draft.fields }, voices: { ...existingVoices, ...result.draft.voices } }
    focusHeading()
  })
}

function edit() {
  if (!state.value?.profile) return
  error.value = status.value = ''
  draft.value = styleDraftOf(state.value.profile)
  focusHeading()
}

function cancelEdit() {
  draft.value = candidate.value = undefined
  voicePerson.value = error.value = ''
  focusHeading()
}

function addVoice() {
  if (!draft.value || !voicePerson.value) return
  draft.value.voices[voicePerson.value] = ''
  voicePerson.value = ''
}

function save() {
  const edited = draft.value
  if (!edited) return
  void perform(async () => {
    const result = await props.api.styleSave(props.id, { fields: { ...edited.fields }, voices: { ...edited.voices } }, candidate.value?.token)
    if (!active) return
    read(result.value)
    cancelEdit()
    status.value = '已保存为本作品的正式文风档案。'
    backup.value = result.dailyBackupWarning ?? ''
  })
}

function back() {
  if (pending.value) return true
  if (preview.value) { preview.value = undefined; focusHeading(); return true }
  if (draft.value) { cancelEdit(); return true }
  return false
}

onMounted(load)
onBeforeUnmount(() => { active = false })
defineExpose({ back })
</script>

<template>
  <section class="style-pane" aria-labelledby="style-title">
    <h3 id="style-title" ref="heading" tabindex="-1">{{ preview ? '核对样章发送范围' : candidate ? '校正文风候选' : draft ? '编辑已确认档案' : '文风档案' }}</h3>
    <p v-if="pending" class="style-muted" role="status">{{ preview ? '正在核对…' : state ? '正在处理…' : '正在读取本作品档案…' }}</p>
    <p v-if="error" class="style-error" role="alert">{{ error }}</p>
    <p v-if="status || backup" role="status">{{ status }} {{ backup }}</p>
    <button v-if="!state && !pending" type="button" @click="load">重新读取档案</button>

    <template v-if="preview">
      <dl class="style-destination"><dt>服务</dt><dd>{{ preview.endpoint }}</dd><dt>模型</dt><dd>{{ preview.model }}</dd></dl>
      <p>将发送以下 {{ preview.samples.length }} 篇已保存样章的全文。</p>
      <details v-for="sample in preview.samples" :key="sample.id">
        <summary>{{ sample.volume }} / {{ sample.title }} · 保存版本 {{ sample.revision }}</summary>
        <p class="style-muted">章节标识 <code>{{ sample.id }}</code></p>
        <blockquote>{{ sample.body }}</blockquote>
      </details>
      <p v-if="preview.people.length">一并发送以下人物姓名及对应身份：</p>
      <ul v-if="preview.people.length">
        <li v-for="person in preview.people" :key="person.id">{{ person.title }} · {{ person.id }}</li>
      </ul>
      <div class="style-actions">
        <button type="button" @click="back">返回选样章</button>
        <button type="button" class="style-primary" @click="send">确认发送样章</button>
      </div>
    </template>

    <template v-else-if="state">
      <section v-if="state.profile" class="style-frame" aria-label="已确认档案">
        <details :open="!draft">
          <summary>已确认档案</summary>
          <dl class="style-record">
            <template v-for="key in styleKeys" :key="key">
              <dt>{{ styleFields[key] }}</dt>
              <dd>{{ state.profile.fields[key].text || '未填写' }}<small v-if="state.profile.fields[key].edited">作者修订</small></dd>
            </template>
            <template v-for="(voice, id) in state.profile.voices" :key="id">
              <dt v-if="voice.text">对白风格 · {{ names.get(id) }}</dt>
              <dd v-if="voice.text">{{ voice.text }}<small v-if="voice.edited">作者修订</small></dd>
            </template>
          </dl>
          <h4>样章来源</h4>
          <details v-for="sample in state.profile.samples" :key="sample.chapterId">
            <summary>{{ sample.title }} · 取样时保存版本 {{ sample.revision }}{{ state.changedSamples.includes(sample.chapterId) ? ' · 正文已变化' : '' }}</summary>
            <p class="style-muted">取样正文 SHA-256</p><code>{{ sample.bodyHash }}</code>
          </details>
        </details>
        <button v-if="!draft" type="button" :disabled="pending" @click="edit">编辑已确认档案</button>
      </section>
      <p v-else class="style-muted">本作品还没有已确认档案。</p>

      <form v-if="draft" class="style-form" @submit.prevent="save">
        <p v-if="candidate">本机候选 · 作者确认后入库</p>
        <ul v-if="candidate" class="style-muted">
          <li v-for="sample in candidate.samples" :key="sample.chapterId">{{ sample.title }} · 取样时保存版本 {{ sample.revision }}</li>
        </ul>
        <label v-for="key in styleKeys" :key="key" class="style-field">{{ styleFields[key] }}
          <textarea v-model="draft.fields[key]" rows="2" :maxlength="styleTextLimit" :disabled="pending" />
        </label>
        <h4>人物对白风格</h4>
        <label v-for="person in voiceRows" :key="person.id" class="style-field">对白风格 · {{ names.get(person.id) }}
          <textarea v-model="draft.voices[person.id]" rows="2" :maxlength="styleTextLimit" :disabled="pending" />
        </label>
        <div v-if="remainingPeople.length" class="style-actions">
          <select v-model="voicePerson" aria-label="添加对白风格人物" :disabled="pending">
            <option value="">选择人物</option>
            <option v-for="person in remainingPeople" :key="person.id" :value="person.id">{{ names.get(person.id) }}</option>
          </select>
          <button type="button" :disabled="pending || !voicePerson" @click="addVoice">添加对白风格</button>
        </div>
        <div class="style-actions">
          <button type="button" :disabled="pending" @click="cancelEdit">{{ candidate ? '放弃候选' : '取消编辑' }}</button>
          <button type="submit" class="style-primary" :disabled="pending || !populated">{{ candidate ? '确认入库' : '保存档案修订' }}</button>
        </div>
      </form>

      <form v-else class="style-form" @submit.prevent="prepare">
        <h4>选择自己的已保存样章</h4>
        <p v-if="!state.chapters.length" class="style-muted">先在本作品保存一章正文。</p>
        <template v-else>
          <label class="style-field">查找章名或卷名 <input v-model="filter" type="search" :disabled="pending" /></label>
          <fieldset class="style-choices" :disabled="pending">
            <legend>已选样章 {{ chapterIds.length }} / {{ styleSampleLimit }}</legend>
            <label v-for="sample in visibleChapters" :key="sample.id">
              <input v-model="chapterIds" type="checkbox" :value="sample.id" :disabled="chapterIds.length >= styleSampleLimit && !chapterIds.includes(sample.id)" />
              <span>{{ sample.volume }} / {{ sample.title }} <small>保存版本 {{ sample.revision }}</small></span>
            </label>
            <p v-if="!visibleChapters.length" class="style-muted">没有匹配的章节。</p>
          </fieldset>
        </template>
        <details v-if="people.length">
          <summary>选定要提取对白风格的人物（可选，已选 {{ personIds.length }}）</summary>
          <fieldset class="style-choices" :disabled="pending" aria-label="提取对白风格的人物">
            <label v-for="person in people" :key="person.id">
              <input v-model="personIds" type="checkbox" :value="person.id" :disabled="personIds.length >= stylePeopleLimit && !personIds.includes(person.id)" />
              <span>{{ names.get(person.id) }}</span>
            </label>
          </fieldset>
        </details>
        <div class="style-actions">
          <button v-if="!modelReady" type="button" :disabled="pending" @click="emit('settings')">打开模型设置</button>
          <button v-else type="submit" class="style-primary" :disabled="pending || !chapterIds.length">预览样章发送范围</button>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.style-pane,.style-form,.style-field { display: grid; gap: 12px; min-width: 0; }
.style-pane h3,.style-pane h4,.style-pane p,.style-pane dl,.style-pane blockquote { margin: 0; }
.style-muted,small { color: var(--pencil); }
.style-error { color: var(--failed); }
.style-destination,.style-record { display: grid; grid-template-columns: minmax(76px, auto) minmax(0, 1fr); gap: 6px 12px; }
.style-record { padding-block: 10px; }
dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
small { margin-inline-start: 0.5em; }
.style-frame,.style-choices { min-width: 0; padding: 10px; border: 1px solid var(--rule); border-radius: 6px; }
.style-frame button { margin-top: 10px; }
.style-choices { display: grid; gap: 9px; max-height: 14rem; overflow: auto; margin: 0; }
.style-choices label { display: flex; gap: 8px; align-items: start; }
.style-field { gap: 5px; }
.style-field textarea,.style-field input,.style-actions select { width: 100%; min-width: 0; padding: 8px; font: inherit;
  color: var(--ink); background: var(--field); border: 1px solid var(--rule); border-radius: 4px; }
.style-field textarea { resize: vertical; }
summary { cursor: pointer; overflow-wrap: anywhere; }
code { overflow-wrap: anywhere; }
blockquote { padding: 8px 12px; border-inline-start: 2px solid var(--rule); white-space: pre-wrap; overflow-wrap: anywhere; }
.style-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.style-actions select { width: auto; max-width: 100%; }
.style-primary { background: var(--annotation); border-color: var(--annotation); color: var(--paper); }
</style>
