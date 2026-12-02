<script setup lang="ts">
import type { ChapterSource } from './library'

defineProps<{ source?: ChapterSource; busy: boolean }>()
defineEmits<{ jump: [source: ChapterSource] }>()
</script>

<template>
  <div v-if="source" class="secret-source">
    <span>出处 · {{ source.chapterTitle }}</span>
    <blockquote>{{ source.quote }}</blockquote>
    <button v-if="source.location" type="button" :disabled="busy" @click="$emit('jump', source)">跳到原句</button>
    <span v-else>出处待定位 · 保留原摘录</span>
  </div>
</template>

<style scoped>
.secret-source { display: grid; justify-items: start; gap: 5px; margin: 3px 0 8px; padding-inline-start: 11px; border-inline-start: 2px solid var(--rule); }
.secret-source blockquote { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.secret-source span { font-size: .88em; color: var(--muted, var(--ink)); }
</style>
