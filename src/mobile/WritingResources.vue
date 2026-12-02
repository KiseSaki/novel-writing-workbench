<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { normalizeBody, outlineLevels } from '../shared/library'
import type { ChapterSource, Idea, Outline, OutlineLevel, OutlineOwner, SceneCard, TextSelection, WorldEndpoint } from '../shared/library'
import { SaveQueue } from '../renderer/save-queue'
import type { SaveStatus } from '../renderer/save-queue'
import { continuityApi, knowledge, local, plotApi, secretsApi } from './device'
import type { Chapter, Recoverable, SourceRequest } from './device'
import CharacterResources from './CharacterResources.vue'
import WorldResources from './WorldResources.vue'
import SceneResources from './SceneResources.vue'
import MobileAnalysis from './MobileAnalysis.vue'
import PlotPanel from '../shared/PlotPanel.vue'
import KnowledgePanel from '../shared/KnowledgePanel.vue'

const props = defineProps<{ chapter: Chapter; workTitle: string; selectionText: string; selection: () => Promise<TextSelection>;
  jump: (request: SourceRequest) => Promise<void>; locateScene: (source: NonNullable<SceneCard['source']>) => Promise<void>;
  saveForAnalysis: () => Promise<number>; savedRevision: number; paragraph: () => Promise<TextSelection> }>()
const emit = defineEmits<{ close: []; change: []; settings: [purpose: 'analysis' | 'knowledge']; warning: [message: string]; 'reveal-scene': [] }>()
type Section = 'outline' | 'characters' | 'world' | 'scenes' | 'analysis' | 'knowledge' | 'plot'
type LinkedCard = { section: 'characters' | 'world'; id: string }
const dialog = ref<HTMLDialogElement>()
const editor = ref<HTMLTextAreaElement>()
const characters = ref<InstanceType<typeof CharacterResources>>()
const world = ref<InstanceType<typeof WorldResources>>()
const scenes = ref<InstanceType<typeof SceneResources>>()
const seedScene = ref<Idea>()
const analysis = ref<InstanceType<typeof MobileAnalysis>>()
const plotPanel = ref<InstanceType<typeof PlotPanel>>()
const plot = computed(() => plotApi(props.chapter.workId, props.chapter.generation))
const historyApi = computed(() => continuityApi(props.chapter.workId, props.chapter.generation))
const secrets = computed(() => secretsApi(props.chapter.workId, props.chapter.generation))
const plotId = ref<string>()
const initialName = ref<string>()
async function readPlotReference(kind: 'person' | 'entry' | 'scene', id: string, chapterId?: string) {
  const { workId, generation } = props.chapter
  if (kind === 'person') return local.readCharacter(workId, id, generation)
  if (kind === 'entry') return local.readWorldEntry(workId, id, generation)
  return chapterId ? (await local.listScenes({ workId, chapterId }, generation)).cards.find((scene) => scene.id === id) : undefined
}
const knowledgePanel = ref<InstanceType<typeof KnowledgePanel>>()
const section = ref<Section>('outline')
const sections = { outline: '大纲', characters: '人物', world: '设定', scenes: '场景', analysis: '分析', knowledge: '章节知识', plot: '剧情资料' } as const
const knowledgeOwner = computed(() => ({ chapterId: props.chapter.id, workId: props.chapter.workId, generation: props.chapter.generation }))
const linkedId = ref<string>()
const linkedCards = ref<LinkedCard[]>([])
const visible = ref(false)
const level = ref<OutlineLevel>('chapter')
const full = ref(false)
const busy = ref(false)
const composing = ref(false)
const status = ref<SaveStatus>('saved')
const recovered = ref<Recoverable>()
const conflict = computed(() => status.value === 'conflict' ||
  (recovered.value !== undefined && recovered.value.revision !== saved[level.value].revision))
const notice = ref('')
const saved = { ...props.chapter.outlines }
const labels = { chapter: '章纲', volume: '卷纲', work: '总纲' }
const statusLabels: Record<SaveStatus, string> = {
  saved: '大纲已存本机', pending: '大纲待保存', saving: '正在保存大纲…',
  failed: '大纲保存失败，输入已保留', conflict: '已存大纲发生变化，输入已保留',
}
const ownerTitle = computed(() => ({ chapter: props.chapter.title, volume: props.chapter.volumeTitle, work: props.workTitle })[level.value])
const path = computed(() => level.value === 'chapter' ? `${props.workTitle} ／ ${props.chapter.volumeTitle}` : props.workTitle)
const statusText = computed(() => composing.value ? '正在组词…' : conflict.value ? statusLabels.conflict
  : recovered.value ? '已找回未提交的大纲草稿' : statusLabels[status.value])
