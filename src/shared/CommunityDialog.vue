<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { CommunityError, communityInvalid, emptyCommunitySettings, matrixId, object, readableState, readDiscussion, readRoom } from './community'
import type { CommunityApi, CommunitySettings, DiscussionMessage, Goal, Room } from './community'
import { communityIdentity, enterRoom, localProgress, roomSession, trackCommunityCount } from './community-session'

type View = 'rooms' | 'discussion' | 'settings'
const props = defineProps<{ api: CommunityApi; chapterId: string; wordCount: number; mobile?: boolean }>()
const emit = defineEmits<{ closed: [] }>()
const dialog = ref<HTMLDialogElement>()
const view = ref<View>('rooms')
const busy = ref('')
const error = ref('')
const notice = ref('')
const settings = ref<CommunitySettings>(emptyCommunitySettings)
const endpoint = ref('')
const discussion = ref('')
const token = ref('')
const room = ref<Room>()
const roomName = ref('')
const invite = ref('')
const unit = ref<Goal['unit']>('minutes')
const target = ref(25)
const joinId = ref('')
const roomForm = ref<'join' | 'create'>('create')
const now = ref(Date.now())
const progress = computed(() => localProgress(room.value, now.value))
const paused = computed(() => roomSession.value?.id === room.value?.id && Boolean(roomSession.value?.paused))
const discussionId = ref('')
const posts = ref<DiscussionMessage[]>([])
const replies = ref<DiscussionMessage[]>([])
const olderPosts = ref<string>()
const olderReplies = ref<string>()
const thread = ref<DiscussionMessage>()
const postText = ref('')
const replyText = ref('')
const clearConfirm = ref(false)
let preferred: Exclude<View, 'settings'> = 'rooms'
let generation = 0
let pending: Promise<void> | undefined
let clock: ReturnType<typeof setInterval> | undefined
let unsent: { signature: string; txn: string; previous?: string } | undefined

watch(() => [props.chapterId, props.wordCount] as const, ([chapter, count]) => trackCommunityCount(chapter, count), { immediate: true })

const quantity = (goal: Goal) => goal.unit === 'minutes' ? '分钟' : '字'
const current = (ticket: number) => ticket === generation && Boolean(dialog.value?.open)

function act(label: string, task: (ticket: number) => Promise<void>) {
  if (pending) return pending
  const ticket = generation
  busy.value = label
  error.value = notice.value = ''
  pending = Promise.resolve().then(() => task(ticket)).catch((failure: unknown) => {
    if (current(ticket)) error.value = failure instanceof Error ? failure.message : communityInvalid
  }).finally(() => {
    busy.value = ''
    pending = undefined
  })
  return pending
}

function useSettings(value: unknown) {
  const saved = value as CommunitySettings
  if (communityIdentity(saved) !== communityIdentity(settings.value) || saved.discussion !== settings.value.discussion) {
    postText.value = replyText.value = ''
    unsent = undefined
  }
  settings.value = saved
  endpoint.value = saved.endpoint
  discussion.value = saved.discussion
  token.value = ''
  clearConfirm.value = false
  if (roomSession.value && roomSession.value.connection !== communityIdentity(saved)) roomSession.value = undefined
  room.value = undefined
  discussionId.value = ''
  thread.value = undefined
  posts.value = replies.value = []
  olderPosts.value = olderReplies.value = undefined
}

async function open(mode: Exclude<View, 'settings'>) {
  if (!dialog.value || dialog.value.open) return
  const ticket = ++generation
  preferred = mode
  view.value = mode
  dialog.value.showModal()
  now.value = Date.now()
  clearInterval(clock)
  clock = setInterval(() => { now.value = Date.now() }, 1_000)
  await pending
  if (!current(ticket)) return
  await act('正在读取本机连接', async (active) => {
    try {
      const saved = await props.api({ op: 'settings' })
      if (!current(active)) return
      useSettings(saved)
    } catch (failure) {
      if (current(active)) view.value = 'settings'
      throw failure
    }
    if (!settings.value.connected) view.value = 'settings'
    else await readView(mode, active)
  })
}

