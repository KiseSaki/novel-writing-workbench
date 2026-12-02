<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import RecordImportInput from './RecordImportInput.vue'
import { canonicalText, staleRecords } from './reader-feedback'
import { formatIncome, incomeKey, incomePreview, incomeStages, incomeTotals, parseIncomeAmount, parseMonth, readIncome, readIncomeList } from './income-ledger'
import type { IncomeChange, IncomeRow, IncomeStage, LedgerApi, LedgerScope } from './income-ledger'
import { importedIncome, reviewedIncomeEvidence } from './record-import'
import type { ImportedIncome, ImportPicker, ImportText } from './record-import'

const props = defineProps<{ api: LedgerApi; workId: string; shared?: File[]; picker?: ImportPicker }>()
const emit = defineEmits<{ saved: [warning?: string] }>()
type Row = ImportedIncome & { id: string; selected: boolean }
const state = ref<Awaited<ReturnType<LedgerApi['state']>>>()
const drafts = ref<Row[]>()
const source = ref<InstanceType<typeof RecordImportInput>>()
const pictures = ref<string[]>([])
const title = ref<HTMLElement>()
const month = ref('')
const platform = ref('')
const work = ref('')
const grouping = ref<'month' | 'platform' | 'work'>('month')
const works = computed(() => state.value?.works ?? [])
const rows = computed(() => state.value?.rows ?? [])
const months = computed(() => [...new Set(rows.value.map((row) => row.month))].sort().reverse())
const platforms = computed(() => [...new Map(rows.value.map((row) => [canonicalText(row.platform), row.platform])).entries()]
  .sort(([, a], [, b]) => a.localeCompare(b, 'zh-CN')))
const names = computed(() => new Map(works.value.map(({ id, title }) => [id, title])))
const syncScope = ref<LedgerScope>(props.workId)
const consent = ref<boolean>()
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const syncError = ref('')
const notice = ref('')
let consentLoad = 0
const stages = Object.entries(incomeStages) as [IncomeStage, string][]

const filtered = computed(() => rows.value.filter((row) => (!month.value || row.month === month.value) &&
  (!platform.value || canonicalText(row.platform) === platform.value)))
const displayed = computed(() => filtered.value.filter((row) => row.scope !== 'account' && (!work.value || (row.workId ?? 'unknown') === work.value)))
const account = computed(() => filtered.value.filter((row) => row.scope === 'account'))
const label = (row: IncomeRow) => row.workId && names.value.get(row.workId) || row.workLabel || '作品未知'
const group = (row: IncomeRow) => grouping.value === 'platform' ? { key: canonicalText(row.platform), label: row.platform } :
  grouping.value === 'work' ? { key: row.workId ?? 'unknown', label: row.workId ? label(row) : '作品未知' } : { key: row.month, label: row.month }
const totals = computed(() => incomeTotals(displayed.value, group))
const accountTotals = computed(() => incomeTotals(account.value, (row) => ({
  key: JSON.stringify([row.month, canonicalText(row.platform), canonicalText(row.account)]),
  label: [row.month, row.platform, row.account].filter(Boolean).join(' · '),
})))

function validated(draft: Row): IncomeRow {
  const { amount: input, stage, ...fields } = draft.fields
  const amount = parseIncomeAmount(input)
  if (!stage || amount === undefined || !parseMonth(fields.month)) throw new Error('请核对账期、收入阶段和金额，金额最多保留两位小数。')
  const checked = { ...fields, month: parseMonth(fields.month), stage, amount }
  return readIncome({ ...checked, evidence: [reviewedIncomeEvidence(draft, checked)], revision: 1, updatedAt: Date.now() })
}

const corrections = computed(() => {
  const hints = new Map<string, IncomeChange>()
  const existing = new Map(rows.value.map((row) => [incomeKey(row), row]))
  for (const draft of drafts.value ?? []) {
    try {
      const row = validated(draft)
      const previous = existing.get(incomeKey(row))
      hints.set(draft.id, { key: incomeKey(row), row, previous,
        type: previous ? previous.amount === row.amount ? 'duplicate' : 'correction' : 'new' })
    } catch {
      // 作者可以边编辑边补齐缺少的字段。
    }
  }
  return hints
})

