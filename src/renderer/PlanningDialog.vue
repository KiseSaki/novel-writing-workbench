<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { workPlanFields } from '../shared/library'
import type { Idea, IdeaTargets, TitledItem, WorkPlan } from '../shared/library'

type Draft = 'quick' | 'idea' | 'plan'
type Decision = 'return' | 'discard' | 'save'
type Destination = 'synopsis' | 'scene' | 'chapter' | 'match'

const emit = defineEmits<{ chapter: [idea: Idea, makeScene: boolean]; match: [idea: Idea] }>()
const api = window.workbench
const dialog = ref<HTMLDialogElement>()
const decisionDialog = ref<HTMLDialogElement>()
const returnButton = ref<HTMLButtonElement>()
const entry = ref<HTMLTextAreaElement>()
const synopsis = ref<HTMLTextAreaElement>()
const mode = ref<'inbox' | 'plan'>('inbox')
const busy = ref(false)
const error = ref('')
const receipt = ref('')
const warning = ref('')
const quick = ref('')
const works = shallowRef<TitledItem[]>([])
const scope = ref<string | null>(null)
const ideas = shallowRef<Idea[]>([])
const edited = ref<Idea>()
const targets = shallowRef<IdeaTargets>()
const savedIdea = shallowRef<Idea>()
const savedTargets = shallowRef<IdeaTargets>()
const planOwner = shallowRef<TitledItem>()
const plan = ref<WorkPlan>()
const savedPlan = shallowRef<WorkPlan>()
const confirmation = shallowRef<{ drafts: Draft[]; closing: boolean }>()
let captureId: string | undefined
let composing: EventTarget | null = null
let resolveDecision: ((decision: Decision) => void) | undefined

async function run(action: () => Promise<void>, failure: string) {
  if (busy.value) return false
  busy.value = true
  error.value = receipt.value = ''
  try {
    await action()
    return true
  } catch {
    error.value = failure
    return false
  } finally {
    busy.value = false
  }
}

function finishComposition(event: Event) {
  if (event.target === composing) composing = null
}

async function readScope(workId: string | null) {
  ideas.value = await api.listIdeas(workId)
  scope.value = workId
}

async function loadScope(workId: string | null) {
  await readScope(workId)
  edited.value = undefined
  targets.value = undefined
  savedIdea.value = undefined
  savedTargets.value = undefined
}

async function loadInbox() {
  const [allWorks] = await Promise.all([api.listWorks(), loadScope(null)])
  works.value = allWorks
}

function retryInbox() {
  void navigate(['idea'], loadInbox, '收集箱未能读取，请重试。')
}

async function openInbox() {
  if (!dialog.value || dialog.value.open) return
  mode.value = 'inbox'
  quick.value = warning.value = ''
  scope.value = null
  ideas.value = []
  works.value = []
  edited.value = undefined
  captureId = undefined
  dialog.value.showModal()
  await run(loadInbox, '收集箱未能读取，请重试。')
  await nextTick()
  entry.value?.focus()
}

function changeScope(event: Event) {
  const field = event.target as HTMLSelectElement
  const id = field.value || null
  field.value = scope.value ?? ''
  if (id === scope.value) return
  void navigate(['idea'], () => loadScope(id), '未能打开所选收集箱，请重试。')
}

async function writeQuick() {
  const body = quick.value.trim()
  captureId ??= crypto.randomUUID()
  const idea: Idea = { id: captureId, body, workId: null, chapterId: null, characterId: null }
  const result = await api.saveIdea(idea)
  discardQuick()
  warning.value = result.dailyBackupWarning ?? warning.value
}

function discardQuick() {
  quick.value = ''
  captureId = undefined
}

function capture() {
  if (!quick.value.trim()) return
  void run(async () => {
    await writeQuick()
    if (scope.value === null) await readScope(null)
    receipt.value = '已存入未归档。'
  }, '收集箱未能完成保存或刷新，请重试。')
}

async function loadIdea(idea: Idea) {
  const choices = idea.workId ? await api.listIdeaTargets(idea.workId) : undefined
  edited.value = { ...idea }
  targets.value = choices
}

