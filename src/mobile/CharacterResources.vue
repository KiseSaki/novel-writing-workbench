<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { characterFieldGroups, characterFields, isUnicodeText, normalizeBody, occurrenceKinds } from '../shared/library'
import type { CharacterCard, CharacterDetails, CharacterOccurrence, CharacterProfile, OccurrenceChange, OccurrenceKind,
  TextSelection, WorldReferenceView } from '../shared/library'
import { appearanceStats, findCharacters, occurrenceLabels } from '../shared/character-card'
import { validTitle } from '../shared/work-snapshot'
import { local, message, testimonyApi } from './device'
import type { SourceRequest } from './device'
import TestimonyPanel from '../shared/TestimonyPanel.vue'

const props = defineProps<{
  workId: string; generation: string; chapterId: string; selectionText: string; initialId?: string; initialName?: string; linkedBackAvailable: boolean
  selection: () => Promise<TextSelection>; jump: (request: SourceRequest) => Promise<void>
}>()
const emit = defineEmits<{ change: []; warning: [message: string]; expand: []; openWorld: [id: string, fromId: string]; linkedBack: [] }>()
const people = ref<CharacterProfile[]>([])
const card = ref<CharacterCard>()
const references = ref<WorldReferenceView[]>([])
const reading = ref<CharacterOccurrence>()
const form = ref<{ id?: string; name: string; aliases: string; notes: string; details: CharacterDetails }>()
const correction = ref<{ characterId: string; kind: OccurrenceKind }>()
const heading = ref<HTMLElement>()
const testimony = ref<InstanceType<typeof TestimonyPanel>>()
const testimonies = computed(() => testimonyApi(props.workId, props.generation))
const query = ref('')
const busy = ref(false)
const composing = ref(false)
const error = ref('')
const receipt = ref('')
let initialForm = ''

const matches = computed(() => findCharacters(people.value, query.value))
const stats = computed(() => appearanceStats(card.value?.occurrences))
const displayedFields = computed(() => characterFieldGroups.flatMap(({ fields }) => Object.entries(fields))
  .map(([key, label]) => ({ label, value: card.value?.details[key as keyof CharacterDetails] })).filter(({ value }) => value))
const sections = computed(() => [
  ...stats.value.firsts.map(({ kind, first, unresolved }) => ({ label: `首次${occurrenceLabels[kind]}`, item: first, unresolved })),
  { label: '最近出场', item: stats.value.latestAppearance, unresolved: 0 },
])

async function perform(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, '人物资料暂时无法读写，请重试。') }
  finally { busy.value = false }
}

async function list() {
  people.value = (await local.listCharacters(props.workId, props.generation)).people
}

function focusHeading() { void nextTick(() => heading.value?.focus()) }

async function loadCard(id: string) {
  const scope = [props.workId, props.generation] as const
  const [current, links] = await Promise.all([local.readCharacter(scope[0], id, scope[1]),
    local.listWorldReferences(scope[0], { kind: 'character', id }, scope[1])])
  if (props.workId !== scope[0] || props.generation !== scope[1]) return
  card.value = current
  references.value = links.references
}

const open = (id: string) => perform(async () => {
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
  await loadCard(id)
  emit('expand')
  focusHeading()
})

function edit(person?: CharacterProfile) {
  composing.value = false
  form.value = person ? { id: person.id, name: person.name, aliases: person.aliases.join('\n'), notes: person.notes,
    details: { ...person.details } } : { name: '', aliases: '', notes: '', details: {} }
  initialForm = JSON.stringify(form.value)
  error.value = receipt.value = ''
  emit('expand')
  focusHeading()
}

function canLeave() {
  if (busy.value) return false
  if (composing.value) {
    error.value = '请先在键盘上确认输入的候选词。'
    return false
  }
  return testimony.value?.canLeave() !== false &&
    (!form.value || JSON.stringify(form.value) === initialForm || window.confirm('放弃本次未保存的人物设定？'))
}

