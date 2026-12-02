<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { TitledItem } from '../shared/library'
import type { DavCatalogItem, DavSettings, KeptCopy, SyncChoices, SyncSelection } from '../shared/webdav'
import ConflictReview from '../shared/ConflictReview.vue'
import { local, message } from './device'
import type { MobileSync, MobilePreview } from './sync'
import SavedCopies from '../shared/SavedCopies.vue'
import WorkSyncOptions from '../shared/WorkSyncOptions.vue'
import type { WorkSyncState } from '../shared/handoff'

const props = defineProps<{ service: MobileSync; works: TitledItem[]; workId?: string }>()
const emit = defineEmits<{ back: []; imported: [id: string]; preference: [id: string, state: WorkSyncState] }>()
const optionsRevision = ref(0)
const readSyncState = (id: string) => props.service.state(id)
const setAutomatic = (id: string, enabled: boolean) => props.service.setAutomatic(id, enabled)
const form = ref({ endpoint: '', directory: '网文创作工作台', account: '', password: '' })
const configured = ref(false)
const mode = ref<'main' | 'settings' | 'copies'>('main')
const busy = ref(false)
const feedback = ref('')
const pending = ref(false)
const busyLabel = ref('')
const localId = ref(props.workId ?? (props.works.length === 1 ? props.works[0].id : ''))
const catalog = ref<DavCatalogItem[]>()
const remoteId = ref('')
const selection = ref<SyncSelection>()
const preview = ref<MobilePreview>()
const choices = ref<SyncChoices>({})
let conflictId: string | undefined
const canResolve = computed(() => preview.value?.conflict?.items.every(({ id }) => choices.value[id]))
const previewHeading = ref<HTMLHeadingElement>()
const entries = ref<KeptCopy[]>([])
const currentId = computed(() => selection.value?.id ?? localId.value)
const directionLabel = computed(() => {
  if (preview.value?.direction === 'upload') return '本机 → WebDAV'
  if (preview.value?.direction === 'download') return 'WebDAV → 本机'
  if (preview.value?.direction === 'merge') return '合并两端改动'
  return preview.value?.direction === 'none' ? '两端已一致' : '同步已暂停'
})

function settings(value: DavSettings) {
  form.value = { endpoint: value.endpoint, directory: value.directory, account: value.account, password: '' }
  configured.value = value.hasPassword
}

async function act(label: string, action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  feedback.value = ''
  pending.value = false
  busyLabel.value = label
  try { await action() }
  catch (error) {
    feedback.value = message(error, '未能完成操作，请稍后重试。')
    pending.value = true
  } finally { busy.value = false }
}

async function loadCopies() {
  entries.value = currentId.value ? (await local.divergences(currentId.value)).entries : []
}

onMounted(() => void act('正在读取连接…', async () => {
  settings(await props.service.settings())
  if (!configured.value) mode.value = 'settings'
  await loadCopies()
}))

const saveSettings = () => act('正在验证目录、强 ETag 和条件写入…', async () => {
  try {
    settings(await props.service.configure({ ...form.value }))
    mode.value = 'main'
    preview.value = undefined
    selection.value = undefined
    catalog.value = undefined
    remoteId.value = ''
    optionsRevision.value++
    feedback.value = '已验证连接并保存到本机。'
  } finally { form.value.password = '' }
})

const refreshCatalog = () => act('正在读取远端目录…', async () => {
  preview.value = undefined
  selection.value = undefined
  catalog.value = await props.service.catalog()
  remoteId.value = ''
  await loadCopies()
})

function changeLocal() {
  preview.value = undefined
  selection.value = undefined
  entries.value = []
  void act('正在读取本机记录…', loadCopies)
}

function inspect(id: string, from: SyncSelection['from']) {
  if (!id) return
  void act('正在预览所选作品…', async () => {
    preview.value = undefined
    selection.value = { id, from }
    entries.value = []
    showPreview(await props.service.preview(selection.value))
    optionsRevision.value++
    await loadCopies()
    await focusPreview()
  })
}

