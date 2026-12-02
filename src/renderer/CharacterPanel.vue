<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { characterFieldGroups, occurrenceKinds } from '../shared/library'
import { appearanceStats, findCharacters, occurrenceLabels as kindLabels } from '../shared/character-card'
import type {
  CharacterCard, CharacterDetails, CharacterOccurrence, CharacterProfile, OccurrenceChange, OccurrenceKind, WorldEndpoint,
} from '../shared/library'
import WorldReferences from './WorldReferences.vue'
import TestimonyPanel from '../shared/TestimonyPanel.vue'

const props = defineProps<{
  workId: string
  chapterId: string
  selection: () => Promise<import('../shared/library').TextSelection>
  visitEvidence: (source: import('../shared/library').ChapterSource) => Promise<void>
  active: boolean
  busy: boolean
  refresh: number
  referenceRefresh: number
  run: (action: () => Promise<void>) => Promise<boolean>
}>()
const emit = defineEmits<{
  register: [characterId: string, kind: OccurrenceKind]
  jump: [characterId: string, occurrence: CharacterOccurrence, reselect: boolean]
  open: [endpoint: WorldEndpoint]
  changed: []
  warning: [message: string]
}>()
const api = window.workbench
const testimony = { state: () => api.testimony.state(props.workId),
  save: (write: Parameters<typeof api.testimony.save>[1]) => api.testimony.save(props.workId, write) }
const query = ref('')
const search = ref<HTMLInputElement>()
const title = ref<HTMLElement>()
const nameField = ref<HTMLInputElement>()
const excerpt = ref<HTMLElement>()
const people = ref<CharacterProfile[]>([])
const card = ref<CharacterCard>()
const currentId = ref('')
const excerptId = ref('')
const profileForm = ref<{ id?: string; name: string; aliases: string; notes: string; details: CharacterDetails }>()
const correction = ref<{ characterId: string; kind: OccurrenceKind }>()
const correctionField = ref<HTMLSelectElement>()
const showAppearanceChapters = ref(false)
const error = ref('')
const receipt = ref('')
const loading = ref(false)
let listRequest = 0
let cardRequest = 0

const matches = computed(() => findCharacters(people.value, query.value))
const correctionOptions = computed(() => {
  const counts = new Map<string, number>()
  const listed = people.value.map(({ id, name, aliases, notes }) => {
    const base = [name, aliases.join('、')].filter(Boolean).join(' · ')
    counts.set(base, (counts.get(base) ?? 0) + 1)
    return { id, base, notes: notes.trim() }
  })
  return listed.map(({ id, base, notes }) => {
    const duplicate = (counts.get(base) ?? 0) > 1
    const detail = duplicate ? notes || '尚无作者设定' : ''
    return { id, label: detail ? `${base} · ${detail.replace(/\s+/gu, ' ')}` : base, detail }
  })
})
const correctionChoice = computed(() => correctionOptions.value.find(({ id }) => id === correction.value?.characterId))
const reading = computed(() => card.value?.occurrences.find(({ id }) => id === excerptId.value))
const editing = computed(() => Boolean(profileForm.value || correction.value))
const stats = computed(() => appearanceStats(card.value?.occurrences))
const firsts = computed(() => stats.value.firsts)
const latestAppearance = computed(() => stats.value.latestAppearance)
const appearanceChapters = computed(() => stats.value.appearanceChapters)
const displayedFields = computed(() => characterFieldGroups.flatMap(({ fields }) => Object.entries(fields))
  .map(([key, label]) => ({ label, value: card.value?.details[key as keyof CharacterDetails] }))
  .filter(({ value }) => value))

function showError(failure: unknown, fallback: string) {
  error.value = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : fallback
}

async function loadList() {
  const request = ++listRequest
  loading.value = true
  try {
    const list = await api.listCharacters(props.workId)
    if (request === listRequest) people.value = list
  } catch (failure) {
    if (request === listRequest) showError(failure, '人物名册未能读取。')
  } finally {
    if (request === listRequest) loading.value = false
  }
}

async function loadCard(id: string, focus = false) {
  const request = ++cardRequest
  try {
    const selected = await api.readCharacter(props.workId, id)
    if (request !== cardRequest) return
    card.value = selected
    if (focus) {
      await nextTick()
      title.value?.focus()
    }
  } catch (failure) {
    if (request === cardRequest) showError(failure, '人物档案未能读取。')
  }
}

