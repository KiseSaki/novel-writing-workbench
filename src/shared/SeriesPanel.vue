<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { normalizeBody, validTitle, worldKinds } from './library'
import type { WorldEntry } from './library'
import { fixedLabel, pinReference, readSharedVersion, sharedTextLimit, sharedVersionDigest } from './series'
import type { SeriesApi, SeriesChange, SeriesState, SharedPin, SharedVersion } from './series'

const props = defineProps<{ api: SeriesApi; workId: string; mobile?: boolean }>()
const emit = defineEmits<{ warning: [message: string] }>()
const dialog = ref<HTMLDialogElement>()
const detailHeading = ref<HTMLElement>()
const state = shallowRef<SeriesState>()
const busy = ref(false)
const error = ref('')
const receipt = ref('')
const seriesName = ref<string>()
const joinId = ref('')
const reading = ref<{ versionId: string; book: boolean }>()
const editor = ref<{ entry: WorldEntry; aliases: string; source?: SharedVersion; useHere: boolean }>()
const override = ref<{ pin: SharedPin; description: string }>()
const removing = ref<SharedPin>()
const info = computed(() => state.value?.snapshot?.info)
const pins = computed(() => state.value?.snapshot?.pins ?? [])
const catalog = computed(() => (state.value?.catalog ?? []).filter(({ id }) => id !== info.value?.id))
const versions = computed(() => [...(state.value?.versions ?? [])].sort((left, right) =>
  left.entry.name.localeCompare(right.entry.name, 'zh-CN') || right.number - left.number || left.id.localeCompare(right.id)))
const readingPin = computed(() => reading.value?.book ? pins.value.find(({ versionId }) => versionId === reading.value?.versionId) : undefined)
const readingVersion = computed(() => readingPin.value?.fixed ?? versions.value.find(({ id }) => id === reading.value?.versionId))
const variant = computed(() => versions.value.filter(({ entry }) => entry.id === readingVersion.value?.entry.id))
const editing = computed(() => seriesName.value !== undefined || !!editor.value || !!override.value || !!removing.value)

const label = (version: SharedVersion) => fixedLabel(version.number, version.id)
const pinLabel = (pin: SharedPin) => fixedLabel(pin.number, pin.versionId)
const pinned = (entryId: string) => pins.value.find((pin) => pin.entryId === entryId)
const expectedPin = (entryId: string) => {
  const pin = pinned(entryId)
  return pin ? pinReference(pin) : null
}
const impacts = (entryId: string) => state.value?.members.flatMap((member) => {
  const pin = member.pins.find((item) => item.entryId === entryId)
  return pin ? [{ work: member, pin }] : []
}) ?? []

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = receipt.value = ''
  try { await action() }
  catch (failure) { error.value = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : '系列资料未能保存或读取，请重试。' }
  finally { busy.value = false }
}

async function load() { state.value = await props.api.state(props.workId) }

function cancelEdit() {
  seriesName.value = undefined
  editor.value = override.value = removing.value = undefined
  error.value = ''
}

function open() {
  if (!dialog.value || dialog.value.open) return
  cancelEdit()
  reading.value = state.value = undefined
  joinId.value = ''
  dialog.value.showModal()
  dialog.value.scrollTop = 0
  return run(load)
}

function close() {
  if (busy.value) return
  if (editing.value) cancelEdit()
  else if (reading.value) reading.value = undefined
  else dialog.value?.close()
}

async function read(versionId: string, book: boolean) {
  cancelEdit()
  receipt.value = ''
  reading.value = { versionId, book }
  await nextTick()
  detailHeading.value?.focus()
}

async function save(change: SeriesChange, message: string) {
  const result = await props.api.save(props.workId, change)
  cancelEdit()
  const warning = result.dailyBackupWarning ?? ''
  if (warning) emit('warning', warning)
  await load()
  receipt.value = [message, warning].filter(Boolean).join(' ')
}

const saveName = () => run(async () => {
  const current = info.value
  const title = seriesName.value?.trim() ?? ''
  if (!validTitle(title)) throw new Error('请输入有效的系列名称。')
  await save({ kind: 'save', info: { id: current?.id ?? crypto.randomUUID(), title,
    revision: (current?.revision ?? 0) + 1, editId: crypto.randomUUID() }, expected: current?.editId ?? null },
  current ? '系列名称已保存。' : '系列已创建，本书已加入。')
})

const join = (id: string | null) => run(async () => {
  await save({ kind: 'join', id, expected: info.value?.id ?? null }, id ? '本书已加入系列。' : '本书已退出系列。')
  joinId.value = ''
})

