<script setup lang="ts">
import { nextTick, ref, shallowRef, watch } from 'vue'
import { sceneTextFields } from '../shared/library'
import type { ChapterOwner, CharacterProfile, Idea, SceneCard, SceneFields, SceneWrite, TextSelection } from '../shared/library'

type SelectedText = { selection: TextSelection; quote: string }
const props = defineProps<{
  owner: ChapterOwner
  chapterTitle: string
  busy: boolean
  active: boolean
  refresh: number
  run: (action: () => Promise<void>) => Promise<boolean>
  selectedText: () => SelectedText | undefined
}>()
const emit = defineEmits<{ jump: [id: string]; warning: [value: string] }>()
const api = window.workbench
const panel = ref<HTMLElement>()
const title = ref<HTMLInputElement>()
const cards = shallowRef<SceneCard[]>([])
const people = shallowRef<CharacterProfile[]>([])
const pending = ref(false)
const error = ref('')
const selectionError = ref('')
const receipt = ref('')
const draft = ref<SceneFields & { id: string }>()
const editing = ref(false)
const source = shallowRef<SelectedText>()
let load = 0
const labels: Record<typeof sceneTextFields[number], string> = {
  place: '地点', viewpoint: '视角', goal: '目标', conflict: '冲突', outcome: '结局',
}

async function refresh() {
  const request = ++load
  pending.value = true
  try {
    const [scenes, cast] = await Promise.all([api.listScenes(props.owner), api.listCharacters(props.owner.workId)])
    if (request !== load) return
    cards.value = scenes
    people.value = cast
    error.value = ''
  } catch {
    if (request === load) error.value = '场景未能读取，请重试。'
  } finally {
    if (request === load) pending.value = false
  }
}

watch(() => [props.active, props.refresh], () => {
  if (props.active) void refresh()
}, { immediate: true })

function clearDraft() {
  draft.value = undefined
  source.value = undefined
  selectionError.value = ''
  editing.value = false
}

function focus() {
  if (draft.value) title.value?.focus()
  else {
    const button = panel.value?.querySelector<HTMLButtonElement>('.new-scene')
    if (button && !button.disabled) button.focus()
    else panel.value?.focus()
  }
}

async function start(idea?: Idea, quote?: SelectedText) {
  receipt.value = ''
  selectionError.value = ''
  draft.value = {
    id: crypto.randomUUID(), title: (idea?.body ?? quote?.quote ?? '').trim().split('\n')[0].slice(0, 80).toWellFormed(),
    characterIds: idea?.characterId ? [idea.characterId] : [], place: '', viewpoint: '', goal: idea?.body ?? '',
    conflict: '', outcome: '',
  }
  source.value = quote
  editing.value = Boolean(idea || quote)
  await nextTick()
  focus()
}

async function edit(card: SceneCard) {
  const { source: _source, ...fields } = card
  draft.value = { ...fields, characterIds: [...fields.characterIds] }
  source.value = undefined
  receipt.value = selectionError.value = ''
  editing.value = false
  await nextTick()
  focus()
}

async function attachSelected() {
  if (!draft.value) return
  selectionError.value = ''
  await props.run(async () => {
    const selected = props.selectedText()
    if (!selected) {
      selectionError.value = '请先在本章正文中选中一段原文。'
      return
    }
    source.value = selected
    editing.value = true
  })
}

async function save() {
  const values = draft.value
  if (!values?.title.trim()) return
  const write: SceneWrite = {
    ...props.owner, ...values, title: values.title.trim(), characterIds: [...values.characterIds],
    selection: source.value?.selection,
  }
  receipt.value = selectionError.value = ''
  await props.run(async () => {
    try {
      const result = await api.saveScene(write)
      ++load
      cards.value = result.value
      pending.value = false
      clearDraft()
      emit('warning', result.dailyBackupWarning ?? '')
      receipt.value = '场景已保存。'
    } catch {
      selectionError.value = write.selection
        ? '场景未能保存。若正文已更新，请重新选择关联段落再试。'
        : '场景未能保存，请重试。'
    }
  })
}

function discard() {
  clearDraft()
  void nextTick(focus)
}