function selectPerson(id: string, reveal = false) {
  if (editing.value) { focus(); return }
  error.value = receipt.value = ''
  if (reveal) query.value = ''
  if (currentId.value !== id) {
    currentId.value = id
    card.value = undefined
    excerptId.value = ''
    showAppearanceChapters.value = false
  }
  return loadCard(id, true)
}

function editProfile(person?: CharacterProfile) {
  error.value = receipt.value = ''
  correction.value = undefined
  profileForm.value = {
    id: person?.id, name: person?.name ?? '', aliases: person?.aliases.join('\n') ?? '',
    notes: person?.notes ?? '', details: { ...person?.details },
  }
  void nextTick(() => nameField.value?.focus())
}

async function saveProfile() {
  const form = profileForm.value
  if (!form) return
  error.value = receipt.value = ''
  await props.run(async () => {
    try {
      const { value, dailyBackupWarning } = await api.saveCharacter({
        id: form.id, workId: props.workId, name: form.name,
        aliases: form.aliases.split('\n').map((alias) => alias.trim()).filter(Boolean), notes: form.notes, details: { ...form.details },
      })
      emit('warning', dailyBackupWarning ?? '')
      query.value = ''
      profileForm.value = undefined
      await Promise.all([loadList(), form.id ? loadCard(value, true) : selectPerson(value)])
      emit('changed')
      receipt.value = '人物档案已保存。'
    } catch (failure) {
      showError(failure, '人物档案未能保存。')
    }
  })
}

function read(item: CharacterOccurrence) {
  error.value = receipt.value = ''
  excerptId.value = item.id
  correction.value = undefined
  void nextTick(() => excerpt.value?.focus())
}

async function updateRecord(action: 'correct' | 'remove') {
  const item = reading.value
  if (!item) return
  const workId = props.workId
  const edit = correction.value
  if (action === 'correct' && !edit) return
  if (action === 'remove' && !window.confirm('解除这条记录与当前人物的归属？解除后，此卡将不再列出这条记录。')) return
  const change: OccurrenceChange = action === 'correct' && edit
    ? { action, workId, id: item.id, ...edit }
    : { action: 'remove', workId, id: item.id }
  error.value = receipt.value = ''
  await props.run(async () => {
    try {
      const result = await api.changeOccurrence(change)
      emit('warning', result.dailyBackupWarning ?? '')
      correction.value = undefined
      await loadCard(currentId.value)
      receipt.value = action === 'remove' ? '已解除这条记录的归属。' : '人物记录已修正。'
      await nextTick()
      if (reading.value) excerpt.value?.focus()
      else title.value?.focus()
    } catch (failure) {
      showError(failure, '人物记录未能修正。')
    }
  })
}

function searchSelection(text: string) {
  if (editing.value) {
    focus()
    return
  }
  query.value = text.trim()
  error.value = receipt.value = ''
  currentId.value = excerptId.value = ''
  card.value = undefined
  correction.value = undefined
  cardRequest++
  focus()
}

function focus() {
  if (profileForm.value) nameField.value?.focus()
  else if (correction.value) correctionField.value?.focus()
  else search.value?.focus()
}

watch([() => props.active, () => props.refresh], ([active], previous) => {
  if (!active) return
  if (!previous?.[0]) void loadList()
  if (currentId.value) void loadCard(currentId.value)
}, { immediate: true })

defineExpose({ focus, searchSelection, selectPerson, editing, refreshCard: () => currentId.value && loadCard(currentId.value) })
</script>

