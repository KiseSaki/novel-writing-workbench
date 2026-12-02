<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { CollaborationApi, Manuscript, ManuscriptChapter } from './collaboration'
import type { CharacterProfile, SceneCard } from './library'
import type { ProofVoice } from './proof-voice'
import { useProofPlayback } from './proof-playback'
import {
  locateProofing, orderedNames, proofRecordId, proofTerms, pronunciationWords, readAs, readingParagraphs,
  sameScenePairs, splitSpeech, staleProof,
} from './reading-proof'
import type { NameOccurrence, NamePair, ProofTarget, ReadingParagraph } from './reading-proof'
import { validDeskWord, validPronunciation } from './writing-desk'
import type { DeskApi, DeskRecord, DeskWord } from './writing-desk'
import type { SavedSearchChapter } from './book-search'

const props = defineProps<{
  mobile?: boolean
  api: CollaborationApi
  desk: DeskApi
  voice: ProofVoice
  people: () => Promise<CharacterProfile[]>
  scenes: (chapterId: string) => Promise<SceneCard[]>
  current: (chapterId: string) => Promise<SavedSearchChapter | null>
  navigate: (target: ProofTarget, reselect: boolean, leave: () => void) => Promise<boolean>
}>()
const emit = defineEmits<{ closed: []; saved: [warning?: string] }>()

const pageWidths = { device: '随窗口', slim: '窄版', wide: '宽版', phone: '模拟手机屏宽' } as const
const fontSizes = [16, 18, 22, 26]
const paragraphGaps = [6, 12, 20]
const preferencesKey = 'reading-page-preferences'
const preferences = ref({ width: 'device' as keyof typeof pageWidths, font: 18, gap: 12, focus: false })
try {
  const saved = JSON.parse(localStorage.getItem(preferencesKey) ?? '{}')
  if (saved && Object.hasOwn(pageWidths, saved.width)) preferences.value.width = saved.width
  if (saved && fontSizes.includes(saved.font)) preferences.value.font = saved.font
  if (saved && paragraphGaps.includes(saved.gap)) preferences.value.gap = saved.gap
  if (saved?.focus === true) preferences.value.focus = true
} catch { /* 版式无法读取时用本机默认值。 */ }
watch(preferences, (value) => {
  try { localStorage.setItem(preferencesKey, JSON.stringify(value)) }
  catch { /* 仍可在当前窗口调整版式。 */ }
}, { deep: true })

const dialog = ref<HTMLDialogElement>()
const glossary = ref<HTMLDialogElement>()
const scroll = ref<HTMLElement>()
const sentinel = ref<HTMLElement>()
const manuscript = shallowRef<Manuscript>()
const records = shallowRef<DeskRecord[]>([])
const people = shallowRef<CharacterProfile[]>([])
const scenes = shallowRef(new Map<string, SceneCard[]>())
const loadingScenes = new Set<string>()
const sceneFailures = shallowRef(new Set<string>())
const selection = shallowRef<ProofTarget>()
const playing = shallowRef<ProofTarget>()
const stale = shallowRef<ProofTarget>()
const loading = ref(false)
const working = ref(false)
const notice = ref('')
const dictionaryNotice = ref('')
const dictionaryTerm = ref('')
const dictionaryReadAs = ref('')
const dictionaryChanged = ref(false)
const voiceState = ref<'checking' | 'ready' | 'missing'>('checking')
const audition = ref('')
const firstPage = ref(0)
const pageCount = ref(2)
const revealed = shallowRef(new Set<string>())
const skipped = shallowRef(new Set<string>())
const wordMap = computed(() => pronunciationWords(records.value))
const peopleTerms = computed(() => people.value.flatMap(({ name, aliases }) => [name, ...aliases]))
const visibleWords = computed(() => [...new Set([...wordMap.value.keys(), ...peopleTerms.value])].sort((a, b) => a.localeCompare(b, 'zh')))
const wordMatcher = computed(() => proofTerms(visibleWords.value))
const pages = computed(() => manuscript.value?.chapters.slice(firstPage.value, firstPage.value + pageCount.value).map((chapter) =>
  ({ chapter, paragraphs: readingParagraphs(chapter.body) })) ?? [])
