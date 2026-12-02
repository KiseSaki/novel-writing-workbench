<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import RecordImportInput from './RecordImportInput.vue'
import { activeChapters } from './chapter-flow'
import { publicationDifferences } from './publication'
import { canonicalText, currentFeedbackChapter, feedbackCandidates, feedbackKey, feedbackKinds, feedbackVersion, mergeEvidence, possibleFeedbackDuplicate, readFeedback, readFeedbackList } from './reader-feedback'
import type { FeedbackApi, FeedbackCandidate, FeedbackFields, FeedbackLink, ReaderFeedback, SourceEvidence } from './reader-feedback'
import { feedbackOwnership, importedFeedback } from './record-import'
import type { FeedbackOwnership, ImportPicker, ImportText } from './record-import'

const props = defineProps<{ api: FeedbackApi; workId: string; shared?: File[]; picker?: ImportPicker }>()
const emit = defineEmits<{ saved: [warning?: string] }>()
type State = Awaited<ReturnType<FeedbackApi['state']>>
type Draft = { id: string; fields: FeedbackFields; evidence: SourceEvidence; selected: boolean; chapterId: string; choice: string; ownership?: FeedbackOwnership; previous?: ReaderFeedback }
const state = ref<State>()
const drafts = ref<Draft[]>()
const sourceInput = ref<InstanceType<typeof RecordImportInput>>()
const pictures = ref<string[]>([])
const previewTitle = ref<HTMLElement>()
const selected = ref<ReaderFeedback>()
const versionTitle = ref<HTMLElement>()
const originals = computed(() => state.value?.feedback ?? [])
const byKey = computed(() => new Map(originals.value.map((record) => [feedbackKey(record), record])))
const chapters = computed(() => state.value ? activeChapters(state.value) : [])
const view = ref<'all' | 'pending'>('all')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const pendingCount = computed(() => originals.value.filter((row) => row.kind !== 'book' && !row.link).length)
const displayed = computed(() => [...originals.value].sort((a, b) => b.updatedAt - a.updatedAt)
  .filter((item) => view.value === 'all' || item.kind !== 'book' && !item.link))
const version = computed(() => state.value && selected.value?.link ? feedbackVersion(state.value, selected.value.link) : undefined)
const current = computed(() => state.value && selected.value?.link ? currentFeedbackChapter(state.value, selected.value.link) : undefined)
const differences = computed(() => version.value && current.value ? publicationDifferences(version.value.body, current.value.body)
  .filter(({ kind }) => kind !== 'same') : [])
