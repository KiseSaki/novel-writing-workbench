<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { genreSamples, materialFields, readWorkflowDefinition, sampleSteps, workflowRoles, workflowTasks } from './ai-workflows'
import type { GenreTemplate, Workflow, WorkflowAudit, WorkflowDefinition, WorkflowDefinitionsApi, WorkflowMaterial, WorkflowStep } from './ai-workflows'
import { configuredModel, modelPurposes } from './model-catalog'
import type { ModelCatalog, ModelsApi } from './model-catalog'
import type { KnowledgeApi, KnowledgeOwner } from './chapter-knowledge'
import type { SavedSearchChapter } from './book-search'
import type { WorkReviewApi } from './work-review'
import KnowledgePanel from './KnowledgePanel.vue'
import WorkReviewPanel from './WorkReviewPanel.vue'

const props = defineProps<{
  definitions: WorkflowDefinitionsApi; models: ModelsApi; knowledge: KnowledgeApi; review: WorkReviewApi
  owner: KnowledgeOwner; title: string; volumeId: string; mobile?: boolean
  save: () => Promise<number>; chapter: (id: string) => Promise<SavedSearchChapter | null>
}>()
const emit = defineEmits<{ settings: [role: typeof workflowRoles[number]]; roleplay: []; change: []; warning: [string] }>()
const dialog = ref<HTMLDialogElement>()
const heading = ref<HTMLElement>()
const candidates = ref<InstanceType<typeof KnowledgePanel>>()
const reviewer = ref<InstanceType<typeof WorkReviewPanel>>()
const records = shallowRef<WorkflowDefinition[]>([])
const catalog = shallowRef<ModelCatalog>()
const activeEdit = ref<WorkflowDefinition>()
const expected = ref<string | null>(null)
const selected = ref('')
const genre = ref('')
const include = ref<Set<keyof WorkflowMaterial>>(new Set(Object.keys(materialFields) as (keyof WorkflowMaterial)[]))
const archived = ref(false)
const busy = ref(false)
const error = ref('')
const feedback = ref('')
const source = shallowRef<{ revision: number; title: string; body: string; template?: WorkflowMaterial; flow: Workflow }>()
const stepIndex = ref(-1)
const batchId = ref('')
const waiting = ref(false)
const pendingBatch = ref('')
const accepted = shallowRef<WorkflowAudit['accepted']>([])
const audit = shallowRef<WorkflowAudit>()
const auditSucceeded = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let attempt = 0

const flows = computed(() => records.value.filter((item): item is Workflow => item.kind === 'workflow' && !item.archived))
const templates = computed(() => records.value.filter((item): item is GenreTemplate => item.kind === 'template' && !item.archived))
const flow = computed(() => flows.value.find(({ id }) => id === selected.value))
const chosen = computed(() => templates.value.find(({ id }) => id === genre.value))
const step = computed(() => source.value?.flow.steps[stepIndex.value])
const roles = computed(() => [...new Set((source.value?.flow ?? flow.value)?.steps.flatMap((item) => 'role' in item ? [item.role] : []))])
const destination = (role: typeof workflowRoles[number]) => catalog.value && configuredModel(catalog.value, role)
const material = computed(() => {
  const template = chosen.value
  if (!template || flow.value?.input !== 'chapter-template' || !include.value.size) return
  const use = (field: keyof WorkflowMaterial) => include.value.has(field) ? template[field] : ''
  return { terms: use('terms'), structure: use('structure'), prompt: use('prompt') }
})
const canAdvance = computed(() => !!source.value && stepIndex.value >= 0 && !busy.value && !waiting.value)
const roleState = (role: typeof workflowRoles[number]) => {
  const config = destination(role)
  if (config?.hasKey) return ''
  if (config) return '密钥不可用，请重填'
  return catalog.value?.routes[role] ? '本机模型已移除，请重选' : '尚未映射本机模型'
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = feedback.value = ''
  try { await action() }
  catch (problem) { error.value = problem instanceof Error ? problem.message : '工作流操作未完成，请重试。' }
  finally { busy.value = false }
}

async function refresh() {
  const [stored, models] = await Promise.all([props.definitions.list(props.owner.workId), props.models.state()])
  records.value = stored
  catalog.value = models
  if (!flows.value.some(({ id }) => id === selected.value)) selected.value = flows.value[0]?.id ?? ''
  if (!templates.value.some(({ id }) => id === genre.value)) genre.value = ''
}

function open() {
  if (!dialog.value || dialog.value.open) return
  dialog.value.showModal()
  void run(refresh)
  void nextTick(() => heading.value?.focus())
}

