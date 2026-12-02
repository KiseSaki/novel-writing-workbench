<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { replacementText, reviewSelection, roles } from './collaboration'
import type { CollaborationApi, PinnedChapter, ReviewDetails, ReviewRole, ReviewSession, Suggestion } from './collaboration'
import { reviewConnection, reviewDeviceId } from './collaboration-session'

const props = defineProps<{
  api: CollaborationApi
  localWork?: { id: string; title: string; chapterId: string }
  runAfterSave?: (action: () => Promise<void>) => Promise<boolean>
}>()
const emit = defineEmits<{ closed: []; applied: [chapterId: string, warning?: string] }>()
const dialog = ref<HTMLDialogElement>()
const lines = ref<HTMLTextAreaElement>()
const endpoint = ref('')
const token = ref('')
const busy = ref(false)
const notice = ref('')
const error = ref('')
const session = shallowRef<ReviewSession>()
const details = shallowRef<ReviewDetails>()
const pinned = shallowRef<PinnedChapter>()
const workId = ref('')
const wantedChapter = ref('')
const selection = ref({ start: 0, end: 0 })
const replacement = ref('')
const confirm = shallowRef<Suggestion>()
const isAuthorHere = computed(() => session.value?.author && props.localWork?.id && workId.value === props.localWork.id &&
  (!details.value || details.value.work.role === 'author'))
const workOptions = computed(() => {
  const works = session.value?.works ?? []
  const local = props.localWork
  return local && session.value?.author && !works.some(({ id }) => id === local.id)
    ? [...works, { id: local.id, title: local.title, role: 'author' as const }] : works
})
const original = computed(() => pinned.value && reviewSelection(pinned.value.body, selection.value.start, selection.value.end))
const states = { pending: '待采纳', applying: '待设备确认', accepted: '已采纳' }
const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

function clearChapter() {
  pinned.value = undefined
  wantedChapter.value = ''
  replacement.value = ''
  selection.value = { start: 0, end: 0 }
}

function clearWork() {
  details.value = undefined
  workId.value = ''
  confirm.value = undefined
  clearChapter()
}

function close(event?: Event) {
  event?.preventDefault()
  if (!busy.value) dialog.value?.close()
}

function closed() {
  clearWork()
  session.value = undefined
  token.value = ''
  emit('closed')
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() }
  catch (failure) {
    const message = failure instanceof Error ? failure.message : (failure as { message?: string })?.message
    error.value = message || '协作暂时无法完成，请重试。'
    if (message === '当前身份没有这项作品权限。') {
      clearWork()
      if (reviewConnection.value) {
        try { session.value = await props.api.request(reviewConnection.value, 'session', {}) }
        catch { session.value = undefined }
      }
    }
    if (message === '协作凭据无效，请重新连接。') disconnect()
  } finally { busy.value = false }
}

async function loadWork(id: string) {
  clearWork()
  if (!id || !reviewConnection.value) return
  workId.value = id
  if (session.value?.works.some((work) => work.id === id)) {
    details.value = await props.api.request(reviewConnection.value, 'work', { workId: id })
    wantedChapter.value = details.value.chapters.find(({ id }) => id === props.localWork?.chapterId)?.id ??
      details.value.chapters[0]?.id ?? ''
  }
}

async function connect() {
  const connection = { endpoint: endpoint.value.trim(), token: token.value.trim() }
  const connected = await props.api.request(connection, 'session', {})
  reviewConnection.value = connection
  token.value = ''
  session.value = connected
  const local = props.localWork?.id
  await loadWork(workOptions.value.find(({ id }) => id === local)?.id ?? workOptions.value[0]?.id ?? '')
}

function disconnect() {
  reviewConnection.value = undefined
  session.value = undefined
  token.value = ''
  clearWork()
}

function open() {
  if (!dialog.value || dialog.value.open) return
  clearWork()
  error.value = ''
  notice.value = ''
  dialog.value.showModal()
  if (reviewConnection.value) {
    endpoint.value = reviewConnection.value.endpoint
    token.value = reviewConnection.value.token
    void run(connect).finally(() => { token.value = '' })
  }
}

function refresh() {
  return run(async () => {
    if (!reviewConnection.value) return
    const selected = workId.value
    session.value = await props.api.request(reviewConnection.value, 'session', {})
    await loadWork(workOptions.value.find(({ id }) => id === selected)?.id ?? workOptions.value[0]?.id ?? '')
  })
}