function closed() {
  if (dialog.value?.open) return
  generation++
  clearInterval(clock)
  token.value = ''
  emit('closed')
}

onBeforeUnmount(() => { generation++; clearInterval(clock) })
defineExpose({ open })

async function readView(tab: Exclude<View, 'settings'>, ticket: number) {
  if (tab === 'discussion') await refreshDiscussion(ticket)
  else if (roomSession.value) {
    joinId.value = roomSession.value.id
    roomForm.value = 'join'
    await refreshRoom(roomSession.value.id, ticket)
  }
}

function selectView(next: View) {
  if (busy.value || view.value === next) return
  if (next !== 'settings') preferred = next
  view.value = next
  error.value = notice.value = ''
  if (next !== 'settings' && settings.value.connected) void act('正在读取房间', (ticket) => readView(next, ticket))
}

function saveSettings() {
  const command = { op: 'save', endpoint: endpoint.value, token: token.value, discussion: discussion.value } as const
  token.value = ''
  void act('正在验证访问令牌', async (ticket) => {
    const saved = await props.api(command)
    if (!current(ticket)) return
    useSettings(saved)
    notice.value = `已连接 ${settings.value.account}`
    view.value = preferred
    await readView(preferred, ticket)
  })
}

function clearSettings() {
  void act('正在清除本机连接', async (ticket) => {
    const result = await props.api({ op: 'clear' })
    if (!current(ticket)) return
    useSettings(result)
    postText.value = replyText.value = joinId.value = roomName.value = invite.value = ''
    unsent = undefined
    notice.value = '已清除本机 Matrix 连接。'
  })
}

async function refreshRoom(id: string, ticket: number) {
  const read = await props.api({ op: 'state', room: id })
  if (!current(ticket)) return
  const found = readRoom(id, read, settings.value.account)
  room.value = found
  enterRoom(settings.value, found)
  trackCommunityCount(props.chapterId, props.wordCount)
}

function connectRoom(create: boolean) {
  void act(create ? '正在开房' : '正在加入房间', async (ticket) => {
    const result = await (create
      ? props.api({ op: 'create', name: roomName.value, invite: invite.value.trim(), goal: { unit: unit.value, target: target.value } })
      : props.api({ op: 'join', room: joinId.value.trim() }))
    if (!current(ticket)) return
    const id = matrixId(object(result).room_id, 'room')
    joinId.value = id
    roomForm.value = 'join'
    notice.value = create ? `已开房。房间 ID 为 ${id}` : `已加入 ${id}`
    await refreshRoom(id, ticket)
  })
}

function togglePause() {
  const session = roomSession.value
  if (session && session.id === room.value?.id) roomSession.value = { ...session, paused: !session.paused }
  error.value = notice.value = ''
}

function shareProgress() {
  const id = room.value?.id
  if (!id || paused.value) return
  const value = localProgress(room.value, Date.now())
  void act('正在分享进度', async (ticket) => {
    await props.api({ op: 'progress', room: id, value })
    if (!current(ticket)) return
    notice.value = '本次进度已分享。'
    await refreshRoom(id, ticket)
  })
}

function mergeMessages(list: DiscussionMessage[], arrived: DiscussionMessage[]) {
  return [...new Map([...list, ...arrived].map((message) => [message.id, message])).values()]
}

