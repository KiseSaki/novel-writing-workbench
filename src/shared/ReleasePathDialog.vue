<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { activeChapters } from './chapter-flow'
import { adoptedVersion, literalCitations, readingPaths, releasePath, readReadingChoices } from './release-path'
import type { ReadingChoices, ReadingPath } from './release-path'
import type { Destination } from './publication'
import type { ImpactQuote } from './revision-impact'
import type { WorkSnapshot } from './webdav'

const props = defineProps<{ mobile?: boolean; state: () => Promise<WorkSnapshot>
  rescue: (request: { after: ImpactQuote; destinationId: string; reason: string }) => Promise<void> }>()
const dialog = ref<HTMLDialogElement>()
const reader = ref<HTMLTextAreaElement>()
const work = shallowRef<WorkSnapshot>()
const choices = shallowRef<ReadingChoices>({})
const destinationId = ref(''), cutoffId = ref(''), nodeId = ref(''), focusId = ref(''), term = ref('')
const side = ref<ReadingPath>('follow')
const reading = shallowRef<{ label: string; body: string; quote?: ImpactQuote }>()
const busy = ref(false), error = ref(''), notice = ref('')
const paths = ['follow', 'catchUp'] as const
const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
let trigger: HTMLElement | null = null
let readFrom: HTMLElement | null = null

const storageKey = computed(() => `release-path:v1:${work.value?.id}`)
const nodeKey = computed(() => JSON.stringify([destinationId.value, cutoffId.value, model.value?.node?.id ?? '']))
const chapters = computed(() => work.value ? activeChapters(work.value) : [])
const chapterNames = computed(() => new Map(chapters.value.map(({ id, title }, i) => [id, `第 ${i + 1} 章 · ${title}`])))
const name = (id: string) => chapterNames.value.get(id) ?? '章节不可用'
const destinations = computed(() => (work.value?.publication ?? []).filter((item): item is Destination => item.kind === 'destination'))
const destination = computed(() => destinations.value.find(({ id }) => id === destinationId.value))
const model = computed(() => work.value && destination.value && releasePath(work.value, destination.value, cutoffId.value, nodeId.value))
const scoped = computed(() => model.value ? model.value.chapters : [])
const focus = computed(() => scoped.value.find(({ id }) => id === focusId.value))
const cutoff = computed(() => scoped.value.at(-1))
const query = computed(() => term.value.trim())
const versionOptions = (id: string) => model.value ? model.value.byChapter.get(id) ?? [] : []
const choice = (path: ReadingPath, id: string) => choices.value[nodeKey.value]?.[path]?.[id] ?? ''
const version = (chapter: (typeof chapters.value)[number], path: ReadingPath) =>
  adoptedVersion(chapter, versionOptions(chapter.id), path, choice(path, chapter.id))
const origin = (adopted?: ReturnType<typeof adoptedVersion>) => {
  if (!adopted) return '未知 · 未找到该目的地在节点前的发稿记录'
  if (adopted.kind === 'draft') return '假设发出后 · 本地当前稿'
  if (adopted.kind === 'unknown') return `未知 · ${formatter.format(adopted.mark.at)} 的发稿原文无法核定`
  return `${destination.value?.name} · ${formatter.format(adopted.mark.at)} 已发 · 留版 ${adopted.copy?.id}`
}
const readouts = computed(() => paths.map((path) => {
  const sources = scoped.value.map((chapter) => {
    const adopted = version(chapter, path)
    return { chapter, adopted, quotes: adopted?.body === undefined ? [] : literalCitations(chapter.id, adopted.body, query.value) }
  })
  return { path, setup: sources.find(({ chapter }) => chapter.id === focusId.value),
    payoff: sources.find(({ chapter }) => chapter.id === cutoffId.value),
    other: sources.filter(({ chapter, quotes }) => chapter.id !== focusId.value && chapter.id !== cutoffId.value && quotes.length) }
}))

watch([destinationId, cutoffId], () => { nodeId.value = ''; notice.value = '' }, { flush: 'sync' })
watch(scoped, (items) => {
    if (!items.some(({ id }) => id === focusId.value)) focusId.value = (items.at(-2) ?? items.at(-1))?.id ?? ''
})

