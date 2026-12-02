<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import BookQaPane from './BookQaPane.vue'
import BlindReadingPane from './BlindReadingPane.vue'
import type { BlindReadingApi, BlindSource } from './blind-reading'
import type { BookQaApi, QaSource } from './book-qa'
import { bookSearchQuery, findBookHits, isCurrentBookHit } from './book-search'
import type { BookSearchHit, SavedSearchChapter } from './book-search'
import { writingFragment } from './writing-tools'
import type { WritingExcerpt } from './writing-tools'

const props = defineProps<{
  workId: string; workTitle: string; mobile?: boolean; selectSource?: boolean
  chapters: (query: string) => Promise<SavedSearchChapter[]>
  chapter: (chapterId: string) => Promise<SavedSearchChapter | null>
  qa?: BookQaApi
  blind?: BlindReadingApi
}>()
const emit = defineEmits<{ close: []; settings: []; select: [source: WritingExcerpt, title: string] }>()
const dialog = ref<HTMLDialogElement>()
const qaPane = ref<InstanceType<typeof BookQaPane>>()
const blindPane = ref<InstanceType<typeof BlindReadingPane>>()
const mode = ref<'search' | 'qa' | 'blind'>('search')
const historical = ref(false)
const field = ref<HTMLInputElement>()
const reader = ref<HTMLTextAreaElement>()
const list = ref<HTMLElement>()
const phrase = ref('')
const submitted = ref('')
const hits = shallowRef<BookSearchHit[]>([])
const opened = shallowRef<SavedSearchChapter>()
const busy = ref(false)
const warning = ref('')
const stale = ref(false)
const pageSize = 80
const shown = ref(pageSize)
const visibleHits = computed(() => hits.value.slice(0, shown.value))
const readerClass = computed(() => props.mobile ? 'manuscript-text' : 'chapter-text')
let request = 0
let resultButton: HTMLButtonElement | undefined
let settingsAfterClose = false

watch(() => props.workId, () => {
  mode.value = 'search'
  dialog.value?.close()
})

function show() {
  if (!dialog.value || dialog.value.open) return false
  phrase.value = submitted.value = warning.value = ''
  stale.value = busy.value = false
  hits.value = []
  opened.value = undefined
  historical.value = false
  resultButton = undefined
  dialog.value.showModal()
  if (mode.value === 'search') field.value?.focus({ preventScroll: true })
  if (mode.value === 'blind') void blindPane.value?.refresh()
  return true
}

async function changeMode(next: typeof mode.value) {
  if (mode.value === next) return
  qaPane.value?.dismiss()
  blindPane.value?.discard()
  mode.value = next
  await nextTick()
  if (next === 'search') field.value?.focus({ preventScroll: true })
  else if (next === 'qa') qaPane.value?.focus()
  else await blindPane.value?.refresh()
}

async function search(query: string) {
  if (busy.value) return
  const id = ++request
  submitted.value = bookSearchQuery(query)
  warning.value = ''
  stale.value = false
  hits.value = []
  shown.value = pageSize
  list.value?.scrollTo(0, 0)
  if (!submitted.value) return
  const keywords = submitted.value
  const work = props.workId
  busy.value = true
  if (props.mobile) field.value?.blur()
  try {
    const chapters = await props.chapters(keywords)
    if (request === id) hits.value = findBookHits(work, keywords, chapters)
  } catch {
    if (request === id) warning.value = '暂时无法读取已保存的正文，请重试。'
  } finally {
    if (request === id) busy.value = false
  }
}

function reveal(text: HTMLTextAreaElement, offset: number) {
  // 沿用正文的字体、换行和内边距，测量原生选区在整章中的位置。
  const mirror = document.createElement('div')
  mirror.className = readerClass.value
  Object.assign(mirror.style, { position: 'fixed', visibility: 'hidden', left: '0', top: '0', width: `${text.clientWidth}px` })
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  mirror.append(text.value.slice(0, offset), marker, text.value.slice(offset))
  dialog.value?.append(mirror)
  text.scrollTop = marker.getBoundingClientRect().top - mirror.getBoundingClientRect().top - text.clientHeight / 3
  mirror.remove()
}

