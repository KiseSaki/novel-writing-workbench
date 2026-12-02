<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { characterFieldGroups, worldKinds } from './library'
import { qaFailure, qaNeedsModel, qaStale, qaUncertain } from './book-qa'
import type { BookQaApi, QaAnswer, QaEvidence, QaPreview, QaSource } from './book-qa'

const props = defineProps<{ api: BookQaApi; workId: string }>()
const emit = defineEmits<{
  read: [source: Extract<QaSource, { status: 'ready' }>, button: HTMLButtonElement]
  settings: []
}>()
const field = ref<HTMLTextAreaElement>()
const confirmTitle = ref<HTMLElement>()
const question = ref('')
const preview = shallowRef<Extract<QaPreview, { status: 'ready' }>>()
const answer = shallowRef<QaAnswer>()
const state = ref<'idle' | 'preparing' | 'sending' | 'reading'>('idle')
const warning = ref('')
const needsSettings = ref(false)
let token: string | undefined
let sequence = 0
const busy = computed(() => state.value !== 'idle')
const fieldNames = Object.assign({}, ...characterFieldGroups.map(({ fields }) => fields)) as Record<string, string>
const chapterLabel = (item: QaEvidence) => `${item.volumeTitle} ／ ${item.chapterTitle}`
const excerptNumber = (id: string) => (preview.value?.evidence.findIndex((item) => item.id === id) ?? -1) + 1

function cancel(value?: string) {
  if (value) void props.api.cancel(value).catch(() => {})
}

function clearPreview() {
  if (!preview.value && state.value !== 'preparing') return false
  sequence++
  cancel(token)
  token = undefined
  preview.value = undefined
  state.value = 'idle'
  return true
}

function dismiss() {
  if (clearPreview()) return
  if (state.value === 'reading') {
    sequence++
    state.value = 'idle'
  }
}

function reset() {
  sequence++
  cancel(token)
  token = undefined
  question.value = warning.value = ''
  answer.value = preview.value = undefined
  state.value = 'idle'
  needsSettings.value = false
}

function edit() {
  if (!answer.value && !warning.value && !needsSettings.value) return
  cancel(token)
  token = undefined
  answer.value = undefined
  warning.value = ''
  needsSettings.value = false
}

async function prepare() {
  if (busy.value || !question.value.trim()) return
  const sequenceHere = ++sequence
  cancel(token)
  token = undefined
  answer.value = preview.value = undefined
  warning.value = ''
  needsSettings.value = false
  state.value = 'preparing'
  field.value?.blur()
  try {
    const result = await props.api.prepare(props.workId, question.value)
    if (sequence !== sequenceHere) {
      if (result.status === 'ready') cancel(result.token)
      return
    }
    if (result.status === 'ready') {
      token = result.token
      preview.value = result
      await nextTick()
      confirmTitle.value?.focus()
    } else if (result.status === 'settings') needsSettings.value = true
    else answer.value = { status: 'insufficient' }
  } catch (error) {
    if (sequence === sequenceHere) warning.value = feedback(error)
  } finally {
    if (sequence === sequenceHere) state.value = 'idle'
  }
}

async function send() {
  if (!preview.value || busy.value || !token) return
  const sequenceHere = ++sequence
  const confirmed = token
  preview.value = undefined
  state.value = 'sending'
  try {
    const result = await props.api.send(confirmed)
    if (sequence === sequenceHere) {
      answer.value = result
      if (result.status !== 'answered') token = undefined
    }
  } catch (error) {
    if (sequence === sequenceHere) {
      token = undefined
      warning.value = feedback(error)
    }
  } finally {
    if (sequence === sequenceHere) state.value = 'idle'
  }
}

async function read(id: string, event: MouseEvent) {
  if (!token || busy.value) return
  const button = event.currentTarget as HTMLButtonElement
  const sequenceHere = ++sequence
  warning.value = ''
  state.value = 'reading'
  try {
    const result = await props.api.source(token, id)
    if (sequence !== sequenceHere) return
    if (result.status === 'ready') emit('read', result, button)
    else {
      token = undefined
      answer.value = { status: 'stale' }
    }
  } catch {
    if (sequence === sequenceHere) warning.value = '暂时无法核对这条出处，请重试。'
  } finally {
    if (sequence === sequenceHere) state.value = 'idle'
  }
}

