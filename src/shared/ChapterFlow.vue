<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { absorbedChapters, activeChapters, cutPreview, joinChapters, replaySentences, resolveAbsorbed, splitAt, staleChapterFlow, suggestedCuts } from './chapter-flow'
import type { CutPlan, CutRecord, CutResult, FlowApi, FlowDraft, ReplaySave, SaveFlowDraft } from './chapter-flow'
import type { WorkSnapshot } from './webdav'
import type { ProofVoice } from './proof-voice'
import { countBodyWords } from './library'
import type { DeskApi } from './writing-desk'
import { proofTerms, pronunciationWords, readAs, splitSpeech } from './reading-proof'
import { useProofPlayback } from './proof-playback'

type Mode = 'cut' | 'replay'
type Visit = FlowDraft & { offset: number }
type Passage = { before: string; after: string; leftWords: number; rightWords: number }
const props = defineProps<{ api: FlowApi; voice: ProofVoice; desk: DeskApi; saveDraft: SaveFlowDraft; mobile?: boolean }>()
const emit = defineEmits<{
  close: []; applied: [result: CutResult]; recovered: [result: { start: number; end: number; warning?: string }];
  check: [chapterId: string];
}>()
const dialog = ref<HTMLDialogElement>()
const busy = ref(false)
const error = ref('')
const mode = ref<Mode>('cut')
const operation = ref<'split' | 'merge'>('split')
const work = shallowRef<WorkSnapshot>()
const visit = shallowRef<Visit>()
const rightTitle = ref('')
const offset = ref<number>()
const cuts = ref<number[]>([])
const neighborId = ref('')
const saveIndex = ref(0)
const showOriginal = ref<string>()
const confirm = shallowRef<CutPlan>()
const playbackSection = ref('')
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
const playback = useProofPlayback(props.voice, (target: string) => { playbackSection.value = target })
const { state: playState, error: playError } = playback
let audition = 0

const absorbed = computed(() => absorbedChapters(work.value?.chapterFlow))
const active = computed(() => {
  const draft = visit.value
  return work.value && draft ? activeChapters(work.value).map((chapter) => chapter.id === draft.chapterId ? { ...chapter, body: draft.body } : chapter) : []
})
const chapter = computed(() => active.value.find(({ id }) => id === visit.value?.chapterId))
const neighboring = computed(() => {
  const at = active.value.findIndex(({ id }) => id === visit.value?.chapterId)
  return at < 0 ? [] : [active.value[at - 1], active.value[at + 1]].filter((item) => item !== undefined)
})
const candidates = computed(() => cuts.value.flatMap((point) => {
  const halves = chapter.value && splitAt(chapter.value.body, point)
  return halves ? [{ point, ...cutPreview(...halves) }] : []
}))
const suggestions = computed(() => chapter.value ? suggestedCuts(chapter.value.body, visit.value?.offset ?? 0).slice(0, 12)
  .map((point) => ({ point, count: countBodyWords(chapter.value!.body.slice(0, point)) })) : [])
const merge = computed(() => {
  const other = neighboring.value.find(({ id }) => id === neighborId.value)
  const current = chapter.value
  if (!other || !current) return
  const [left, right] = active.value.indexOf(current) < active.value.indexOf(other) ? [current, other] : [other, current]
  return { left, right, other, ...cutPreview(left.body, right.body), joined: countBodyWords(joinChapters(left.body, right.body).body) }
})
const structural = computed(() => (work.value?.chapterFlow ?? []).filter((entry): entry is CutRecord => entry.kind !== 'save')
  .filter(({ left, right }) => [left, right].some((id) => resolveAbsorbed(id, absorbed.value) === visit.value?.chapterId))
  .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)))
const original = computed(() => work.value?.history?.find(({ id }) => id === showOriginal.value))
const chapterTitle = (id: string) => work.value?.volumes.flatMap(({ chapters }) => chapters).find((item) => item.id === id)?.title ?? '原章'
const saves = computed(() => (work.value?.chapterFlow ?? []).filter((entry): entry is ReplaySave => entry.kind === 'save')
  .filter(({ chapterId }) => resolveAbsorbed(chapterId, absorbed.value) === visit.value?.chapterId)
  .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)))