const hasNextPage = computed(() => firstPage.value + pageCount.value < (manuscript.value?.chapters.length ?? 0))
const width = computed(() => ({ device: props.mobile ? '100%' : '728px', slim: props.mobile ? '86%' : '480px', wide: '920px', phone: '390px' }[preferences.value.width]))
const collisionLists = computed(() => new Map(pages.value.flatMap(({ chapter }) => {
  const cards = scenes.value.get(chapter.id)
  return cards ? [[chapter.id, sameScenePairs(chapter, cards, people.value, records.value)
    .filter(({ id }) => !skipped.value.has(chapter.id + id))] as const] : []
})))
const playback = useProofPlayback<ProofTarget | string>(props.voice, (item) => {
  if (typeof item === 'string') { audition.value = item; return }
  if (playing.value?.chapter.id === item.chapter.id && playing.value.start === item.start) return
  playing.value = item
  selection.value = item
  void scrollTo(item)
})
const { state: playState, error: voiceError } = playback
watch(playState, (state) => { if (state === 'idle') audition.value = '' })
let generation = 0
let observer: IntersectionObserver | undefined
let pressTimer: ReturnType<typeof setTimeout> | undefined
let touchStart: { x: number; y: number } | undefined
let returnFocus = true
let suppressClickUntil = 0

function keyFor({ chapter, start }: ProofTarget) { return chapter.id + '-' + start }

async function scrollTo(target: ProofTarget, initial = false) {
  const index = manuscript.value?.chapters.indexOf(target.chapter) ?? -1
  if (index >= firstPage.value + pageCount.value) pageCount.value = index - firstPage.value + 2
  await nextTick()
  const node = scroll.value?.querySelector<HTMLElement>('#proof-' + keyFor(target))
  if (node) node.scrollIntoView({ block: initial ? 'start' : 'nearest' })
}

watch(sentinel, (target) => {
  observer?.disconnect()
  if (!target) return
  observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting && hasNextPage.value) pageCount.value++
  }, { root: scroll.value, rootMargin: '160px' })
  observer.observe(target)
})
watch(pages, (visible) => {
  for (const { chapter } of visible) void loadScenes(chapter.id)
})

async function checkVoice(at = generation) {
  voiceState.value = 'checking'
  const available = await props.voice.available().catch(() => false)
  if (at === generation) voiceState.value = available ? 'ready' : 'missing'
}

async function open(workId: string, chapterId: string, offset: number) {
  if (!dialog.value || dialog.value.open) return
  const at = ++generation
  returnFocus = true
  manuscript.value = undefined
  records.value = people.value = []
  scenes.value = new Map()
  sceneFailures.value = new Set()
  loadingScenes.clear()
  loading.value = true
  working.value = false
  notice.value = ''
  selection.value = playing.value = stale.value = undefined
  revealed.value = skipped.value = new Set()
  dialog.value.showModal()
  void checkVoice(at)
  const supplemental = Promise.allSettled([props.desk.records(), props.people()])
  try {
    const saved = await props.api.manuscript(workId)
    if (at !== generation) return
    const current = saved.chapters.findIndex(({ id }) => id === chapterId)
    if (current < 0) throw new Error('原章已找不到。')
    firstPage.value = current
    pageCount.value = 2
    manuscript.value = saved
    await nextTick()
    if (scroll.value) scroll.value.scrollTop = 0
    const paragraph = pages.value[0]?.paragraphs.find((row) => row.text.trim() && row.end >= offset)
      ?? pages.value[0]?.paragraphs.findLast((row) => row.text.trim())
    if (paragraph) {
      selection.value = targetFor(saved.chapters[current], paragraph)
      if (offset > 0) void scrollTo(selection.value, true)
    }
    const [dictionary, cast] = await supplemental
    if (at !== generation) return
    if (dictionary.status === 'fulfilled') records.value = dictionary.value
    if (cast.status === 'fulfilled') people.value = cast.value
    if (dictionary.status === 'rejected' || cast.status === 'rejected') notice.value = '本书词典或人物资料未能读入，可关闭后重试。'
  } catch {
    if (at === generation) notice.value = '正式稿暂时无法读取，请关闭后重试。'
  } finally {
    if (at === generation) loading.value = false
  }
}

function close(restore = true) {
  generation++
  returnFocus = restore
  playback.stop()
  clearTimeout(pressTimer)
  dialog.value?.close()
}