function back() {
  if (testimony.value?.back()) return true
  if (!canLeave()) return true
  if (form.value) form.value = undefined
  else if (correction.value) correction.value = undefined
  else if (reading.value) reading.value = undefined
  else if (props.linkedBackAvailable) emit('linkedBack')
  else if (card.value) card.value = undefined
  else return false
  error.value = receipt.value = ''
  focusHeading()
  return true
}

async function save() {
  if (composing.value) {
    error.value = '请先在键盘上确认输入的候选词。'
    return
  }
  await perform(async () => {
    if (!form.value) return
    const { id, details, notes } = form.value
    const name = form.value.name.trim()
    const aliases = [...new Set(form.value.aliases.split(/[\n、，,]/u).map((value) => value.trim()).filter((value) => value && value !== name))]
    if (!validTitle(name) || aliases.length > 100 || !aliases.every(validTitle)) {
      throw new Error('请输入有效的人物姓名。姓名与单个别名最多 160 字，别名最多 100 项。')
    }
    const text = (value: string) => {
      if (!isUnicodeText(value) || value.includes('\0')) throw new Error('作者设定含有无效文字。')
      return normalizeBody(value)
    }
    const result = await local.saveCharacter({ workId: props.workId, id, name, aliases, notes: text(notes),
      details: Object.fromEntries(characterFields.flatMap((key) => {
        const value = text(details[key] ?? '').trim()
        return value ? [[key, value]] : []
      })) }, props.generation)
    emit('warning', result.warning ?? '')
    emit('change')
    form.value = undefined
    await loadCard(result.id)
    await list()
    receipt.value = '人物档案已保存。'
    focusHeading()
  })
}

function read(item: CharacterOccurrence) {
  reading.value = item
  error.value = receipt.value = ''
  focusHeading()
}

async function change(input: OccurrenceChange) {
  const result = await local.changeOccurrence(input, props.generation)
  emit('warning', result.warning ?? '')
  emit('change')
  if (!card.value) return
  const id = input.action === 'correct' ? input.characterId : card.value.id
  await loadCard(id)
  const activeId = reading.value?.id
  reading.value = activeId ? card.value.occurrences.find((item) => item.id === activeId) : undefined
  correction.value = undefined
}

const register = (kind: OccurrenceKind) => perform(async () => {
  if (!card.value) return
  await change({ action: 'register', workId: props.workId, characterId: card.value.id, kind, selection: await props.selection() })
  receipt.value = `已登记为${occurrenceLabels[kind]}。`
})

const correct = () => perform(async () => {
  if (!reading.value || !correction.value) return
  await change({ action: 'correct', workId: props.workId, id: reading.value.id, ...correction.value })
  receipt.value = '人物记录已修正。'
})

const remove = () => perform(async () => {
  if (!reading.value || !window.confirm('解除这条记录的归属？正文原句仍会保留。')) return
  await change({ action: 'remove', workId: props.workId, id: reading.value.id })
  receipt.value = '已解除记录归属。'
  focusHeading()
})

const visit = (reselect: boolean) => perform(async () => {
  if (reading.value) await props.jump({ kind: 'character', source: reading.value, reselect })
})

onMounted(() => void perform(async () => {
  await list()
  const name = props.initialName?.trim().toLowerCase()
  const exact = name ? people.value.filter((person) => [person.name, ...person.aliases].some((label) => label.toLowerCase() === name)) : []
  const id = props.initialId ?? (exact.length === 1 ? exact[0]?.id : undefined)
  if (id) {
    await loadCard(id)
    emit('expand')
    focusHeading()
  } else if (exact.length > 1) query.value = props.initialName ?? ''
}))
defineExpose({ back, canLeave })
</script>