async function refreshDiscussion(ticket: number, from?: string) {
  const address = settings.value.discussion
  const id = address.startsWith('#')
    ? matrixId(object(await props.api({ op: 'resolve', room: address })).room_id, 'room') : matrixId(address, 'room')
  if (!current(ticket)) return
  if (discussionId.value && discussionId.value !== id) {
    discussionId.value = ''
    thread.value = undefined
    postText.value = replyText.value = ''
    unsent = undefined
    from = undefined
  }
  const state = await props.api({ op: 'state', room: id })
  if (!current(ticket)) return
  readableState(state, settings.value.account)
  const result = readDiscussion(await props.api({ op: 'history', room: id, ...(from ? { from } : {}) }))
  if (!current(ticket)) return
  discussionId.value = id
  posts.value = from ? mergeMessages(posts.value, result.messages) : result.messages
  olderPosts.value = result.cursor === from ? undefined : result.cursor
}

async function readReplies(ticket: number, from?: string) {
  const root = thread.value?.id
  if (!root) return
  const result = readDiscussion(await props.api({ op: 'replies', room: discussionId.value, root, ...(from ? { from } : {}) }), root)
  if (!current(ticket)) return
  replies.value = from ? mergeMessages(replies.value, result.messages) : result.messages
  olderReplies.value = result.cursor === from ? undefined : result.cursor
}

function openThread(post: DiscussionMessage) {
  if (busy.value) return
  thread.value = post
  replies.value = []
  olderReplies.value = undefined
  replyText.value = ''
  void nextTick(() => dialog.value?.querySelector<HTMLElement>('.thread-title')?.focus({ preventScroll: true }))
  void act('正在读回回复', (ticket) => readReplies(ticket))
}

function publish() {
  const root = thread.value?.id
  const field = root ? replyText : postText
  const text = field.value.trim()
  const id = discussionId.value
  if (!text || !id) return
  const signature = JSON.stringify([communityIdentity(settings.value), id, root, text])
  if (unsent?.signature !== signature) unsent = { signature, txn: crypto.randomUUID(), previous: root ? replies.value[0]?.id ?? root : undefined }
  const { txn, previous } = unsent
  void act(root ? '正在发送回复' : '正在发帖', async (ticket) => {
    const result = object(await props.api({ op: 'post', room: id, text, txn,
      ...(root ? { root, previous } : {}) }))
    const sent = { id: matrixId(result.event_id, 'event'), account: settings.value.account, text }
    unsent = undefined
    field.value = ''
    if (!current(ticket)) return
    if (root) replies.value = mergeMessages([sent], replies.value)
    else posts.value = mergeMessages([sent], posts.value)
    notice.value = root ? '回复已发送。' : '帖子已发送。'
  })
}
</script>