function cancel(event: Event) {
  event.preventDefault()
  if (!working.value) close()
}

function visibilityChanged() {
  if (!document.hidden || playState.value === 'idle') return
  playback.pause()
}
document.addEventListener('visibilitychange', visibilityChanged)
onBeforeUnmount(() => {
  generation++
  observer?.disconnect()
  clearTimeout(pressTimer)
  document.removeEventListener('visibilitychange', visibilityChanged)
})

function targetFor(chapter: ManuscriptChapter, { start, end }: { start: number; end: number }): ProofTarget {
  return { chapter, start, end }
}

function selectParagraph(chapter: ManuscriptChapter, paragraph: ReadingParagraph) {
  if (Date.now() < suppressClickUntil || document.getSelection()?.toString()) return
  const target = targetFor(chapter, paragraph)
  if (playing.value && keyFor(playing.value) !== keyFor(target)) {
    playback.stop()
    playing.value = undefined
  }
  selection.value = target
  stale.value = undefined
}

function * speechFrom(target: ProofTarget) {
  const chapters = manuscript.value?.chapters ?? []
  const at = chapters.indexOf(target.chapter)
  if (at < 0) return
  for (let index = at; index < chapters.length; index++) {
    const chapter = chapters[index]
    for (const paragraph of readingParagraphs(chapter.body)) {
      if (index === at && paragraph.end <= target.start) continue
      const spoken = readAs(paragraph.text, wordMap.value, wordMatcher.value)
      for (const text of splitSpeech(spoken)) yield { target: targetFor(chapter, paragraph), text }
    }
  }
}

function play() {
  if (playState.value === 'paused') { playback.resume(); return }
  if (playState.value !== 'idle') { playback.pause(); return }
  if (selection.value) void playback.start(speechFrom(selection.value))
}

function listenTo(entry: NameOccurrence, id: string) {
  const text = readAs(entry.sentence, wordMap.value, wordMatcher.value)
  audition.value = id
  void playback.start(splitSpeech(text).map((chunk) => ({ target: id, text: chunk })))
}

async function jump(target: ProofTarget, reselect = false) {
  if (working.value) return
  playback.pause()
  working.value = true
  notice.value = ''
  try {
    if (!await props.navigate(target, reselect, () => close(false))) stale.value = target
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '原章暂时无法打开，请重试。'
  } finally { working.value = false }
}

async function loadScenes(chapterId: string) {
  if (scenes.value.has(chapterId) || loadingScenes.has(chapterId)) return
  const at = generation
  loadingScenes.add(chapterId)
  try {
    const cards = await props.scenes(chapterId)
    if (generation === at) scenes.value = new Map([...scenes.value, [chapterId, cards]])
  } catch {
    if (generation === at) sceneFailures.value = new Set([...sceneFailures.value, chapterId])
  } finally { if (generation === at) loadingScenes.delete(chapterId) }
}

function openPairs(chapterId: string, event: Event) {
  if (!(event.target as HTMLDetailsElement).open || !sceneFailures.value.has(chapterId)) return
  const next = new Set(sceneFailures.value)
  next.delete(chapterId)
  sceneFailures.value = next
  void loadScenes(chapterId)
}

function withTerm(text: string) {
  const chunks: { text: string; term: boolean }[] = []
  let from = 0
  for (const match of props.mobile && wordMatcher.value ? text.matchAll(wordMatcher.value) : []) {
    if (match.index > from) chunks.push({ text: text.slice(from, match.index), term: false })
    chunks.push({ text: match[0], term: true })
    from = match.index + match[0].length
  }
  if (from < text.length) chunks.push({ text: text.slice(from), term: false })
  return chunks
}

function openGlossary(term = '') {
  if (glossary.value?.open) return
  playback.pause()
  dictionaryTerm.value = term
  dictionaryReadAs.value = wordMap.value.get(term)?.pronunciation ?? ''
  dictionaryNotice.value = ''
  dictionaryChanged.value = false
  glossary.value?.showModal()
}

function termChanged() {
  dictionaryReadAs.value = wordMap.value.get(dictionaryTerm.value.trim())?.pronunciation ?? ''
  dictionaryChanged.value = false
}

function finishPress() {
  clearTimeout(pressTimer)
  touchStart = undefined
}