function feedback(error: unknown) {
  return error instanceof Error ? error.message : qaFailure
}

watch(() => props.workId, reset)
onBeforeUnmount(reset)
defineExpose({ clearPreview, dismiss, focus: () => field.value?.focus({ preventScroll: true }) })
</script>

<template>
  <div class="qa-pane">
    <div v-if="preview" class="qa-confirmation">
      <div class="qa-confirm-scroll">
        <h3 ref="confirmTitle" tabindex="-1">核对发送范围</h3>
        <dl class="qa-context">
          <div><dt>问题</dt><dd>{{ preview.question }}</dd></div>
          <div><dt>服务地址</dt><dd>{{ preview.endpoint }}</dd></div>
          <div><dt>模型</dt><dd>{{ preview.model }}</dd></div>
        </dl>
        <h4>已保存正文 · {{ preview.evidence.length }} 段</h4>
        <ol class="qa-passages">
          <li v-for="item in preview.evidence" :key="item.id">
            <span class="qa-location">{{ chapterLabel(item) }}</span>
            <q>{{ item.quote }}</q>
          </li>
        </ol>
        <h4>已确认人物资料 · {{ preview.people.length }} 人</h4>
        <div v-for="(person, index) in preview.people" :key="index" class="qa-person">
          <strong>{{ person.name }}</strong>
          <p v-if="person.aliases.length">别名 {{ person.aliases.join('、') }}</p>
          <p v-if="person.notes">{{ person.notes }}</p>
          <dl v-if="Object.keys(person.details).length" class="qa-context">
            <div v-for="(value, key) in person.details" :key="key"><dt>{{ fieldNames[key] }}</dt><dd>{{ value }}</dd></div>
          </dl>
          <ul v-if="person.records.length">
            <li v-for="(record, i) in person.records" :key="i">
              {{ record.kind === 'appearance' ? '出场' : '提及' }} · 原文第 {{ excerptNumber(record.evidenceId) }} 段
            </li>
          </ul>
        </div>
        <template v-if="preview.world.length">
          <h4>世界条目 · {{ preview.world.length }} 条</h4>
          <div v-for="(entry, index) in preview.world" :key="index" class="qa-world qa-person">
            <strong>{{ entry.name }}</strong> <span class="qa-meta">{{ worldKinds[entry.kind] }}</span>
            <p v-if="entry.aliases.length">别名 {{ entry.aliases.join('、') }}</p>
            <p v-if="entry.description">{{ entry.description }}</p>
            <ul v-if="entry.evidenceIds.length">
              <li v-for="id in entry.evidenceIds" :key="id">{{ id === entry.firstEvidenceId ? '首次出现 · ' : '' }}原文第 {{ excerptNumber(id) }} 段</li>
            </ul>
          </div>
        </template>
        <template v-if="preview.summaries.length">
          <h4>已确认章摘要 · {{ preview.summaries.length }} 条</h4>
          <div v-for="summary in preview.summaries" :key="summary.evidenceId" class="qa-summary qa-person">
            <p>{{ summary.text }}</p>
            <small class="qa-meta">原文第 {{ excerptNumber(summary.evidenceId) }} 段</small>
          </div>
        </template>
        <template v-if="preview.relations.length">
          <h4>已确认关系 · {{ preview.relations.length }} 条</h4>
          <div v-for="(relation, index) in preview.relations" :key="index" class="qa-relation qa-person">
            <strong>{{ relation.from }}</strong> <span class="qa-meta">世界条目第 {{ relation.fromEntry }} 条</span>
            · {{ relation.label }} → {{ relation.to }}
            <span class="qa-meta">{{ relation.toKind === 'character' ? '人物' : '世界条目' }}{{ relation.toRecord
              ? `第 ${relation.toRecord} ${relation.toKind === 'character' ? '人' : '条'}` : '' }}</span>
          </div>
        </template>
      </div>
      <div class="qa-actions">
        <button type="button" @click="clearPreview">取消发送</button>
        <button type="button" class="qa-send" :disabled="busy" @click="send">确认发送</button>
      </div>
    </div>
    <div v-else class="qa-results">
      <form class="qa-question" @submit.prevent="prepare">
        <label for="book-qa-question">你想问本书什么？</label>
        <textarea id="book-qa-question" ref="field" v-model="question" rows="2" maxlength="500" :readonly="busy"
          placeholder="沈砚第一次出场在哪里？" autocomplete="off" spellcheck="false" @input="edit"></textarea>
        <button type="submit" :disabled="busy || !question.trim()">
          {{ answer?.status === 'stale' ? '按现稿重问' : warning && !answer ? '重试前核对范围' : '核对发送范围' }}
        </button>
      </form>
      <p v-if="state === 'preparing'" class="qa-meta" role="status">正在查找本书已保存的资料…</p>
      <p v-else-if="state === 'sending'" class="qa-meta" role="status">正在等候回答。可以先回到写作。</p>
      <p v-if="warning" class="qa-warning" role="alert">{{ warning }}</p>
      <div v-if="needsSettings" class="qa-settings">
        <p class="qa-meta" role="status">{{ qaNeedsModel }}</p>
        <button type="button" @click="emit('settings')">去模型设置</button>
      </div>
      <div v-if="answer" class="qa-answer" aria-live="polite">
        <p v-if="answer.status === 'stale'" class="qa-warning" role="alert">{{ qaStale }}</p>
        <p v-else-if="answer.status === 'insufficient'">{{ qaUncertain }}</p>
        <template v-else-if="answer.status === 'answered'">
          <p>{{ answer.answer }}</p>
          <h3>原文出处</h3>
          <ol class="qa-passages">
            <li v-for="item in answer.citations" :key="item.id">
              <button class="qa-citation" type="button" :aria-disabled="busy || undefined" @click="read(item.id, $event)">
                <span class="qa-location">{{ chapterLabel(item) }} <span aria-hidden="true">›</span></span>
                <q>{{ item.quote }}</q>
              </button>
            </li>
          </ol>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.qa-pane, .qa-confirmation { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }
.qa-results, .qa-confirm-scroll { min-height: 0; flex: 1; overflow: auto; overscroll-behavior: contain; padding: 12px 16px 16px; }
.qa-pane h3, .qa-pane h4 { margin: 0 0 8px; font-family: var(--song); }
.qa-pane h3 { font-size: 18px; }
.qa-pane h4 { margin-top: 16px; font-size: 15px; }
.qa-question { display: grid; gap: 8px; }
.qa-question label { font-size: 14px; font-weight: 600; }
.qa-question textarea { resize: vertical; min-width: 0; min-height: 68px; padding: 8px 12px; background: var(--field); color: var(--ink); border: 1px solid var(--rule); border-radius: 4px; font: inherit; }
.qa-question button, .qa-settings button { justify-self: start; color: var(--annotation); }
.qa-context { display: grid; gap: 4px; margin: 0; }
.qa-context div { display: grid; grid-template-columns: 4.5rem 1fr; gap: 8px; align-items: baseline; font-size: 13px; }
.qa-context dt, .qa-meta, .qa-location { color: var(--pencil); font-size: 13px; }
.qa-context dd { margin: 0; }
.qa-context dd, .qa-person, .qa-answer > p { overflow-wrap: anywhere; white-space: pre-wrap; }
.qa-person { padding: 8px 0; border-top: 1px solid var(--rule); font-size: 14px; }
.qa-person p, .qa-person ul { margin-block: 4px; }
.qa-person ul { padding-inline-start: 20px; font-size: 13px; }
.qa-passages { margin: 0; padding-inline-start: 24px; }
.qa-passages li { padding: 8px 0; border-top: 1px solid var(--rule); overflow-wrap: anywhere; }
.qa-passages li::marker { color: var(--pencil); font-size: 13px; }
.qa-passages q { display: block; margin-top: 4px; white-space: pre-wrap; quotes: none; font: 16px/1.65 var(--song); }
.qa-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 8px 16px; border-top: 1px solid var(--rule); }
.qa-actions .qa-send { background: var(--annotation); color: var(--paper); border-color: var(--annotation); }
.qa-actions .qa-send:hover:not(:disabled) { background: var(--ink); color: var(--paper); }
.qa-answer > p { margin: 16px 0 12px; font: 17px/1.65 var(--song); }
.qa-citation { display: block; width: 100%; text-align: start; border: 0; padding: 0 4px; }
.qa-citation .qa-location { color: var(--annotation); }
.qa-warning, .qa-answer > .qa-warning { color: var(--failed); font: 14px/1.5 var(--ui, sans-serif); }
</style>