async function open(chapterId: string) {
  if (!dialog.value || dialog.value.open || busy.value) return
  trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  work.value = undefined
  error.value = notice.value = term.value = ''
  side.value = 'follow'
  reading.value = undefined
  busy.value = true
  dialog.value.showModal()
  try {
    work.value = await props.state()
    destinationId.value = destinations.value[0]?.id ?? ''
    cutoffId.value = chapterNames.value.has(chapterId) ? chapterId : chapters.value.at(-1)?.id ?? ''
    try { choices.value = readReadingChoices(localStorage, storageKey.value) }
    catch { choices.value = {}; error.value = '本机保存的版本选择无法读取。' }
    focusId.value = ''
    await nextTick()
    focusId.value = (scoped.value.at(-2) ?? scoped.value.at(-1))?.id ?? ''
  } catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = false }
}

function adopt(path: ReadingPath, id: string, value: string) {
  const node = choices.value[nodeKey.value] ?? {}
  const selected = { ...node[path] }
  if (value) selected[id] = value
  else delete selected[id]
  const next = { ...choices.value, [nodeKey.value]: { ...node, [path]: selected } }
  error.value = notice.value = ''
  choices.value = next
  try {
    localStorage.setItem(storageKey.value, JSON.stringify(next))
    notice.value = '已在本机为这个目的地和接读节点保存版本选择。'
  } catch { error.value = '本机无法保存，本次仍可核对版本。' }
}

async function read(adopted: ReturnType<typeof adoptedVersion>, id: string, event: MouseEvent, quote?: ImpactQuote) {
  if (adopted?.body === undefined) return
  readFrom = event.currentTarget as HTMLElement
  reading.value = { label: `${name(id)} · ${origin(adopted)}`, body: adopted.body, quote }
  await nextTick()
  reader.value?.focus()
  if (quote) reader.value?.setSelectionRange(quote.start, quote.start + quote.quote.length)
}

function back() {
  if (busy.value) return
  if (reading.value) { reading.value = undefined; void nextTick(() => readFrom?.focus()); return }
  dialog.value?.close()
  trigger?.focus({ preventScroll: true })
}