function publish() {
  return run(async () => {
    if (!isAuthorHere.value || !reviewConnection.value) return
    const connection = reviewConnection.value
    details.value = await props.api.publish(connection, workId.value)
    session.value = await props.api.request(connection, 'session', {})
    clearChapter()
    wantedChapter.value = details.value.chapters.find(({ id }) => id === props.localWork?.chapterId)?.id ??
      details.value.chapters[0]?.id ?? ''
    notice.value = '正式稿固定版已发布。'
  })
}

function grant(personId: string, event: Event) {
  const element = event.target as HTMLSelectElement
  const next = element.value as ReviewRole | ''
  element.value = details.value?.grants?.find(({ id }) => id === personId)?.role ?? ''
  return run(async () => {
    if (!reviewConnection.value) return
    details.value = await props.api.request(reviewConnection.value, 'grant', { workId: workId.value, personId, role: next || null })
    notice.value = next ? '作品权限已更新。' : '已撤销此人的作品权限。'
  })
}

function readChapter() {
  return run(async () => {
    if (!reviewConnection.value || !wantedChapter.value) return
    const chapterId = wantedChapter.value
    clearChapter()
    wantedChapter.value = chapterId
    pinned.value = await props.api.request(reviewConnection.value, 'chapter', { workId: workId.value, chapterId })
    await nextTick()
    if (lines.value) lines.value.scrollTop = 0
  })
}

function trackSelection() {
  if (lines.value) selection.value = { start: lines.value.selectionStart, end: lines.value.selectionEnd }
}

function suggest() {
  return run(async () => {
    const chapter = pinned.value
    if (!reviewConnection.value || !chapter || !original.value) return
    details.value = await props.api.request(reviewConnection.value, 'suggest', { workId: workId.value,
      chapterId: chapter.id, version: chapter.version, ...selection.value, replacement: replacementText(replacement.value) })
    replacement.value = ''
    selection.value = { start: 0, end: 0 }
    lines.value?.setSelectionRange(0, 0)
    notice.value = '建议已送交作者。'
  })
}

function adopt() {
  return run(async () => {
    const connection = reviewConnection.value, selected = confirm.value
    if (!connection || !selected || !props.runAfterSave) return
    const id = workId.value
    let result: Awaited<ReturnType<CollaborationApi['adopt']>> | undefined
    let failed: unknown
    const ready = await props.runAfterSave(async () => {
      try { result = await props.api.adopt(connection, id, selected.id, reviewDeviceId()) }
      catch (failure) { failed = failure }
    })
    if (failed) throw failed
    if (!ready || !result) throw new Error('当前正文或资料尚未保存，请回到写作完成保存后重试。')
    confirm.value = undefined
    if (result.kind === 'saved') {
      emit('applied', result.chapterId, result.warning)
      notice.value = result.pending ? '本机正文已保存。请在此设备再次确认，将采纳状态同步到协作服务。' :
        '已采纳。采纳前正文可在章节历史找回。'
    } else if (result.kind === 'conflict') {
      error.value = '本机章节与建议所据固定稿已不同，无法安全定位。正式稿保持原样。'
    } else {
      notice.value = '这条建议已经采纳。'
    }
    try { details.value = await props.api.request(connection, 'work', { workId: id }) }
    catch (failure) { if (result.kind !== 'saved') throw failure }
  })
}

defineExpose({ open, busy })
</script>