function chooseIdea(idea: Idea) {
  if (idea.id === edited.value?.id) return
  const currentScope = scope.value
  void navigate(['idea'], async () => {
    if (scope.value !== currentScope) await readScope(currentScope)
    await loadIdea(idea)
    savedIdea.value = { ...idea }
    savedTargets.value = targets.value
  }, '归属未能读取，请重试。')
}

function changeOwner(event: Event) {
  const field = event.target as HTMLSelectElement
  const workId = field.value || null
  const idea = edited.value
  if (!idea) return
  field.value = idea.workId ?? ''
  if (workId === idea.workId) return
  void run(() => loadIdea({ ...idea, workId, chapterId: null, characterId: null }), '未能读取该作品的章和人物。')
}

async function writeIdea() {
  const values = edited.value
  if (!values) throw new Error('没有正在编辑的灵感。')
  const idea = { ...values, body: values.body.trim() }
  const result = await api.saveIdea(idea)
  savedIdea.value = idea
  savedTargets.value = targets.value
  edited.value = { ...idea }
  warning.value = result.dailyBackupWarning ?? warning.value
}

function saveIdea() {
  if (!edited.value?.body.trim()) return
  void run(async () => {
    await writeIdea()
    await readScope(savedIdea.value!.workId)
    receipt.value = '灵感已保存。'
  }, '灵感未能完成保存或刷新，请重试。')
}

async function loadPlan(owner: TitledItem, idea?: Idea) {
  const saved = await api.readWorkPlan(owner.id)
  savedPlan.value = saved
  plan.value = { ...saved }
  if (idea) plan.value.synopsis = [saved.synopsis, idea.body].filter(Boolean).join('\n\n')
  planOwner.value = owner
  mode.value = 'plan'
}

async function openPlan(owner: TitledItem) {
  if (!dialog.value || dialog.value.open) return
  mode.value = 'plan'
  planOwner.value = owner
  plan.value = undefined
  savedPlan.value = undefined
  warning.value = ''
  dialog.value.showModal()
  await run(() => loadPlan(owner), '作品策划未能读取，请重试。')
}

async function writePlan() {
  const owner = planOwner.value
  const values = plan.value && { ...plan.value }
  if (!owner || !values) throw new Error('没有正在编辑的作品策划。')
  const result = await api.saveWorkPlan(owner.id, values)
  savedPlan.value = values
  warning.value = result.dailyBackupWarning ?? warning.value
}

function savePlan() {
  void run(async () => {
    await writePlan()
    receipt.value = '作品策划已保存。'
  }, '作品策划未能保存，请重试。')
}

const draftActions = {
  quick: {
    label: '速记', dirty: () => quick.value !== '', canSave: () => !!quick.value.trim(),
    save: writeQuick, discard: discardQuick,
  },
  idea: {
    label: '灵感与归属',
    dirty: () => {
      const current = edited.value
      const saved = savedIdea.value
      return !!current && !!saved && (current.body !== saved.body || current.workId !== saved.workId ||
        current.chapterId !== saved.chapterId || current.characterId !== saved.characterId)
    },
    canSave: () => !!edited.value?.body.trim(),
    save: writeIdea,
    discard: () => {
      if (savedIdea.value) edited.value = { ...savedIdea.value }
      targets.value = savedTargets.value
    },
  },
  plan: {
    label: '作品策划',
    dirty: () => workPlanFields.some((field) => plan.value?.[field] !== savedPlan.value?.[field]),
    canSave: () => true,
    save: writePlan,
    discard: () => { if (savedPlan.value) plan.value = { ...savedPlan.value } },
  },
} satisfies Record<Draft, {
  label: string
  dirty: () => boolean
  canSave: () => boolean
  save: () => Promise<unknown>
  discard: () => void
}>
const inboxDrafts: Draft[] = ['quick', 'idea']
const canSave = computed(() => confirmation.value?.drafts.every((draft) => draftActions[draft].canSave()) ?? false)
const draftNames = computed(() => confirmation.value?.drafts.map((draft) => draftActions[draft].label).join('、'))

