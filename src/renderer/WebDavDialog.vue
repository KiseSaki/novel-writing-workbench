<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { TitledItem } from '../shared/library'
import type { DavCatalogItem, DavSettings, KeptCopy, SyncChoices, SyncPreview, SyncPullResult, SyncSelection } from '../shared/webdav'
import ConflictReview from '../shared/ConflictReview.vue'
import SavedCopies from '../shared/SavedCopies.vue'
import WorkSyncOptions from '../shared/WorkSyncOptions.vue'
import type { WorkSyncState } from '../shared/handoff'

const props = defineProps<{
  runAfterSave: (action: () => Promise<void>) => Promise<boolean>
  applyDownloaded: (token: string) => Promise<SyncPullResult>
}>()
const emit = defineEmits<{ status: [message: string]; closed: []; preference: [id: string, state: WorkSyncState] }>()
const workbench = window.workbench
const api = workbench.webdav
const dialog = ref<HTMLDialogElement>()
const heading = ref<HTMLElement>()
const itemField = ref<HTMLSelectElement>()
const screen = ref<'select' | 'settings' | 'preview' | 'report' | 'copies'>('select')
const copies = ref<KeptCopy[]>([])
const copiesWork = ref('')
let copiesBack: 'select' | 'preview' = 'select'
const from = ref<SyncSelection['from']>('local')
const selected = ref('')
const settings = ref<DavSettings>()
const form = ref({ endpoint: '', directory: '网文创作工作台', account: '', password: '' })
const local = ref<TitledItem[]>([])
const remote = ref<DavCatalogItem[]>([])
const preview = ref<SyncPreview>()
const choicesForConflict = ref<SyncChoices>({})
let conflictId: string | undefined
const busyText = ref('')
const running = ref(false)
const busy = computed(() => running.value || Boolean(busyText.value))
const error = ref('')
const optionsRevision = ref(0)
const feedback = ref('')
const report = ref<{ title: string; message: string; pending: boolean; syncedAt?: number }>()
let intent: SyncSelection | undefined
const choices = computed(() => from.value === 'local' ? local.value : remote.value)
const direction = computed(() => preview.value?.direction)
const canResolve = computed(() => preview.value?.conflict?.items.every(({ id }) => choicesForConflict.value[id]))
const work = computed(() => direction.value === 'download' ? preview.value?.remote : preview.value?.local ?? preview.value?.remote)
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function message(error: unknown) {
  return error instanceof Error ? error.message : 'WebDAV 操作未能完成。请重试。'
}

async function focusHeading() {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
}

async function request(label: string, action: () => Promise<void>) {
  if (busy.value) return
  busyText.value = label
  error.value = ''
  feedback.value = ''
  try { await action() } catch (cause) { error.value = message(cause) } finally { busyText.value = '' }
}

function editConnection() {
  const saved = settings.value
  form.value = {
    endpoint: saved?.endpoint ?? '', directory: saved?.directory ?? '网文创作工作台',
    account: saved?.account ?? '', password: '',
  }
  error.value = feedback.value = ''
  screen.value = 'settings'
  void focusHeading()
}

async function loadWorks() {
  if (from.value === 'local') {
    local.value = await workbench.listWorks()
  } else {
    remote.value = []
    remote.value = await api.catalog()
  }
  if (!choices.value.some(({ id }) => id === selected.value)) selected.value = ''
}

function open(workId?: string, fresh = false) {
  if (!dialog.value || busy.value || dialog.value.open) return
  if (fresh) {
    preview.value = report.value = undefined
    intent = undefined
    from.value = 'local'
    selected.value = workId ?? ''
  } else if (!intent && workId) {
    from.value = 'local'
    selected.value = workId
  }
  dialog.value.showModal()
  if (preview.value && intent) {
    screen.value = 'preview'
    void focusHeading()
    return
  }
  if (report.value) {
    screen.value = 'report'
    void focusHeading()
    return
  }
  return request('正在读取同步设置…', async () => {
    settings.value = await api.settings()
    if (!settings.value.hasPassword) editConnection()
    else {
      screen.value = 'select'
      await focusHeading()
      await loadWorks()
    }
  })
}

function close(event?: Event) {
  event?.preventDefault()
  if (busy.value) return
  form.value.password = ''
  if (screen.value === 'copies') {
    screen.value = copiesBack
    void focusHeading()
    return
  }
  if (screen.value === 'preview') {
    preview.value = undefined
    screen.value = 'select'
    void nextTick(() => itemField.value?.focus())
    return
  }
  if (screen.value === 'settings' && settings.value?.hasPassword) {
    backToWorks()
    return
  }
  dialog.value?.close()
}