let completed = ''
let queue: SaveQueue | undefined
let compositionTimer: ReturnType<typeof setTimeout> | undefined
let stashing: Promise<boolean> | undefined

function owner(target: OutlineLevel): OutlineOwner {
  const { id: chapterId, workId, volumeId } = props.chapter
  return { chapterId, workId, volumeId, level: target }
}

function newQueue(target: OutlineLevel, initial: Outline) {
  const scope = owner(target)
  return new SaveQueue(scope.chapterId, initial, async ({ body, revision }) => {
    const result = await local.saveOutline({ ...scope, body, revision }, props.chapter.generation, recovered.value?.revision)
    emit('warning', result.dailyBackupWarning ?? '')
    if (result.kind === 'saved') {
      saved[target] = { body, revision: result.revision }
      recovered.value = undefined
      emit('change')
    }
    return result
  }, (state) => {
    status.value = state
    if (state === 'failed' || state === 'conflict') void stash()
  })
}

async function select(target: OutlineLevel) {
  queue?.stopTimer()
  level.value = target
  const initial = saved[target]
  recovered.value = initial.draft
  completed = initial.draft?.body ?? initial.body
  queue = newQueue(target, initial)
  status.value = 'saved'
  await nextTick()
  if (editor.value) editor.value.value = completed
}

async function stash() {
  if (!queue) return true
  if (stashing) return stashing
  const write = { ...owner(level.value), body: completed, revision: recovered.value?.revision ?? queue.savedRevision }
  const action = local.stashOutline(write, props.chapter.generation).then(() => true, () => false)
  stashing = action
  return action.finally(() => { if (stashing === action) stashing = undefined })
}

function recordInput() {
  if (!editor.value) return
  completed = normalizeBody(editor.value.value)
  notice.value = ''
  if (!recovered.value) queue?.edit(completed)
}

function input(event: Event) {
  if (!composing.value && !(event as InputEvent).isComposing) recordInput()
}

function startComposition() {
  clearTimeout(compositionTimer)
  composing.value = true
  queue?.setComposing(true)
}

function endComposition() {
  // 等待最终候选上屏，保存队列只接收已完成的输入。
  compositionTimer = setTimeout(() => {
    recordInput()
    composing.value = false
    queue?.setComposing(false)
  }, 0)
}

async function saveThen(action: () => void | Promise<void>, retry = false) {
  if (busy.value || !queue) return
  if (composing.value) {
    notice.value = '请先在键盘上确认输入的候选词。'
    return
  }
  busy.value = true
  try {
    recordInput()
    if (stashing) await stashing
    if (conflict.value) {
      if (!retry || !window.confirm('用当前输入覆盖本机已存大纲？')) return
      const latest = await local.readOutline(owner(level.value), props.chapter.generation)
      saved[level.value] = latest
      queue = newQueue(level.value, latest)
      status.value = 'saved'
    }
    if (recovered.value || retry) queue.edit(completed)
    if (!await queue.flush(retry)) {
      if (!await stash()) notice.value = '无法写入本机草稿区，请在此页重试。'
      return
    }
    if (recovered.value) {
      // 草稿改回已存文本时，仍需确认并清除恢复记录。
      const result = await local.saveOutline({ ...owner(level.value), body: completed, revision: queue.savedRevision },
        props.chapter.generation, recovered.value.revision)
      if (result.kind !== 'saved') {
        status.value = result.kind === 'conflict' ? 'conflict' : 'failed'
        return
      }
      saved[level.value] = { body: completed, revision: result.revision }
      recovered.value = undefined
    }
    await action()
  } catch { notice.value = '暂时无法确认本机大纲，请重试。' }
  finally { busy.value = false }
}