const excerpt = (candidate: FeedbackCandidate) => {
  const { start, end } = candidate.link
  return { left: candidate.body.slice(Math.max(0, start - 54), start), middle: candidate.body.slice(start, end),
    right: candidate.body.slice(end, end + 74), cut: start > 54, more: candidate.body.length > end + 74 }
}
const date = (at: number) => new Date(at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const candidateName = (candidate: FeedbackCandidate) =>
  candidate.destination + ' · ' + candidate.heading + ' · 留版 ' + date(candidate.copiedAt) + ' · 第 ' + (candidate.link.start + 1) + ' 字'
const choiceKey = (link: FeedbackLink) => link.markId + '/' + link.start

const options = computed(() => (drafts.value ?? []).map((draft) => {
  const blocked = !!draft.ownership && draft.ownership.kind !== 'current'
  const existing = blocked ? undefined : (draft.previous ?? byKey.value.get(feedbackKey({ ...draft.fields, id: draft.id })))
  const matches = state.value && !blocked ? feedbackCandidates(state.value, draft.fields, draft.chapterId || undefined) : []
  const possible = blocked ? [] : [...originals.value, ...(drafts.value ?? [])
    .filter((item) => item.id !== draft.id && (!item.ownership || item.ownership.kind === 'current'))
    .map((item) => ({ id: item.id, ...item.fields }))]
    .filter((item) => item.id !== existing?.id && possibleFeedbackDuplicate(draft.fields, item))
  const autoSelect = matches.length === 1 && canonicalText(matches[0].destination) === canonicalText(draft.fields.platform)
  const link = !draft.previous && existing?.link ? existing.link :
    draft.choice === 'later' ? null : (draft.choice ? matches.find((candidate) => choiceKey(candidate.link) === draft.choice)?.link :
      autoSelect ? matches[0].link : null)
  return { draft, blocked, existing, matches, possible, autoSelect, link: link ?? null,
    needsChoice: !existing?.link && matches.length > 0 && !autoSelect && !draft.choice,
    sample: matches.find((candidate) => link && choiceKey(candidate.link) === choiceKey(link)) }
}))

async function refresh() {
  busy.value = true
  error.value = ''
  try { state.value = await props.api.state(props.workId) }
  catch (failure) { error.value = failure instanceof Error ? failure.message : '读者反馈未能打开。' }
  finally { busy.value = false }
}

function openPreview(items: Draft[]) {
  drafts.value = items
  selected.value = undefined
  error.value = notice.value = ''
  void nextTick(() => previewTitle.value?.focus())
}

function preview(sources: ImportText[], platform: string) {
  try {
    const rows = importedFeedback(sources, platform)
    if (!rows.length) throw new Error('未拆出可预览的评论。')
    openPreview(rows.map(({ fields, evidence, owner }) => {
      const ownership = feedbackOwnership(owner, props.workId, state.value?.works ?? [])
      return { id: crypto.randomUUID(), fields, evidence, ownership, selected: !ownership || ownership.kind === 'current', chapterId: '', choice: '' }
    }))
  } catch (failure) { error.value = failure instanceof Error ? failure.message : '未能生成导入预览。' }
}

function manual(platform: string) {
  openPreview([{ id: crypto.randomUUID(), fields: { platform, kind: 'book', comment: '', chapter: '', quote: '', date: '', platformId: '' },
    selected: true, chapterId: '', choice: '', evidence: { method: 'manual', text: '' } }])
}

function attach(previous: ReaderFeedback) {
  const { platform, kind, comment, chapter, quote, date, platformId, id } = previous
  openPreview([{ id, previous, fields: { platform, kind, comment, chapter, quote, date, platformId }, selected: true,
    chapterId: '', choice: '', evidence: { method: 'manual', text: '作者补挂' } }])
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
    const rows = new Map<string, ReaderFeedback>()
    for (const { draft, blocked, existing, link, needsChoice } of options.value) {
      if (blocked || !draft.selected) continue
      if (needsChoice) throw new Error('请核对发稿目的地和原句位置，选择一处或选「先保存，稍后补挂」。')
      const original = rows.get(feedbackKey({ ...draft.fields, id: draft.id })) ?? existing
      const manualEvidence = draft.evidence.method === 'manual' && !draft.evidence.text ?
        { method: 'manual' as const, text: JSON.stringify(draft.fields).slice(0, 12000) } : draft.evidence
      const incoming = readFeedback({ ...(!draft.previous && original ? original : draft.fields), id: original?.id ?? draft.id,
        link: !draft.previous && original ? original.link ?? (original.quote === draft.fields.quote && original.kind === draft.fields.kind ? link : null) : link,
        updatedAt: Date.now(),
        revision: (original?.revision ?? 0) + 1, evidence: mergeEvidence(original?.evidence ?? [], [manualEvidence]) })
      rows.set(feedbackKey(incoming), incoming)
    }
    if (!rows.size) throw new Error('请至少勾选一条评论。')
    const { warning } = await props.api.save(props.workId, readFeedbackList(originals.value), readFeedbackList([...rows.values()]))
    drafts.value = undefined
    sourceInput.value?.reset()
    await refresh()
    notice.value = '已确认 ' + rows.size + ' 条反馈。'
    emit('saved', warning)
  } catch (failure) { error.value = failure instanceof Error && failure.message !== '录入依据已变化，请重新打开预览后确认。' ?
    failure.message : '请核对平台和评论原文、字段长度，或重新打开已保存的反馈后重试。' }
  finally { busy.value = false }
}

function showVersion(item: ReaderFeedback) {
  selected.value = item
  void nextTick(() => versionTitle.value?.focus())
}

onMounted(async () => {
  await refresh()
  if (props.shared?.length) {
    await nextTick()
    await sourceInput.value?.accept(props.shared, 'image')
  }
})
</script>