<template>
  <dialog ref="dialog" class="review-desk" aria-label="协作审阅" @cancel="close" @close="closed">
    <header class="review-head"><h2>协作审阅</h2><button type="button" :disabled="busy" @click="close()">关闭审阅</button></header>
    <p v-if="error" class="review-error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="busy" class="review-meta" role="status">正在处理…</p>
    <form v-if="!session" class="review-connect" @submit.prevent="run(connect)">
      <label>协作服务 HTTPS 地址<input v-model="endpoint" type="url" required autocomplete="off" :disabled="busy"></label>
      <label>身份密钥<input v-model="token" type="password" required autocomplete="off" :disabled="busy"></label>
      <button class="review-primary" type="submit" :disabled="busy">连接审阅</button>
    </form>
    <template v-else>
      <div class="review-toolbar">
        <p>当前身份 <strong>{{ session.identity.name }}</strong></p>
        <button type="button" :disabled="busy" @click="refresh">刷新授权和建议</button>
        <button type="button" :disabled="busy" @click="disconnect">切换身份</button>
      </div>
      <label v-if="workOptions.length">协作作品
        <select :value="workId" :disabled="busy" @change="run(() => loadWork(($event.target as HTMLSelectElement).value))">
          <option value="">选择作品</option>
          <option v-for="work in workOptions" :key="work.id" :value="work.id">{{ work.title }}</option>
        </select>
      </label>
      <p v-else class="review-meta">当前身份没有获准的协作作品。</p>
      <div v-if="isAuthorHere" class="review-toolbar">
        <p class="review-meta">将本作品已保存的章题和正文发布为可审阅的固定稿。</p>
        <button type="button" :disabled="busy" @click="publish">发布本作品固定稿</button>
      </div>
      <template v-if="details">
        <section v-if="details.work.role === 'author'" class="review-section" aria-label="作品授权">
          <h3>作品授权</h3>
          <p v-if="!details.people?.length" class="review-meta">服务还没有可授权的协作身份。</p>
          <div v-for="person in details.people" :key="person.id" class="review-grant">
            <label>{{ person.name }}
              <select :aria-label="`${person.name}的作品权限`" :disabled="busy"
                :value="details.grants?.find(({ id }) => id === person.id)?.role ?? ''" @change="grant(person.id, $event)">
                <option value="">无授权</option>
                <option v-for="(label, role) in roles" :key="role" :value="role">{{ label }}</option>
              </select>
            </label>
          </div>
        </section>
        <section class="review-section" aria-label="固定稿">
          <h3>固定稿</h3>
          <div v-if="details.chapters.length" class="review-toolbar">
            <label>审阅章节
              <select v-model="wantedChapter" :disabled="busy" @change="pinned = undefined">
                <option v-for="item in details.chapters" :key="item.id" :value="item.id">{{ item.volume }} / {{ item.title }}</option>
              </select>
            </label>
            <button type="button" :disabled="busy || !wantedChapter" @click="readChapter">打开固定章节</button>
          </div>
          <p v-else class="review-meta">尚无可审阅的章节。</p>
          <template v-if="pinned">
            <p class="review-meta">{{ pinned.title }} · 修订 {{ pinned.revision }} · {{ formatTime.format(pinned.publishedAt) }}</p>
            <label>{{ details.work.role === 'review' ? '固定正文（选中要替换的文字）' : '固定正文' }}
              <textarea ref="lines" :value="pinned.body" readonly rows="6" @select="trackSelection"
                @keyup="trackSelection" @pointerup="trackSelection"></textarea>
            </label>
            <form v-if="details.work.role === 'review'" class="review-compose" @submit.prevent="suggest">
              <p v-if="original" class="review-meta">已选 {{ original.length }} 个字符</p>
              <label>建议替换为<textarea v-model="replacement" :disabled="busy || !original" maxlength="160000" rows="3"></textarea></label>
              <button type="submit" class="review-primary" :disabled="busy || !original">提交署名建议</button>
            </form>
          </template>
        </section>
        <section class="review-section" aria-label="修改建议">
          <h3>修改建议</h3>
          <p v-if="!details.suggestions.length" class="review-meta">本作品还没有建议。</p>
          <details v-for="item in details.suggestions" :key="item.id" class="review-suggestion">
            <summary>{{ item.chapterTitle }} · {{ item.author.name }} · {{ states[item.status] }}</summary>
            <p class="review-meta">固定版本 {{ item.version }} · 修订 {{ item.revision }} · 第 {{ item.line }} 行 · {{ formatTime.format(item.createdAt) }}</p>
            <div class="review-compare">
              <section><h4>所据原文</h4><pre>{{ item.original }}</pre></section>
              <section><h4>建议替换为</h4><pre>{{ item.replacement || '（删除原文）' }}</pre></section>
            </div>
            <p v-if="item.acceptedAt" class="review-meta">采纳于 {{ formatTime.format(item.acceptedAt) }}</p>
            <div v-if="isAuthorHere && runAfterSave && item.status !== 'accepted'">
              <template v-if="confirm?.id === item.id">
                <p>确认替换正式稿所据原文？采纳前正文会存入章节历史。</p>
                <div class="review-toolbar">
                  <button type="button" :disabled="busy" @click="confirm = undefined">取消采纳</button>
                  <button class="review-primary" type="button" :disabled="busy" @click="adopt">确认采纳到正式稿</button>
                </div>
              </template>
              <button v-else type="button" :disabled="busy" @click="confirm = item">{{ item.status === 'applying' ? '继续确认采纳' : '采纳建议' }}</button>
            </div>
          </details>
        </section>
      </template>
    </template>
  </dialog>
</template>

<style src="./collaboration.css"></style>
