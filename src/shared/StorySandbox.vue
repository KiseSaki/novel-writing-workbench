<script setup lang="ts">
import { computed, ref } from 'vue'
import { normalizeBody } from './library'
import { sandboxFields, sandboxKey, sandboxRows } from './story-sandbox'
import type { SandboxApi, SandboxCommand, SandboxState, SandboxTarget, SandboxValue } from './story-sandbox'

const props = defineProps<{ api: SandboxApi; chapterId: string; mobile?: boolean }>()
const emit = defineEmits<{ closed: []; applied: [ids: string[]]; warning: [text: string] }>()
const dialog = ref<HTMLDialogElement>()
const state = ref<SandboxState>()
const busy = ref(false)
const error = ref('')
const notice = ref('')
const origin = ref('')
const selectedAncestor = ref('')
const name = ref('')
const active = ref('')
const comparison = ref<string[]>([])
const targetKey = ref('')
const edit = ref('')
const unknown = ref(false)
const reviewing = ref(false)
const chosen = ref<string[]>([])
const overwrite = ref<string[]>([])
const receiptId = ref('')

const ancestors = computed(() => state.value?.records.filter((row) => row.kind === 'ancestor') ?? [])
const originAncestors = computed(() => ancestors.value.filter((row) => row.chapterId === origin.value))
const allBranches = computed(() => state.value?.records.filter((row) => row.kind === 'branch') ?? [])
const multipleAncestors = computed(() => originAncestors.value.length > 1)
const chosenAncestor = computed(() => multipleAncestors.value ? selectedAncestor.value : originAncestors.value[0]?.id)
const branches = computed(() => allBranches.value.filter((row) => row.ancestorId === chosenAncestor.value))
const mayCreate = computed(() => !!name.value.trim() && (!multipleAncestors.value || !!chosenAncestor.value) &&
  state.value?.chapters.some(({ id }) => id === origin.value))
const options = computed(() => {
  if (!state.value) return []
  return [...state.value.chapters, ...ancestors.value.filter((ancestor) => !state.value!.chapters.some(({ id }) => id === ancestor.chapterId))
    .map((ancestor) => ({ id: ancestor.chapterId, title: `${ancestor.chapterTitle}（当前目录中已找不到）` }))]
    .filter((chapter, index, list) => list.findIndex(({ id }) => id === chapter.id) === index)
})
const detail = computed(() => state.value && sandboxRows(state.value, active.value))
const rows = computed(() => detail.value?.rows ?? [])
const editor = computed(() => rows.value.find(({ target }) => target.key === targetKey.value))
const differences = computed(() => rows.value.filter(({ target, proposal }) => proposal !== undefined && target.value !== proposal))
const comparisons = computed(() => state.value ? branches.value.filter(({ id }) => comparison.value.includes(id)).flatMap(({ id }) => {
  const group = sandboxRows(state.value!, id)
  return group.branch && group.ancestor ? [{ ...group, branch: group.branch, ancestor: group.ancestor,
    rows: group.rows.filter(({ target, proposal }) => proposal !== undefined && target.value !== proposal) }] : []
}) : [])
const ready = computed(() => chosen.value.length > 0 && chosen.value.every((key) => {
  const row = differences.value.find(({ target }) => target.key === key)
  return row?.live && !row.applied && (!row.diverged || overwrite.value.includes(key))
}))

async function run(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await work() } catch (problem) {
    error.value = problem instanceof Error ? problem.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : '沙盘操作失败，请重试。'
  } finally { busy.value = false }
}

function selectBranch(id: string) {
  active.value = id
  reviewing.value = false
  targetKey.value = ''
}

function selectAncestor() {
  comparison.value = branches.value.map(({ id }) => id)
  selectBranch(branches.value[0]?.id ?? '')
}

function selectOrigin() {
  selectedAncestor.value = ''
  selectAncestor()
}

function ancestorPlans(id: string) {
  return allBranches.value.filter((row) => row.ancestorId === id).map((row) => row.title).join('、') || '固定祖先'
}

