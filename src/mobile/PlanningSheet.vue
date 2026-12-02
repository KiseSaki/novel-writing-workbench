<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { workPlanFields } from '../shared/library'
import type { Idea, IdeaTargets, TitledItem, WorkPlan } from '../shared/library'
import { local, message } from './device'

const props = defineProps<{ works: TitledItem[]; generation: string }>()
const emit = defineEmits<{ chapter: [id: string, scene?: Idea]; match: [idea: Idea] }>()
const dialog = ref<HTMLDialogElement>()
const assignment = ref<HTMLFormElement>()
const scope = ref<string | null>(null)
const owner = ref<TitledItem>()
const section = ref<'ideas' | 'plan'>('ideas')
const ideas = ref<Idea[]>([])
const quick = ref('')
const quickOwner = ref('')
const editing = ref<Idea>()
const targets = ref<IdeaTargets>()
const plan = ref<WorkPlan>()
const busy = ref(false)
const error = ref('')
const warning = ref('')
const receipt = ref('')
let quickId: string | undefined
let initialIdea = ''
let initialPlan = ''
const labels = { pitch: '一句话简介', genre: '题材', theme: '主题', synopsis: '梗概', sellingPoints: '核心卖点' }
const dirtyIdea = computed(() => !!editing.value && JSON.stringify(editing.value) !== initialIdea)
const dirtyPlan = computed(() => !!plan.value && JSON.stringify(plan.value) !== initialPlan)

async function run(action: () => Promise<void>, fallback: string) {
  if (busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, fallback) }
  finally { busy.value = false }
}

function discardAllowed(dirty: boolean) {
  return !dirty || window.confirm('本次编辑尚未保存。确定放弃？')
}

function close() {
  if (busy.value || !discardAllowed(Boolean(quick.value) || dirtyIdea.value || dirtyPlan.value)) return
  dialog.value?.close()
}

async function loadIdeas(work: string | null) {
  const result = await local.listIdeas(work, props.generation)
  scope.value = work
  ideas.value = result.ideas
  editing.value = targets.value = undefined
}

async function loadPlan(work: TitledItem, idea?: Idea) {
  const saved = await local.readPlan(work.id, props.generation)
  initialPlan = JSON.stringify(saved)
  plan.value = { ...saved, synopsis: idea ? [saved.synopsis, idea.body].filter(Boolean).join('\n\n') : saved.synopsis }
  owner.value = work
  section.value = 'plan'
}

async function open(work?: TitledItem) {
  if (dialog.value?.open) return
  owner.value = work
  scope.value = work?.id ?? null
  section.value = work ? 'plan' : 'ideas'
  plan.value = editing.value = targets.value = undefined
  quick.value = warning.value = ''
  quickOwner.value = work?.id ?? ''
  quickId = undefined
  ideas.value = []
  dialog.value?.showModal()
  await reload()
}

async function reload() {
  if (section.value === 'plan' && owner.value) {
    await run(() => loadPlan(owner.value!), '作品策划未能读取，请重试。')
  } else {
    await run(() => loadIdeas(scope.value), '灵感未能读取，请重试。')
  }
}

function switchToIdeas() {
  if (!owner.value || !discardAllowed(dirtyPlan.value)) return
  void run(async () => {
    await loadIdeas(owner.value!.id)
    plan.value = undefined
    section.value = 'ideas'
  }, '灵感未能读取，请重试。')
}

function changeScope(event: Event) {
  const field = event.target as HTMLSelectElement
  const work = field.value || null
  field.value = scope.value ?? ''
  if (work !== scope.value && discardAllowed(dirtyIdea.value)) void run(() => loadIdeas(work), '灵感未能读取，请重试。')
}

