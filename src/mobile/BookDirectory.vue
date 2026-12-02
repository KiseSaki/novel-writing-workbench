<script setup lang="ts">
import { ref } from 'vue'
import { chapterStatusLabels, chapterStatuses } from '../shared/library'
import type { ChapterStatus, ChapterTransfer, TitledItem } from '../shared/library'
import ChapterMoveDialog from '../shared/ChapterMoveDialog.vue'
import { libraryFiles, local, message } from './device'
import type { Directory, DirectoryChange } from './device'
import TitleDialog from './TitleDialog.vue'

const props = defineProps<{ work: Directory }>()
const emit = defineEmits<{ change: [work: Directory]; open: [id: string]; back: []; sync: []; planning: [] }>()
const moveUndo = defineModel<ChapterTransfer>('moveUndo')
const chapterMove = ref<InstanceType<typeof ChapterMoveDialog>>()
const titleDialog = ref<InstanceType<typeof TitleDialog>>()
const workMenu = ref<HTMLDialogElement>()
const error = ref('')
const exportError = ref('')
const exported = ref('')
const busy = ref(false)
const editing = ref(false)
const collapsed = ref(new Set<string>())

function toggle(id: string) {
  if (!collapsed.value.delete(id)) collapsed.value.add(id)
}

async function change(action: DirectoryChange) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { emit('change', await local.structure(action)) }
  finally { busy.value = false }
}

async function transferChapter(move: ChapterTransfer): Promise<ChapterTransfer> {
  if (busy.value) throw new Error('目录正在更新，请稍后重试。')
  busy.value = true
  error.value = ''
  try {
    const updated = await local.structure({ ...move, action: 'transferChapter' })
    if (!updated.chapterMove) throw new Error('未能确认移章结果，请重新打开作品。')
    emit('change', updated)
    return updated.chapterMove.undo
  } catch (failure) {
    throw new Error(message(failure, '章节未能移动，请重试。'))
  } finally {
    busy.value = false
  }
}

function editWork() {
  void titleDialog.value?.open({ heading: '修改书名', label: '书名', title: props.work.title,
    save: (title) => change({ action: 'renameWork', workId: props.work.id, title }) })
}

function editVolume(volume?: TitledItem) {
  void titleDialog.value?.open({ heading: volume ? '修改卷名' : '新建卷', label: '卷名', title: volume?.title,
    save: (title) => change({ action: volume ? 'renameVolume' : 'volume', workId: props.work.id, volumeId: volume?.id ?? crypto.randomUUID(), title }) })
}

function editChapter(volumeId: string, chapter?: TitledItem) {
  void titleDialog.value?.open({ heading: chapter ? '修改章名' : '新建章节', label: '章名', title: chapter?.title,
    save: (title) => change({ action: chapter ? 'renameChapter' : 'chapter', workId: props.work.id, volumeId, chapterId: chapter?.id ?? crypto.randomUUID(), title }) })
}

async function move(volumeId: string, delta: number, chapterId?: string) {
  const workId = props.work.id
  try { await change(chapterId ? { action: 'moveChapter', workId, volumeId, chapterId, delta } : { action: 'moveVolume', workId, volumeId, delta }) }
  catch (failure) { error.value = message(failure, '未能调整顺序，请重试。') }
}

async function setStatus(event: Event, volumeId: string, chapterId: string, previous: ChapterStatus) {
  const input = event.target as HTMLSelectElement
  const status = input.value as ChapterStatus
  input.value = previous
  if (status === previous) return
  try { await change({ action: 'chapterStatus', workId: props.work.id, volumeId, chapterId, status }) }
  catch (failure) { error.value = message(failure, '未能保存写作状态，请重试。') }
}

function back() { if (!busy.value) emit('back') }

function openMenu() {
  exportError.value = ''
  exported.value = ''
  workMenu.value?.showModal()
}

async function exportBook(action: 'save' | 'share' | 'zip') {
  if (busy.value) return
  busy.value = true
  exportError.value = ''
  try {
    if (action === 'zip') {
      if (!await libraryFiles.saveReadableBook(props.work.id)) return
      exported.value = '已导出作品 ZIP，内含分卷正文、大纲、人物卡和伏笔表。'
    } else if (action === 'share') {
      await libraryFiles.shareText(props.work.id)
    } else {
      if (!await libraryFiles.saveText(props.work.id)) return
      exported.value = '整本正文已保存为 UTF-8 TXT。'
    }
    workMenu.value?.close()
  } catch (failure) { exportError.value = message(failure, '无法导出整本正文，请重试。') }
  finally { busy.value = false }
}

defineExpose({ back, isBusy: () => busy.value })
</script>