function open(initial: Section = 'outline', idea?: Idea, initialPlot?: string, fromName?: string) {
  plotId.value = initialPlot
  initialName.value = fromName
  full.value = initial === 'plot' || initial === 'characters'
  section.value = initial
  seedScene.value = idea
  linkedId.value = undefined
  linkedCards.value = []
  visible.value = true
  notice.value = ''
  if (initial === 'outline') void select('chapter')
  dialog.value?.showModal()
}

function close() {
  dialog.value?.close()
  visible.value = false
  queue?.stopTimer()
  queue = undefined
  emit('close')
}

function canLeave() {
  if (section.value === 'characters') return characters.value?.canLeave()
  if (section.value === 'world') return world.value?.canLeave()
  if (section.value === 'scenes') return scenes.value?.canLeave()
  if (section.value === 'analysis') return analysis.value?.canLeave()
  if (section.value === 'knowledge') return knowledgePanel.value?.canLeave()
  if (section.value === 'plot') return plotPanel.value?.canLeave()
  return true
}

function showSection(target: Section, history = false) {
  if (!canLeave()) return
  if (section.value === target) {
    if (history) plotPanel.value?.showHistory()
    return
  }
  const switchTo = () => {
    queue?.stopTimer()
    queue = undefined
    section.value = target
    linkedId.value = undefined
    linkedCards.value = []
    seedScene.value = undefined
    plotId.value = history ? 'history:' + props.chapter.id : undefined
    full.value = target === 'plot'
    if (target === 'outline') void select('chapter')
    if (target === 'knowledge') void nextTick(() => knowledgePanel.value?.focus())
  }
  if (section.value === 'outline') void saveThen(switchTo)
  else switchTo()
}

function follow(target: WorldEndpoint, fromId: string) {
  const current = section.value
  if (current !== 'characters' && current !== 'world') return
  linkedCards.value.push({ section: current, id: fromId })
  linkedId.value = target.id
  section.value = target.kind === 'entry' ? 'world' : 'characters'
  full.value = true
}

function linkedBack() {
  const previous = linkedCards.value.pop()
  if (!previous) return
  linkedId.value = previous.id
  section.value = previous.section
}

function collapse() {
  if (section.value === 'outline') void saveThen(close)
  else if (canLeave()) close()
}

function back() {
  if (section.value === 'characters' && characters.value?.back()) return
  if (section.value === 'world' && world.value?.back()) return
  if (section.value === 'scenes' && scenes.value?.back()) return
  if (section.value === 'analysis' && analysis.value?.back()) return
  if (section.value === 'knowledge' && knowledgePanel.value?.back()) return
  if (section.value === 'plot' && plotPanel.value?.back()) return
  if (!full.value) collapse()
  else if (section.value !== 'outline') full.value = false
  else void saveThen(() => { full.value = false })
}
const settingsForKnowledge = () => emit('settings', 'knowledge')

async function jumpPlot(id: string, source: ChapterSource) {
  await props.jump({ kind: 'plot', plotId: id, source, reselect: false })
}

async function jumpKnowledge(source: ChapterSource) {
  await props.jump({ kind: 'knowledge', source, reselect: false })
}

async function returnToSceneSource(source: NonNullable<SceneCard['source']>) {
  await props.locateScene(source)
  close()
  emit('reveal-scene')
}
const retry = () => saveThen(() => editor.value?.focus({ preventScroll: true }), true)

async function suspend() {
  if (!dialog.value?.open || !queue) return
  const active = queue
  if (recovered.value || !await active.flushCompleted() || active.status !== 'saved') {
    if (queue === active) await stash()
  }
}

onBeforeUnmount(() => {
  clearTimeout(compositionTimer)
  queue?.stopTimer()
})
defineExpose({ open, suspend, snapshot: () => ({ ...saved }) })
</script>