async function show() {
  if (!dialog.value || dialog.value.open) return
  state.value = undefined
  error.value = notice.value = name.value = ''
  origin.value = props.chapterId
  dialog.value.showModal()
  await run(async () => { state.value = await props.api.state(); selectOrigin() })
}

function close() {
  if (busy.value || !dialog.value?.open) return
  if (reviewing.value) { cancelReview(); return }
  dialog.value.close()
  emit('closed')
}

async function write(command: SandboxCommand) {
  const result = await props.api.write(command)
  if (result.warning) emit('warning', result.warning)
  return result
}

function create() {
  if (!mayCreate.value) return
  void run(async () => {
    const id = crypto.randomUUID()
    const fromAncestorId = multipleAncestors.value ? chosenAncestor.value : undefined
    await write({ op: 'create', id, fromAncestorId, chapterId: origin.value, title: name.value.trim() })
    name.value = ''
    state.value = await props.api.state()
    const created = allBranches.value.find((row) => row.id === id)
    if (created && multipleAncestors.value) selectedAncestor.value = created.ancestorId
    if (!comparison.value.includes(id)) comparison.value.push(id)
    selectBranch(id)
    notice.value = '分支已建立。'
  })
}

function loadEditor() {
  const row = editor.value
  const value = row?.proposal === undefined ? row?.target.value : row.proposal
  unknown.value = value === null && row?.target.mode !== 'person'
  edit.value = value == null ? '' : String(value)
}

function saveEdit() {
  const row = editor.value
  if (!row) return
  void run(async () => {
    const value = unknown.value || row.target.mode === 'person' && !edit.value ? null : row.target.mode === 'number' ?
      String(edit.value).trim() ? Number(edit.value) : Number.NaN : normalizeBody(edit.value)
    await write({ op: 'edit', branchId: active.value, key: row.target.key, expected: row.proposal, value })
    state.value = await props.api.state()
    loadEditor()
    notice.value = '候选已保存。'
  })
}

function preview() {
  void run(async () => {
    state.value = await props.api.state()
    chosen.value = []
    overwrite.value = []
    receiptId.value = crypto.randomUUID()
    reviewing.value = true
    notice.value = ''
  })
}

function cancelReview() {
  reviewing.value = false
  error.value = ''
  notice.value = '已取消本次确认。'
}

function apply() {
  if (!ready.value) return
  void run(async () => {
    const entries = differences.value.filter(({ target }) => chosen.value.includes(target.key))
      .map(({ target, live, proposal, diverged }) => ({ key: target.key, current: live!.value, candidate: proposal!, overwrite: diverged }))
    const result = await write({ op: 'apply', id: receiptId.value, branchId: active.value, entries })
    const applied = result.applied ?? []
    emit('applied', applied.filter((key) => sandboxKey(key).field === 'body').map((key) => sandboxKey(key).id))
    reviewing.value = false
    notice.value = `已确认 ${applied.length} 项，可在正式入口和合入记录中查看。`
    state.value = await props.api.state()
  })
}

function label(target: SandboxTarget) { return `${sandboxFields[sandboxKey(target.key).field]} · ${target.label}` }
function showValue(value: SandboxValue | undefined, target: SandboxTarget) {
  if (value === undefined) return '（目标已失效）'
  if (value === null) return '（未知）'
  if (value === '') return '（空）'
  return target.mode === 'person' ? state.value?.people.find(({ id }) => id === value)?.name ?? value : value
}

function impacts(target: SandboxTarget, live?: SandboxTarget) {
  const all = new Map(target.impacts.map((item) => [`${item.id}:${item.via}`, item]))
  for (const item of live?.impacts ?? []) all.set(`${item.id}:${item.via}`, item)
  return [...all.values()]
}

defineExpose({ show })
</script>