async function refresh() {
  loading.value = true
  try { state.value = await props.api.state() }
  finally { loading.value = false }
}

async function refreshConsent() {
  const round = ++consentLoad
  consent.value = undefined
  syncError.value = ''
  try {
    const enabled = await props.api.consent(syncScope.value)
    if (round === consentLoad) consent.value = enabled
  } catch (failure) {
    if (round === consentLoad) syncError.value = failure instanceof Error ? failure.message : '账本授权未能读取。'
  }
}

function previewRows(rows: ImportedIncome[]) {
  if (!rows.length) throw new Error('未读到可预览的账单行。')
  drafts.value = rows.map((row) => ({ ...row, id: crypto.randomUUID(), selected: true }))
  error.value = notice.value = ''
  void nextTick(() => title.value?.focus())
}

function preview(sources: ImportText[], fallback: string) {
  try { previewRows(importedIncome(sources, works.value, fallback)) }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '未能生成账本预览。' }
}

function manual(fallback: string) {
  const workId = names.value.has(props.workId) ? props.workId : null
  previewRows([{ fields: { platform: fallback, account: '', month: '', project: '', statementId: '', stage: '', amount: '',
    scope: workId ? 'work' : 'unknown', workId, workLabel: workId ? names.value.get(workId)! : '', currency: 'CNY' },
  evidence: { method: 'manual', text: '' } }])
}

function pickWork(draft: Row, value: string) {
  const fields = draft.fields
  fields.scope = value === 'account' || value === 'unknown' ? value : 'work'
  fields.workId = fields.scope === 'work' ? value : null
  fields.workLabel = fields.workId ? names.value.get(fields.workId) ?? '' : fields.scope === 'account' ? '' : fields.workLabel
  if (fields.scope === 'account' && !fields.project) fields.project = '账号总额'
}

function cancel() {
  drafts.value = undefined
  error.value = ''
  notice.value = '已取消本次预览。'
}

async function save() {
  if (busy.value || !state.value) return
  busy.value = true
  error.value = ''
  try {
    const selected = (drafts.value ?? []).filter((draft) => draft.selected).map(validated)
    if (!selected.length) throw new Error('请至少勾选一条账单。')
    const changes = incomePreview(rows.value, selected)
    const { warning } = await props.api.save(readIncomeList(rows.value), readIncomeList(changes.map(({ row }) => row)))
    drafts.value = undefined
    source.value?.reset()
    await refresh()
    const counts = { new: 0, correction: 0, duplicate: 0 }
    for (const { type } of changes) counts[type]++
    notice.value = '已确认 · 新增 ' + counts.new + ' · 调账 ' + counts.correction + ' · 同账去重 ' + counts.duplicate
    emit('saved', warning)
  } catch (failure) { error.value = failure instanceof Error && failure.message !== staleRecords ?
    failure.message : '请补齐平台、项目和作品范围，或重新打开已保存的账本后重试。' }
  finally { busy.value = false }
}

async function changeConsent(checked: boolean) {
  busy.value = true
  syncError.value = ''
  try {
    consent.value = await props.api.consent(syncScope.value, checked)
    notice.value = checked ? '已授权当前范围。' : '已撤回当前范围的同步授权。已交换的副本仍保留。'
  } catch (failure) { syncError.value = failure instanceof Error ? failure.message : '账本授权未能保存。' }
  finally { busy.value = false }
}

async function synchronize() {
  if (!consent.value || busy.value) return
  busy.value = true
  syncError.value = ''
  try {
    const { changed, warning } = await props.api.synchronize(syncScope.value)
    await refresh()
    notice.value = changed ? '账本已同步并回读更新。' : '账本已同步。本机明细已核对。'
    emit('saved', warning)
  } catch (failure) { syncError.value = failure instanceof Error ? failure.message : '账本未能同步。' }
  finally { busy.value = false }
}

watch(syncScope, refreshConsent)
onMounted(async () => {
  void refreshConsent()
  try {
    await refresh()
    if (props.shared?.length) {
      await nextTick()
      await source.value?.accept(props.shared, 'image')
    }
  } catch (failure) { error.value = failure instanceof Error ? failure.message : '账本未能打开。' }
})
</script>