<template>
  <dialog ref="dialog" class="outline-sheet" :class="{ 'outline-full': full }" aria-labelledby="outline-heading" @cancel.prevent="back">
    <div class="outline-surface" :class="{ 'outline-character-surface': section !== 'outline' }">
      <header class="outline-heading">
        <h2 id="outline-heading">资料</h2>
        <div class="outline-actions">
          <button v-if="section === 'outline'" type="button" class="quiet-button" :disabled="busy" @pointerdown.prevent
            @click="saveThen(() => { full = !full })">{{ full ? '缩回面板' : '展开大纲' }}</button>
          <button type="button" class="quiet-button" autofocus :disabled="busy" @pointerdown.prevent @click="collapse">返回正文</button>
        </div>
      </header>
      <div class="outline-levels resource-sections" role="group" aria-label="资料类别">
        <button v-for="(label, target) in sections" :key="target" type="button" :aria-pressed="section === target"
          :disabled="busy" @pointerdown.prevent @click="showSection(target)">{{ label }}</button>
        <button type="button" :disabled="busy" @pointerdown.prevent @click="showSection('plot', true)">章末快照</button>
      </div>
      <CharacterResources v-if="section === 'characters' && visible" :key="linkedId" :initial-id="linkedId" :linked-back-available="!!linkedCards.length"
        :work-id="chapter.workId" :generation="chapter.generation" :chapter-id="chapter.id" :initial-name="initialName"
        :selection-text="selectionText" :selection="selection" :jump="jump" ref="characters" @expand="full = true"
        @open-world="(id, fromId) => follow({ kind: 'entry', id }, fromId)" @linked-back="linkedBack"
        @warning="emit('warning', $event)" @change="emit('change')" />
      <WorldResources v-else-if="section === 'world' && visible" :key="linkedId" :initial-id="linkedId" :linked-back-available="!!linkedCards.length"
        :work-id="chapter.workId" :generation="chapter.generation" :selection-text="selectionText" :selection="selection" :jump="jump"
        ref="world" @expand="full = true" @follow="follow" @linked-back="linkedBack" @warning="emit('warning', $event)" @change="emit('change')" />
      <SceneResources v-else-if="section === 'scenes' && visible" ref="scenes" :chapter="chapter" :initial-idea="seedScene"
        :selection-text="selectionText" :selection="selection" :return-to-source="returnToSceneSource"
        @expand="full = true" @warning="emit('warning', $event)" @change="emit('change')" />
      <MobileAnalysis v-else-if="section === 'analysis' && visible" ref="analysis" :chapter="chapter" :save="saveForAnalysis"
        @expand="full = true" @started="close" @settings="emit('settings', 'analysis')" @warning="emit('warning', $event)" @change="emit('change')" />
      <KnowledgePanel v-else-if="section === 'knowledge' && visible" ref="knowledgePanel" mobile :active="visible"
        :api="knowledge" :owner="knowledgeOwner" :title="chapter.title" :revision="savedRevision" :save="saveForAnalysis"
        :settings="settingsForKnowledge" :jump="jumpKnowledge" @expand="full = true"
        @warning="emit('warning', $event)" @change="emit('change')" />
      <PlotPanel v-else-if="section === 'plot' && visible" ref="plotPanel" mobile
        :api="plot" :continuity="historyApi" :secrets="secrets" :read-chapter="(id) => local.bookSearchChapter(chapter.workId, id, chapter.generation)"
        :read-reference="readPlotReference" :chapter-id="chapter.id" :selection="paragraph" :jump="jumpPlot" :initial-id="plotId"
        @warning="emit('warning', $event)" @change="emit('change')" />
      <template v-else-if="section === 'outline'">
        <div class="outline-levels" role="group" aria-label="大纲层级">
        <button v-for="target in outlineLevels" :key="target" type="button" :aria-pressed="level === target" :disabled="busy"
          @pointerdown.prevent @click="target !== level && saveThen(() => select(target))">{{ labels[target] }}</button>
        </div>
      <div id="mobile-outline-owner" class="outline-owner">
        <small v-if="level !== 'work'">{{ path }}</small>
        <strong>{{ ownerTitle }}</strong>
      </div>
      <textarea :key="level" ref="editor" class="outline-text" :aria-label="labels[level]" aria-describedby="mobile-outline-owner"
        :placeholder="`记下${labels[level]}…`" :readonly="busy" lang="zh-CN" autocapitalize="off" autocomplete="off" spellcheck="false"
        @input="input" @compositionstart="startComposition" @compositionend="endComposition" />
        <div class="outline-save">
        <span role="status" :class="{ error: notice || conflict || status === 'failed' }">{{ notice || statusText }}</span>
        <button v-if="!composing && (notice || conflict || recovered || status === 'failed')" type="button" :disabled="busy" @pointerdown.prevent @click="retry">重试保存</button>
        </div>
      </template>
    </div>
  </dialog>
</template>
