<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{ defaultSize: number; defaultSpacing: number; excerpt: string }>()
const sizes = [16, 18, 20, 22, 24, 28]
const spacings = [1.5, 1.7, props.defaultSpacing, 2.2]
const key = 'manuscript-editor-typography'
const size = ref(props.defaultSize)
const spacing = ref(props.defaultSpacing)
const dialog = ref<HTMLDialogElement>()
const warning = ref('')
const preview = computed(() => props.excerpt.slice(0, 120).trim() || '从这一行开始写下故事。\n下一段会按选定的行距显示。')

try {
  const saved = JSON.parse(localStorage.getItem(key) ?? '{}')
  if (sizes.includes(saved?.size)) size.value = saved.size
  if (spacings.includes(saved?.spacing)) spacing.value = saved.spacing
} catch { /* 无法读取偏好时沿用本机默认值。 */ }

function apply() {
  // 正文与定位原句的测量层使用同样的排版。
  document.documentElement.style.setProperty('--author-font-size', size.value + 'px')
  document.documentElement.style.setProperty('--author-line-height', String(spacing.value))
}
apply()
watch([size, spacing], () => {
  apply()
  try {
    localStorage.setItem(key, JSON.stringify({ size: size.value, spacing: spacing.value }))
    warning.value = ''
  } catch { warning.value = '已用于本次写作，本机暂时无法保存此偏好。' }
})
defineExpose({ open: () => dialog.value?.showModal() })
</script>

<template>
  <dialog ref="dialog" class="title-dialog typography-dialog" aria-labelledby="editor-type-heading">
    <h2 id="editor-type-heading">正文排版</h2>
    <div class="typography-controls">
      <label>字号<select v-model="size"><option v-for="n in sizes" :key="n" :value="n">{{ n }} px</option></select></label>
      <label>行距<select v-model="spacing"><option v-for="n in spacings" :key="n" :value="n">{{ n }} 倍</option></select></label>
    </div>
    <p class="type-sample" aria-label="正文排版预览">{{ preview }}</p>
    <p v-if="warning" role="status">{{ warning }}</p>
    <div class="actions">
      <button type="button" @click="size = defaultSize; spacing = defaultSpacing">恢复默认</button>
      <button type="button" class="primary ink-button" @click="dialog?.close()">完成</button>
    </div>
  </dialog>
</template>

<style scoped>
.typography-dialog { width: min(28rem, calc(100% - 2rem)); }
.typography-controls { display: flex; flex-wrap: wrap; gap: 1rem; }
.typography-controls label { display: grid; flex: 1; gap: .35rem; }
.type-sample { white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; max-height: 9rem; padding-block: .6rem; border-block: 1px solid var(--rule); font: var(--author-font-size)/var(--author-line-height) var(--song); }
</style>