<template>
  <RecordImportInput v-show="!drafts && !selected" ref="sourceInput" mode="feedback" :picker="picker" :disabled="busy || !state" @preview="preview" @manual="manual" @images="pictures = $event" />
  <p v-if="error" class="records-error" role="alert">{{ error }}</p>
  <p v-if="notice" class="records-muted" role="status">{{ notice }}</p>
  <section v-if="drafts" class="records-preview">
    <h3 ref="previewTitle" tabindex="-1">反馈导入预览 <small>{{ drafts.length }} 条</small></h3>
    <details v-if="pictures.length" class="records-source-image"><summary>对照原图</summary><img v-for="path in pictures" :key="path" :src="path" alt="评论导入原图"></details>
    <article v-for="{ draft, blocked, existing, possible, matches, sample, autoSelect } in options" :key="draft.id" class="records-entry">
      <header class="records-row-head">
        <label><input v-model="draft.selected" type="checkbox" :disabled="busy || blocked"> 收录此条</label>
        <span v-if="existing && !draft.previous" class="records-muted">同平台标识 · 合并来源</span>
        <span v-if="possible.length" class="records-attention">疑似重复 {{ possible.length }} 条</span>
      </header>
      <p v-if="draft.ownership" :class="blocked ? 'records-attention' : 'records-muted'" class="records-owner">
        {{ draft.ownership.kind === 'other' ? '属于另一本作品 · 本次不可收录' : draft.ownership.kind === 'unknown' ?
          '无法确认作品归属 · 本次不可收录' : '来源作品' }} · {{ draft.ownership.label }}
      </p>
      <details v-if="possible.length"><summary>核对疑似重复</summary>
        <ul class="records-plain"><li v-for="item in possible" :key="item.id">{{ item.platform }} · {{ item.comment }}</li></ul>
      </details>
      <fieldset class="records-fields records-row-fields" :disabled="blocked" :class="{ 'records-excluded': !draft.selected }" @input="draft.choice = ''">
        <label class="records-form-label">类型
          <select v-model="draft.fields.kind" :disabled="busy">
            <option v-for="(name, value) in feedbackKinds" :key="value" :value="value">{{ name }}</option>
          </select>
        </label>
        <label class="records-form-label">平台 <input v-model.trim="draft.fields.platform" maxlength="160" :disabled="busy || !!draft.previous"></label>
        <label class="records-form-label">章号或章名 <input v-model.trim="draft.fields.chapter" maxlength="160" :disabled="busy"></label>
        <label class="records-form-label">日期 <input v-model.trim="draft.fields.date" maxlength="100" :disabled="busy"></label>
        <label class="records-form-label">平台评论标识 <input v-model.trim="draft.fields.platformId" maxlength="160" :disabled="busy || !!draft.previous"></label>
        <label class="records-form-label records-wide">评论原文 <textarea v-model="draft.fields.comment" maxlength="8000" rows="2" :disabled="busy"></textarea></label>
        <label v-if="draft.fields.kind !== 'book'" class="records-form-label records-wide">被评原句 <textarea v-model="draft.fields.quote" maxlength="2000" rows="2" :disabled="busy"></textarea></label>
      </fieldset>
      <div v-if="!blocked && draft.fields.kind !== 'book' && (!existing?.link || draft.previous)" class="records-attachment">
        <label class="records-form-label">搜索指定章节
          <select v-model="draft.chapterId" :disabled="busy" @change="draft.choice = ''">
            <option value="">按章号或原句搜索</option>
            <option v-for="chapter in chapters" :key="chapter.id" :value="chapter.id">{{ chapter.title }}</option>
          </select>
        </label>
        <label v-if="matches.length" class="records-form-label">发稿目的地与版本 · {{ matches.length }} 处
          <select :value="draft.choice || (autoSelect ? choiceKey(matches[0].link) : '')" :disabled="busy"
            @change="draft.choice = ($event.target as HTMLSelectElement).value">
            <option v-if="!autoSelect" value="" disabled>请选择原句位置</option>
            <option v-for="candidate in matches" :key="choiceKey(candidate.link)" :value="choiceKey(candidate.link)">{{ candidateName(candidate) }}</option>
            <option value="later">先保存，稍后补挂</option>
          </select>
        </label>
        <p v-else class="records-attention">尚未在发稿留版中定位。可先保存为待补挂。</p>
        <p v-if="sample" class="records-quote">{{ excerpt(sample).cut ? '…' : '' }}{{ excerpt(sample).left }}<mark v-if="excerpt(sample).middle">{{ excerpt(sample).middle }}</mark>{{ excerpt(sample).right }}{{ excerpt(sample).more ? '…' : '' }}</p>
      </div>
      <details v-if="draft.evidence.text"><summary>查看导入原证据</summary><pre>{{ draft.evidence.text }}</pre></details>
    </article>
    <div class="records-actions records-confirm">
      <button type="button" :disabled="busy" @click="cancel">取消预览</button>
      <button type="button" class="records-primary" :disabled="busy || !options.some(({ blocked, draft }) => !blocked && draft.selected)" @click="save">
        {{ drafts[0]?.previous ? '确认补挂' : '确认收录' }}
      </button>
    </div>
  </section>
  <section v-else-if="selected" class="records-version">
    <div class="records-row-head"><h3 ref="versionTitle" tabindex="-1">被评原句</h3><button type="button" @click="selected = undefined">返回反馈</button></div>
    <blockquote>{{ selected.comment }}</blockquote>
    <template v-if="version">
      <p class="records-muted">{{ version.destination }} · {{ version.heading }} · 留版 {{ date(version.copiedAt) }} · 发稿 {{ date(version.sentAt) }}</p>
      <p class="records-quote">{{ excerpt(version).cut ? '…' : '' }}{{ excerpt(version).left }}<mark v-if="excerpt(version).middle">{{ excerpt(version).middle }}</mark>{{ excerpt(version).right }}{{ excerpt(version).more ? '…' : '' }}</p>
      <details><summary>查看完整发稿正文</summary><pre>{{ version.body }}</pre></details>
      <h4>与现稿的差异</h4>
      <p v-if="!current" class="records-muted">当前目录中没有对应正文。</p>
      <p v-else-if="!differences.length" class="records-muted">发稿与现稿一致。</p>
      <div v-else class="records-diff">
        <div class="records-diff-head"><strong>发稿版本</strong><strong>现稿</strong></div>
        <div v-for="(difference, index) in differences" :key="index" class="records-diff-line">
          <p>{{ difference.before || '—' }}</p><p>{{ difference.after || '—' }}</p>
        </div>
      </div>
    </template>
    <p v-else class="records-attention">当前无法打开这条反馈的发稿版本。</p>
  </section>
  <section v-else-if="state" class="records-saved">
    <header class="records-row-head"><h3>已收录反馈 <small>{{ originals.length }} 条</small></h3>
      <div class="records-actions">
        <button type="button" :aria-pressed="view === 'all'" @click="view = 'all'">全部</button>
        <button type="button" :aria-pressed="view === 'pending'" @click="view = 'pending'">待补挂 {{ pendingCount }}</button>
      </div>
    </header>
    <p v-if="!displayed.length" class="records-muted">{{ view === 'all' ? '本作品还没有已收录的反馈。' : '当前没有待补挂的反馈。' }}</p>
    <article v-for="item in displayed" :key="item.id" class="records-entry records-saved-entry">
      <header class="records-row-head">
        <strong>{{ feedbackKinds[item.kind] }} · {{ item.platform }}</strong>
        <small class="records-muted">{{ [item.chapter, item.date, item.platformId && ('标识 ' + item.platformId)].filter(Boolean).join(' · ') }}</small>
      </header>
      <blockquote>{{ item.comment }}</blockquote>
      <p v-if="item.quote && !item.link" class="records-quote">{{ item.quote }}</p>
      <div class="records-actions">
        <button v-if="item.link" type="button" @click="showVersion(item)">打开被评原句</button>
        <button v-else-if="item.kind !== 'book'" type="button" @click="attach(item)">补挂发稿版本</button>
      </div>
      <details><summary>原证据 · {{ item.evidence.length }} 份</summary>
        <pre v-for="source in item.evidence" :key="source.method + source.text">{{ source.text }}</pre>
      </details>
    </article>
  </section>
</template>