function capture() {
  const body = quick.value.trim()
  if (!body) return
  const id = quickId ??= crypto.randomUUID()
  const idea = { id, body, workId: quickOwner.value || null, chapterId: null, characterId: null }
  void run(async () => {
    const result = await local.saveIdea(idea, props.generation)
    quick.value = ''
    quickId = undefined
    warning.value = result.warning ?? ''
    if (idea.workId) {
      dialog.value?.close()
      emit('match', idea)
      return
    }
    if (!scope.value) {
      const result = await local.listIdeas(null, props.generation)
      ideas.value = result.ideas
    }
    receipt.value = '已存入未归档。'
  }, '灵感未能完成保存或刷新，请重试。')
}

function edit(idea: Idea) {
  if (idea.id === editing.value?.id || !discardAllowed(dirtyIdea.value)) return
  void run(async () => {
    targets.value = idea.workId ? await local.ideaTargets(idea.workId, props.generation) : undefined
    editing.value = { ...idea }
    initialIdea = JSON.stringify(idea)
    await nextTick()
    assignment.value?.scrollIntoView({ block: 'nearest' })
  }, '归属未能读取，请重试。')
}

function changeOwner(event: Event) {
  const field = event.target as HTMLSelectElement
  const workId = field.value || null
  const current = editing.value
  field.value = current?.workId ?? ''
  if (!current || workId === current.workId) return
  void run(async () => {
    targets.value = workId ? await local.ideaTargets(workId, props.generation) : undefined
    editing.value = { ...current, workId, chapterId: null, characterId: null }
  }, '未能读取该作品的章和人物。')
}

function saveIdea() {
  const current = editing.value
  if (!current?.body.trim()) return
  const saved = { ...current, body: current.body.trim() }
  void run(async () => {
    const result = await local.saveIdea(saved, props.generation)
    editing.value = saved
    initialIdea = JSON.stringify(saved)
    warning.value = result.warning ?? ''
    const response = await local.listIdeas(saved.workId, props.generation)
    ideas.value = response.ideas
    scope.value = saved.workId
    receipt.value = '灵感已保存。'
  }, '灵感未能完成保存或刷新，请重试。')
}

function savePlan() {
  const values = plan.value, work = owner.value
  if (!values || !work) return
  void run(async () => {
    const result = await local.savePlan(work.id, { ...values }, props.generation)
    initialPlan = JSON.stringify(values)
    warning.value = result.warning ?? ''
    receipt.value = '作品策划已保存。'
  }, '作品策划未能保存，请重试。')
}

function matchIdea() {
  if (!editing.value?.workId || dirtyIdea.value || !discardAllowed(Boolean(quick.value))) return
  dialog.value?.close()
  emit('match', { ...editing.value })
}