defineExpose({ focus, start, editing })
</script>

<template>
  <section ref="panel" class="scene-panel" tabindex="-1" aria-labelledby="scene-heading">
    <div class="planning-heading">
      <h3 id="scene-heading">{{ chapterTitle }} · 场景</h3>
      <button type="button" class="new-scene" :disabled="busy || pending || editing" @click="start()">新建场景</button>
    </div>
    <form v-if="draft" class="planning-form scene-form" @submit.prevent="save" @input="editing = true">
      <label>场景标题<input ref="title" v-model="draft.title" maxlength="160" required :readonly="busy"></label>
      <fieldset v-if="people.length" class="scene-cast" :disabled="busy">
        <legend>人物</legend>
        <label v-for="person in people" :key="person.id" :title="person.notes">
          <input v-model="draft.characterIds" type="checkbox" :value="person.id" @change="editing = true">
          {{ person.name }}{{ person.aliases.length ? ` · ${person.aliases.join('、')}` : '' }}{{ person.notes ? ` · ${person.notes}` : '' }}
        </label>
      </fieldset>
      <p v-else class="planning-meta">本书尚无人物档案。</p>
      <label v-for="field in sceneTextFields" :key="field">{{ labels[field] }}
        <textarea v-if="field === 'goal' || field === 'conflict' || field === 'outcome'"
          v-model="draft[field]" rows="2" :readonly="busy"></textarea>
        <input v-else v-model="draft[field]" :readonly="busy">
      </label>
      <div class="scene-source">
        <p v-if="source" class="planning-meta">将关联以下正文</p>
        <blockquote v-if="source">{{ source.quote }}</blockquote>
        <button type="button" :disabled="busy" @click="attachSelected">用所选正文关联</button>
        <button v-if="source" type="button" :disabled="busy" @click="source = undefined">取消本次关联</button>
      </div>
      <p v-if="selectionError" class="form-error" role="alert">{{ selectionError }}</p>
      <div class="planning-actions">
        <button type="button" :disabled="busy" @click="discard">{{ editing ? '放弃编辑' : '取消' }}</button>
        <button class="primary" type="submit" :disabled="busy || !draft.title.trim()">保存场景</button>
      </div>
    </form>
    <p v-if="receipt" class="planning-meta" role="status">{{ receipt }}</p>
    <p v-if="pending && !cards.length" class="planning-meta" role="status">正在读取场景…</p>
    <div v-if="error" class="planning-actions">
      <p class="form-error" role="alert">{{ error }}</p>
      <button type="button" :disabled="busy || pending" @click="refresh">重试读取</button>
    </div>
    <p v-if="!pending && !cards.length && !error && !draft" class="planning-meta">还没有场景。可先建卡，也可选中正文后补卡。</p>
    <ol class="planning-list scene-list" aria-label="本章场景">
      <li v-for="card in cards" :key="card.id">
        <div class="planning-heading">
          <h4>{{ card.title }}</h4>
          <button type="button" :disabled="busy || editing" :aria-label="`编辑场景 · ${card.title}`" @click="edit(card)">编辑</button>
        </div>
        <dl v-if="card.characterIds.length || sceneTextFields.some(field => card[field])" class="scene-details">
          <template v-if="card.characterIds.length">
            <dt>人物</dt><dd>{{ people.filter(person => card.characterIds.includes(person.id)).map(person => person.name).join('、') }}</dd>
          </template>
          <template v-for="field in sceneTextFields" :key="field">
            <dt v-if="card[field]">{{ labels[field] }}</dt><dd v-if="card[field]">{{ card[field] }}</dd>
          </template>
        </dl>
        <div class="scene-source">
          <p v-if="card.source" class="planning-meta">{{ card.source.location ? '关联正文' : '正文待定位 · 保留原摘录' }}</p>
          <blockquote v-if="card.source">{{ card.source.quote }}</blockquote>
          <button v-if="card.source?.location" type="button" :disabled="busy" @click="emit('jump', card.id)">定位到正文</button>
          <p v-else-if="!card.source" class="planning-meta">尚未关联正文</p>
        </div>
      </li>
    </ol>
  </section>
</template>