<template>
  <section class="character-panel" aria-label="人物档案">
    <div class="character-search">
      <input ref="search" v-model="query" type="search" aria-label="按本名或别名查人物" placeholder="本名或别名"
        autocomplete="off" :readonly="busy || editing" />
      <button type="button" :disabled="busy || editing" @click="editProfile()">新建人物</button>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="receipt" class="character-meta" role="status">{{ receipt }}</p>

    <form v-if="profileForm" class="character-form" @submit.prevent="saveProfile">
      <h3>{{ profileForm.id ? '编辑人物档案' : '新建人物档案' }}</h3>
      <label>本名<input ref="nameField" v-model="profileForm.name" required maxlength="160" :readonly="busy" /></label>
      <label>别名 <small>每行一个</small><textarea v-model="profileForm.aliases" rows="3" :readonly="busy" /></label>
      <label>作者设定<textarea v-model="profileForm.notes" rows="4" :readonly="busy" /></label>
      <details v-for="{ label, fields } in characterFieldGroups" :key="label" class="profile-fields">
        <summary>{{ label }}</summary>
        <label v-for="(caption, key) in fields" :key="key">{{ caption }}
          <textarea v-if="['background', 'experiences', 'secrets'].includes(key)" v-model="profileForm.details[key]" rows="2" :readonly="busy" />
          <input v-else v-model="profileForm.details[key]" :readonly="busy" />
        </label>
      </details>
      <div class="character-actions">
        <button class="primary" type="submit" :disabled="busy">保存档案</button>
        <button type="button" :disabled="busy" @click="profileForm = undefined; error = ''; nextTick(focus)">取消</button>
      </div>
    </form>
    <template v-else>
      <p v-if="loading && !people.length" class="character-meta" role="status">正在读取人物名册…</p>
      <p v-else-if="!matches.length" class="character-meta">{{ query.trim() ? '没有匹配的人物。' : '此作品尚未建立人物档案。' }}</p>
      <template v-else>
        <p v-if="query.trim() && matches.length > 1" class="character-meta">匹配 {{ matches.length }} 人，请选择人物。</p>
        <ul class="character-results" aria-label="人物查找结果">
          <li v-for="person in matches" :key="person.id">
            <button type="button" :aria-pressed="currentId === person.id" :disabled="busy || editing" @click="selectPerson(person.id)">
              <strong>{{ person.name }}</strong><small v-if="person.aliases.length">{{ person.aliases.join('、') }}</small>
              <small v-if="matches.length > 1 && person.notes" class="character-result-note">{{ person.notes }}</small>
            </button>
          </li>
        </ul>
      </template>

      <article v-if="card" class="character-card" aria-labelledby="character-name">
        <div class="character-card-heading">
          <h3 id="character-name" ref="title" tabindex="-1">{{ card.name }}</h3>
          <button type="button" :disabled="busy || editing" @click="editProfile(card)">编辑档案</button>
        </div>
        <p v-if="card.aliases.length" class="character-meta">别名 · {{ card.aliases.join('、') }}</p>
        <details v-if="displayedFields.length" class="profile-fields">
          <summary>档案详情</summary>
          <dl class="scene-details">
            <template v-for="{ label, value } in displayedFields" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template>
          </dl>
        </details>
        <p v-if="card.notes" class="character-notes">{{ card.notes }}</p>
        <TestimonyPanel :key="card.id" :api="testimony" :card="card" :chapter-id="chapterId" :blocked="busy || editing"
          :selection="selection" :jump="visitEvidence" @warning="emit('warning', $event)" />
        <div class="character-actions" role="group" aria-label="登记正文选区">
          <span class="character-meta">将正文选区登记为</span>
          <button v-for="kind in occurrenceKinds" :key="kind" type="button" :disabled="busy || editing"
            @click="emit('register', card.id, kind)">{{ kindLabels[kind] }}</button>
        </div>

        <section v-if="reading" ref="excerpt" class="character-excerpt" tabindex="-1" aria-labelledby="excerpt-title">
          <div class="character-card-heading">
            <h4 id="excerpt-title">《{{ reading.chapterTitle }}》</h4>
            <button type="button" :disabled="busy || editing" @click="excerptId = ''; nextTick(() => title?.focus())">收起引文</button>
          </div>
          <p class="character-meta">{{ kindLabels[reading.kind] }}<template v-if="!reading.location"> · 出处待定位</template></p>
          <blockquote><span>{{ reading.before }}</span><mark>{{ reading.quote }}</mark><span>{{ reading.after }}</span></blockquote>
          <div class="character-actions">
            <button v-if="reading.location" class="source-link" type="button" :disabled="busy || editing" @click="emit('jump', card.id, reading, false)">转到该章</button>
            <button class="source-link" type="button" :disabled="busy || editing" @click="emit('jump', card.id, reading, true)">打开该章重选</button>
            <button v-if="!correction" type="button" :disabled="busy"
              @click="correction = { characterId: card.id, kind: reading.kind }; nextTick(focus)">修正记录</button>
          </div>
          <form v-if="correction" class="character-form" @submit.prevent="updateRecord('correct')">
            <label>归属人物<select ref="correctionField" v-model="correction.characterId" :disabled="busy"
              :aria-describedby="correctionChoice?.detail ? 'correction-character-notes' : undefined">
              <option v-for="person in correctionOptions" :key="person.id" :value="person.id">{{ person.label }}</option>
            </select></label>
            <p v-if="correctionChoice?.detail" id="correction-character-notes" class="character-meta character-notes">{{ correctionChoice.detail }}</p>
            <label>类别<select v-model="correction.kind" :disabled="busy">
              <option v-for="kind in occurrenceKinds" :key="kind" :value="kind">{{ kindLabels[kind] }}</option>
            </select></label>
            <div class="character-actions">
              <button type="submit" :disabled="busy">保存修正</button>
              <button class="remove-occurrence" type="button" :disabled="busy" @click="updateRecord('remove')">解除归属</button>
              <button type="button" :disabled="busy" @click="correction = undefined">取消</button>
            </div>
          </form>
        </section>

        <section v-for="{ kind, first, unresolved } in firsts" :key="kind" class="character-first" :aria-label="`首次${kindLabels[kind]}`">
          <h4>首次{{ kindLabels[kind] }}</h4>
          <p v-if="unresolved" class="character-meta">有 {{ unresolved }} 条出处待定位，首次待核准。</p>
          <button v-if="first" type="button" class="occurrence-link" :disabled="busy || editing" @click="read(first)">
            <strong>《{{ first.chapterTitle }}》</strong><span>{{ first.quote }}</span>
            <small v-if="!first.location">出处待定位</small>
          </button>
          <p v-else class="character-meta">暂无已定位的{{ kindLabels[kind] }}</p>
        </section>
        <section class="character-first" aria-label="最近出场">
          <h4>最近出场</h4>
          <button v-if="latestAppearance" type="button" class="occurrence-link" :disabled="busy || editing" @click="read(latestAppearance)">
            <strong>《{{ latestAppearance.chapterTitle }}》</strong><span>{{ latestAppearance.quote }}</span>
            <small v-if="!latestAppearance.location">出处待定位</small>
          </button>
          <p v-else class="character-meta">暂无出场</p>
        </section>
        <section class="character-first appearance-chapter-index" aria-label="出场章数">
          <div class="character-card-heading">
            <h4>出场章数</h4>
            <button v-if="appearanceChapters.length" type="button" aria-controls="appearance-chapters" :aria-expanded="showAppearanceChapters"
              :disabled="busy || editing" @click="showAppearanceChapters = !showAppearanceChapters">{{ appearanceChapters.length }} 章</button>
            <span v-else class="character-meta">0 章</span>
          </div>
          <ul id="appearance-chapters" v-show="showAppearanceChapters">
            <li v-for="item in appearanceChapters" :key="item.chapterId">
              <button type="button" class="occurrence-link" :disabled="busy || editing" @click="read(item)">
                <strong>《{{ item.chapterTitle }}》</strong><span>{{ item.quote }}</span>
                <small v-if="!item.location">出处待定位</small>
              </button>
            </li>
          </ul>
        </section>
        <WorldReferences :key="card.id" :endpoint="{ kind: 'character', id: card.id }" :work-id="workId"
          :active="active" :busy="busy || editing" :refresh="referenceRefresh" :run="run"
          @open="emit('open', $event)" />

        <section class="character-all" aria-label="全部记录">
          <h4>全部记录 <small>{{ card.occurrences.length }}</small></h4>
          <ul v-if="card.occurrences.length">
            <li v-for="item in card.occurrences" :key="item.id">
              <button type="button" class="occurrence-link" :disabled="busy || editing" @click="read(item)">
                <strong>《{{ item.chapterTitle }}》</strong>
                <small>{{ kindLabels[item.kind] }}<template v-if="!item.location"> · 出处待定位</template></small>
                <span>{{ item.quote }}</span>
              </button>
            </li>
          </ul>
          <p v-else class="character-meta">暂无记录</p>
        </section>
      </article>
    </template>
  </section>
</template>