function ask(drafts: Draft[], closing: boolean) {
  if (!decisionDialog.value) return Promise.resolve<Decision>('return')
  const result = Promise.withResolvers<Decision>()
  resolveDecision = result.resolve
  confirmation.value = { drafts, closing }
  decisionDialog.value.showModal()
  void nextTick(() => returnButton.value?.focus())
  return result.promise
}

function decide(choice: Decision) {
  if (!resolveDecision || (choice === 'save' && !canSave.value)) return
  const finish = resolveDecision
  resolveDecision = undefined
  decisionDialog.value?.close()
  finish(choice)
}

async function navigate(drafts: Draft[], action: () => void | Promise<void>, failure: string, closing = false) {
  if (composing) {
    error.value = '请先完成输入法输入，再继续。'
    return false
  }
  const focus = document.activeElement
  let accepted = false
  const ran = await run(async () => {
    const pending = drafts.filter((draft) => draftActions[draft].dirty())
    if (pending.length) {
      const choice = await ask(pending, closing)
      if (choice === 'return') return
      for (const draft of pending) {
        if (choice === 'discard') {
          draftActions[draft].discard()
        } else {
          try {
            await draftActions[draft].save()
          } catch {
            error.value = `${draftActions[draft].label}未能保存。请检查后重试。`
            return
          }
          // 已写入的记录先更新视图，后续步骤失败时也按已确认的内容显示。
          if (draft === 'idea') await readScope(savedIdea.value!.workId)
          if (draft === 'quick' && scope.value === null) await readScope(null)
        }
      }
    }
    await action()
    accepted = true
  }, failure)
  if (!ran || !accepted) {
    await nextTick()
    if (focus instanceof HTMLElement && dialog.value?.contains(focus)) focus.focus()
  }
  return ran && accepted
}

function close(event?: Event) {
  event?.preventDefault()
  if (!dialog.value?.open) return true
  return navigate(mode.value === 'plan' ? ['plan'] : inboxDrafts, () => dialog.value?.close(),
    '策划面板未能关闭，请重试。', true)
}

async function transfer(destination: Destination) {
  const continued = await navigate(inboxDrafts, async () => {
    const idea = savedIdea.value
    const owner = works.value.find(({ id }) => id === idea?.workId)
    if (!idea || !owner || ((destination === 'chapter' || destination === 'scene') && !idea.chapterId)) {
      error.value = destination === 'synopsis' || destination === 'match' ? '请先将灵感归属作品。' : '请先为灵感指定归属章。'
      return
    }
    if (destination === 'synopsis') {
      await loadPlan(owner, idea)
    } else {
      dialog.value?.close()
      if (destination === 'match') emit('match', idea)
      else emit('chapter', idea, destination === 'scene')
    }
  }, '未能继续使用这条灵感，请重试。')
  if (continued && mode.value === 'plan') {
    await nextTick()
    synopsis.value?.focus()
  }
}

defineExpose({ openInbox, openPlan, busy, prepareToClose: close })
</script>

