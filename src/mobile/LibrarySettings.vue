<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import { libraryFiles, message } from './device'
import type { BackupPreview, BackupStatus } from './device'

const props = defineProps<{ restore: (token: string) => Promise<{ protection: string }> }>()
const emit = defineEmits<{ back: []; restored: [] }>()
const heading = ref<HTMLElement>()
const status = ref<BackupStatus>({ daily: [], protection: [] })
const preview = ref<BackupPreview>()
const busy = ref(false)
const error = ref('')
const notice = ref('')
const when = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  error.value = ''
  try { await action() }
  catch (failure) { error.value = message(failure, '暂时无法处理书库备份，请重试。') }
  finally { busy.value = false }
}

async function focusHeading() {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
}

async function refresh() { status.value = await libraryFiles.status() }

const saveBackup = () => run(async () => {
  if (await libraryFiles.saveBackup()) notice.value = '书库备份已保存。'
})

const selectBackup = (name?: string) => run(async () => {
  const selected = name ? await libraryFiles.previewSaved(name) : await libraryFiles.chooseBackup()
  if (!selected) return
  preview.value = selected
  await focusHeading()
})

const cancel = () => run(async () => {
  await libraryFiles.cancelRestore()
  preview.value = undefined
  await focusHeading()
})

const confirm = () => run(async () => {
  if (!preview.value) return
  await props.restore(preview.value.token)
  emit('restored')
  preview.value = undefined
  notice.value = '书库已恢复。自动同步已关闭。恢复前的书库可从下方副本找回。'
  await focusHeading()
  await refresh()
})

function back() {
  if (busy.value) return
  if (preview.value) void cancel()
  else emit('back')
}

function localName(name: string) {
  if (!name.startsWith('恢复前-')) return name.slice(0, -'.sqlite'.length)
  return when.format(Number(name.slice(4, 17)))
}

onMounted(() => run(refresh))
defineExpose({ back })
</script>

<template>
  <section class="reading-page" aria-label="书库设置">
    <nav class="page-bar" aria-label="页面操作">
      <button type="button" class="back-button" :disabled="busy" @click="back"><span aria-hidden="true">‹</span> {{ preview ? '书库设置' : '书架' }}</button>
    </nav>
    <div class="page-sheet">
      <header class="page-heading">
        <h1 ref="heading" tabindex="-1">{{ preview ? '恢复预览' : '书库设置' }}</h1>
      </header>
      <p v-if="error" class="sync-feedback error" role="alert">{{ error }}</p>
      <p v-if="notice" class="sync-feedback" role="status">{{ notice }}</p>
      <div v-if="preview" class="transfer-preview backup-preview">
        <dl>
          <dt>备份文件</dt><dd class="backup-filename">{{ preview.name }}</dd>
          <dt>书库内容</dt><dd>{{ preview.works }} 部作品 · {{ preview.chapters }} 章<span v-if="preview.drafts"> · {{ preview.drafts }} 份待恢复草稿</span></dd>
          <dt>备份时间</dt><dd>{{ when.format(preview.savedAt) }}</dd>
        </dl>
        <p>恢复会替换当前整个书库。工作台会先保留一份可恢复的本机副本。</p>
        <div class="actions">
          <button type="button" :disabled="busy" @click="cancel">取消</button>
          <button type="button" class="ink-button" :disabled="busy" @click="confirm">{{ busy ? '正在处理…' : '确认替换书库' }}</button>
        </div>
      </div>
      <template v-else>
        <div class="sync-section actions">
          <button type="button" class="ink-button" :disabled="busy" @click="saveBackup">手动备份书库</button>
          <button type="button" :disabled="busy" @click="selectBackup()">从文件恢复</button>
        </div>
        <section class="sync-section">
          <h2>每日备份</h2>
          <p class="metadata">首次改稿前备份，最多保留七份。</p>
          <p v-if="status.warning" class="sync-feedback error" role="alert">{{ status.warning }}</p>
          <ul v-if="status.daily.length" class="rule-list">
            <li v-for="name in status.daily" :key="name">
              <button type="button" class="book-row" :disabled="busy" @click="selectBackup(name)"><span>{{ localName(name) }}</span><span class="row-arrow" aria-hidden="true">›</span></button>
            </li>
          </ul>
          <p v-else-if="!busy" class="empty-line">暂无每日备份。</p>
        </section>
        <section class="sync-section">
          <h2>恢复前副本</h2>
          <ul v-if="status.protection.length" class="rule-list">
            <li v-for="name in status.protection" :key="name">
              <button type="button" class="book-row" :disabled="busy" @click="selectBackup(name)"><span>{{ localName(name) }}</span><span class="row-arrow" aria-hidden="true">›</span></button>
            </li>
          </ul>
          <p v-else-if="!busy" class="empty-line">暂无恢复前副本。</p>
        </section>
      </template>
    </div>
  </section>
</template>
