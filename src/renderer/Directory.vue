<script setup lang="ts">
import { ref, watch } from 'vue'
import { chapterStatuses, chapterStatusLabels } from '../shared/library'
import type { ChapterStatus, ChapterTransfer, DirectoryChange, DirectoryTitleChange, WorkDirectory } from '../shared/library'
import ChapterMoveDialog from '../shared/ChapterMoveDialog.vue'

const props = defineProps<{
  directory: WorkDirectory; workId: string; chapterId: string; busy: boolean; publication?: boolean
  transfer: (change: ChapterTransfer) => Promise<ChapterTransfer>
}>()
const emit = defineEmits<{
  open: [chapterId: string]
  edit: [change: DirectoryTitleChange]
  change: [change: Exclude<DirectoryChange, DirectoryTitleChange>]
  scenes: [chapterId: string]
  'publication-view': [view: 'marks' | 'buffer']
  'release-path': []
  records: [mode: 'feedback' | 'ledger']
  community: [mode: 'rooms' | 'discussion']
}>()
const collapsed = ref(new Set<string>())
const chapterMove = ref<InstanceType<typeof ChapterMoveDialog>>()
const moveUndo = ref<ChapterTransfer>()
const dragging = ref<{ chapterId: string; volumeId: string }>()
const landing = ref<{ chapterId: string; edge: 'before' | 'after' }>()

function toggleVolume(id: string) {
  if (collapsed.value.has(id)) collapsed.value.delete(id)
  else collapsed.value.add(id)
}

function startDrag(event: DragEvent, volumeId: string, chapterId: string) {
  if (props.busy || !event.dataTransfer) {
    event.preventDefault()
    return
  }
  dragging.value = { chapterId, volumeId }
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', chapterId)
}