function edit(record: WorkflowDefinition | undefined, kind: WorkflowDefinition['kind'], sample?: keyof typeof genreSamples) {
  expected.value = record ? JSON.stringify(record) : null
  const id = crypto.randomUUID()
  const base = { id, title: '', archived: false }
  const values = sample ? genreSamples[sample] : { title: '', terms: '', structure: '', prompt: '' }
  activeEdit.value = record ? JSON.parse(JSON.stringify(record)) as WorkflowDefinition
    : kind === 'workflow' ? { ...base, kind, title: '提取、确认与审查', input: 'chapter-template', steps: sampleSteps.map((item) => ({ ...item })) }
    : { ...base, kind, ...values }
}

function move(index: number, by: number) {
  const record = activeEdit.value
  if (record?.kind !== 'workflow') return
  const span = record.steps[index].task === 'extract' ? 2 : 1
  const other = by > 0 ? index + span : index - (record.steps[index - 1]?.task === 'confirm' ? 2 : 1)
  const next = record.steps[other]
  if (!next) return
  const target = by > 0 ? other + (next.task === 'extract' ? 1 : 0) - span + 1 : other
  const moving = record.steps.splice(index, span)
  record.steps.splice(target, 0, ...moving)
}

function add(task: 'extract' | 'audit') {
  const record = activeEdit.value
  if (record?.kind !== 'workflow') return
  if (task === 'extract') record.steps.push({ task, role: task }, { task: 'confirm' })
  else record.steps.push({ task, role: task })
}

function remove(index: number) {
  const record = activeEdit.value
  if (record?.kind === 'workflow') record.steps.splice(index, record.steps[index].task === 'extract' && record.steps[index + 1]?.task === 'confirm' ? 2 : 1)
}

function saveDefinition() {
  void run(async () => {
    if (!activeEdit.value) return
    const record = readWorkflowDefinition({ ...activeEdit.value, title: activeEdit.value.title.trim() })
    const result = await props.definitions.save(props.owner.workId, { record, expected: expected.value })
    activeEdit.value = undefined
    await refresh()
    if (!record.archived) {
      if (record.kind === 'workflow') selected.value = record.id
      else genre.value = record.id
    }
    emit('warning', result.warning ?? '')
    feedback.value = '已保存到本作品。'
  })
}

function reset() {
  ++attempt
  clearTimeout(timer)
  waiting.value = false
  source.value = audit.value = undefined
  batchId.value = pendingBatch.value = ''
  accepted.value = []
  stepIndex.value = -1
  error.value = feedback.value = ''
}

watch([() => props.owner.workId, () => props.owner.chapterId, () => props.owner.generation], () => {
  dialog.value?.close()
  activeEdit.value = undefined
  reset()
})
onBeforeUnmount(() => { ++attempt; clearTimeout(timer) })

async function currentChapter() {
  const revision = await props.save()
  const chapter = await props.chapter(props.owner.chapterId)
  if (!chapter || chapter.revision !== revision || !chapter.body.trim()) throw new Error('请先保存本章正文。')
  return { revision, title: chapter.chapterTitle, body: chapter.body }
}

function preview() {
  void run(async () => {
    if (!flow.value || flow.value.input === 'chapter-template' && !material.value) throw new Error('请选择工作流和所需题材材料。')
    const chapter = await currentChapter()
    catalog.value = await props.models.state()
    source.value = { ...chapter, flow: flow.value, template: material.value }
  })
}

async function verifySource() {
  const fresh = await currentChapter()
  if (!source.value || fresh.body !== source.value.body || fresh.revision !== source.value.revision ||
    fresh.title !== source.value.title) throw new Error('已保存章节有变化。请结束本次运行后重新预览。')
  return source.value
}

function begin() {
  void run(async () => {
    await verifySource()
    catalog.value = await props.models.state()
    if (roles.value.some((role) => roleState(role))) throw new Error('请先完成工作流所需的本机模型设置。')
    stepIndex.value = 0
  })
}

async function poll(id: string, ticket: number) {
  if (ticket !== attempt) return
  try {
    const state = await props.knowledge.state(props.owner)
    if (ticket !== attempt) return
    const batch = state.batches.find((item) => item.id === id)
    if (batch?.status === 'complete' && !batch.stale) {
      waiting.value = false
      pendingBatch.value = ''
      batchId.value = id
      stepIndex.value++
    } else if (state.running && (!batch || batch.status === 'running')) {
      timer = setTimeout(() => void poll(id, ticket), 400)
    } else {
      waiting.value = false
      pendingBatch.value = ''
      error.value = '提取未完成。本次未写入正式资料，可以重试当前步骤。'
    }
  } catch {
    if (ticket !== attempt) return
    waiting.value = false
    error.value = '暂时无法读取本机候选。请重新读取本次结果。'
  }
}