function showPreview(next: MobilePreview) {
  if (next.conflict?.id && next.conflict.id !== conflictId) {
    choices.value = {}
    conflictId = next.conflict.id
  }
  preview.value = next
}

async function focusPreview() {
  await nextTick()
  previewHeading.value?.focus({ preventScroll: true })
  previewHeading.value?.scrollIntoView({ block: 'start' })
}

const transfer = () => act('正在传输并核对作品…', async () => {
  const current = preview.value
  const chosen = selection.value
  if (!current || !chosen) return
  preview.value = undefined
  const result = await props.service.transfer(current.token, current.conflict ? choices.value : undefined)
  optionsRevision.value++
  pending.value = result.kind === 'pending'
  feedback.value = result.message
  if (result.updated || result.kind === 'complete' && current.direction === 'download') {
    localId.value = chosen.id
    emit('imported', chosen.id)
  }
  if (result.preview) {
    showPreview(result.preview)
    await loadCopies()
    await focusPreview()
  }
})

function back() {
  if (busy.value) return
  if (mode.value === 'copies' || mode.value === 'settings' && configured.value) mode.value = 'main'
  else emit('back')
}

defineExpose({ back })
</script>

<template>
  <section class="reading-page" aria-label="作品同步">
    <nav class="page-bar" aria-label="页面操作">
      <button type="button" class="back-button" :disabled="busy" @click="back"><span aria-hidden="true">‹</span> {{ mode === 'main' ? (workId ? '目录' : '书架') : '返回' }}</button>
      <button v-if="mode === 'main'" type="button" class="quiet-button" :disabled="busy" @click="mode = 'settings'">连接设置</button>
    </nav>
    <div v-if="mode === 'copies'" class="page-sheet">
      <header class="page-heading"><h1>保留的稿件</h1></header>
      <SavedCopies :entries="entries" :work-id="currentId" :load="local.divergence" />
    </div>
    <div v-else class="page-sheet">
      <header class="page-heading">
        <h1>{{ mode === 'settings' ? 'WebDAV 连接' : '同步作品' }}</h1>
        <p v-if="mode === 'settings'">填写 HTTPS 服务和一层专用目录。</p>
      </header>
      <p v-if="busy" class="sync-feedback" role="status">{{ busyLabel }}</p>
      <p v-else-if="feedback" class="sync-feedback" :class="{ error: pending }" role="status">{{ feedback }}<span v-if="pending && selection"> · 待同步</span></p>
      <form v-if="mode === 'settings'" class="settings-form" @submit.prevent="saveSettings">
        <label for="dav-endpoint">HTTPS 服务地址</label>
        <input id="dav-endpoint" v-model="form.endpoint" type="url" inputmode="url" required placeholder="https://dav.example.com/" autocomplete="off" autocapitalize="off" :disabled="busy">
        <label for="dav-directory">专用目录</label>
        <input id="dav-directory" v-model="form.directory" required maxlength="100" autocomplete="off" :disabled="busy">
        <label for="dav-account">账户</label>
        <input id="dav-account" v-model="form.account" required autocomplete="off" autocapitalize="off" :disabled="busy">
        <label for="dav-password">应用密码</label>
        <input id="dav-password" v-model="form.password" type="password" :required="!configured" :placeholder="configured ? '留空可沿用已保存的密码' : ''" autocomplete="off" :disabled="busy">
        <button type="submit" class="ink-button" :disabled="busy">验证并保存</button>
      </form>
      <template v-else>
        <div v-if="preview" class="transfer-preview" aria-labelledby="preview-heading">
          <h2 id="preview-heading" ref="previewHeading" tabindex="-1">{{ directionLabel }}</h2>
          <dl>
            <template v-if="preview.local"><dt>本机稿</dt><dd>{{ preview.local.title }} · {{ preview.local.volumes }} 卷 · {{ preview.local.chapters }} 章</dd></template>
            <template v-if="preview.remote"><dt>远端稿</dt><dd>{{ preview.remote.title }} · {{ preview.remote.volumes }} 卷 · {{ preview.remote.chapters }} 章</dd></template>
            <dt>作品 UUID</dt><dd class="uuid">{{ selection?.id }}</dd>
          </dl>
          <p v-if="preview.firstUpload" class="first-upload">首次上传会把所选作品的目录、正文、留存版本、大纲、人物档案、世界设定、引用与出处、已归属灵感、作品策划、场景卡、章节写作状态、写作目标、写作记录、待补记录和弃稿发送到配置的服务。服务提供方能读取这些内容。</p>
          <p v-if="preview.direction === 'upload' || preview.direction === 'merge' || preview.conflict" class="first-upload">服务提供方能读取上传的秘密资料（作者答案、读者线索与人物知情）、已完成的自动规则审查、作者处置和案头资料（参考草稿、词典、短语）。案头在当前设备上打开，章稿光标由本机记录。</p>
          <p v-if="preview.message" role="status">{{ preview.message }}</p>
          <p v-if="preview.syncedAt" class="metadata">上次确认 {{ new Date(preview.syncedAt).toLocaleString('zh-CN') }}</p>
          <ConflictReview v-if="preview.conflict" :key="preview.conflict.id" v-model="choices" :items="preview.conflict.items" :busy="busy" compact />
          <button v-if="preview.direction === 'upload' || preview.direction === 'download' || preview.direction === 'merge'"
            class="ink-button" type="button" :disabled="busy" @click="transfer">{{ preview.direction === 'upload' ? '确认上传' : preview.direction === 'download' ? '确认下载' : '确认合并并同步' }}</button>
          <button v-if="preview.conflict" type="button" class="ink-button" :disabled="busy || !canResolve" @click="transfer">确认裁决并同步</button>
        </div>
        <button v-if="entries.length" type="button" :disabled="busy" @click="mode = 'copies'">查看保留的稿件（{{ entries.length }}）</button>
        <section class="sync-section" aria-labelledby="local-books">
          <h2 id="local-books">本机作品</h2>
          <template v-if="works.length">
            <label for="local-book" class="visually-hidden">选择本机作品</label>
            <select id="local-book" v-model="localId" :disabled="busy" @change="changeLocal">
              <option disabled value="">选择一部作品</option>
              <option v-for="work in works" :key="work.id" :value="work.id">{{ work.title }}</option>
            </select>
            <button type="button" class="ink-button" :disabled="busy || !localId" @click="inspect(localId, 'local')">预览同步</button>
          </template>
          <p v-else class="empty-line">书架还没有本机作品。</p>
          <WorkSyncOptions v-if="localId" :work-id="localId" :disabled="busy" :revision="optionsRevision"
            :read="readSyncState" :save="setAutomatic" @change="(id, state) => emit('preference', id, state)" />
        </section>
        <section class="sync-section" aria-labelledby="remote-books">
          <h2 id="remote-books">远端作品</h2>
          <button type="button" :disabled="busy" @click="refreshCatalog">{{ catalog ? '刷新远端目录' : '读取远端目录' }}</button>
          <p v-if="catalog && !catalog.length" class="empty-line">专用目录里还没有作品。</p>
          <ul v-else-if="catalog" class="rule-list">
            <li v-for="work in catalog" :key="work.id">
              <button type="button" class="book-row" :disabled="busy" :aria-pressed="remoteId === work.id" @click="remoteId = work.id; inspect(work.id, 'remote')">
                <span>{{ work.title || '按 UUID 预览作品' }}</span><small class="uuid">{{ work.id }}</small>
              </button>
            </li>
          </ul>
        </section>
      </template>
    </div>
  </section>
</template>