<template>
  <dialog ref="dialog" class="community-dialog" :class="{ 'community-mobile': mobile }" aria-labelledby="community-heading" @close="closed">
    <header class="community-head">
      <h2 id="community-heading">{{ view === 'rooms' ? '拼字房' : view === 'discussion' ? '作者讨论' : '社区连接' }}</h2>
      <button type="button" autofocus @click="dialog?.close()">回到写作</button>
    </header>
    <div class="community-scroll">
      <nav class="community-nav" aria-label="作者社区">
        <button type="button" :aria-pressed="view === 'rooms'" :disabled="!!busy || !settings.connected" @click="selectView('rooms')">拼字房</button>
        <button type="button" :aria-pressed="view === 'discussion'" :disabled="!!busy || !settings.connected" @click="selectView('discussion')">作者讨论</button>
        <button type="button" :aria-pressed="view === 'settings'" :disabled="!!busy" @click="selectView('settings')">连接设置</button>
      </nav>
      <p v-if="busy || notice" class="community-status" role="status">{{ busy || notice }}</p>
      <p v-if="error" class="community-error" role="alert">{{ error }}</p>

      <section v-if="view === 'settings'" class="community-stack" aria-label="Matrix 连接设置">
        <p class="community-hint">请在 Matrix 客户端为这台设备准备访问令牌。两位作者先加入同一个未启用端到端加密、允许发帖的讨论房。</p>
        <p v-if="settings.connected" class="community-hint">当前账号 <strong>{{ settings.account }}</strong></p>
        <form class="community-stack" @submit.prevent="saveSettings">
          <label>Matrix 主服务器 HTTPS 基址<input v-model="endpoint" type="url" required maxlength="2048" placeholder="https://matrix.example.org" :disabled="!!busy" /></label>
          <label>访问令牌<input v-model="token" type="password" autocomplete="off" maxlength="4096" :required="!settings.connected" :disabled="!!busy"
            :placeholder="settings.connected ? '同一服务留空可沿用' : undefined" /></label>
          <label>讨论房间 ID 或别名<input v-model="discussion" required maxlength="512" placeholder="#writers:example.org" :disabled="!!busy" /></label>
          <div class="community-actions">
            <button type="submit" class="community-primary" :disabled="!!busy">保存并验证</button>
            <button v-if="!clearConfirm" type="button" :disabled="!!busy" @click="clearConfirm = true">清除本机连接</button>
            <template v-else>
              <button type="button" :disabled="!!busy" @click="clearSettings">确认清除</button>
              <button type="button" :disabled="!!busy" @click="clearConfirm = false">取消清除</button>
            </template>
          </div>
        </form>
        <p class="community-hint">令牌由系统安全存储保护。清除会删除这台设备上的连接设置。</p>
      </section>

      <section v-else-if="view === 'rooms' && settings.connected" class="community-stack" aria-label="拼字房操作">
        <template v-if="room">
          <div class="community-room">
            <div><h3>{{ room.name }}</h3><p class="community-hint">{{ room.goal.unit === 'minutes' ? '时长房' : '字数房' }} · {{ room.goal.target }} {{ quantity(room.goal) }}</p></div>
            <label class="community-room-id">房间 ID<input :value="room.id" readonly @focus="($event.target as HTMLInputElement).select()" /></label>
          </div>
          <div class="community-progress">
            <div class="community-progress-line"><strong>本机进度</strong><span>{{ progress }} <small>/ {{ room.goal.target }} {{ quantity(room.goal) }}</small></span></div>
            <progress :value="progress" :max="room.goal.target" aria-label="本机拼字进度" />
            <p class="community-hint">{{ room.goal.unit === 'minutes' ? '从本机开房或加入起计算经过的时间。' : '从本机开房或加入起计算各章的净增字数。' }}服务端和房间成员可以读到你主动分享的数值。</p>
            <p v-if="paused" class="community-status">进度分享已暂停。恢复后可以手动发送当前数值。</p>
            <div class="community-actions">
              <button type="button" class="community-primary" :disabled="!!busy || paused" @click="shareProgress">分享当前进度</button>
              <button type="button" :disabled="!!busy" @click="togglePause">{{ paused ? '恢复进度分享' : '暂停进度分享' }}</button>
            </div>
          </div>
          <div class="community-row">
            <h3>成员已分享的进度</h3>
            <button type="button" :disabled="!!busy" @click="act('正在刷新进度', (ticket) => refreshRoom(room!.id, ticket))">刷新进度</button>
          </div>
          <ul class="community-list community-members">
            <li v-for="member in room.members" :key="member.account" class="community-row">
              <span>{{ member.account }}</span><strong>{{ member.value === undefined ? '尚未分享' : `${member.value} ${quantity(room.goal)}` }}</strong>
            </li>
          </ul>
          <button type="button" class="community-start" :disabled="!!busy" @click="room = undefined; notice = error = ''">打开其他拼字房</button>
        </template>
        <template v-else>
          <div class="community-actions" aria-label="选择拼字房操作">
            <button type="button" :aria-pressed="roomForm === 'create'" :disabled="!!busy" @click="roomForm = 'create'">创建拼字房</button>
            <button type="button" :aria-pressed="roomForm === 'join'" :disabled="!!busy" @click="roomForm = 'join'">加入拼字房</button>
          </div>
          <form v-if="roomForm === 'create'" class="community-stack" @submit.prevent="connectRoom(true)">
            <label>房间名称<input v-model="roomName" required maxlength="100" :disabled="!!busy" /></label>
            <div class="community-fields">
              <label>目标类型<select v-model="unit" :disabled="!!busy" @change="target = unit === 'minutes' ? 25 : 1000">
                <option value="minutes">时长（分钟）</option><option value="words">字数（字）</option>
              </select></label>
              <label>目标值<input v-model.number="target" type="number" min="1" :max="unit === 'minutes' ? 1440 : 100000" required :disabled="!!busy" /></label>
            </div>
            <label>邀请同伴（可选）<input v-model="invite" maxlength="512" placeholder="@author:example.org" :disabled="!!busy" /></label>
            <p class="community-hint">房名、目标及受邀账号会发送到已配置的服务。开房后，将房间 ID 告诉受邀同伴。</p>
            <button type="submit" class="community-primary community-start" :disabled="!!busy">开房</button>
          </form>
          <form v-else class="community-stack" @submit.prevent="connectRoom(false)">
            <label>拼字房 ID 或别名<input v-model="joinId" required maxlength="512" placeholder="!room:example.org" :disabled="!!busy" /></label>
            <p class="community-hint">加入私密拼字房前，请让房主邀请你的 Matrix 账号。</p>
            <button type="submit" class="community-primary community-start" :disabled="!!busy">加入房间</button>
          </form>
        </template>
      </section>

      <section v-else-if="view === 'discussion' && settings.connected" class="community-stack" aria-label="作者讨论操作">
        <div class="community-row">
          <p class="community-hint community-address">{{ discussionId || settings.discussion }}</p>
          <button type="button" :disabled="!!busy" @click="act('正在刷新讨论', (ticket) => thread ? readReplies(ticket) : refreshDiscussion(ticket))">刷新讨论</button>
        </div>
        <template v-if="discussionId && thread">
          <button type="button" class="community-start" :disabled="!!busy" @click="thread = undefined; notice = error = ''">返回帖子列表</button>
          <article class="community-post community-root"><h3 class="thread-title" tabindex="-1">{{ thread.account }} 的帖子</h3><p>{{ thread.text }}</p></article>
          <ul class="community-list community-thread" aria-label="帖子回复">
            <li v-for="reply in replies" :key="reply.id" class="community-post"><small>{{ reply.account }}</small><p>{{ reply.text }}</p></li>
          </ul>
          <p v-if="!busy && !replies.length" class="community-hint">此帖还没有回复。</p>
          <button v-if="olderReplies" type="button" class="community-start" :disabled="!!busy" @click="act('正在读取更早的回复', (ticket) => readReplies(ticket, olderReplies))">读取更早的回复</button>
        </template>
        <form v-if="discussionId" class="community-stack community-compose" @submit.prevent="publish">
          <label v-if="thread">回复内容<textarea v-model="replyText" rows="3" required maxlength="4000" :disabled="!!busy" /></label>
          <label v-else>新帖内容<textarea v-model="postText" rows="3" required maxlength="4000" :disabled="!!busy" /></label>
          <p class="community-hint">发送后，服务端和有讨论房权限的人可读取这段文字。</p>
          <button type="submit" class="community-primary community-start" :disabled="!!busy || !(thread ? replyText : postText).trim()">{{ thread ? '发送回复' : '发帖' }}</button>
        </form>
        <template v-if="discussionId && !thread">
          <h3>最近帖子</h3>
          <p v-if="!busy && !posts.length" class="community-hint">这一页还没有文字帖子。</p>
          <ul class="community-list">
            <li v-for="post in posts" :key="post.id" class="community-post">
              <small>{{ post.account }}</small><p>{{ post.text }}</p>
              <button type="button" class="community-start" :disabled="!!busy" @click="openThread(post)">查看并回复</button>
            </li>
          </ul>
          <button v-if="olderPosts" type="button" class="community-start" :disabled="!!busy" @click="act('正在读取更早的帖子', (ticket) => refreshDiscussion(ticket, olderPosts))">读取更早的帖子</button>
        </template>
      </section>
    </div>
  </dialog>