function editVersion(source?: SharedVersion) {
  editor.value = { entry: source ? { ...source.entry } : { id: crypto.randomUUID(), kind: 'faction', name: '', aliases: [], description: '' },
    aliases: source?.entry.aliases.join('\n') ?? '', source, useHere: !source }
  void nextTick(() => detailHeading.value?.focus())
}

const publish = () => run(async () => {
  const draft = editor.value
  if (!info.value || !draft) return
  const name = draft.entry.name.trim()
  const aliases = [...new Set(draft.aliases.split('\n').map((text) => text.trim()).filter((alias) => alias && alias !== name))]
  if (!validTitle(name) || aliases.length > 40 || !aliases.every(validTitle)) throw new Error('请检查条目名称和别名。最多可填写 40 个别名。')
  const content = { id: crypto.randomUUID(), seriesId: info.value.id, number: (draft.source?.number ?? 0) + 1,
    entry: { ...draft.entry, name, aliases,
      description: normalizeBody(draft.entry.description) } }
  const version = readSharedVersion({ ...content, digest: await sharedVersionDigest(content) })
  await save({ kind: 'publish', version, source: draft.source?.id ?? null, useHere: draft.useHere,
    expected: expectedPin(version.entry.id) }, `已发布 ${label(version)}。`)
  reading.value = { versionId: version.id, book: draft.useHere }
})

const selectPin = (version: SharedVersion) => run(async () => {
  await save({ kind: 'pin', versionId: version.id, expected: expectedPin(version.entry.id) }, `本书已固定 ${label(version)}。`)
  reading.value = { versionId: version.id, book: true }
})

const saveOverride = (description: string | null) => run(async () => {
  const pin = override.value?.pin ?? readingPin.value
  if (pin) await save({ kind: 'override', entryId: pin.entryId, expected: pinReference(pin),
    description: description === null ? null : normalizeBody(description) }, description === null ? '本书已恢复固定版描述。' : '本书覆盖已保存。')
})

const unpin = (pin: SharedPin) => run(async () => {
  await save({ kind: 'unpin', entryId: pin.entryId, expected: pinReference(pin) }, '已移除本书引用。')
  reading.value = undefined
})

const recover = (pin: SharedPin) => run(async () => {
  const result = await props.api.recover(props.workId, pin.versionId)
  await load()
  if (result.dailyBackupWarning) emit('warning', result.dailyBackupWarning)
  receipt.value = `已恢复 ${pinLabel(pin)}。`
})

defineExpose({ open })
</script>