function holdTerm(event: PointerEvent, term: string) {
  if (event.pointerType !== 'touch') return
  finishPress()
  touchStart = { x: event.clientX, y: event.clientY }
  pressTimer = setTimeout(() => {
    suppressClickUntil = Date.now() + 650
    openGlossary(term)
  }, 500)
}

function movePress(event: PointerEvent) {
  if (touchStart && Math.hypot(touchStart.x - event.clientX, touchStart.y - event.clientY) > 9) finishPress()
}

function termMenu(term: string) {
  finishPress()
  suppressClickUntil = Date.now() + 650
  if (!glossary.value?.open) openGlossary(term)
}

async function savePronunciation() {
  if (working.value) return
  const term = dictionaryTerm.value.trim()
  const pronunciation = dictionaryReadAs.value.trim()
  if (!validDeskWord(term) || pronunciation && !validPronunciation(pronunciation)) {
    dictionaryNotice.value = '请填写原词，读音请用汉字写出。'
    return
  }
  working.value = true
  dictionaryNotice.value = ''
  try {
    const current = wordMap.value.get(term)
    if (!current && !pronunciation) { dictionaryNotice.value = '请填写要保存的读音。'; return }
    const record: DeskWord = current ? { ...current } : {
      id: await proofRecordId('word', [term]), kind: 'word',
      group: peopleTerms.value.includes(term) ? 'person' : 'term', text: term, approved: false,
    }
    if (pronunciation) record.pronunciation = pronunciation
    else delete record.pronunciation
    const result = await props.desk.write(record, current ?? null)
    playback.stop()
    records.value = [...records.value.filter(({ id }) => id !== record.id), record]
    dictionaryChanged.value = true
    dictionaryNotice.value = '读音已保存到本书词典。'
    emit('saved', result.dailyBackupWarning)
  } catch {
    dictionaryNotice.value = '读音未能保存。请保留输入，关闭阅读后重开词典再试。'
  } finally { working.value = false }
}

async function confirmPair(pair: NamePair) {
  if (working.value) return
  working.value = true
  notice.value = ''
  try {
    const [text, other] = orderedNames(pair.entries[0].name.term, pair.entries[1].name.term)
    const record: DeskRecord = { id: await proofRecordId('pair', [text, other]), kind: 'homophones', text, other }
    const result = await props.desk.write(record, null)
    records.value = [...records.value, record]
    notice.value = '已记为有意同音。'
    emit('saved', result.dailyBackupWarning)
  } catch { notice.value = '未能保存同音确认。请关闭阅读后重试。' }
  finally { working.value = false }
}