function cancelKey(event: KeyboardEvent) {
  if (event.isComposing || event.repeat) return
  event.stopPropagation()
  close(event)
}

function saveConnection() {
  return request('正在验证 HTTPS、目录和条件写入…', async () => {
    settings.value = await api.configure({ ...form.value })
    form.value.password = ''
    from.value = 'local'
    selected.value = ''
    preview.value = report.value = undefined
    intent = undefined
    emit('status', '')
    await loadWorks()
    screen.value = 'select'
    feedback.value = 'HTTPS 连接已验证，专用目录可同步。'
    await focusHeading()
  })
}

function checkConnection() {
  return request('正在验证已保存的 HTTPS 连接…', async () => {
    await api.check()
    feedback.value = '已保存的连接通过 HTTPS、目录和条件写入验证。'
  })
}

function backToWorks() {
  form.value.password = ''
  report.value = undefined
  emit('status', '')
  screen.value = 'select'
  void focusHeading()
  return request(from.value === 'remote' ? '正在刷新远端作品…' : '正在读取本机作品…', loadWorks)
}

function choose(source: SyncSelection['from']) {
  if (busy.value || from.value === source) return
  from.value = source
  selected.value = ''
  return request(source === 'remote' ? '正在读取远端作品…' : '正在读取本机作品…', loadWorks)
}

function titleFor(item: DavCatalogItem) {
  if (!item.title) return `作品 · ${item.id}`
  return choices.value.filter(({ title }) => title === item.title).length > 1
    ? `${item.id} · ${item.title}` : item.title
}

function inspect(selection?: SyncSelection) {
  if (!selection) return
  return request('正在保存本机正文并核对远端稿…', async () => {
    if (!await props.runAfterSave(async () => {})) {
      throw new Error('当前编辑尚未保存。请处理保存状态后再预览。')
    }
    intent = selection
    showPreview(await api.preview(selection))
    report.value = undefined
    emit('status', '')
    screen.value = 'preview'
    await focusHeading()
  })
}

function showPreview(next: SyncPreview) {
  if (next.conflict?.id && next.conflict.id !== conflictId) {
    choicesForConflict.value = {}
    conflictId = next.conflict.id
  }
  preview.value = next
}

function showCopies(id: string, back: 'select' | 'preview') {
  return request('正在读取保留的稿件…', async () => {
    copies.value = await api.copies(id)
    copiesWork.value = id
    copiesBack = back
    screen.value = 'copies'
    await focusHeading()
  })
}

async function transfer() {
  const item = preview.value
  if (!item || (item.direction === 'paused' ? !canResolve.value : item.direction === 'none') || busy.value) return
  const title = work.value!.title
  running.value = true
  let complete = false
  let closed = false
  let result = ''
  let syncedAt: number | undefined
  let next: SyncPreview | undefined
  try {
    if (!await props.runAfterSave(async () => {})) {
      error.value = '当前编辑尚未保存。请处理保存状态后重新确认。'
      return
    }
    dialog.value?.close()
    closed = true
    emit('status', `《${title}》正在同步，可以继续写作。`)
    const choices = item.conflict && Object.fromEntries(Object.entries(choicesForConflict.value).map(([id, choice]) => [id, { ...choice }]))
    let receipt = await api.transfer(item.token, choices || undefined)
    if (receipt.kind === 'ready') receipt = await props.applyDownloaded(item.token)
    complete = receipt.kind === 'complete'
    result = receipt.message
    syncedAt = receipt.syncedAt
    next = receipt.preview
  } catch (cause) {
    if (!closed) error.value = message(cause)
    else result = message(cause)
  } finally {
    running.value = false
    if (closed) {
      preview.value = undefined
      if (next) showPreview(next)
      else report.value = { title, message: result, pending: !complete, syncedAt }
      optionsRevision.value++
      emit('status', `《${title}》${result}`)
    }
  }
}

defineExpose({ open, busy })
</script>