function dragOver(event: DragEvent, volumeId: string, chapterId: string) {
  const item = dragging.value
  if (props.busy || !item || item.volumeId !== volumeId || item.chapterId === chapterId) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  landing.value = { chapterId, edge: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
}

function stopDrag() {
  dragging.value = landing.value = undefined
}

function drop(event: DragEvent, volumeId: string, targetId: string) {
  const item = dragging.value
  const target = landing.value
  if (props.busy || item?.volumeId !== volumeId || target?.chapterId !== targetId) return
  event.preventDefault()
  emit('change', {
    kind: 'reorder-chapter', workId: props.workId, volumeId, chapterId: item.chapterId, targetId, edge: target.edge,
  })
  stopDrag()
}

function setStatus(event: Event, volumeId: string, status: ChapterStatus) {
  const field = event.target as HTMLSelectElement
  const next = field.value as ChapterStatus
  field.value = status
  if (next !== status) emit('change', { kind: 'chapter-status', workId: props.workId, volumeId, chapterId: props.chapterId, status: next })
}

watch(() => props.workId, stopDrag)
</script>

<template>
  <nav id="work-directory" class="directory" aria-label="卷章目录">
    <div class="directory-heading">
      <h2>卷章目录</h2>
      <button type="button" :disabled="busy" @click="emit('edit', { kind: 'add-volume', workId, title: '' })">＋ 新增卷</button>
    </div>
    <ChapterMoveDialog ref="chapterMove" v-model:undo="moveUndo" :work-id="workId" :volumes="directory.volumes"
      :busy="busy" :transfer="transfer" @moved="collapsed.delete($event)" />
    <section v-for="(volume, volumeIndex) in directory.volumes" :key="volume.id" class="directory-volume" :aria-labelledby="`volume-${volume.id}`">
      <div class="volume-heading">
        <h3 :id="`volume-${volume.id}`">
          <button class="volume-toggle" type="button" :title="volume.title" :aria-expanded="!collapsed.has(volume.id)"
            :aria-controls="`volume-chapters-${volume.id}`" :disabled="busy" @click="toggleVolume(volume.id)">
            <span aria-hidden="true">{{ collapsed.has(volume.id) ? '▸' : '▾' }}</span>
            <span>第{{ volume.order }}卷 {{ volume.title }}</span>
          </button>
        </h3>
        <button
          type="button" :disabled="busy" :aria-label="`改卷名 · ${volume.title}`"
          @click="emit('edit', { kind: 'rename-volume', workId, volumeId: volume.id, title: volume.title })"
        >改名</button>
      </div>
      <div class="volume-order-tools">
        <small class="volume-progress">{{ volume.chapters.filter(chapter => chapter.status === 'done').length }} / {{ volume.chapters.length }} 章完成</small>
        <button type="button" :disabled="busy || volumeIndex === 0" :aria-label="`上移卷 · ${volume.title}`"
          @click="emit('change', { kind: 'move-volume', workId, volumeId: volume.id, step: -1 })">↑</button>
        <button type="button" :disabled="busy || volumeIndex === directory.volumes.length - 1" :aria-label="`下移卷 · ${volume.title}`"
          @click="emit('change', { kind: 'move-volume', workId, volumeId: volume.id, step: 1 })">↓</button>
      </div>
      <div v-show="!collapsed.has(volume.id)" :id="`volume-chapters-${volume.id}`">
      <ul class="directory-chapters">
        <li v-for="(chapter, index) in volume.chapters" :key="chapter.id">
          <button
            type="button" class="chapter-link" :title="chapter.title" :aria-current="chapter.id === chapterId ? 'page' : undefined"
            :draggable="!busy && volume.chapters.length > 1" :data-drop="landing?.chapterId === chapter.id ? landing.edge : undefined"
            @dragstart="startDrag($event, volume.id, chapter.id)" @dragend="stopDrag"
            @dragover="dragOver($event, volume.id, chapter.id)" @dragleave="landing?.chapterId === chapter.id && (landing = undefined)"
            @drop="drop($event, volume.id, chapter.id)"
            :disabled="busy" @click="emit('open', chapter.id)"
          ><span class="directory-order" aria-hidden="true">{{ chapter.order }}</span><span>{{ chapter.title }}</span></button>
          <div v-if="chapter.id === chapterId" class="chapter-tools" aria-label="当前章操作" role="group">
            <button
              type="button" :disabled="busy" aria-label="修改当前章题"
              @click="emit('edit', { kind: 'rename-chapter', workId, volumeId: volume.id, chapterId, title: chapter.title })"
            >改章题</button>
            <button
              type="button" :disabled="busy || index === 0" aria-label="上移当前章"
              @click="emit('change', { kind: 'move-chapter', workId, volumeId: volume.id, chapterId, step: -1 })"
            >↑ 上移</button>
            <button
              type="button" :disabled="busy || index === volume.chapters.length - 1" aria-label="下移当前章"
              @click="emit('change', { kind: 'move-chapter', workId, volumeId: volume.id, chapterId, step: 1 })"
            >↓ 下移</button>
            <button v-if="directory.volumes.length > 1" type="button" :disabled="busy" aria-haspopup="dialog"
              @click="chapterMove?.open(volume.id, chapter.id)">移到另一卷</button>
            <select aria-label="当前章写作状态" :value="chapter.status" :disabled="busy"
              @change="setStatus($event, volume.id, chapter.status)">
              <option v-for="status in chapterStatuses" :key="status" :value="status">{{ chapterStatusLabels[status] }}</option>
            </select>
            <button type="button" :disabled="busy" @click="emit('scenes', chapter.id)">本章场景</button>
          </div>
        </li>
      </ul>
      <button
        type="button" class="add-chapter" :disabled="busy" :aria-label="`新增章 · ${volume.title}`"
        @click="emit('edit', { kind: 'add-chapter', workId, volumeId: volume.id, title: '' })"
      >＋ 新增章</button>
      </div>
    </section>
    <div v-if="publication" class="directory-tools">
      <div class="volume-order-tools" aria-label="发稿管理" role="group">
        <button type="button" aria-haspopup="dialog" :disabled="busy" @click="emit('publication-view', 'marks')">发稿留版</button>
        <button type="button" aria-haspopup="dialog" :disabled="busy" @click="emit('publication-view', 'buffer')">存稿日历</button>
        <button type="button" aria-haspopup="dialog" :disabled="busy" @click="emit('release-path')">追更与补档</button>
      </div>
      <div class="volume-order-tools" aria-label="连载反馈与账本" role="group">
        <button type="button" aria-haspopup="dialog" :disabled="busy" @click="emit('records', 'feedback')">读者反馈</button>
        <button type="button" aria-haspopup="dialog" :disabled="busy" @click="emit('records', 'ledger')">收入账本</button>
      </div>
      <div class="volume-order-tools" aria-label="作者社区" role="group">
        <button type="button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="emit('community', 'rooms')">拼字房</button>
        <button type="button" aria-haspopup="dialog" :disabled="busy" @pointerdown.prevent @click="emit('community', 'discussion')">作者讨论</button>
      </div>
    </div>
  </nav>
</template>