<template>
  <section class="reading-page" aria-label="卷章目录">
    <nav class="page-bar" aria-label="页面操作">
      <button type="button" class="back-button" :disabled="busy" @click="back"><span aria-hidden="true">‹</span> 书架</button>
      <div class="actions">
        <button type="button" class="quiet-button" :disabled="busy" @click="emit('sync')">作品同步</button>
        <button type="button" class="quiet-button" :disabled="busy" @click="openMenu">作品菜单</button>
      </div>
    </nav>
    <div class="page-sheet">
      <header class="page-heading">
        <h1 tabindex="-1">{{ work.title }}</h1>
        <p>卷章目录</p>
      </header>
      <div class="directory-controls actions">
        <button type="button" class="ink-button" :disabled="busy" @click="editVolume()">新建卷</button>
        <button type="button" class="quiet-button" :disabled="busy" aria-haspopup="dialog" @click="emit('planning')">作品策划</button>
        <button type="button" class="quiet-button" :aria-pressed="editing" @click="editing = !editing">{{ editing ? '完成编排' : '编排卷章' }}</button>
        <button v-if="editing" type="button" class="quiet-button" :disabled="busy" @click="editWork">修改书名</button>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <ChapterMoveDialog ref="chapterMove" v-model:undo="moveUndo" :work-id="work.id" :volumes="work.volumes"
        :busy="busy" :transfer="transferChapter" @moved="collapsed.delete($event)" />
      <p v-if="exported" class="sync-feedback" role="status">{{ exported }}</p>
      <p v-if="!work.volumes.length" class="empty-line">新建一卷，再添加要写的章节。</p>
      <section v-for="(volume, ordinal) in work.volumes" :key="volume.id" class="volume-group" :aria-label="volume.title">
        <header class="volume-heading">
          <h2><button type="button" class="quiet-button volume-toggle" :aria-expanded="!collapsed.has(volume.id)"
            :aria-controls="`chapters-${volume.id}`" @click="toggle(volume.id)">
            <span aria-hidden="true">{{ collapsed.has(volume.id) ? '▸' : '▾' }}</span> {{ volume.title }}
          </button></h2>
          <button type="button" class="quiet-button" :disabled="busy" :aria-label="`在${volume.title}新建章节`" @click="editChapter(volume.id)">＋ 新建章</button>
        </header>
        <p class="volume-completed">{{ volume.chapters.filter((chapter) => chapter.status === 'done').length }} / {{ volume.chapters.length }} 章完成</p>
        <div v-if="editing" class="row-actions actions">
          <button type="button" :disabled="busy" :aria-label="`改名 ${volume.title}`" @click="editVolume(volume)">改名</button>
          <button type="button" :disabled="busy || ordinal === 0" :aria-label="`上移 ${volume.title}`" @click="move(volume.id, -1)">上移</button>
          <button type="button" :disabled="busy || ordinal === work.volumes.length - 1" :aria-label="`下移 ${volume.title}`" @click="move(volume.id, 1)">下移</button>
        </div>
        <ol v-show="!collapsed.has(volume.id)" :id="`chapters-${volume.id}`" class="chapter-list">
          <li v-for="(chapter, index) in volume.chapters" :key="chapter.id">
            <button type="button" class="chapter-row" :disabled="busy" @click="emit('open', chapter.id)">
              <span class="chapter-number" aria-hidden="true">{{ index + 1 }}</span>
              <span>{{ chapter.title }}</span>
              <small :class="{ 'save-problem': chapter.hasDraft }">{{ chapterStatusLabels[chapter.status] }}{{ chapter.hasDraft ? ' · 有待恢复草稿' : '' }}</small>
              <span class="row-arrow" aria-hidden="true">›</span>
            </button>
            <div v-if="editing" class="row-actions actions">
              <select :aria-label="`${chapter.title}写作状态`" :value="chapter.status" :disabled="busy"
                @change="setStatus($event, volume.id, chapter.id, chapter.status)">
                <option v-for="status in chapterStatuses" :key="status" :value="status">{{ chapterStatusLabels[status] }}</option>
              </select>
              <button type="button" :disabled="busy" :aria-label="`改名 ${chapter.title}`" @click="editChapter(volume.id, chapter)">改名</button>
              <button type="button" :disabled="busy || index === 0" :aria-label="`上移 ${chapter.title}`" @click="move(volume.id, -1, chapter.id)">上移</button>
              <button type="button" :disabled="busy || index === volume.chapters.length - 1" :aria-label="`下移 ${chapter.title}`" @click="move(volume.id, 1, chapter.id)">下移</button>
              <button v-if="work.volumes.length > 1" type="button" :disabled="busy" aria-haspopup="dialog"
                :aria-label="`移到另一卷 ${chapter.title}`" @click="chapterMove?.open(volume.id, chapter.id)">移到另一卷</button>
            </div>
          </li>
        </ol>
        <p v-if="!collapsed.has(volume.id) && !volume.chapters.length" class="empty-line volume-empty">此卷尚无章节。</p>
      </section>
    </div>
    <TitleDialog ref="titleDialog" />
    <dialog ref="workMenu" aria-labelledby="export-book-heading" @cancel="busy && $event.preventDefault()">
      <h2 id="export-book-heading">导出《{{ work.title }}》</h2>
      <p>作品 ZIP 含分卷正文、大纲、人物卡和伏笔表。</p>
      <button type="button" class="ink-button" :disabled="busy" @click="exportBook('zip')">导出作品 ZIP</button>
      <h3>导出整本 TXT</h3>
      <p v-if="exportError" class="error" role="alert">{{ exportError }}</p>
      <div class="actions">
        <button type="button" class="quiet-button" :disabled="busy" @click="workMenu?.close()">取消</button>
        <button type="button" :disabled="busy" @click="exportBook('share')">系统分享</button>
        <button type="button" class="ink-button" :disabled="busy" @click="exportBook('save')">保存到本机</button>
      </div>
    </dialog>
  </section>
</template>