<template>
  <dialog ref="dialog" class="title-dialog planning-dialog" aria-labelledby="planning-heading" @cancel="close"
    @compositionstart="composing = $event.target" @compositionend="finishComposition" @change="finishComposition">
    <div class="planning-heading">
      <h2 id="planning-heading">{{ mode === 'inbox' ? '灵感收集箱' : `《${planOwner?.title ?? ''}》作品策划` }}</h2>
      <button type="button" :disabled="busy" aria-label="关闭策划面板" @click="close()">关闭</button>
    </div>
    <template v-if="mode === 'inbox'">
      <form class="planning-form quick-idea" @submit.prevent="capture">
        <label>速记<textarea ref="entry" v-model="quick" rows="2" required :disabled="busy" placeholder="记下一句脑洞、对白或画面"></textarea></label>
        <button class="primary" type="submit" :disabled="busy || !quick.trim()">存入未归档</button>
      </form>
      <label class="idea-filter">查看灵感
        <select :value="scope ?? ''" :disabled="busy" @change="changeScope">
          <option value="">未归档</option>
          <option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
        </select>
      </label>
      <button v-if="error && !works.length" type="button" :disabled="busy" @click="retryInbox">重试读取</button>
      <p v-if="!ideas.length && !busy" class="planning-meta">这里还没有灵感。</p>
      <ul v-else class="planning-list" aria-label="灵感条目">
        <li v-for="idea in ideas" :key="idea.id">
          <button type="button" class="idea-link" :aria-pressed="edited?.id === idea.id" :disabled="busy"
            @click="chooseIdea(idea)">{{ idea.body }}</button>
          <div v-if="idea.id === edited?.id && (savedIdea?.workId || edited.workId)" class="planning-actions">
            <button type="button" :disabled="busy" @click="transfer('synopsis')">带入梗概</button>
            <button type="button" :disabled="busy" @click="transfer('match')">匹配待补</button>
            <template v-if="savedIdea?.chapterId || edited.chapterId">
              <button type="button" :disabled="busy" @click="transfer('scene')">带入场景</button>
              <button type="button" :disabled="busy" @click="transfer('chapter')">打开归属章</button>
            </template>
          </div>
        </li>
      </ul>
      <form v-if="edited" class="planning-form idea-assignment" @submit.prevent="saveIdea">
        <h3>整理灵感</h3>
        <label>灵感原记<textarea v-model="edited.body" rows="3" required :disabled="busy"></textarea></label>
        <label>归属作品
          <select :value="edited.workId ?? ''" :disabled="busy" @change="changeOwner">
            <option value="">未归档</option>
            <option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
          </select>
        </label>
        <div v-if="edited.workId" class="planning-pair">
          <label>关联章节
            <select v-model="edited.chapterId" :disabled="busy">
              <option :value="null">不指定</option>
              <option v-for="chapter in targets?.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.volumeTitle }} · {{ chapter.title }}</option>
            </select>
          </label>
          <label>关联人物
            <select v-model="edited.characterId" :disabled="busy">
              <option :value="null">不指定</option>
              <option v-for="person in targets?.characters" :key="person.id" :value="person.id" :title="person.notes">
                {{ person.name }}{{ person.aliases.length ? ` · ${person.aliases.join('、')}` : '' }}{{ person.notes ? ` · ${person.notes}` : '' }}
              </option>
            </select>
          </label>
        </div>
        <button class="primary" type="submit" :disabled="busy || !edited.body.trim()">保存灵感</button>
      </form>
    </template>
    <form v-else-if="plan" class="planning-form work-plan" @submit.prevent="savePlan">
      <label>一句话简介<input v-model="plan.pitch" :disabled="busy"></label>
      <div class="planning-pair">
        <label>题材<input v-model="plan.genre" :disabled="busy"></label>
        <label>主题<input v-model="plan.theme" :disabled="busy"></label>
      </div>
      <label>梗概<textarea ref="synopsis" v-model="plan.synopsis" rows="6" :disabled="busy"></textarea></label>
      <label>核心卖点<textarea v-model="plan.sellingPoints" rows="3" :disabled="busy"></textarea></label>
      <button class="primary" type="submit" :disabled="busy">保存作品策划</button>
    </form>
    <button v-else-if="error && planOwner" type="button" :disabled="busy"
      @click="run(() => loadPlan(planOwner!), '作品策划未能读取，请重试。')">重试读取</button>
    <p v-if="busy || receipt" class="planning-meta" role="status">{{ busy ? '正在处理…' : receipt }}</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="warning" class="backup-warning" role="alert">{{ warning }}</p>
  </dialog>
  <dialog ref="decisionDialog" class="title-dialog planning-confirmation" aria-labelledby="planning-confirm-heading"
    aria-describedby="planning-confirm-summary" @cancel.prevent="decide('return')">
    <h2 id="planning-confirm-heading">有未保存的编辑</h2>
    <p id="planning-confirm-summary" class="planning-meta">尚未保存{{ draftNames }}。</p>
    <p v-if="!canSave" class="planning-meta">请返回编辑补全文字，或放弃本次编辑。</p>
    <div class="dialog-actions">
      <button ref="returnButton" type="button" @click="decide('return')">返回编辑</button>
      <button type="button" @click="decide('discard')">放弃编辑</button>
      <button class="primary" type="button" :disabled="!canSave" @click="decide('save')">
        {{ confirmation?.closing ? '保存并关闭' : '保存并继续' }}
      </button>
    </div>
  </dialog>
</template>