function extract(item: Extract<WorkflowStep, { role: string }>) {
  void run(async () => {
    const captured = await verifySource()
    const model = destination(item.role)
    if (!model?.hasKey) throw new Error('请在本机配置此步骤使用的模型。')
    const prepared = await props.knowledge.prepare({ ...props.owner, revision: captured.revision, mode: 'single',
      workflow: { role: item.role, template: captured.template } })
    if (!prepared) throw new Error('此步骤缺少本机模型，请打开模型设置。')
    if (prepared.endpoint !== model.endpoint || prepared.model !== model.model) {
      await props.knowledge.cancel(prepared.id)
      catalog.value = await props.models.state()
      throw new Error('模型已变化。请核对当前模型后重试此步骤。')
    }
    await props.knowledge.start(prepared.id)
    pendingBatch.value = prepared.id
    waiting.value = true
    void poll(prepared.id, ++attempt)
  })
}

function retryRead() {
  if (!pendingBatch.value || waiting.value) return
  error.value = ''
  waiting.value = true
  void poll(pendingBatch.value, ++attempt)
}

function advanceConfirmation() {
  void run(async () => {
    if (candidates.value?.canLeave() === false) throw new Error('请等待当前候选操作完成。')
    await verifySource()
    const state = await props.knowledge.state(props.owner)
    const batch = state.batches.find((item) => item.id === batchId.value)
    if (batch?.status !== 'complete' || batch.stale || !batch.candidates) throw new Error('提取候选不可用，请重新预览工作流。')
    if (batch.candidates.some((item) => !item.disposition)) throw new Error('请逐项确认或忽略候选。')
    accepted.value = batch.candidates.filter((item) => item.disposition === 'accepted')
      .map(({ text, quote, resolution }) => ({ text: resolution?.text ?? text, quote }))
    stepIndex.value++
  })
}

function openAudit(item: Extract<WorkflowStep, { role: string }>) {
  void run(async () => {
    const captured = await verifySource()
    if (!destination(item.role)?.hasKey) throw new Error('请在本机配置此步骤使用的模型。')
    auditSucceeded.value = false
    audit.value = { role: item.role, template: captured.template, accepted: accepted.value, revision: captured.revision }
    await nextTick()
    reviewer.value?.show()
  })
}

function auditClosed() {
  if (auditSucceeded.value) stepIndex.value++
  audit.value = undefined
}

function settings(role: typeof workflowRoles[number]) { emit('settings', role) }
defineExpose({ open, refreshModels: () => run(async () => { catalog.value = await props.models.state() }) })
</script>