async function read(hit: BookSearchHit, event: MouseEvent) {
  if (busy.value) return
  const id = ++request
  resultButton = event.currentTarget as HTMLButtonElement
  busy.value = true
  warning.value = ''
  stale.value = false
  try {
    const current = await props.chapter(hit.chapter.chapterId)
    if (request !== id) return
    if (!isCurrentBookHit(hit, current)) {
      stale.value = true
      warning.value = '正文已变化，这条结果已失效。请刷新检索。'
      return
    }
    await openReader(current, hit.start, hit.end, id)
  } catch {
    if (request === id) warning.value = '暂时无法核对这条出处，请重试。'
  } finally {
    if (request === id) busy.value = false
  }
}

async function openReader(chapter: SavedSearchChapter, start: number, end: number, id: number) {
  opened.value = chapter
  await nextTick()
  const text = reader.value
  if (request !== id || !text) return
  text.focus({ preventScroll: true })
  text.setSelectionRange(start, end)
  reveal(text, start)
}

function readQa(source: Extract<QaSource, { status: 'ready' }>, button: HTMLButtonElement) {
  if (!dialog.value?.open || mode.value !== 'qa' || source.chapter.workId !== props.workId) return
  resultButton = button
  void openReader(source.chapter, source.start, source.end, ++request)
}

function readBlind(source: Exclude<BlindSource, { status: 'missing' }>, button: HTMLButtonElement) {
  if (!dialog.value?.open || mode.value !== 'blind' || source.chapter.workId !== props.workId) return
  resultButton = button
  historical.value = source.status === 'historical'
  void openReader(source.chapter, source.start, source.end, ++request)
}

async function backToResults() {
  opened.value = undefined
  historical.value = false
  await nextTick()
  resultButton?.focus({ preventScroll: true })
}

async function addSource() {
  const previous = opened.value
  const field = reader.value
  if (!previous || !field || busy.value) return
  const start = field.selectionStart, end = field.selectionEnd
  const quote = writingFragment(previous.body, start, end)
  if (!quote?.trim()) {
    warning.value = '请在这章原文中选中要使用的片段。'
    return
  }
  const id = ++request
  busy.value = true
  warning.value = ''
  try {
    const current = await props.chapter(previous.chapterId)
    if (id !== request) return
    if (!current || current.workId !== props.workId || current.revision !== previous.revision || current.body !== previous.body) {
      warning.value = '章节正文已变化，请返回检索结果重新定位。'
      return
    }
    emit('select', { chapterId: previous.chapterId, revision: previous.revision, start, end, quote }, current.chapterTitle)
    dialog.value?.close()
  } catch {
    if (id === request) warning.value = '暂时无法核对这段原文，请重试。'
  } finally {
    if (id === request) busy.value = false
  }
}

function cancel(event: Event) {
  if (opened.value) {
    event.preventDefault()
    void backToResults()
  } else if (mode.value === 'qa' && qaPane.value?.clearPreview()) event.preventDefault()
  else if (mode.value === 'blind' && blindPane.value?.clearPreview()) event.preventDefault()
}

function showSettings() {
  settingsAfterClose = true
  dialog.value?.close()
}

function closed() {
  request++
  qaPane.value?.dismiss()
  blindPane.value?.discard()
  hits.value = []
  opened.value = undefined
  busy.value = false
  resultButton = undefined
  emit('close')
  if (settingsAfterClose) {
    settingsAfterClose = false
    emit('settings')
  }
}

defineExpose({ show, close: () => dialog.value?.close() })
</script>

