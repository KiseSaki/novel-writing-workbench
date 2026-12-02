<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { sceneTextFields } from '../shared/library'
import type { CharacterProfile, Idea, SceneCard, SceneFields, TextSelection } from '../shared/library'
import { local, message } from './device'
import type { Chapter } from './device'

const props = defineProps<{ chapter: Chapter; initialIdea?: Idea; selectionText: string; selection: () => Promise<TextSelection>;
  returnToSource: (source: NonNullable<SceneCard['source']>) => Promise<void> }>()
const emit = defineEmits<{ expand: []; change: []; warning: [warning: string] }>()
const owner = computed(() => ({ workId: props.chapter.workId, chapterId: props.chapter.id }))
const cards = ref<SceneCard[]>([])
const people = ref<CharacterProfile[]>([])
const draft = ref<SceneFields & { id: string }>()
const attach = ref(false)
const busy = ref(false)
const loaded = ref(false)
const error = ref('')
const receipt = ref('')
const labels = { place: '地点', viewpoint: '视角', goal: '目标', conflict: '冲突', outcome: '结局' }
let initial = ''

async function run(action: () => Promise<void>, fallback: string) {
  if (busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, fallback) }
  finally { busy.value = false }
}

const refresh = () => run(async () => {
  const [scenes, cast] = await Promise.all([local.listScenes(owner.value, props.chapter.generation),
    local.listCharacters(props.chapter.workId, props.chapter.generation)])
  cards.value = scenes.cards
  people.value = cast.people
  loaded.value = true
}, '场景未能读取，请重试。')

function canLeave() {
  return !busy.value && (!draft.value || (!attach.value && initial === JSON.stringify(draft.value)) || window.confirm('放弃本次未保存的场景？'))
}

function clear() {
  draft.value = undefined
  attach.value = false
}

function back() {
  if (!draft.value) return false
  if (canLeave()) clear()
  return true
}

function start(fromSelection = false, idea?: Idea) {
  const from = idea?.body ?? (fromSelection ? props.selectionText : '')
  draft.value = { id: crypto.randomUUID(), title: from.trim().split('\n')[0].slice(0, 80).replace(/[\uD800-\uDFFF]/gu, ''),
    characterIds: idea?.characterId ? [idea.characterId] : [], place: '', viewpoint: '', goal: idea?.body ?? '', conflict: '', outcome: '' }
  initial = idea ? '' : JSON.stringify(draft.value)
  attach.value = fromSelection
  error.value = receipt.value = ''
  emit('expand')
}

function edit(card: SceneCard) {
  const { source: _source, ...fields } = card
  draft.value = { ...fields, characterIds: [...fields.characterIds] }
  initial = JSON.stringify(draft.value)
  attach.value = false
  error.value = receipt.value = ''
  emit('expand')
}

function save() {
  const fields = draft.value
  if (!fields?.title.trim()) return
  void run(async () => {
    const selection = attach.value ? await props.selection() : undefined
    const result = await local.saveScene({ ...owner.value, ...fields, selection }, props.chapter.generation)
    cards.value = result.cards
    clear()
    emit('change')
    emit('warning', result.warning ?? '')
    receipt.value = '场景已保存。'
  }, '场景未能保存，请重试。')
}

function move(card: SceneCard, delta: number) {
  void run(async () => {
    const result = await local.moveScene(owner.value, card.id, delta, props.chapter.generation)
    cards.value = result.cards
    emit('change')
    emit('warning', result.warning ?? '')
    receipt.value = '场景顺序已更新。'
  }, '未能调整场景顺序，请重试。')
}

onMounted(async () => {
  await refresh()
  if (props.initialIdea) start(false, props.initialIdea)
})

defineExpose({ back, canLeave })
</script>

<template>
  <section class="mobile-character-resource planning-scroll" aria-labelledby="mobile-scene-heading">
    <header class="planning-owner actions">
      <h3 id="mobile-scene-heading">{{ chapter.title }} · 场景</h3>
      <template v-if="!draft">
        <button type="button" :disabled="busy || !loaded" @click="start()">新建场景</button>
        <button v-if="selectionText" type="button" :disabled="busy || !loaded" @click="start(true)">从所选正文建卡</button>
      </template>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="busy || receipt" class="sync-feedback" role="status">{{ busy ? '正在处理…' : receipt }}</p>
    <button v-if="!loaded && error" type="button" :disabled="busy" @click="refresh">重试读取</button>
    <form v-if="draft" class="planning-fields" @submit.prevent="save">
      <label>场景标题<input v-model="draft.title" required maxlength="160" :disabled="busy"></label>
      <fieldset v-if="people.length" class="planning-cast" :disabled="busy">
        <legend>人物</legend>
        <label v-for="person in people" :key="person.id">
          <input v-model="draft.characterIds" type="checkbox" :value="person.id"> {{ person.name }}{{ person.aliases.length ? ` · ${person.aliases.join('、')}` : '' }}
        </label>
      </fieldset>
      <label v-for="key in sceneTextFields" :key="key">{{ labels[key] }}
        <input v-if="key === 'place' || key === 'viewpoint'" v-model="draft[key]" :disabled="busy">
        <textarea v-else v-model="draft[key]" rows="2" :disabled="busy"></textarea>
      </label>
      <label v-if="selectionText" class="planning-check"><input v-model="attach" type="checkbox" :disabled="busy"> 关联所选正文</label>
      <blockquote v-if="attach" class="planning-quote">{{ selectionText }}</blockquote>
      <div class="actions">
        <button type="button" :disabled="busy" @click="back">返回场景</button>
        <button type="submit" class="ink-button" :disabled="busy || !draft.title.trim()">保存场景</button>
      </div>
    </form>
    <p v-else-if="loaded && !cards.length && !busy" class="empty-line">还没有场景。可先建卡，也可选中正文后补卡。</p>
    <ol v-else-if="cards.length" class="rule-list scene-list">
      <li v-for="(card, index) in cards" :key="card.id">
        <details>
          <summary>{{ card.title }}</summary>
          <dl>
            <template v-if="card.characterIds.length">
              <dt>人物</dt><dd>{{ people.filter(({ id }) => card.characterIds.includes(id)).map(({ name }) => name).join('、') }}</dd>
            </template>
            <template v-for="key in sceneTextFields" :key="key">
              <template v-if="card[key]"><dt>{{ labels[key] }}</dt><dd>{{ card[key] }}</dd></template>
            </template>
          </dl>
          <blockquote v-if="card.source" class="planning-quote">{{ card.source.quote }}</blockquote>
          <p v-if="card.source && !card.source.location" class="scene-source-pending">原文待定位，已保留摘录。</p>
          <div class="actions">
            <button v-if="card.source?.location" type="button" :disabled="busy"
              @click="run(() => returnToSource(card.source!), '无法定位原文，请重新打开场景。')">回到原段</button>
            <button type="button" :disabled="busy" @click="edit(card)">编辑场景</button>
            <button type="button" :disabled="busy || index === 0" :aria-label="`上移 ${card.title}`" @click="move(card, -1)">上移</button>
            <button type="button" :disabled="busy || index === cards.length - 1" :aria-label="`下移 ${card.title}`" @click="move(card, 1)">下移</button>
          </div>
        </details>
      </li>
    </ol>
  </section>
</template>