<template>
  <dialog ref="dialog" class="workflow-dialog" aria-labelledby="workflow-heading"
    @cancel="(busy || candidates?.canLeave() === false) && $event.preventDefault()">
    <header class="workflow-header">
      <h2 id="workflow-heading" ref="heading" tabindex="-1">AI 工作流</h2>
      <button type="button" :disabled="busy || candidates?.canLeave() === false" @click="dialog?.close()">关闭</button>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <form v-if="activeEdit" class="workflow-fields" @submit.prevent="saveDefinition">
      <h3>{{ activeEdit.kind === 'workflow' ? '编辑工作流' : '编辑题材模板' }}</h3>
      <label>名称<input v-model="activeEdit.title" required maxlength="160" :disabled="busy"></label>
      <label class="workflow-check"><input v-model="activeEdit.archived" type="checkbox" :disabled="busy">归档</label>
      <template v-if="activeEdit.kind === 'workflow'">
        <label>运行输入
          <select v-model="activeEdit.input" :disabled="busy">
            <option value="chapter">当前章的已保存正文</option>
            <option value="chapter-template">当前章正文和选定题材材料</option>
          </select>
        </label>
        <ol class="workflow-steps" aria-label="工作流步骤">
          <li v-for="(item, index) in activeEdit.steps" :key="index">
            <strong>{{ workflowTasks[item.task] }}</strong>
            <label v-if="'role' in item">模型用途
              <select v-model="item.role" :disabled="busy">
                <option v-for="role in workflowRoles" :key="role" :value="role">{{ modelPurposes[role] }}</option>
              </select>
            </label>
            <span v-if="item.task !== 'confirm'" class="workflow-buttons">
              <button type="button" :disabled="busy || index === 0" @click="move(index, -1)">上移</button>
              <button type="button" :disabled="busy || index + (item.task === 'extract' ? 2 : 1) >= activeEdit.steps.length" @click="move(index, 1)">下移</button>
              <button type="button" :disabled="busy" @click="remove(index)">移除</button>
            </span>
          </li>
        </ol>
        <div class="workflow-buttons">
          <button type="button" :disabled="busy || activeEdit.steps.length > 6" @click="add('extract')">添加提取及确认</button>
          <button type="button" :disabled="busy || activeEdit.steps.length > 7" @click="add('audit')">添加审查</button>
        </div>
      </template>
      <template v-else>
        <label v-for="(label, field) in materialFields" :key="field">{{ label }}
          <textarea v-model="activeEdit[field]" rows="3" maxlength="4000" :disabled="busy"></textarea>
        </label>
      </template>
      <div class="workflow-buttons">
        <button type="button" :disabled="busy" @click="activeEdit = undefined; error = ''">取消编辑</button>
        <button type="submit" class="ink-button primary" :disabled="busy">保存{{ activeEdit.kind === 'workflow' ? '工作流' : '模板' }}</button>
      </div>
    </form>

    <template v-else-if="!source">
      <section class="workflow-fields" aria-label="作品工作流与题材模板">
        <button type="button" :disabled="busy" @click="dialog?.close(); emit('roleplay')">角色口吻试演</button>
        <label>工作流
          <select v-model="selected" :disabled="busy">
            <option value="" disabled>选择工作流</option>
            <option v-for="item in flows" :key="item.id" :value="item.id">{{ item.title }}</option>
          </select>
        </label>
        <div class="workflow-buttons">
          <button type="button" :disabled="busy" @click="edit(undefined, 'workflow')">新建工作流</button>
          <button v-if="flow" type="button" :disabled="busy" @click="edit(flow, 'workflow')">编辑所选工作流</button>
        </div>
        <label>题材模板
          <select v-model="genre" :disabled="busy">
            <option value="">选择题材模板</option>
            <option v-for="item in templates" :key="item.id" :value="item.id">{{ item.title }}</option>
          </select>
        </label>
        <div class="workflow-buttons">
          <button type="button" :disabled="busy" @click="edit(undefined, 'template')">新建空白模板</button>
          <button type="button" :disabled="busy" @click="edit(undefined, 'template', 'suspense')">使用悬疑模板</button>
          <button type="button" :disabled="busy" @click="edit(undefined, 'template', 'progression')">使用升级流模板</button>
          <button v-if="chosen" type="button" :disabled="busy" @click="edit(chosen, 'template')">编辑所选模板</button>
        </div>
        <fieldset v-if="flow?.input === 'chapter-template' && chosen" class="workflow-fields" :disabled="busy">
          <legend>加入本次运行的题材材料</legend>
          <label v-for="(label, field) in materialFields" :key="field" class="workflow-check"><input v-model="include" type="checkbox" :value="field">{{ label }}</label>
        </fieldset>
        <template v-if="records.some((item) => item.archived)">
          <button type="button" :aria-expanded="archived" @click="archived = !archived">{{ archived ? '收起归档' : '查看归档' }}</button>
          <ul v-if="archived">
            <li v-for="item in records.filter((entry) => entry.archived)" :key="item.id">
              <button type="button" :disabled="busy" @click="edit(item, item.kind)">编辑归档《{{ item.title }}》</button>
            </li>
          </ul>
        </template>
      </section>
      <aside v-if="flow" class="workflow-footer">
        <p>运行章节《{{ title }}》</p>
        <button type="button" class="primary ink-button" :disabled="busy || flow.input === 'chapter-template' && !material" @click="preview">预览运行范围</button>
      </aside>
    </template>

    <template v-else>
      <section class="workflow-scope" aria-label="工作流运行范围">
        <h3>{{ source.flow.title }}</h3>
        <details :open="stepIndex < 0">
          <summary>已保存正文《{{ source.title }}》 · 版本 {{ source.revision }}</summary>
          <blockquote>{{ source.body }}</blockquote>
        </details>
        <details v-if="source.template" :open="stepIndex < 0">
          <summary>本次题材材料</summary>
          <p v-for="(label, field) in materialFields" :key="field"><strong>{{ label }}</strong> {{ source.template[field] || '（空）' }}</p>
        </details>
        <ol class="workflow-steps" aria-label="运行步骤">
          <li v-for="(item, index) in source.flow.steps" :key="index" :aria-current="index === stepIndex ? 'step' : undefined">
            <strong>{{ workflowTasks[item.task] }}</strong>
            <template v-if="'role' in item">
              <span>{{ modelPurposes[item.role] }}</span>
              <span v-if="roleState(item.role)" class="error">{{ roleState(item.role) }}</span>
              <span v-else>{{ destination(item.role)?.model }} · {{ destination(item.role)?.endpoint }}</span>
              <button type="button" :disabled="busy || waiting" @click="settings(item.role)">打开模型设置</button>
            </template>
            <span v-if="index < stepIndex">已完成</span>
          </li>
        </ol>
      </section>

      <KnowledgePanel v-if="step?.task === 'confirm' && batchId" :key="batchId" ref="candidates" :only-batch="batchId"
        :api="knowledge" :owner="owner" :title="source.title" :revision="source.revision" :mobile="mobile"
        :active="true" :save="save" :settings="() => settings('extract')" @warning="emit('warning', $event)" @change="emit('change')" />
      <p v-if="stepIndex === source.flow.steps.length" role="status">工作流已完成。</p>
      <aside class="workflow-footer">
        <button type="button" :disabled="busy || waiting || candidates?.canLeave() === false" @click="reset">
          {{ stepIndex < 0 ? '取消预览' : stepIndex === source.flow.steps.length ? '返回工作流' : '结束本次运行' }}
        </button>
        <button v-if="stepIndex < 0" type="button" class="primary ink-button" :disabled="busy || roles.some(roleState)" @click="begin">开始工作流</button>
        <button v-else-if="step?.task === 'extract' && pendingBatch" type="button" class="primary ink-button"
          :disabled="!canAdvance" @click="retryRead">{{ waiting ? '正在提取…' : '重新读取本次结果' }}</button>
        <button v-else-if="step?.task === 'extract'" type="button" class="primary ink-button" :disabled="!canAdvance || !!roleState(step.role)"
          @click="extract(step)">确认发送提取</button>
        <button v-else-if="step?.task === 'confirm'" type="button" class="primary ink-button" :disabled="!canAdvance"
          @click="advanceConfirmation">完成作者确认</button>
        <button v-else-if="step?.task === 'audit'" type="button" class="primary ink-button" :disabled="!canAdvance || !!roleState(step.role)"
          @click="openAudit(step)">打开本步审查</button>
      </aside>
    </template>
    <WorkReviewPanel v-if="audit" ref="reviewer" :work-id="owner.workId" :chapter-id="owner.chapterId" :volume-id="volumeId"
      :api="review" :chapter="chapter" :workflow="audit" :workflow-model="destination(audit.role)" :mobile="mobile"
      @completed="auditSucceeded = true" @close="auditClosed" @settings="settings(step && 'role' in step ? step.role : 'audit')"
      @warning="emit('warning', $event)" />
  </dialog>