<template>
  <dialog ref="dialog" class="story-sandbox" :class="{ mobile }" aria-labelledby="sandbox-heading" @cancel.prevent="close">
    <header class="sandbox-bar">
      <h2 id="sandbox-heading">{{ reviewing ? '确认合入明细' : '剧情沙盘' }}</h2>
      <button type="button" :disabled="busy" @click="close">{{ reviewing ? '返回沙盘' : '返回正文' }}</button>
    </header>
    <div class="sandbox-scroll">
      <p v-if="error" role="alert" class="sandbox-error">{{ error }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="busy" role="status">正在读取或保存沙盘…</p>
      <template v-if="state && !reviewing">
        <form class="sandbox-create" @submit.prevent="create">
          <label>起始章节<select v-model="origin" :disabled="busy" @change="selectOrigin">
            <option v-for="chapter in options" :key="chapter.id" :value="chapter.id">{{ chapter.title }}</option>
          </select></label>
          <label>分支名称<input v-model="name" placeholder="例如：青灯没有交出去" maxlength="160" required :disabled="busy"></label>
          <button type="submit" :disabled="busy || !mayCreate">建立分支</button>
        </form>
        <section v-if="multipleAncestors" class="sandbox-ancestors" aria-label="起始章的固定祖先">
          <p role="status">同一起始章有不同的固定祖先。各组保留原稿和分支。请选择要比较或沿用的祖先。</p>
          <label>固定祖先<select v-model="selectedAncestor" :disabled="busy" @change="selectAncestor">
            <option disabled value="">选择一组祖先</option>
            <option v-for="ancestor in originAncestors" :key="ancestor.id" :value="ancestor.id">
              {{ ancestorPlans(ancestor.id) }} · {{ ancestor.id }}
            </option>
          </select></label>
          <details v-for="ancestor in originAncestors" :key="ancestor.id" class="sandbox-ancestor">
            <summary>{{ ancestorPlans(ancestor.id) }} · 查看起始章祖先正文</summary>
            <code>{{ ancestor.id }}</code>
            <dl class="sandbox-values"><div><dt>{{ ancestor.chapterTitle }}</dt>
              <dd>{{ ancestor.targets.find(({ key }) => key === `${ancestor.chapterId}:body`)?.value || '（空）' }}</dd>
            </div></dl>
          </details>
        </section>
        <div v-if="branches.length" class="sandbox-work">
          <section class="sandbox-edit">
            <label>编辑方案<select v-model="active" :disabled="busy" @change="selectBranch(active)">
              <option v-for="branch in branches" :key="branch.id" :value="branch.id">{{ branch.title }}</option>
            </select></label>
            <p v-if="detail?.ancestor" class="sandbox-meta">{{ multipleAncestors ? '所选祖先' : '共同起点' }} {{ detail.ancestor.chapterTitle }}<br><code>{{ detail.ancestor.id }}</code></p>
            <form @submit.prevent="saveEdit">
              <label>候选明细<select v-model="targetKey" :disabled="busy" @change="loadEditor">
                <option value="">选择已有正文或资料字段</option>
                <option v-for="row in rows" :key="row.target.key" :value="row.target.key">{{ label(row.target) }}</option>
              </select></label>
              <template v-if="editor">
                <label v-if="editor.target.mode === 'person'">候选人物<select v-model="edit" :disabled="busy">
                  <option value="">未知</option>
                  <option v-for="person in state.people" :key="person.id" :value="person.id">{{ person.name }}</option>
                </select></label>
                <template v-else>
                  <label v-if="editor.target.nullable" class="sandbox-pick"><input v-model="unknown" type="checkbox" :disabled="busy">记为未知</label>
                  <label v-if="editor.target.mode === 'number'">候选数量<input v-model="edit" type="number" min="0" step="1" :disabled="busy || unknown"></label>
                  <label v-else>候选文本<textarea v-model="edit" rows="5" :disabled="busy || unknown" /></label>
                </template>
                <button type="submit" :disabled="busy">保存候选</button>
              </template>
            </form>
            <button type="button" class="sandbox-primary" :disabled="busy || !differences.some((row) => !row.applied)" @click="preview">预览按项合入</button>
          </section>
          <section class="sandbox-compare" aria-label="方案对比">
            <h3>方案对比</h3>
            <div class="sandbox-filters">
              <label v-for="branch in branches" :key="branch.id" class="sandbox-pick">
                <input v-model="comparison" type="checkbox" :value="branch.id" :disabled="busy">{{ branch.title }}
              </label>
            </div>
            <div class="sandbox-comparisons">
              <section v-for="group in comparisons" :key="group.branch.id" class="sandbox-group">
                <h4>{{ group.branch.title }}</h4>
                <p class="sandbox-meta">起点 {{ group.ancestor.chapterTitle }} · 祖先 <code>{{ group.ancestor.id }}</code></p>
                <p v-if="!group.rows.length">还没有候选差异。</p>
                <details v-for="row in group.rows" :key="row.target.key" open>
                  <summary>{{ label(row.target) }}{{ row.applied ? ' · 已确认' : '' }}</summary>
                  <dl class="sandbox-values">
                    <div><dt>祖先</dt><dd>{{ showValue(row.target.value, row.target) }}</dd></div>
                    <div><dt>当前正式</dt><dd>{{ showValue(row.live?.value, row.target) }}</dd></div>
                    <div><dt>候选</dt><dd>{{ showValue(row.proposal, row.target) }}</dd></div>
                  </dl>
                  <p v-if="row.diverged" class="sandbox-error">正式值已变化，合入时需处理分歧。</p>
                  <details v-if="impacts(row.target, row.live).length" class="sandbox-impacts">
                    <summary>影响依据 · {{ impacts(row.target, row.live).length }} 条</summary>
                    <ul><li v-for="link in impacts(row.target, row.live)" :key="`${link.id}:${link.via}`">
                      <strong>{{ link.label }}</strong> · {{ link.via }}<br><code>{{ link.id }}</code>
                    </li></ul>
                  </details>
                </details>
              </section>
            </div>
          </section>
        </div>
      </template>
      <section v-if="state && reviewing" class="sandbox-review">
        <h3>{{ detail?.branch?.title }}</h3>
        <p>勾选要写入正式稿的明细。有分歧的明细可以保留当前正式值，或明确采用候选。</p>
        <article v-for="row in differences" :key="row.target.key" class="sandbox-group">
          <label class="sandbox-pick"><input v-model="chosen" type="checkbox" :value="row.target.key"
            :disabled="busy || !row.live || row.applied">{{ label(row.target) }}</label>
          <dl class="sandbox-values">
            <div><dt>祖先</dt><dd>{{ showValue(row.target.value, row.target) }}</dd></div>
            <div><dt>当前正式</dt><dd>{{ showValue(row.live?.value, row.target) }}</dd></div>
            <div><dt>候选</dt><dd>{{ showValue(row.proposal, row.target) }}</dd></div>
          </dl>
          <p v-if="row.applied">已确认，可查看合入记录。</p>
          <p v-else-if="!row.live" class="sandbox-error">正式入口已找不到此目标，候选仍保存在分支。</p>
          <label v-else-if="row.diverged" class="sandbox-pick sandbox-error">
            <input v-model="overwrite" type="checkbox" :value="row.target.key" :disabled="busy || !chosen.includes(row.target.key)">
            正式值已变化，确认采用候选值
          </label>
        </article>
      </section>
      <details v-if="state?.records.some((row) => row.kind === 'receipt' && row.branchId === active) && !reviewing" class="sandbox-history">
        <summary>合入记录</summary>
        <template v-for="receipt in state.records" :key="receipt.id">
          <section v-if="receipt.kind === 'receipt' && receipt.branchId === active" class="sandbox-group">
            <code>{{ receipt.id }}</code>
            <div v-for="entry in receipt.entries" :key="entry.key">
              <strong>{{ rows.find(({ target }) => target.key === entry.key)?.target.label }} · {{ sandboxFields[sandboxKey(entry.key).field] }}</strong>
              <dl class="sandbox-values"><div><dt>合入前</dt><dd>{{ entry.current ?? '（未知）' }}</dd></div>
                <div><dt>已确认</dt><dd>{{ entry.candidate ?? '（未知）' }}</dd></div></dl>
            </div>
          </section>
        </template>
      </details>
    </div>
    <footer v-if="reviewing" class="sandbox-bar">
      <button type="button" :disabled="busy" @click="cancelReview">取消确认</button>
      <button type="button" class="sandbox-primary" :disabled="busy || !ready" @click="apply">确认合入 {{ chosen.length }} 项</button>
    </footer>
  </dialog>
</template>

<style scoped>
.story-sandbox { width: min(76rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem); padding: 0; color: var(--ink, #292319); background: var(--paper, #fffdf7); }
.story-sandbox[open] { display: flex; flex-direction: column; }
.sandbox-bar { display: flex; justify-content: space-between; align-items: center; gap: .75rem; padding: .65rem 1rem; border-bottom: 1px solid var(--rule, #d5cbb8); }
footer.sandbox-bar { justify-content: end; border-bottom: 0; border-top: 1px solid var(--rule, #d5cbb8); }
.sandbox-bar h2, h3, h4 { margin: 0; }
.sandbox-scroll { overflow: auto; overscroll-behavior: contain; padding: .85rem 1rem; }
.sandbox-create, .sandbox-filters, .sandbox-comparisons { display: flex; flex-wrap: wrap; align-items: end; gap: .65rem; }
.sandbox-create { padding-bottom: .9rem; border-bottom: 1px solid var(--rule, #d5cbb8); }
.sandbox-ancestors { display: grid; gap: .45rem; padding-bottom: .85rem; border-bottom: 1px solid var(--rule, #d5cbb8); }
.sandbox-ancestors label { max-width: 100%; width: fit-content; }
.sandbox-ancestors select { max-width: 100%; }
.sandbox-ancestor summary { overflow-wrap: anywhere; }
.sandbox-work { display: grid; grid-template-columns: minmax(13rem, 1fr) minmax(0, 3fr); gap: 1rem; margin-top: .9rem; }
.sandbox-edit form { display: grid; gap: .65rem; margin-bottom: .85rem; }
label { display: grid; gap: .2rem; min-width: 0; }
input:not([type=checkbox]), select, textarea { box-sizing: border-box; width: 100%; min-width: 0; }
textarea { resize: vertical; }
.sandbox-pick { display: flex; align-items: center; gap: .4rem; }
.sandbox-filters { padding: .45rem 0; }
.sandbox-comparisons { align-items: stretch; }
.sandbox-group { min-width: 0; flex: 1 1 16rem; border: 1px solid var(--rule, #d5cbb8); padding: .65rem; }
.sandbox-group > details + details { border-top: 1px solid var(--rule, #d5cbb8); margin-top: .55rem; padding-top: .55rem; }
.sandbox-values { display: grid; gap: .4rem; margin: .45rem 0; }
.sandbox-values > div { border-inline-start: 2px solid var(--rule, #d5cbb8); padding-inline-start: .5rem; }
.sandbox-values dt { font-weight: 600; }
.sandbox-values dd { white-space: pre-wrap; overflow-wrap: anywhere; margin: .15rem 0; max-height: 13rem; overflow: auto; }
.sandbox-meta, code { color: var(--muted, #665944); overflow-wrap: anywhere; font-size: .85em; }
.sandbox-error { color: var(--danger, #923b27); }
.sandbox-impacts ul { padding-inline-start: 1.15rem; }
.sandbox-impacts li + li { margin-top: .35rem; }
.sandbox-history { margin-top: .75rem; }
.sandbox-review { display: grid; gap: .55rem; }
.sandbox-review > p { margin: 0; }
.sandbox-primary { font-weight: 650; }
.story-sandbox.mobile { position: fixed; inset: 0; max-width: none; max-height: none; width: 100%; height: 100%; margin: 0; }
.mobile .sandbox-bar { padding-top: max(.65rem, env(safe-area-inset-top)); }
.mobile footer.sandbox-bar { padding: .65rem 1rem max(.65rem, env(safe-area-inset-bottom)); }
@media (max-width: 42rem) {
  .sandbox-work { grid-template-columns: minmax(0, 1fr); }
  .sandbox-create > label { width: 100%; }
}
</style>