const selectedSave = computed(() => saves.value[saveIndex.value])
const sentences = computed(() => selectedSave.value ? replaySentences(selectedSave.value) : [])
const recoverIndex = ref<number>()

async function open(input: Visit, tab: Mode = 'cut') {
  if (!dialog.value || dialog.value.open) return
  visit.value = input
  mode.value = tab
  operation.value = 'split'
  error.value = ''
  busy.value = true
  work.value = undefined
  confirm.value = undefined
  showOriginal.value = undefined
  recoverIndex.value = undefined
  cuts.value = []
  dialog.value.showModal()
  try {
    work.value = await props.api.state(input.workId)
    if (!chapter.value) throw new Error(staleChapterFlow)
    rightTitle.value = [...chapter.value.title].slice(0, 70).join('') + '（续）'
    const suggested = suggestedCuts(chapter.value.body, input.offset)
    const initial = [input.offset, ...suggested].filter((point) => splitAt(chapter.value!.body, point))
    cuts.value = [...new Set(initial)].slice(0, 2)
    offset.value = cuts.value[0]
    neighborId.value = neighboring.value.at(-1)?.id ?? ''
    saveIndex.value = Math.max(0, saves.value.length - 1)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '未能读取作品。'
  } finally { busy.value = false }
}

function stop() {
  audition++
  playback.stop()
  playbackSection.value = ''
  playError.value = ''
}

function close(event?: Event) {
  event?.preventDefault()
  if (!busy.value) dialog.value?.close()
}

function change(tab: Mode, kind: typeof operation.value = 'split') {
  stop()
  confirm.value = undefined
  recoverIndex.value = undefined
  error.value = ''
  mode.value = tab
  operation.value = kind
}

function replaceCut(point: number) {
  stop()
  if (!cuts.value.includes(point)) cuts.value = [...cuts.value.filter((candidate) => candidate !== offset.value), point].slice(-2)
  offset.value = point
  confirm.value = undefined
}

async function listen(candidate: Passage, key: string) {
  stop()
  const token = audition
  const workId = visit.value?.workId
  if (!workId) return
  const [available, terms] = await Promise.all([props.voice.available().catch(() => false), props.desk.records().catch(() => [])])
  if (token !== audition) return
  if (!available) {
    playError.value = '此设备缺少可用的离线中文系统语音，仍可阅读前后文。'
    return
  }
  const words = pronunciationWords(terms)
  const matcher = proofTerms(words.keys())
  const sections = [[candidate.before, '前章末段'], [candidate.after, '后章首段']] as const
  await playback.start(sections.flatMap(([body, section]) => splitSpeech(readAs(body, words, matcher))
    .map((text) => ({ text, target: `${key} · ${section}` }))))
}

function prepareCut() {
  const from = visit.value
  if (!from || !chapter.value) return
  const common = { id: crypto.randomUUID(), chapterId: from.chapterId, body: from.body, title: chapter.value.title }
  if (operation.value === 'split' && offset.value !== undefined && rightTitle.value.trim()) {
    confirm.value = { ...common, kind: 'split', offset: offset.value, rightId: crypto.randomUUID(), rightTitle: rightTitle.value.trim() }
  } else if (operation.value === 'merge' && merge.value) {
    const { other } = merge.value
    confirm.value = { ...common, kind: 'merge', neighborId: other.id, neighborBody: other.body, neighborTitle: other.title }
  }
}

async function commit() {
  const from = visit.value, command = confirm.value, step = selectedSave.value, sentence = recoverIndex.value
  if (busy.value || !from || !command && (step === undefined || sentence === undefined)) return
  busy.value = true
  error.value = ''
  stop()
  try {
    if (command) {
      const result = await props.saveDraft(from, (revision) => props.api.cut(from.workId, { ...command, revision }))
      dialog.value?.close()
      emit('applied', result)
    } else if (step && sentence !== undefined) {
      const result = await props.saveDraft(from, (revision) => props.api.recover(from.workId,
        { chapterId: from.chapterId, revision, saveId: step.id, sentence }))
      dialog.value?.close()
      emit('recovered', result)
    }
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '未能完成操作，请核对后重试。'
  } finally { busy.value = false }
}