async function useAlias(chapter: ManuscriptChapter, entry: NameOccurrence, event: Event) {
  const alias = String(new FormData(event.currentTarget as HTMLFormElement).get('alias') ?? '')
  if (working.value || !entry.name.aliases.includes(alias)) return
  playback.pause()
  working.value = true
  notice.value = ''
  const source = targetFor(chapter, entry)
  let committed = false
  try {
    const current = await props.current(chapter.id)
    const range = current && await locateProofing(current.body, source)
    if (!current || !range) { stale.value = source; return }
    const body = current.body.slice(0, range.start) + alias + current.body.slice(range.end)
    const result = await props.desk.batch([{ chapterId: chapter.id, revision: current.revision, before: current.body, after: body }], false)
    committed = true
    emit('saved', result.dailyBackupWarning)
    const target = { chapter: { ...chapter, body, revision: result.value[0].revision }, start: range.start, end: range.start + alias.length }
    if (!await props.navigate(target, false, () => close(false))) stale.value = target
  } catch {
    notice.value = committed ? '称谓已写入，暂时无法返回原章。请从目录重新打开。' : '原句暂未更新。请检查原章正文和待处理草稿后重试。'
  } finally { working.value = false }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="proof-reader" :class="{ 'proof-mobile': mobile }" aria-label="阅读与听校"
    @cancel="cancel" @close="returnFocus && emit('closed')">
    <header class="proof-head">
      <div><h2>阅读与听校</h2><p v-if="manuscript">{{ manuscript.title }} · 净稿</p></div>
      <button type="button" :disabled="working" @click="close()">返回写作</button>
    </header>
    <div class="proof-settings" aria-label="阅读版式">
      <label>页宽<select v-model="preferences.width">
        <template v-for="(name, value) in pageWidths" :key="value">
          <option v-if="!mobile || value !== 'phone'" :value="value">{{ name }}</option>
        </template>
      </select></label>
      <label>字号<select v-model="preferences.font"><option v-for="size in fontSizes" :key="size" :value="size">{{ size }}</option></select></label>
      <label>段距<select v-model="preferences.gap"><option v-for="(gap, i) in paragraphGaps" :key="gap" :value="gap">{{ ['紧凑', '适中', '宽松'][i] }}</option></select></label>
      <button type="button" :aria-pressed="preferences.focus" @click="preferences.focus = !preferences.focus">对白聚焦</button>
      <button type="button" :disabled="loading || !manuscript" @click="openGlossary()">本书读音</button>
    </div>
    <div v-if="stale" class="proof-feedback" role="alert">{{ staleProof }}
      <button type="button" :disabled="working" @click="jump(stale, true)">回原章重选</button>
    </div>
    <p v-else-if="notice" class="proof-feedback" role="status">{{ notice }}</p>
    <div ref="scroll" class="proof-scroll" @pointermove="movePress" @pointerup="finishPress" @pointercancel="finishPress">
      <p v-if="!manuscript && loading" class="proof-feedback" role="status">正在读取正式稿…</p>
      <div class="proof-pages" :class="{ 'proof-dialogue': preferences.focus }"
        :style="{ '--proof-width': width, '--proof-size': preferences.font + 'px', '--proof-gap': preferences.gap + 'px' }">
        <article v-for="{ chapter, paragraphs } in pages" :key="chapter.id" class="proof-page">
          <header><p v-if="chapter.volume">{{ chapter.volume }}</p><h3>{{ chapter.title }}</h3></header>
          <details class="proof-collisions" @toggle="openPairs(chapter.id, $event)">
            <summary>同场撞名 <span v-if="collisionLists.get(chapter.id)?.length">{{ collisionLists.get(chapter.id)?.length }} 组</span></summary>
            <p v-if="sceneFailures.has(chapter.id)" role="status">无法读取场景。请合上提示后重试。</p>
            <p v-else-if="!collisionLists.has(chapter.id) || loading">正在核对场景和人物…</p>
            <p v-else-if="!collisionLists.get(chapter.id)?.length">本章已核对的场景没有易听混的人名。</p>
            <section v-for="pair in collisionLists.get(chapter.id)" :key="pair.id" class="proof-pair">
              <h4>{{ pair.entries[0].name.term }} / {{ pair.entries[1].name.term }} <small>{{ pair.scene }}</small></h4>
              <div v-for="entry in pair.entries" :key="entry.start" class="proof-pair-line">
                <p>{{ entry.sentence }}</p>
                <div class="proof-actions">
                  <button type="button" :disabled="voiceState !== 'ready'" :aria-pressed="audition === chapter.id + entry.start"
                    @click="listenTo(entry, chapter.id + entry.start)">试听 {{ entry.name.term }}</button>
                  <button type="button" :disabled="working" @click="jump(targetFor(chapter, entry))">回到原句</button>
                  <button type="button" @click="openGlossary(entry.name.term)">改读音</button>
                </div>
                <form v-if="entry.name.aliases.length" class="proof-actions"
                  @submit.prevent="useAlias(chapter, entry, $event)">
                  <label>已有称谓<select name="alias" required><option value="">请选择</option>
                    <option v-for="alias in entry.name.aliases" :key="alias">{{ alias }}</option></select></label>
                  <button type="submit" :disabled="working">在此句使用</button>
                </form>
              </div>
              <div class="proof-actions">
                <button type="button" :disabled="working" @click="confirmPair(pair)">记为有意同音</button>
                <button type="button" @click="skipped = new Set([...skipped, chapter.id + pair.id])">略过</button>
              </div>
            </section>
          </details>
          <div v-for="paragraph in paragraphs" :id="'proof-' + chapter.id + '-' + paragraph.start" :key="paragraph.start"
            class="proof-paragraph" :class="{
              'proof-blank': !paragraph.text.trim(), 'proof-selected': selection?.chapter.id === chapter.id && selection.start === paragraph.start,
              'proof-speaking': playing?.chapter.id === chapter.id && playing.start === paragraph.start && playState !== 'idle' && !audition,
              'proof-context': revealed.has(chapter.id + '-' + paragraph.start),
            }">
            <div v-if="paragraph.text.trim()" class="proof-line" tabindex="0" @click="selectParagraph(chapter, paragraph)"
              @keydown.enter.self="selectParagraph(chapter, paragraph)" @keydown.space.self.prevent="selectParagraph(chapter, paragraph)">
              <p class="proof-original"><span v-for="(part, i) in paragraph.parts" :key="i" :class="{ 'proof-narration': !part.dialogue }"><template
                v-for="(chunk, j) in withTerm(part.text)" :key="j"><span v-if="chunk.term" class="proof-term"
                  @pointerdown="holdTerm($event, chunk.text)" @contextmenu.prevent.stop="termMenu(chunk.text)">{{ chunk.text }}</span><template
                  v-else>{{ chunk.text }}</template></template></span></p>
              <div class="proof-paragraph-tools">
                <button type="button" :disabled="working" @click.stop="jump(targetFor(chapter, paragraph))">回原段</button>
                <button v-if="preferences.focus && paragraph.parts.some(({ dialogue }) => !dialogue)" type="button"
                  :aria-expanded="revealed.has(chapter.id + '-' + paragraph.start)" @click.stop="() => {
                    const id = chapter.id + '-' + paragraph.start
                    const next = new Set(revealed)
                    if (next.has(id)) next.delete(id); else next.add(id)
                    revealed = next
                  }">{{ revealed.has(chapter.id + '-' + paragraph.start) ? '收起上下文' : '展开上下文' }}</button>
              </div>
            </div>
            <p v-else class="proof-original" aria-hidden="true">{{ paragraph.text }}</p>
          </div>
        </article>
        <div v-if="hasNextPage" ref="sentinel" class="proof-next">
          <button type="button" @click="pageCount++">继续阅读下一章</button>
        </div>
      </div>
    </div>
    <footer class="proof-listen">
      <p v-if="voiceError" role="alert">{{ voiceError }}</p>
      <p v-else-if="voiceState === 'missing'" role="status">未找到已安装的离线中文语音。可继续阅读和回写。</p>
      <p v-else-if="voiceState === 'checking'" role="status">正在检查本机中文语音…</p>
      <p v-else-if="audition" role="status">试听原句</p>
      <p v-else-if="playing && playState !== 'idle'" role="status">{{ playState === 'paused' ? '已暂停' : '正在听' }} · {{ playing.chapter.title }}</p>
      <p v-else-if="selection">{{ selection.chapter.title }}</p>
      <div class="proof-actions">
        <button v-if="voiceState === 'missing'" type="button" @click="checkVoice()">重查语音</button>
        <button v-else type="button" class="proof-primary" :disabled="voiceState !== 'ready' || !selection || working" @click="play">
          {{ playState === 'paused' ? '继续朗读' : playState === 'idle' ? '从此段朗读' : '暂停朗读' }}
        </button>
        <button type="button" :disabled="!selection || working" @click="selection && jump(selection)">回到原段</button>
      </div>
    </footer>
  </dialog>
  <dialog ref="glossary" class="proof-glossary" aria-label="本书读音" @cancel="working && $event.preventDefault()">
    <header class="proof-head"><div><h2>本书读音</h2><p>用汉字写出读音，原文保留原词。</p>
      <p v-if="mobile">可从阅读页长按已收录的词条。</p></div>
      <button type="button" :disabled="working" @click="glossary?.close()">关闭</button></header>
    <form class="proof-dictionary" @submit.prevent="savePronunciation">
      <label>原词<input v-model="dictionaryTerm" list="proof-book-words" maxlength="160" autocomplete="off" @input="termChanged"></label>
      <datalist id="proof-book-words"><option v-for="term in visibleWords" :key="term" :value="term" /></datalist>
      <label>读作<input v-model="dictionaryReadAs" maxlength="80" autocomplete="off" @input="dictionaryChanged = false"></label>
      <p v-if="dictionaryNotice" role="status">{{ dictionaryNotice }}</p>
      <button type="submit" class="proof-primary" :disabled="working || dictionaryChanged">保存读音</button>
    </form>
  </dialog>
</template>

<style src="./reading-proof.css"></style>