<template>
  <RecordImportInput v-show="!drafts" ref="source" mode="ledger" :picker="picker" :disabled="loading || busy || !state" @preview="preview" @manual="manual" @images="pictures = $event" />
  <p v-if="error" class="records-error" role="alert">{{ error }}</p>
  <p v-if="notice" class="records-muted" role="status">{{ notice }}</p>
  <section v-if="drafts" class="records-preview">
    <h3 ref="title" tabindex="-1">账单导入预览 <small>{{ drafts.length }} 行</small></h3>
    <details v-if="pictures.length" class="records-source-image"><summary>对照原图</summary><img v-for="path in pictures" :key="path" :src="path" alt="账单导入原图"></details>
    <article v-for="draft in drafts" :key="draft.id" class="records-entry">
      <header class="records-row-head">
        <label><input v-model="draft.selected" type="checkbox" :disabled="busy"> 收录此行</label>
        <span v-if="corrections.get(draft.id)?.type === 'duplicate'" class="records-muted">同一账单 · 金额相同</span>
        <span v-else-if="corrections.get(draft.id)?.type === 'correction'" class="records-attention">同一账单 · 待确认调账</span>
      </header>
      <div v-if="corrections.get(draft.id)?.type === 'correction'" class="records-adjustment">
        <template v-for="change in [corrections.get(draft.id)!]" :key="change.key">
          <span>原额 <b>{{ formatIncome(change.previous!.amount) }}</b></span>
          <span>新额 <b>{{ formatIncome(change.row.amount) }}</b></span>
          <span>差额 <b>{{ change.row.amount > change.previous!.amount ? '+' : '' }}{{ formatIncome(change.row.amount - change.previous!.amount) }} {{ change.row.currency }}</b></span>
        </template>
      </div>
      <div class="records-fields" :class="{ 'records-excluded': !draft.selected }">
        <label class="records-form-label">平台 <input v-model.trim="draft.fields.platform" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">账号 <input v-model.trim="draft.fields.account" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">作品与范围
          <select :value="draft.fields.workId ?? draft.fields.scope" :disabled="busy" @change="pickWork(draft, ($event.target as HTMLSelectElement).value)">
            <option value="unknown">作品未知</option>
            <option value="account">账号总额</option>
            <option v-for="item in works" :key="item.id" :value="item.id">{{ item.title }}</option>
          </select>
        </label>
        <label v-if="draft.fields.scope === 'unknown'" class="records-form-label">账单上的作品名 <input v-model.trim="draft.fields.workLabel" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">账期 <input v-model.trim="draft.fields.month" maxlength="30" placeholder="YYYY-MM" :disabled="busy"></label>
        <label class="records-form-label">项目 <input v-model.trim="draft.fields.project" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">账单标识 <input v-model.trim="draft.fields.statementId" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">阶段
          <select v-model="draft.fields.stage" :disabled="busy">
            <option value="">请选择</option>
            <option v-for="[key, name] in stages" :key="key" :value="key">{{ name }}</option>
          </select>
        </label>
        <label class="records-form-label">金额 <input v-model.trim="draft.fields.amount" maxlength="40" inputmode="decimal" :disabled="busy"></label>
        <label class="records-form-label">币种 <input :value="draft.fields.currency" maxlength="3" :disabled="busy"
          @input="draft.fields.currency = ($event.target as HTMLInputElement).value.trim().toUpperCase()"></label>
      </div>
      <details v-if="draft.evidence.text"><summary>查看导入原证据</summary><pre>{{ draft.evidence.text }}</pre></details>
    </article>
    <div class="records-actions records-confirm">
      <button type="button" :disabled="busy" @click="cancel">取消预览</button>
      <button type="button" class="records-primary" :disabled="busy || !drafts.some((draft) => draft.selected)" @click="save">确认入账</button>
    </div>
  </section>
  <template v-else-if="state">
    <section class="records-ledger" aria-label="稿酬汇总">
      <h3>稿酬汇总</h3>
      <div class="records-fields">
        <label class="records-form-label">汇总方式
          <select v-model="grouping"><option value="month">按月</option><option value="platform">按平台</option><option value="work">按作品</option></select>
        </label>
        <label class="records-form-label">月份
          <select v-model="month"><option value="">全部</option><option v-for="item in months" :key="item">{{ item }}</option></select>
        </label>
        <label class="records-form-label">平台
          <select v-model="platform"><option value="">全部</option><option v-for="[key, name] in platforms" :key="key" :value="key">{{ name }}</option></select>
        </label>
        <label class="records-form-label">作品
          <select v-model="work"><option value="">全部</option><option value="unknown">作品未知</option>
            <option v-for="item in works" :key="item.id" :value="item.id">{{ item.title }}</option></select>
        </label>
      </div>
      <div v-if="totals.length" class="records-money">
        <article v-for="item in totals" :key="item.key + item.currency" class="records-money-row">
          <strong>{{ item.label }} <small>{{ item.currency }}</small></strong>
          <dl><div v-for="[key, name] in stages" :key="key"><dt>{{ name }}</dt><dd>{{ item.stages[key] === undefined ? '—' : formatIncome(item.stages[key]!) }}</dd></div></dl>
        </article>
      </div>
      <p v-else class="records-muted">当前范围的作品收入未知。</p>
      <details v-if="displayed.length"><summary>作品明细 · {{ displayed.length }} 笔</summary>
        <ul class="records-plain"><li v-for="row in displayed" :key="incomeKey(row)">
          <strong>{{ row.month }} · {{ row.platform }} · {{ label(row) }}</strong>
          <p>{{ row.project }} · {{ incomeStages[row.stage] }} · {{ formatIncome(row.amount) }} {{ row.currency }}</p>
          <details><summary>来源记录 · {{ row.evidence.length }} 份</summary><pre v-for="item in row.evidence" :key="item.method + item.text">{{ item.text }}</pre></details>
        </li></ul>
      </details>
    </section>
    <section class="records-ledger" aria-label="账号总额">
      <h3>账号总额</h3>
      <div v-if="accountTotals.length" class="records-money">
        <article v-for="item in accountTotals" :key="item.key + item.currency" class="records-money-row">
          <strong>{{ item.label }} <small>{{ item.currency }}</small></strong>
          <dl><div v-for="[key, name] in stages" :key="key"><dt>{{ name }}</dt><dd>{{ item.stages[key] === undefined ? '—' : formatIncome(item.stages[key]!) }}</dd></div></dl>
        </article>
      </div>
      <p v-else class="records-muted">当前月份与平台暂无账号总额。</p>
      <details v-if="account.length"><summary>账号明细 · {{ account.length }} 笔</summary>
        <ul class="records-plain"><li v-for="row in account" :key="incomeKey(row)">
          <strong>{{ row.month }} · {{ row.platform }} · {{ row.project }}</strong>
          <p>{{ incomeStages[row.stage] }} · {{ formatIncome(row.amount) }} {{ row.currency }}</p>
          <details><summary>来源记录 · {{ row.evidence.length }} 份</summary><pre v-for="item in row.evidence" :key="item.method + item.text">{{ item.text }}</pre></details>
        </li></ul>
      </details>
    </section>
    <section class="records-ledger" aria-label="账本 WebDAV">
      <h3>账本 WebDAV</h3>
      <div class="records-actions">
        <label class="records-form-label">同步范围
          <select v-model="syncScope" :disabled="busy">
            <option v-for="item in works" :key="item.id" :value="item.id">{{ item.title }}</option>
            <option value="account">账号总额</option>
          </select>
        </label>
        <label><input type="checkbox" :checked="consent === true" :disabled="busy || consent === undefined"
          @change="changeConsent(($event.target as HTMLInputElement).checked)"> 允许同步此范围</label>
        <button type="button" :disabled="busy || !consent" @click="synchronize">同步账本</button>
      </div>
      <p class="records-muted">授权仅适用于当前设备、连接和范围。作品未知的明细留在本机。撤回后，已交换的副本仍保留。</p>
      <p v-if="syncError" class="records-error" role="alert">{{ syncError }}</p>
    </section>
  </template>
</template>