async function useIdea(destination: 'synopsis' | 'scene' | 'chapter') {
  const idea = editing.value
  const work = props.works.find(({ id }) => id === idea?.workId)
  if (!idea || !work || dirtyIdea.value || (destination !== 'synopsis' && !idea.chapterId)) return
  if (destination === 'synopsis') {
    await run(() => loadPlan(work, idea), '未能带入梗概，请重试。')
  } else if (!busy.value && discardAllowed(Boolean(quick.value))) {
    dialog.value?.close()
    emit('chapter', idea.chapterId!, destination === 'scene' ? idea : undefined)
  }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="outline-sheet outline-full mobile-planning-sheet" aria-labelledby="mobile-planning-heading" @cancel.prevent="close">
    <div class="outline-surface">
      <header class="outline-heading">
        <h2 id="mobile-planning-heading">{{ section === 'ideas' ? '灵感收集箱' : '作品策划' }}</h2>
        <button type="button" class="quiet-button" :disabled="busy" @click="close">关闭</button>
      </header>
      <div class="planning-scroll" :key="section">
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="warning" class="error" role="alert">{{ warning }}</p>
        <p v-if="busy || receipt" class="sync-feedback" role="status">{{ busy ? '正在处理…' : receipt }}</p>
        <template v-if="section === 'ideas'">
          <form class="planning-fields" @submit.prevent="capture">
            <label>速记<textarea v-model="quick" rows="2" placeholder="记下一句脑洞、对白或画面" :disabled="busy"></textarea></label>
            <label v-if="works.length">速记归属<select v-model="quickOwner" :disabled="busy">
              <option value="">未归档</option><option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
            </select></label>
            <div class="actions"><button type="submit" class="ink-button" :disabled="busy || !quick.trim()">{{ quickOwner ? '存入作品并匹配待补' : '存入未归档' }}</button></div>
          </form>
          <label class="planning-field">查看灵感
            <select :value="scope ?? ''" :disabled="busy" @change="changeScope">
              <option value="">未归档</option>
              <option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
            </select>
          </label>
          <ul v-if="ideas.length" class="rule-list planning-list" aria-label="灵感条目">
            <li v-for="idea in ideas" :key="idea.id">
              <button type="button" class="book-row" :aria-pressed="editing?.id === idea.id" :disabled="busy" @click="edit(idea)">{{ idea.body }}</button>
            </li>
          </ul>
          <p v-else-if="!busy && !error" class="empty-line">这里还没有灵感。</p>
          <button v-if="error && !editing && !ideas.length" type="button" :disabled="busy" @click="reload">重试读取</button>
          <form v-if="editing" ref="assignment" class="planning-fields" @submit.prevent="saveIdea">
            <h3>整理灵感</h3>
            <label>灵感原记<textarea v-model="editing.body" rows="3" :disabled="busy"></textarea></label>
            <label>归属作品
              <select :value="editing.workId ?? ''" :disabled="busy" @change="changeOwner">
                <option value="">未归档</option>
                <option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
              </select>
            </label>
            <template v-if="editing.workId">
              <label>关联章节<select v-model="editing.chapterId" :disabled="busy">
                <option :value="null">不指定</option>
                <option v-for="chapter in targets?.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.volumeTitle }} · {{ chapter.title }}</option>
              </select></label>
              <label>关联人物<select v-model="editing.characterId" :disabled="busy">
                <option :value="null">不指定</option>
                <option v-for="person in targets?.characters" :key="person.id" :value="person.id">{{ person.name }}{{ person.aliases.length ? ` · ${person.aliases.join('、')}` : '' }}</option>
              </select></label>
            </template>
            <div class="actions">
              <button type="submit" class="ink-button" :disabled="busy || !editing.body.trim()">保存灵感</button>
              <button v-if="editing.workId && !dirtyIdea" type="button" :disabled="busy" @click="useIdea('synopsis')">带入梗概</button>
              <button v-if="editing.workId && !dirtyIdea" type="button" :disabled="busy" @click="matchIdea">匹配待补</button>
              <template v-if="editing.chapterId && !dirtyIdea">
                <button type="button" :disabled="busy" @click="useIdea('scene')">带入场景</button>
                <button type="button" :disabled="busy" @click="useIdea('chapter')">打开归属章</button>
              </template>
            </div>
          </form>
        </template>
        <template v-else>
          <div class="planning-owner actions">
            <p>{{ owner?.title }}</p>
            <button type="button" class="quiet-button" :disabled="busy" @click="switchToIdeas">作品灵感</button>
          </div>
          <form v-if="plan" class="planning-fields" @submit.prevent="savePlan">
            <label v-for="key in workPlanFields" :key="key">{{ labels[key] }}
              <textarea v-if="key === 'synopsis' || key === 'sellingPoints'" v-model="plan[key]" :rows="key === 'synopsis' ? 5 : 3" :disabled="busy"></textarea>
              <input v-else v-model="plan[key]" :disabled="busy">
            </label>
            <div class="actions"><button type="submit" class="ink-button" :disabled="busy">保存作品策划</button></div>
          </form>
          <button v-else-if="error" type="button" :disabled="busy" @click="reload">重试读取</button>
        </template>
      </div>
    </div>
  </dialog>
</template>