<template>
  <dialog ref="dialog" class="book-search" :class="{ 'book-search-mobile': mobile, 'book-search-reading': opened, 'book-search-blind': mode === 'blind' }"
    :aria-labelledby="opened ? 'book-search-chapter' : 'book-search-title'" @cancel="cancel" @close="closed">
    <section v-show="!opened" class="search-page">
      <header class="search-heading">
        <div>
          <h2 id="book-search-title">{{ mode === 'qa' ? '本书问答' : mode === 'blind' ? '截止章盲读' : '全书查出处' }}</h2>
          <p class="search-meta">《{{ workTitle }}》<template v-if="mode === 'search'"> · 已保存正文</template></p>
        </div>
        <button class="search-link" type="button" @click="dialog?.close()">{{ selectSource ? '返回 AI 创作' : '回到写作' }}</button>
      </header>
      <div v-if="qa" class="search-modes" role="group" aria-label="全书查询方式">
        <button type="button" :aria-pressed="mode === 'search'" @click="changeMode('search')">搜索原文</button>
        <button type="button" :aria-pressed="mode === 'qa'" @click="changeMode('qa')">本书问答</button>
        <button v-if="blind" type="button" :aria-pressed="mode === 'blind'" @click="changeMode('blind')">截止章盲读</button>
      </div>
      <BookQaPane v-if="qa" v-show="mode === 'qa'" ref="qaPane" :api="qa" :work-id="workId" @read="readQa" @settings="showSettings" />
      <BlindReadingPane v-if="blind" v-show="mode === 'blind'" ref="blindPane" :api="blind" :work-id="workId"
        :chapter="chapter" :mobile="mobile" @read="readBlind" @settings="showSettings" />
      <div v-show="mode === 'search'" class="search-offline">
      <form class="search-form" role="search" @submit.prevent="search(phrase)">
        <input ref="field" v-model="phrase" type="search" aria-label="搜索本书正文" placeholder="输入原文字词"
          enterkeyhint="search" autocomplete="off" spellcheck="false" />
        <button type="submit" :disabled="busy">搜索</button>
      </form>
      <div v-if="warning" class="search-warning" role="alert">
        <p>{{ warning }}</p>
        <button v-if="stale" class="search-link" type="button" :disabled="busy" @click="phrase = submitted; search(submitted)">刷新检索</button>
      </div>
      <div ref="list" class="search-results">
        <p v-if="!warning" class="search-meta" role="status">{{ busy && !hits.length ? '正在查找…' : !submitted ? '输入要查找的字词。' :
          hits.length ? `找到 ${hits.length} 处` : '已保存的正文中没有匹配。' }}</p>
        <ol v-if="hits.length" class="search-hits">
          <li v-for="hit in visibleHits" :key="`${hit.chapter.chapterId}:${hit.start}`">
            <button class="search-hit" type="button" :aria-disabled="busy || undefined" @click="read(hit, $event)">
              <span class="hit-location">
                <span class="hit-chapter">{{ hit.chapter.volumeTitle }} ／ <strong>{{ hit.chapter.chapterTitle }}</strong></span>
                <span class="search-meta">第 {{ hit.line }} 行 · {{ hit.column }} 列</span>
              </span>
              <span class="hit-context"><span v-if="hit.cutBefore" aria-hidden="true">…</span>{{ hit.before }}<mark>{{ hit.match }}</mark>{{ hit.after }}<span v-if="hit.cutAfter" aria-hidden="true">…</span></span>
            </button>
          </li>
        </ol>
        <button v-if="shown < hits.length" type="button" @click="shown += pageSize">显示更多</button>
      </div>
      </div>
    </section>
    <section v-if="opened" class="search-reader">
      <header class="reader-actions">
        <button class="search-link" type="button" @click="backToResults">{{ mode === 'blind' ? '‹ 返回盲读' : mode === 'qa' ? '‹ 返回回答' : '‹ 返回结果' }}</button>
        <button v-if="selectSource" class="search-link" type="button" :disabled="busy" @pointerdown.prevent @click="addSource">加入所选原文</button>
        <button v-else class="search-link" type="button" @click="dialog?.close()">回到写作</button>
      </header>
      <div class="reader-page">
        <p class="search-meta">《{{ workTitle }}》 ／ {{ opened.volumeTitle }}</p>
        <h2 id="book-search-chapter">{{ opened.chapterTitle }}</h2>
        <p v-if="mode === 'blind'" class="search-meta">{{ historical ? '保存判断时的历史原文' : '当前已保存正文' }}</p>
        <p v-if="warning" class="search-warning" role="alert">{{ warning }}</p>
        <textarea ref="reader" :class="readerClass" :value="opened.body" readonly aria-label="出处章节正文"
          lang="zh-CN" spellcheck="false"></textarea>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