<template>
  <dialog ref="dialog" class="title-dialog sync-dialog" :class="{ 'with-conflict': screen === 'preview' && preview?.conflict }"
    aria-labelledby="sync-heading" @close="emit('closed')" @cancel="close" @keydown.esc="cancelKey">
    <header class="sync-header">
      <h2 id="sync-heading" ref="heading" tabindex="-1">{{ screen === 'settings' ? 'WebDAV 连接' : screen === 'report' ? '同步结果' : screen === 'copies' ? '保留的稿件' : 'WebDAV 同步' }}</h2>
      <button v-if="screen === 'select' && settings?.hasPassword" type="button" :disabled="busy" @click="editConnection">连接设置</button>
    </header>

    <form v-if="screen === 'settings'" class="new-work sync-form" @submit.prevent="saveConnection">
      <label>HTTPS 服务地址<input v-model="form.endpoint" type="url" maxlength="2048" required autocomplete="off" :disabled="busy" placeholder="https://…"></label>
      <label>专用目录<input v-model="form.directory" maxlength="100" required autocomplete="off" :disabled="busy"></label>
      <p class="sync-note">使用服务地址下的这层目录。目录不存在时，验证会尝试建立它。</p>
      <label>账户<input v-model="form.account" maxlength="256" required autocomplete="off" :disabled="busy"></label>
      <label>应用密码<input v-model="form.password" type="password" maxlength="4096" :required="!settings?.hasPassword"
        autocomplete="off" :disabled="busy" :placeholder="settings?.hasPassword ? '留空沿用已保存的密码' : ''"></label>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="close()">{{ settings?.hasPassword ? '返回选书' : '关闭' }}</button>
        <button v-if="settings?.hasPassword" type="button" :disabled="busy" @click="checkConnection">复验已保存的连接</button>
        <button class="primary" type="submit" :disabled="busy">保存并验证</button>
      </div>
    </form>

    <template v-else-if="screen === 'select'">
      <p class="sync-destination">{{ settings?.directory }}</p>
      <p class="sync-note">每次只同步你选中的作品。远端服务可读取作品的目录、正文、大纲、人物档案、世界设定、引用与出处、已归属灵感、作品策划、场景卡、章节写作状态、写作目标、写作记录及秘密资料（含作者答案、读者线索与人物知情）、已完成的自动规则审查、作者处置、停笔便签、案头资料（参考草稿、词典、短语）、待补记录和弃稿。案头在当前设备上打开，章稿光标由本机记录。</p>
      <div class="sync-sources" role="group" aria-label="选书来源">
        <button type="button" :aria-pressed="from === 'local'" :disabled="busy" @click="choose('local')">本机作品</button>
        <button type="button" :aria-pressed="from === 'remote'" :disabled="busy" @click="choose('remote')">远端作品</button>
      </div>
      <label class="sync-picker">选择作品
        <select ref="itemField" v-model="selected" :disabled="busy || !choices.length">
          <option value="" disabled>{{ choices.length ? '请选择一部作品' : '没有可选作品' }}</option>
          <option v-for="item in choices" :key="item.id" :value="item.id">{{ titleFor(item) }}</option>
        </select>
      </label>
      <WorkSyncOptions v-if="from === 'local' && selected" :work-id="selected" :disabled="busy" :revision="optionsRevision"
        :read="api.state" :save="api.setAutomatic" @change="(id, state) => emit('preference', id, state)" />
      <p v-if="from === 'remote' && remote.some((item) => !item.title)" class="sync-note">
        部分作品按 UUID 显示。选中后可预览书名和卷章。
      </p>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="close()">关闭</button>
        <button v-if="from === 'local' && selected" type="button" :disabled="busy" @click="showCopies(selected, 'select')">查看保留的稿件</button>
        <button v-if="from === 'remote'" type="button" :disabled="busy" @click="request('正在刷新远端作品…', loadWorks)">刷新远端</button>
        <button class="primary" type="button" :disabled="busy || !selected" @click="inspect({ id: selected, from })">预览同步</button>
      </div>
    </template>

    <template v-else-if="screen === 'preview' && preview">
      <div class="sync-preview">
        <h3 v-if="work">{{ work.title }}</h3>
        <p v-if="direction === 'upload' || direction === 'download' || direction === 'merge'" class="sync-direction">
          {{ direction === 'upload' ? '本机 → 远端' : direction === 'download' ? '远端 → 本机' : '合并两端改动' }}
        </p>
        <p v-else class="sync-direction">{{ direction === 'paused' ? '同步已暂停' : '已一致' }}</p>
        <p v-if="work && (direction === 'upload' || direction === 'download')" class="sync-note">
          {{ work.volumes }} 卷 · {{ work.chapters }} 章 · {{ settings?.directory }}
        </p>
        <p v-if="preview.message" :class="direction === 'paused' ? 'form-error' : 'sync-note'" role="status">{{ preview.message }}</p>
        <dl v-if="direction === 'paused' && !preview.conflict && preview.local && preview.remote" class="sync-versions">
          <dt>本机</dt><dd>《{{ preview.local.title }}》 · {{ preview.local.volumes }} 卷 · {{ preview.local.chapters }} 章</dd>
          <dt>远端</dt><dd>《{{ preview.remote.title }}》 · {{ preview.remote.volumes }} 卷 · {{ preview.remote.chapters }} 章</dd>
        </dl>
        <p v-if="preview.syncedAt" class="sync-note">上次同步 {{ time.format(preview.syncedAt) }}</p>
      </div>
      <ConflictReview v-if="preview.conflict" :key="preview.conflict.id" v-model="choicesForConflict" :items="preview.conflict.items" :busy="busy" />
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="close()">返回选书</button>
        <button v-if="direction === 'paused' && preview.local" type="button" :disabled="busy" @click="showCopies(preview.local.id, 'preview')">查看保留的稿件</button>
        <button v-if="direction === 'upload' || direction === 'download' || direction === 'merge'" class="primary" type="button" :disabled="busy" @click="transfer">
          {{ direction === 'upload' ? '确认上传' : direction === 'download' ? '确认下载' : '确认合并并同步' }}
        </button>
        <button v-if="direction === 'paused'" type="button" :disabled="busy" @click="inspect(intent)">重新预览</button>
        <button v-if="preview.conflict" type="button" class="primary" :disabled="busy || !canResolve" @click="transfer">确认裁决并同步</button>
      </div>
    </template>

    <template v-else-if="screen === 'copies'">
      <SavedCopies v-if="copies.length" :entries="copies" :work-id="copiesWork" :load="api.copy" />
      <p v-else class="sync-note">此作品还没有保留的稿件。</p>
      <div class="dialog-actions"><button type="button" @click="close()">返回</button></div>
    </template>

    <template v-else-if="screen === 'report' && report">
      <div class="sync-preview">
        <h3>{{ report.title }}</h3>
        <p :class="report.pending ? 'form-error' : 'sync-note'" role="status">{{ report.message }}</p>
        <p v-if="report.syncedAt" class="sync-note">上次同步 {{ time.format(report.syncedAt) }}</p>
      </div>
      <div class="dialog-actions">
        <button type="button" :disabled="busy" @click="close()">关闭</button>
        <button type="button" :disabled="busy" @click="backToWorks">返回选书</button>
        <button v-if="report.pending" class="primary" type="button" :disabled="busy" @click="inspect(intent)">重新预览</button>
      </div>
    </template>

    <p v-if="busyText" class="sync-note" role="status">{{ busyText }}</p>
    <p v-if="feedback" class="sync-feedback" role="status">{{ feedback }}</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
  </dialog>
