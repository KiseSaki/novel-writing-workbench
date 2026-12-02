<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

defineProps<{ label: string }>()

const menu = ref<HTMLDetailsElement>()
const trigger = ref<HTMLElement>()

function close() {
  if (!menu.value?.open) return false
  menu.value.open = false
  return true
}

function dismiss(event: KeyboardEvent) {
  if (!menu.value?.open) return
  event.stopPropagation()
  close()
  trigger.value?.focus()
}

function closeOutside(event: PointerEvent) {
  if (menu.value?.open && !event.composedPath().includes(menu.value)) close()
}

function choose(event: MouseEvent) {
  const button = event.target instanceof Element ? event.target.closest('button') : null
  if (!button || button.disabled) return
  // 键盘打开的对话框关闭后，焦点应回到仍然可见的菜单入口。
  if (event.detail === 0 && document.activeElement === button) trigger.value?.focus({ preventScroll: true })
}

function closeAfterChoice(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) close()
}

onMounted(() => document.addEventListener('pointerdown', closeOutside))
onBeforeUnmount(() => document.removeEventListener('pointerdown', closeOutside))
defineExpose({ close })
</script>

<template>
  <details ref="menu" class="action-menu" @keydown.esc="dismiss">
    <summary ref="trigger" class="action-menu-trigger">{{ label }}</summary>
    <div class="action-menu-panel" role="group" :aria-label="label" @click.capture="choose" @click="closeAfterChoice">
      <slot />
    </div>
  </details>
</template>