.book-search.book-search-blind:not(.book-search-mobile) { width: min(100%, 800px); }
.book-search {
  width: min(100%, 460px);
  height: 100dvh;
  max-width: 100%;
  max-height: 100dvh;
  inset: 0 0 0 auto;
  margin: 0;
  padding: 0;
  border: 0;
  border-inline-start: 1px solid var(--rule);
  border-radius: 0;
  background: var(--paper);
  color: var(--ink);
}
.book-search::backdrop { background: var(--dialog-shade, rgba(39, 44, 42, .2)); }
.book-search-reading { width: min(100% - 32px, 820px); height: min(88dvh, 860px); inset: 0; margin: auto; border: 1px solid var(--rule); border-radius: 8px; }
.book-search-mobile { width: 100%; height: var(--android-vh, 100dvh); max-height: var(--android-vh, 100dvh); inset: 0 0 auto; margin: 0; border: 0; border-radius: 0; }
.search-page, .search-reader { display: flex; flex-direction: column; height: 100%; }
.search-offline { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.search-heading, .reader-actions { display: flex; justify-content: space-between; align-items: start; gap: 8px; }
.search-heading { padding: 20px 16px 8px; }
.search-heading h2, .reader-page h2 { margin: 0; font: 700 24px/1.35 var(--song); overflow-wrap: anywhere; }
.search-heading p, .reader-page p { margin: 4px 0 0; }
.search-link { flex: none; background: transparent; border-color: transparent; color: var(--annotation); }
.search-modes { display: flex; gap: 8px; padding: 0 16px 8px; }
.search-modes button { color: var(--pencil); border-color: transparent; }
.search-modes button[aria-pressed="true"] { color: var(--annotation); background: var(--soft-annotation); border-color: var(--rule); }
.search-form { display: flex; gap: 8px; padding: 0 16px 12px; border-bottom: 1px solid var(--rule); }
.search-form input { flex: 1; min-width: 0; min-height: 44px; padding: 0 12px; border: 1px solid var(--rule); border-radius: 4px; background: var(--field); color: var(--ink); font: inherit; }
.search-form button { border: 1px solid var(--annotation); background: var(--annotation); color: var(--paper); }
.search-form button:hover:not(:disabled) { background: var(--ink); color: var(--paper); }
.search-results { min-height: 0; flex: 1; padding: 0 16px 16px; overflow: auto; overscroll-behavior: contain; }
.search-meta { color: var(--pencil); font-size: 13px; overflow-wrap: anywhere; }
.search-results > .search-meta { margin: 12px 0 8px; }
.search-warning { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; padding: 0 16px; color: var(--failed); font-size: 14px; }
.search-hits { margin: 0; padding: 0; list-style: none; }
.search-hits li { border-block-start: 1px solid var(--rule); }
.search-hit { display: block; width: 100%; padding: 12px 8px; border: 0; border-radius: 0; text-align: start; }
.search-hit:focus-visible { outline-offset: -2px; }
.hit-location { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.hit-chapter { color: var(--annotation); font-size: 13px; overflow-wrap: anywhere; }
.hit-context { display: block; margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); font: 16px/1.65 var(--song); }
.hit-context mark { background: var(--soft-annotation); color: var(--annotation); font-weight: 700; }
.reader-actions { padding: 4px 16px; border-bottom: 1px solid var(--rule); }
.reader-page { display: flex; flex-direction: column; flex: 1; min-height: 0; width: min(100%, 680px); margin-inline: auto; padding: 8px var(--gutter) 12px; }
.reader-page h2 { margin: 4px 0 8px; max-height: 20%; overflow: auto; }
.reader-page textarea { min-height: 0; }
</style>