async function rescue(quote: ImpactQuote, path: ReadingPath) {
  dialog.value?.close()
  await props.rescue({ after: quote, destinationId: destinationId.value,
    reason: `${destination.value?.name} · ${readingPaths[path]}路径 · 在这句之前查找补救位置。` })
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="story-workbench" :class="{ 'story-mobile': mobile }" aria-label="追更稿与修订稿对照" @cancel.prevent="back">
    <header class="story-head"><h2>追更稿与修订稿对照</h2><button type="button" :disabled="busy" @click="back">{{ reading ? '返回对照' : '返回写作' }}</button></header>
    <p v-if="error" class="story-error" role="alert">{{ error }}</p>
    <p v-if="busy" role="status">正在读取已发留版…</p>
    <template v-else-if="reading">
      <p class="story-meta">{{ reading.label }}</p>
      <textarea ref="reader" class="release-reader" aria-label="所选版本原文" readonly :value="reading.body" />
    </template>
    <p v-else-if="work && !destinations.length">先在「存稿日历」设置发稿目的地，即可按该处的发稿记录核对。</p>
    <template v-else-if="work">
      <div class="story-fields">
        <label>发稿目的地<select v-model="destinationId"><option v-for="item in destinations" :key="item.id" :value="item.id">{{ item.name }}</option></select></label>
        <label>接读节点<select v-model="cutoffId"><option v-for="item in chapters" :key="item.id" :value="item.id">{{ name(item.id) }}</option></select></label>
        <label v-if="model && model.nodes.length > 1">节点发稿记录<select v-model="nodeId">
          <option value="">本章初发</option><option v-for="mark in model.nodes.slice(1)" :key="mark.id" :value="mark.id">{{ formatter.format(mark.at) }}</option>
        </select></label>
        <label v-if="scoped.length">核对铺垫章<select v-model="focusId"><option v-for="item in scoped" :key="item.id" :value="item.id">{{ name(item.id) }}</option></select></label>
        <label>查找原句中的词<input v-model="term" maxlength="100" placeholder="例如：暗号"></label>
      </div>
      <p v-if="!scoped.length" class="story-meta">此节点早于所选目的地的起发章。</p>
      <p v-else-if="!model || !model.node" class="story-meta">接读时间未知。此目的地暂无该章发稿记录。</p>
      <p v-else class="story-meta">发稿时序截至 {{ formatter.format(model.node.at) }}。追更默认取各章初发，补档默认取当时最近发稿。</p>
      <p v-if="notice" class="story-meta" role="status">{{ notice }}</p>
      <nav v-if="mobile && scoped.length" class="story-actions" aria-label="阅读路径">
        <button v-for="path in paths" :key="path" type="button" :aria-pressed="side === path" @click="side = path">{{ readingPaths[path] }}</button>
      </nav>
      <div v-if="scoped.length" class="story-columns">
        <section v-for="row in readouts" v-show="!mobile || side === row.path" :key="row.path" class="story-pane" :aria-label="readingPaths[row.path]">
          <h3>{{ readingPaths[row.path] }}</h3>
          <article v-for="item in [row.setup, row.payoff === row.setup ? undefined : row.payoff, ...row.other].filter((item) => item !== undefined)" :key="item.chapter.id">
              <h4>{{ item.chapter.id === focus?.id ? '铺垫 · ' : item.chapter.id === cutoff?.id ? '后文 · ' : '' }}{{ name(item.chapter.id) }}</h4>
              <label>采用版本<select :value="choice(row.path, item.chapter.id)" @change="adopt(row.path, item.chapter.id, ($event.target as HTMLSelectElement).value)">
                <option value="">随路径默认</option>
                <option v-for="option in versionOptions(item.chapter.id)" :key="option.mark.id" :value="option.mark.id">{{ origin(option) }}</option>
                <option value="draft">假设发出后 · 本地当前稿</option>
              </select></label>
              <p class="story-meta release-origin">{{ origin(item.adopted) }}</p>
              <p v-if="query && !item.quotes.length">{{ item.adopted?.body === undefined ? '未知' : '该版本未找到包含此词的原句。' }}</p>
              <button v-if="item.adopted?.body !== undefined && !item.quotes.length" type="button" @click="read(item.adopted, item.chapter.id, $event)">回读版本原文</button>
              <div v-for="quote in item.quotes" :key="quote.start" class="release-quote">
                <blockquote>{{ quote.quote }}</blockquote>
                <div class="story-actions">
                  <button type="button" @click="read(item.adopted, item.chapter.id, $event, quote)">回读原句</button>
                  <button v-if="item.chapter.id === cutoffId" type="button" @click="rescue(quote, row.path)">查找补救位置</button>
                </div>
              </div>
          </article>
          <details v-if="scoped.length > 2">
            <summary>节点内各章的采用版本</summary>
            <ul class="release-ledger">
              <li v-for="chapter in scoped" :key="chapter.id">
                <label>{{ name(chapter.id) }}<select :value="choice(row.path, chapter.id)" @change="adopt(row.path, chapter.id, ($event.target as HTMLSelectElement).value)">
                  <option value="">随路径默认</option>
                  <option v-for="option in versionOptions(chapter.id)" :key="option.mark.id" :value="option.mark.id">{{ origin(option) }}</option>
                  <option value="draft">假设发出后 · 本地当前稿</option>
                </select></label>
                <small class="story-meta release-origin">{{ origin(version(chapter, row.path)) }}</small>
                <button v-if="version(chapter, row.path)?.body !== undefined" type="button" @click="read(version(chapter, row.path), chapter.id, $event)">回读版本原文</button>
              </li>
            </ul>
          </details>
        </section>
      </div>
    </template>
  </dialog>
</template>

<style scoped src="./story-workbench.css"></style>
<style scoped>
.story-pane article { display: grid; gap: 8px; padding-block: 12px; border-bottom: 1px solid var(--rule); }
.story-pane :is(h4, p, blockquote) { margin: 0; }
.story-pane details { padding-block-start: 12px; }
.release-origin { overflow-wrap: anywhere; }
.release-quote { display: grid; gap: 8px; border-inline-start: 2px solid var(--rule); padding-inline-start: 12px; }
.release-quote blockquote { font-family: var(--song, inherit); line-height: 1.7; }
.release-reader { width: 100%; min-height: 58dvh; resize: vertical; line-height: 1.8; font: inherit; }
.release-ledger { list-style: none; padding: 0; }
.release-ledger li { display: grid; gap: 4px; justify-items: start; padding: 8px 0; border-bottom: 1px solid var(--rule); }
</style>