</template>

<style scoped>
.workflow-dialog { background: var(--paper, #fbf8ef); color: var(--ink, #282821); border: 1px solid #8c8a77; border-radius: .65rem; box-sizing: border-box; width: min(48rem, calc(100vw - 1.5rem)); max-height: 90dvh; overflow: auto; padding: clamp(.85rem, 4vw, 1.7rem); }
.workflow-dialog::backdrop { background: #29282075; }
.workflow-header, .workflow-buttons, .workflow-footer { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.workflow-header, .workflow-footer { justify-content: space-between; }
.workflow-header { border-bottom: 1px solid #a39b85; padding-bottom: .7rem; }
.workflow-header h2 { margin: 0; }
.workflow-footer { margin-top: 1rem; padding-top: .7rem; border-top: 1px solid #a39b85; }
.workflow-fields { display: grid; gap: .75rem; margin: 1rem 0; }
.workflow-fields label:not(.workflow-check), .workflow-steps label { display: grid; gap: .25rem; }
.workflow-fields :is(select, textarea, input:not([type='checkbox'])) { box-sizing: border-box; width: 100%; min-width: 0; }
.workflow-check { display: flex; align-items: center; gap: .5rem; }
.workflow-steps { padding-left: 1.65rem; }
.workflow-steps li { padding: .55rem .4rem; border-bottom: 1px solid #a39b85; overflow-wrap: anywhere; }
.workflow-steps li > :is(span, label, button) { margin: .25rem .55rem .15rem 0; }
.workflow-steps li[aria-current='step'] { border-left: .24rem solid #466258; background: #e7ece3; }
.workflow-scope details { margin-block: .7rem; }
.workflow-scope :is(blockquote, details p) { white-space: pre-wrap; overflow-wrap: anywhere; margin: .5rem 0; }
.workflow-scope blockquote { max-height: 14rem; overflow: auto; }
:focus-visible { outline: 2px solid #466258; outline-offset: 2px; }
</style>