</template>

<style scoped>
.sync-dialog { width: min(100% - 32px, 540px); max-height: calc(100dvh - 32px); overflow: auto; }
.sync-dialog.with-conflict { width: min(100% - 32px, 940px); }
.with-conflict .dialog-actions { position: sticky; bottom: 0; padding-block: 8px; background: var(--paper); border-top: 1px solid var(--rule); }
.sync-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.sync-header h2 { margin: 0; }
.sync-header h2:focus { outline: none; }
.sync-form { gap: 12px; margin-top: 16px; }
.sync-form label, .sync-picker { display: grid; gap: 6px; color: var(--pencil); font-size: 14px; }
.sync-form input { width: 100%; }
.sync-note, .sync-feedback { color: var(--pencil); font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.sync-feedback { color: var(--annotation); }
.sync-form .sync-note { margin: -5px 0 0; }
.sync-destination { margin: 12px 0 0; font-weight: 600; overflow-wrap: anywhere; }
.sync-sources { display: flex; flex-wrap: wrap; gap: 4px; border-bottom: 1px solid var(--rule); margin-bottom: 12px; }
.sync-sources button { border-radius: 0; border-bottom: 2px solid transparent; }
.sync-sources button[aria-pressed="true"] { color: var(--annotation); border-bottom-color: var(--annotation); font-weight: 650; }
.sync-picker select { min-height: 44px; width: 100%; padding: 8px; font: inherit; color: var(--ink); background: var(--field); border: 1px solid var(--rule); border-radius: 4px; }
.sync-preview { margin-top: 12px; padding: 12px 0 12px 16px; border-inline-start: 2px solid var(--annotation); overflow-wrap: anywhere; }
.sync-preview h3 { margin: 0; font: 700 clamp(21px, 5vw, 28px)/1.4 var(--song); }
.sync-direction { margin: 6px 0 0; color: var(--annotation); font-weight: 700; letter-spacing: .04em; }
.sync-preview p:last-child { margin-bottom: 0; }
.sync-versions { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 12px; margin: 12px 0 0; font-size: 14px; }
.sync-versions dt { color: var(--pencil); }
.sync-versions dd { margin: 0; }
.dialog-actions { flex-wrap: wrap; }
</style>
