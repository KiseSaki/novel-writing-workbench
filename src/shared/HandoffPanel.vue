<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { activeHandoffs, handoffTextLimit, validHandoffText } from './handoff'
import type { HandoffNote } from './handoff'

const props = defineProps<{
  notes: HandoffNote[]; current?: HandoffNote; unlocated: boolean; disabled: boolean
  leave: (text: string) => Promise<void>; open: (note: HandoffNote) => Promise<void>
  done: (note: HandoffNote) => Promise<void>; reselect: (note: HandoffNote) => Promise<void>
}>()
const emit = defineEmits<{ dismiss: [] }>()
const dialog = ref<HTMLDialogElement>()
const noteInput = ref<HTMLTextAreaElement>()
const mode = ref<'write' | 'list'>('write')
const text = ref('')
const failure = ref('')
const busy = ref(false)
const available = computed(() => activeHandoffs(props.notes))

async function perform(action: () => Promise<void>) {
  if (busy.value || props.disabled) return
  busy.value = true
  failure.value = ''
  try { await action() }
  catch (error) { failure.value = error instanceof Error ? error.message : '便签操作未能完成，请重试。' }
  finally { busy.value = false }
}

async function compose() {
  failure.value = text.value = ''
  mode.value = 'write'
  dialog.value?.showModal()
  await nextTick()
  noteInput.value?.focus()
}

function choose() {
  if (available.value.length === 1) {
    void perform(() => props.open(available.value[0]))
    return
  }
  failure.value = ''
  mode.value = 'list'
  dialog.value?.showModal()
}

function openItem(note: HandoffNote) {
  dialog.value?.close()
  void perform(() => props.open(note))
}

function submit() {
  void perform(async () => {
    const value = text.value.trim()
    if (!validHandoffText(value)) throw new Error('请填写停笔便签。')
    await props.leave(value)
    dialog.value?.close()
  })
}
</script>

<template>
  <section class="handoff" aria-label="停笔便签">
    <div class="handoff-actions">
      <button type="button" :disabled="disabled || busy" @pointerdown.prevent @click="compose">留停笔便签</button>
      <button v-if="available.length" type="button" :disabled="disabled || busy" @pointerdown.prevent @click="choose">接着写</button>
    </div>
    <div v-if="current" class="handoff-note">
      <p><strong>停笔便签</strong> {{ current.text }}</p>
      <blockquote>{{ current.source.quote }}</blockquote>
      <p v-if="unlocated" role="status">原句待定位。请选中新原句，再重选段落。</p>
      <div class="handoff-actions">
        <button v-if="unlocated" type="button" :disabled="disabled || busy" @pointerdown.prevent
          @click="perform(() => reselect(current!))">重选段落</button>
        <button type="button" :disabled="disabled || busy" @pointerdown.prevent
          @click="perform(() => done(current!))">划掉便签</button>
        <button type="button" @click="emit('dismiss')">收起</button>
      </div>
    </div>
    <p v-if="failure && !dialog?.open" class="handoff-error" role="alert">{{ failure }}</p>
    <dialog ref="dialog" class="title-dialog handoff-dialog" aria-label="停笔便签" @cancel.prevent="!busy && dialog?.close()">
      <template v-if="mode === 'write'">
        <h2>留停笔便签</h2>
        <form @submit.prevent="submit">
          <label>下一句想写什么
            <textarea ref="noteInput" v-model="text" :maxlength="handoffTextLimit" required rows="3" :disabled="busy"></textarea>
          </label>
          <p v-if="failure" class="handoff-error" role="alert">{{ failure }}</p>
          <div class="handoff-actions">
            <button type="button" :disabled="busy" @click="dialog?.close()">取消</button>
            <button type="submit" :disabled="busy">保存便签</button>
          </div>
        </form>
      </template>
      <template v-else>
        <h2>接着写</h2>
        <ul class="handoff-list">
          <li v-for="note in available" :key="note.id"><button type="button" @click="openItem(note)">{{ note.text }}</button></li>
        </ul>
        <button type="button" @click="dialog?.close()">关闭</button>
      </template>
    </dialog>
  </section>
</template>

<style scoped>
.handoff { display: grid; gap: 6px; padding-block: 4px; }
.handoff-actions { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; }
.handoff-note { border-inline-start: 2px solid currentColor; padding-inline-start: 10px; min-width: 0; }
.handoff-note p, blockquote, .handoff-error { margin: 0 0 4px; overflow-wrap: anywhere; white-space: pre-wrap; }
blockquote { font-size: .9em; max-height: 4.5em; overflow: auto; }
.handoff-error { color: var(--danger, #8a2924); }
.handoff-dialog { width: min(420px, 100% - 32px); }
.handoff-dialog label { display: grid; gap: 6px; margin-block: 12px; }
.handoff-dialog textarea { font: inherit; padding: 8px; width: 100%; }
.handoff-list { padding-inline-start: 18px; }
</style>