<template>
  <Teleport to="body">
  <dialog ref="dialog" class="series-dialog" :class="mobile ? 'manuscript-dialog' : 'title-dialog'" aria-labelledby="series-heading"
    @cancel.prevent="close">
    <div class="series-body" :aria-busy="busy">
      <header class="series-header">
        <div><h2 id="series-heading">系列与共享设定</h2><p v-if="state">《{{ state.work.title }}》</p></div>
        <button type="button" :disabled="busy" @click="close">{{ editing ? '取消' : reading ? '返回引用' : '关闭' }}</button>
      </header>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-if="receipt" class="series-note" role="status">{{ receipt }}</p>
      <p v-if="!state && busy" role="status">正在读取系列资料…</p>
      <button v-if="!state && !busy" type="button" @click="run(load)">重读系列资料</button>

      <form v-if="seriesName !== undefined" class="series-form" @submit.prevent="saveName">
        <label>系列名称<input v-model="seriesName" required maxlength="160" :disabled="busy" /></label>
        <button type="submit" class="primary" :disabled="busy || !seriesName.trim()">{{ info ? '保存名称' : '创建并加入系列' }}</button>
      </form>

      <form v-else-if="editor" class="series-form" @submit.prevent="publish">
        <h3 ref="detailHeading" tabindex="-1">{{ editor.source ? `改正 ${editor.source.entry.name} ${label(editor.source)}` : '新建共享设定' }}</h3>
        <label>类别<select v-model="editor.entry.kind" :disabled="busy">
          <option v-for="(name, kind) in worldKinds" :key="kind" :value="kind">{{ name }}</option>
        </select></label>
        <label>名称<input v-model="editor.entry.name" required maxlength="160" :disabled="busy" /></label>
        <label>别名，每行一个<textarea v-model="editor.aliases" rows="2" :disabled="busy" /></label>
        <label>描述<textarea v-model="editor.entry.description" rows="5" :maxlength="sharedTextLimit" :disabled="busy" /></label>
        <fieldset class="series-impact" :disabled="busy">
          <legend>发布后的作品引用</legend>
          <ul v-if="impacts(editor.entry.id).length" class="series-impact-list">
            <li v-for="{ work, pin } in impacts(editor.entry.id)" :key="work.id">
              <span>《{{ work.title }}》</span>
              <span>{{ work.id === workId && editor.useHere ? `改用 V${(editor.source?.number ?? 0) + 1}` : `保留 ${pinLabel(pin)}` }}</span>
            </li>
          </ul>
          <p v-else class="series-note">本机目前没有作品引用此条目。</p>
          <label><input v-model="editor.useHere" type="radio" :value="false" /> 发布并保留现有引用</label>
          <label><input v-model="editor.useHere" type="radio" :value="true" /> 发布并让《{{ state?.work.title }}》引用新版本</label>
          <p v-if="editor.useHere && pinned(editor.entry.id)?.override != null" class="series-note">本书的描述覆盖会继续生效。</p>
        </fieldset>
        <button type="submit" class="primary" :disabled="busy || !editor.entry.name.trim()">发布固定版</button>
      </form>

      <form v-else-if="override" class="series-form" @submit.prevent="saveOverride(override.description)">
        <h3 ref="detailHeading" tabindex="-1">本书描述覆盖</h3>
        <p class="series-note">{{ override.pin.name }} {{ pinLabel(override.pin) }} · 《{{ state?.work.title }}》</p>
        <label>本书使用的描述<textarea v-model="override.description" rows="5" :maxlength="sharedTextLimit" :disabled="busy" /></label>
        <button type="submit" class="primary" :disabled="busy">保存本书覆盖</button>
      </form>

      <section v-else-if="removing" class="series-section">
        <h3>移除本书的引用</h3>
        <p>从《{{ state?.work.title }}》移除 {{ removing.name }} {{ pinLabel(removing) }}。该引用上的本书覆盖也会移除。</p>
        <button type="button" :disabled="busy" @click="unpin(removing)">确认移除引用</button>
      </section>

      <section v-else-if="reading && (readingVersion || readingPin)" class="series-section series-reading">
        <h3 ref="detailHeading" tabindex="-1">{{ readingPin?.name ?? readingVersion?.entry.name }}</h3>
        <p class="series-note">{{ reading.book ? '本书固定' : '共享固定版' }} {{ readingPin ? pinLabel(readingPin) : label(readingVersion!) }}</p>
        <template v-if="readingVersion">
          <p class="series-note">{{ worldKinds[readingVersion.entry.kind] }}<template v-if="readingVersion.entry.aliases.length"> · {{ readingVersion.entry.aliases.join('、') }}</template></p>
          <p v-if="readingPin?.override != null" class="series-note">本书使用覆盖描述</p>
          <p class="series-description">{{ (readingPin?.override ?? readingVersion.entry.description) || '暂无描述' }}</p>
          <details v-if="readingPin?.override != null"><summary>对照固定版描述</summary>
            <p class="series-description">{{ readingVersion.entry.description || '暂无描述' }}</p>
          </details>
          <div class="series-actions">
            <button v-if="pinned(readingVersion.entry.id)?.versionId !== readingVersion.id" type="button" class="primary" :disabled="busy"
              @click="selectPin(readingVersion)">本书引用此版本</button>
            <button v-if="readingPin" type="button" :disabled="busy"
              @click="override = { pin: readingPin, description: readingPin.override ?? readingVersion!.entry.description }">{{ readingPin.override === null ? '添加本书覆盖' : '编辑本书覆盖' }}</button>
            <button v-if="readingPin?.override != null" type="button" :disabled="busy" @click="saveOverride(null)">清除本书覆盖</button>
            <button type="button" :disabled="busy" @click="editVersion(readingVersion)">改正并发布修订版</button>
          </div>
          <div v-if="variant.length > 1" class="series-actions" aria-label="同条目其他固定版">
            <button v-for="version in variant.filter(({ id }) => id !== readingVersion?.id)" :key="version.id" type="button" :disabled="busy"
              @click="read(version.id, false)">查看 {{ label(version) }}</button>
          </div>
          <div v-if="impacts(readingVersion.entry.id).length" class="series-impact">
            <h4>本机引用此条目的作品</h4>
            <ul class="series-impact-list"><li v-for="{ work, pin } in impacts(readingVersion.entry.id)" :key="work.id">
              <span>《{{ work.title }}》</span><span>{{ pinLabel(pin) }}</span>
            </li></ul>
          </div>
        </template>
        <template v-else-if="readingPin">
          <p>本机缺少此固定版。可通过已配置的 WebDAV 下载该版本。</p>
          <button type="button" class="primary" :disabled="busy" @click="recover(readingPin)">下载此固定版</button>
        </template>
        <button v-if="readingPin" class="series-secondary" type="button" :disabled="busy" @click="removing = readingPin">移除本书引用</button>
      </section>

      <template v-else-if="state">
        <section class="series-section">
          <div class="series-header"><h3>{{ info?.title ?? '未加入系列' }}</h3>
            <button v-if="info" type="button" :disabled="busy" @click="seriesName = info.title">编辑系列名称</button>
            <button v-else type="button" :disabled="busy" @click="seriesName = ''">新建系列</button>
          </div>
          <p v-if="info" class="series-note">本机作品 {{ state.members.map(({ title }) => `《${title}》`).join('、') }}</p>
          <form v-if="catalog.length && !pins.length" class="series-join" @submit.prevent="join(joinId)">
            <label>选择系列<select v-model="joinId" required :disabled="busy"><option value="" disabled>请选择</option>
              <option v-for="series in catalog" :key="series.id" :value="series.id">{{ series.title }}</option>
            </select></label>
            <button type="submit" :disabled="busy || !joinId">{{ info ? '更换所属系列' : '加入所选系列' }}</button>
          </form>
          <button v-if="info && !pins.length" class="series-secondary" type="button" :disabled="busy" @click="join(null)">退出系列</button>
        </section>
        <section v-if="info" class="series-section" aria-label="本书引用">
          <h3>本书引用</h3>
          <p v-if="!pins.length" class="series-note">打开一条共享设定，选择本书引用的版本。</p>
          <button v-for="pin in pins" :key="pin.entryId" type="button" class="series-row" :disabled="busy" @click="read(pin.versionId, true)">
            <strong>{{ pin.name }}</strong><span>{{ pinLabel(pin) }}{{ !pin.fixed ? ' · 固定版待下载' : pin.override === null ? '' : ' · 本书覆盖' }}</span>
          </button>
        </section>
        <section v-if="info" class="series-section" aria-label="共享资料库">
          <div class="series-header"><h3>共享资料库</h3><button type="button" :disabled="busy" @click="editVersion()">新建共享设定</button></div>
          <button v-for="version in versions" :key="version.id" type="button" class="series-row" :disabled="busy" @click="read(version.id, false)">
            <strong>{{ version.entry.name }}</strong><span>{{ label(version) }}</span>
          </button>
        </section>
      </template>
    </div>
  </dialog>
  </Teleport>