<template>
  <div class="mobile-character" :aria-busy="busy">
    <p v-if="error || receipt" :class="{ error }" role="status">{{ error || receipt }}</p>
    <form v-if="form" class="mobile-character-form" @submit.prevent="save"
      @compositionstart="composing = true" @compositionend="composing = false">
      <h3 ref="heading" tabindex="-1">{{ form.id ? '编辑人物档案' : '新建人物' }}</h3>
      <label>本名<input v-model="form.name" :disabled="busy" required maxlength="160" /></label>
      <label>别名<textarea v-model="form.aliases" :disabled="busy" placeholder="每行一项" rows="2" /></label>
      <label>作者设定<textarea v-model="form.notes" :disabled="busy" rows="4" /></label>
      <details v-for="{ label, fields } in characterFieldGroups" :key="label">
        <summary>{{ label }}</summary>
        <label v-for="(fieldLabel, key) in fields" :key="key">{{ fieldLabel }}
          <textarea v-model="form.details[key]" :disabled="busy" rows="2" />
        </label>
      </details>
      <div class="actions">
        <button type="submit" class="ink-button" :disabled="busy" @pointerdown.prevent>保存人物</button>
        <button type="button" :disabled="busy" @pointerdown.prevent @click="back">取消编辑</button>
      </div>
    </form>
    <section v-else-if="reading && card" class="mobile-character-excerpt" aria-label="原文摘录">
      <button type="button" class="quiet-button mobile-character-back" :disabled="busy" @click="back">‹ {{ card.name }}的档案</button>
      <h3 ref="heading" tabindex="-1">《{{ reading.chapterTitle }}》</h3>
      <p class="mobile-character-meta">{{ occurrenceLabels[reading.kind] }}<template v-if="!reading.location"> · 出处待定位</template></p>
      <blockquote><span>{{ reading.before }}</span><mark>{{ reading.quote }}</mark><span>{{ reading.after }}</span></blockquote>
      <div class="actions">
        <button type="button" class="ink-button" :disabled="busy || !reading.location" @click="visit(false)">跳到原句</button>
        <button type="button" :disabled="busy" @click="visit(true)">重选出处</button>
        <button v-if="!correction" type="button" :disabled="busy" @click="correction = { characterId: card.id, kind: reading.kind }">修正记录</button>
      </div>
      <form v-if="correction" class="mobile-character-form" @submit.prevent="correct">
        <label>归属人物<select v-model="correction.characterId" :disabled="busy">
          <option v-for="person in people" :key="person.id" :value="person.id">
            {{ [person.name, person.aliases.join('、'), person.notes.trim() || person.id.slice(0, 8)].filter(Boolean).join(' · ') }}
          </option>
        </select></label>
        <label>记录分类<select v-model="correction.kind" :disabled="busy">
          <option v-for="kind in occurrenceKinds" :key="kind" :value="kind">{{ occurrenceLabels[kind] }}</option>
        </select></label>
        <div class="actions">
          <button type="submit" class="ink-button" :disabled="busy">保存修正</button>
          <button type="button" :disabled="busy" @click="remove">解除归属</button>
          <button type="button" :disabled="busy" @click="correction = undefined">取消修正</button>
        </div>
      </form>
    </section>
    <article v-else-if="card" aria-label="人物档案">
      <button type="button" class="quiet-button mobile-character-back" :disabled="busy" @click="back">‹ {{ linkedBackAvailable ? '上一条资料' : '人物名册' }}</button>
      <header class="mobile-character-heading">
        <h3 ref="heading" tabindex="-1">{{ card.name }}</h3>
        <button type="button" :disabled="busy" @click="edit(card)">编辑档案</button>
      </header>
      <p v-if="card.aliases.length" class="mobile-character-meta">别名 · {{ card.aliases.join('、') }}</p>
      <p v-if="card.notes" class="mobile-character-note">{{ card.notes }}</p>
      <TestimonyPanel :key="card.id" ref="testimony" :api="testimonies" :card="card" :chapter-id="chapterId" mobile
        :blocked="busy" :selection="selection" :jump="source => jump({ kind: 'testimony', source, reselect: false })"
        @warning="emit('warning', $event)" @change="emit('change')" />
      <dl v-if="displayedFields.length">
        <template v-for="{ label, value } in displayedFields" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template>
      </dl>
      <section v-if="references.length" class="mobile-character-records" aria-label="相关设定">
        <h4>相关设定</h4>
        <button v-for="link in references" :key="link.id" type="button" class="mobile-character-row" :disabled="busy"
          @click="emit('openWorld', link.fromId, card.id)">
          <small>被引用 · {{ link.label }}</small><strong>{{ link.otherName }}</strong>
          <span v-if="link.otherAliases.length">{{ link.otherAliases.join('、') }}</span>
        </button>
      </section>
      <section v-if="selectionText" class="mobile-character-register" aria-label="登记正文选区">
        <blockquote>{{ selectionText }}</blockquote>
        <div class="actions">
          <button type="button" :disabled="busy" @click="register('mention')">登记提及</button>
          <button type="button" :disabled="busy" @click="register('appearance')">登记出场</button>
        </div>
      </section>
      <section v-for="{ label, item, unresolved } in sections" :key="label" class="mobile-character-records" :aria-label="label">
        <h4>{{ label }}</h4>
        <p v-if="unresolved" class="mobile-character-meta">有 {{ unresolved }} 条出处待定位，首次待核准。</p>
        <button v-if="item" type="button" class="mobile-character-row" :disabled="busy" @click="read(item)">
          <strong>《{{ item.chapterTitle }}》</strong><span>{{ item.quote }}</span>
          <small v-if="!item.location">出处待定位</small>
        </button>
        <p v-else class="mobile-character-meta">暂无记录</p>
      </section>
      <details v-if="stats.appearanceChapters.length" class="mobile-character-records">
        <summary>出场章数 · {{ stats.appearanceChapters.length }} 章</summary>
        <button v-for="item in stats.appearanceChapters" :key="item.chapterId" type="button" class="mobile-character-row" :disabled="busy" @click="read(item)">
          <strong>《{{ item.chapterTitle }}》</strong><span>{{ item.quote }}</span>
        </button>
      </details>
      <p v-else class="mobile-character-meta">出场章数 · 0 章</p>
      <section class="mobile-character-records" aria-label="全部记录">
        <h4>全部记录</h4>
        <button v-for="item in card.occurrences" :key="item.id" type="button" class="mobile-character-row" :disabled="busy" @click="read(item)">
          <strong>《{{ item.chapterTitle }}》</strong><small>{{ occurrenceLabels[item.kind] }}<template v-if="!item.location"> · 出处待定位</template></small>
          <span>{{ item.quote }}</span>
        </button>
        <p v-if="!card.occurrences.length" class="mobile-character-meta">暂无记录</p>
      </section>
    </article>
    <section v-else aria-label="人物名册">
      <div class="mobile-character-heading">
        <h3 ref="heading" tabindex="-1">人物</h3>
        <button type="button" :disabled="busy" @pointerdown.prevent @click="edit()">新建人物</button>
      </div>
      <label class="mobile-character-search">查人物<input v-model="query" type="search" placeholder="本名或别名" /></label>
      <p v-if="query.trim() && matches.length > 1" class="mobile-character-meta">匹配 {{ matches.length }} 人，请选择人物。</p>
      <button v-for="person in matches" :key="person.id" type="button" class="mobile-character-row" :disabled="busy"
        @pointerdown.prevent @click="open(person.id)">
        <strong>{{ person.name }}</strong><small v-if="person.aliases.length">{{ person.aliases.join('、') }}</small>
        <span v-if="matches.length > 1" class="mobile-character-result-note">{{ person.notes || person.id.slice(0, 8) }}</span>
      </button>
      <p v-if="!matches.length && !busy" class="mobile-character-meta">{{ query.trim() ? '没有匹配的人物。' : '此作品尚未建立人物档案。' }}</p>
    </section>
  </div>
</template>