</template>

<style scoped>
.community-dialog { box-sizing: border-box; width: min(680px, calc(100% - 32px)); max-block-size: 88dvh;
  padding: 0; overflow: hidden; color: var(--ink); background: var(--paper); border: 1px solid var(--rule); border-radius: 10px; }
.community-dialog[open] { display: flex; flex-direction: column; }
.community-dialog::backdrop { background: var(--dialog-shade, #272c2a58); }
.community-head, .community-scroll { padding: 12px 20px; }
.community-head { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 1px solid var(--rule); }
.community-head h2 { margin: 0; font-size: 1.3rem; }
.community-scroll { display: grid; align-content: start; gap: 16px; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.community-dialog p, .community-dialog h3, .community-list { margin: 0; overflow-wrap: anywhere; }
.community-dialog h3 { font-size: 1rem; }
.community-dialog small, .community-hint { color: var(--pencil); }
.community-hint { font-size: .9em; }
.community-status { color: var(--accent); font-weight: 600; }
.community-error { color: var(--failed, #9a3029); }
.community-nav, .community-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.community-nav button:last-child { margin-inline-start: auto; }
.community-dialog button, .community-dialog input, .community-dialog select, .community-dialog textarea { min-height: 40px; font: inherit; }
.community-dialog button { padding-inline: 12px; }
.community-dialog :is(button, input, select, textarea):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.community-dialog .community-primary { color: var(--paper); background: var(--ink); border-color: var(--ink); font-weight: 600; }
.community-dialog button[aria-pressed=true] { border-color: var(--accent); color: var(--ink); background: var(--surface); font-weight: 600; }
.community-dialog button:disabled { opacity: .54; }
.community-dialog label { display: grid; gap: 4px; min-width: 0; font-size: .9em; font-weight: 600; }
.community-dialog :is(input, textarea, select) { box-sizing: border-box; width: 100%; min-width: 0; color: var(--ink);
  padding: 8px; border: 1px solid var(--rule); border-radius: 4px; background: var(--surface); }
.community-dialog textarea { resize: vertical; }
.community-stack { display: grid; align-content: start; gap: 12px; min-width: 0; }
.community-fields, .community-room { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: end; gap: 12px; }
.community-room h3 { font-size: 1.18rem; }
.community-room-id input { font-size: .9em; }
.community-progress { display: grid; gap: 8px; padding: 12px; background: var(--surface); border-radius: 8px; border: 1px solid var(--rule); }
.community-progress-line, .community-row { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; }
.community-progress-line span { font-size: 1.4rem; font-weight: 700; }
.community-progress-line small { font-size: .8rem; font-weight: 500; }
.community-progress progress { width: 100%; height: 8px; accent-color: var(--accent); }
.community-progress-line, .community-members strong { font-variant-numeric: tabular-nums; }
.community-members strong { white-space: nowrap; }
.community-members span, .community-address { min-width: 0; overflow-wrap: anywhere; }
.community-address + button { flex: none; }
.community-list { list-style: none; padding: 0; }
.community-list:empty { display: none; }
.community-list li { padding-block: 8px; border-top: 1px solid var(--rule); }
.community-start { justify-self: start; }
.community-root, .community-compose { padding: 12px; border: 1px solid var(--rule); border-radius: 8px; }
.community-root { background: var(--surface); }
.community-post { display: grid; gap: 8px; }
.community-post p { white-space: pre-wrap; }
.community-thread { margin-inline-start: 12px; }
.community-mobile { width: calc(100% - 16px); max-block-size: 90dvh; }
.community-mobile :is(.community-head, .community-scroll) { padding-inline: 12px; }
.community-mobile :is(button, input, select, textarea) { min-height: 44px; }
.community-mobile .community-room { grid-template-columns: minmax(0, 1fr); }
</style>