</template>

<style scoped>
.series-dialog { width: min(640px, calc(100% - 24px)); max-height: calc(100% - 24px); overflow-y: auto; }
.series-body, .series-section, .series-form, .series-impact { display: grid; gap: 10px; min-width: 0; }
.series-header, .series-row, .series-impact-list li, .series-join, .series-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.series-header, .series-row, .series-impact-list li { justify-content: space-between; }
.series-header > div, .series-row strong { min-width: 0; overflow-wrap: anywhere; }
.series-section { border-top: 1px solid var(--rule); padding-top: 12px; }
.series-note, .series-header p, .series-row span { color: var(--pencil); font-size: 0.9em; }
.series-dialog :is(h3, h4, p) { margin: 0; overflow-wrap: anywhere; }
.series-dialog :is(h3, h4) { font-family: var(--song); }
.series-description { white-space: pre-wrap; line-height: 1.65; }
.series-row { text-align: start; min-height: 40px; }
.series-form > label, .series-join > label { display: grid; gap: 5px; }
.series-form > button, .series-section > button:not(.series-row) { justify-self: start; }
.series-form :is(input:not([type=radio]), textarea, select), .series-join select { color: var(--ink); background: var(--field); border: 1px solid var(--rule); padding: 6px 8px; border-radius: 4px; font: inherit; }
.series-dialog :is(button, summary, .series-impact label) { min-height: 36px; }
.series-impact { border: 1px solid var(--rule); padding: 10px; }
.series-impact label { display: flex; align-items: center; gap: 8px; }
.series-impact-list { margin: 0; padding: 0; }
.series-impact-list li + li { border-top: 1px solid var(--rule); padding-top: 5px; margin-top: 5px; }
.series-secondary { color: var(--pencil); }
@media (max-width: 600px) { .series-dialog button { min-height: 44px; } }
</style>