function checkSource(chapterId: string) {
  dialog.value?.close()
  emit('check', chapterId)
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="chapter-flow" :class="{ 'chapter-flow-mobile': mobile }" aria-label="试切与码字回放"
    @cancel="close" @close="stop(); emit('close')">
    <header class="flow-heading">
      <div><h2>{{ mode === 'replay' ? '码字回放' : '章节试切' }}</h2><p v-if="chapter">{{ chapter.title }}</p></div>
      <button type="button" :disabled="busy" @click="close()">关闭</button>
    </header>
    <nav v-if="chapter" class="flow-actions" aria-label="章节操作">
      <button type="button" :disabled="busy" :aria-pressed="mode === 'cut' && operation === 'split'" @click="change('cut')">试切章节</button>
      <button type="button" :disabled="busy" :aria-pressed="mode === 'cut' && operation === 'merge'" @click="change('cut', 'merge')">相邻章合并</button>
      <button type="button" :disabled="busy" :aria-pressed="mode === 'replay'" @click="change('replay')">码字回放</button>
    </nav>
    <p v-if="error" class="flow-error" role="alert">{{ error }}</p>
    <p v-if="busy && !work" role="status">正在读取已保存的章稿…</p>
    <template v-if="chapter && mode === 'cut'">
      <template v-if="operation === 'split'">
        <div class="flow-actions flow-fields">
          <label>后章标题 <input v-model="rightTitle" maxlength="80" :disabled="busy || !!confirm"></label>
          <button type="button" :disabled="busy || !!confirm || !splitAt(chapter.body, visit!.offset)" @click="replaceCut(visit!.offset)">用正文光标</button>
          <label>建议位置 <select :value="''" :disabled="busy || !!confirm" @change="replaceCut(Number(($event.target as HTMLSelectElement).value))">
            <option value="" disabled>按段落或句末选择</option>
            <option v-for="{ point, count } in suggestions" :key="point" :value="point">前章 {{ count }} 字处</option>
          </select></label>
        </div>
        <div class="flow-comparison">
          <article v-for="(candidate, index) in candidates" :key="candidate.point" class="flow-paper" :class="{ 'flow-selected': offset === candidate.point }">
            <header class="flow-actions"><label><input v-model="offset" type="radio" name="chapter-cut" :value="candidate.point"
                :disabled="busy || !!confirm" @change="stop">断点 {{ index + 1 }}{{ candidate.point === visit?.offset ? ' · 光标' : '' }}</label>
              <button type="button" :disabled="busy || !!confirm" @click="listen(candidate, `断点 ${index + 1}`)">试听衔接</button></header>
            <p class="flow-label">前章末段 · {{ chapter.title }} · {{ candidate.leftWords }} 字</p><p class="flow-passage">{{ candidate.before }}</p>
            <p class="flow-label">后章首段 · {{ rightTitle || '待命名' }} · {{ candidate.rightWords }} 字</p><p class="flow-passage">{{ candidate.after }}</p>
          </article>
        </div>
        <p v-if="!candidates.length">正文需要在断点前后各有文字。可先回章补写，再试切。</p>
        <button v-if="!confirm && candidates.length" type="button" class="flow-primary" :disabled="busy || !rightTitle.trim()" @click="prepareCut">采用选中断点</button>
      </template>
      <template v-else>
        <label v-if="neighboring.length" class="flow-fields">相邻章 <select v-model="neighborId" :disabled="busy || !!confirm" @change="stop">
          <option v-for="item in neighboring" :key="item.id" :value="item.id">{{ item.title }}</option>
        </select></label>
        <p v-else>本书没有相邻章节可合并。</p>
        <article v-if="merge" class="flow-paper">
          <header class="flow-actions"><strong>并入《{{ merge.left.title }}》· {{ merge.joined }} 字</strong>
            <button type="button" :disabled="busy || !!confirm" @click="listen(merge, '合章')">试听衔接</button></header>
          <p class="flow-label">前章末段 · {{ merge.left.title }} · {{ merge.leftWords }} 字</p><p class="flow-passage">{{ merge.before || '空章' }}</p>
          <p class="flow-label">后章首段 · {{ merge.right.title }} · {{ merge.rightWords }} 字</p><p class="flow-passage">{{ merge.after || '空章' }}</p>
        </article>
        <button v-if="merge && !confirm" type="button" class="flow-primary" :disabled="busy" @click="prepareCut">采用合并方案</button>
      </template>
      <div v-if="playState !== 'idle'" class="flow-actions" aria-live="polite">
        <span>{{ playbackSection || '正在准备试听…' }}</span>
        <button v-if="playState === 'playing'" type="button" @click="playback.pause">暂停</button>
        <button v-if="playState === 'paused'" type="button" @click="playback.resume">继续</button>
        <button type="button" @click="stop">停止</button>
      </div>
      <p v-if="playError" role="status">{{ playError }}</p>
      <section v-if="confirm" class="flow-confirm">
        <p>{{ confirm.kind === 'split' ? '将按选中断点拆成两章，并保留拆分前原稿。' : '将两章依次合入前章，并保留两份原稿。' }}</p>
        <div class="flow-actions"><button type="button" :disabled="busy" @click="confirm = undefined">返回预览</button>
          <button type="button" class="flow-primary" :disabled="busy" @click="commit">{{ confirm.kind === 'split' ? '确认拆章' : '确认合章' }}</button></div>
      </section>
      <details v-if="structural.length" class="flow-records">
        <summary>拆并留版与出处核对</summary>
        <section v-for="record in structural" :key="record.id" class="flow-paper">
          <p>{{ record.kind === 'split' ? '拆章前原稿' : '合章前两份原稿' }} · {{ date.format(record.at) }}</p>
          <div class="flow-actions"><button v-for="(id, index) in record.versions" :key="id" type="button"
            :aria-pressed="showOriginal === id" @click="showOriginal = showOriginal === id ? undefined : id">查看《{{ chapterTitle(index === 0 ? record.left : record.right) }}》原稿</button></div>
          <p v-if="original && record.versions.includes(original.id)" class="flow-passage flow-original">{{ original.body || '空章' }}</p>
          <div v-for="(source, index) in record.pending" :key="`${source.recordId}-${index}`" class="flow-pending">
            <p>待核 · {{ source.label }} · {{ chapterTitle(source.chapterId) }}</p><blockquote>{{ source.quote }}</blockquote>
            <div class="flow-actions"><button v-for="id in [...new Set([record.left, record.right].map(chapterId => resolveAbsorbed(chapterId, absorbed)))]"
              :key="id" type="button" @click="checkSource(id)">到《{{ chapterTitle(id) }}》核对</button></div>
          </div>
        </section>
      </details>
    </template>
    <template v-if="chapter && mode === 'replay'">
      <p v-if="!selectedSave">本章还没有可回放的保存记录。</p>
      <template v-else>
        <label class="flow-fields">保存时段 <select v-model.number="saveIndex" :disabled="busy" @change="recoverIndex = undefined; error = ''">
          <option v-for="(save, index) in saves" :key="save.id" :value="index">{{ date.format(save.at) }} · 第 {{ index + 1 }} 次保存{{
            save.chapterId !== chapter.id ? ' · ' + chapterTitle(save.chapterId) : '' }}</option>
        </select></label>
        <label class="flow-progress">回放进度 <input v-model.number="saveIndex" type="range" min="0" :max="saves.length - 1"
          :disabled="busy || saves.length < 2" @input="recoverIndex = undefined; error = ''">{{ saveIndex + 1 }} / {{ saves.length }}</label>
        <div class="flow-comparison">
          <article class="flow-paper"><p class="flow-label">本次删去</p><p class="flow-passage">{{ selectedSave.before || '无' }}</p></article>
          <article class="flow-paper"><p class="flow-label">本次新增</p><p class="flow-passage">{{ selectedSave.after || '无' }}</p></article>
        </div>
        <div v-if="sentences.length" class="flow-sentences">
          <p class="flow-label">从这次保存取回一句</p>
          <button v-for="(sentence, index) in sentences" :key="index" type="button" :disabled="busy" :aria-pressed="recoverIndex === index"
            @click="recoverIndex = index; error = ''">{{ sentence.text }}</button>
        </div>
        <section v-if="recoverIndex !== undefined" class="flow-confirm">
          <p>取回「{{ sentences[recoverIndex].text }}」并保留其余现稿。</p>
          <div class="flow-actions"><button type="button" :disabled="busy" @click="recoverIndex = undefined">取消取回</button>
            <button type="button" class="flow-primary" :disabled="busy" @click="commit">确认取回一句</button></div>
        </section>
      </template>
    </template>
  </dialog>
</template>

<style scoped>
.chapter-flow { box-sizing: border-box; width: min(860px, calc(100vw - 32px)); max-height: min(88vh, 900px); padding: 23px; overflow: auto;
  color: var(--ink, #342b23); background: var(--paper, #faf7ef); border: 1px solid #b9aa94; border-radius: 12px; }
.chapter-flow::backdrop { background: #30271f66; }
.flow-heading, .flow-actions, .flow-fields { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.flow-heading { justify-content: space-between; margin-bottom: 14px; }
.flow-heading h2, .flow-heading p { margin: 0; }
.flow-heading h2 { font-size: 1.35rem; }
.flow-heading p { margin-top: 4px; color: #6b5845; }
nav.flow-actions { padding-bottom: 11px; margin-bottom: 15px; border-bottom: 1px solid #cabca9; }
.flow-fields { margin-bottom: 12px; }
.chapter-flow :is(button, select, input:not([type])) { box-sizing: border-box; max-width: 100%; min-height: 34px; padding: 5px 9px;
  color: inherit; background: #fcfaf5; border: 1px solid #baa68e; border-radius: 5px; font: inherit; }
.chapter-flow button { cursor: pointer; }
.chapter-flow button:disabled { cursor: default; opacity: .55; }
.chapter-flow button[aria-pressed='true'], .chapter-flow .flow-primary { color: #fffaf2; background: #634734; border-color: #634734; }
.flow-comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-bottom: 12px; }
.flow-paper { margin-bottom: 8px; padding: 12px; background: #fffcf7; border: 1px solid #d9ccba; border-radius: 7px; min-width: 0; }
.flow-selected { border-color: #78563e; box-shadow: inset 0 2px #78563e; }
.flow-paper header { justify-content: space-between; }
.flow-label { margin: 10px 0 3px; font-size: .85em; font-weight: 600; color: #6b5845; }
.flow-passage { margin: 0; padding: 3px 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.62; }
.flow-original { max-height: 13em; overflow: auto; margin-top: 10px; }
.flow-confirm, .flow-records, .flow-pending { padding-top: 9px; margin-top: 12px; border-top: 1px solid #d9ccba; }
.flow-records summary { cursor: pointer; margin-bottom: 9px; }
.flow-pending p { margin: 0; }
.flow-pending blockquote { margin: 5px 0 8px; }
.flow-error { color: #962f22; }
.flow-progress { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; }
.flow-progress input { flex: 1; accent-color: #634734; min-width: 45px; }
.flow-sentences { display: grid; gap: 8px; }
.flow-sentences button { text-align: left; }
.chapter-flow-mobile { width: calc(100vw - 18px); padding: 13px; }
.chapter-flow-mobile .flow-comparison { grid-template-columns: 1fr; }
.chapter-flow-mobile :is(button, select, input:not([type])) { min-height: 42px; }
@media (max-width: 630px) {
  .flow-comparison { grid-template-columns: 1fr; }
  .flow-fields label { max-width: 100%; }
}
</style>
