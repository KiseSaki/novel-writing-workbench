<script setup lang="ts">
import type { AnalysisPosition } from '../shared/chapter-analysis'

defineProps<{ position: AnalysisPosition; quote: string; ordinal: number }>()
</script>

<template>
  <span class="analysis-position-excerpt">
    <span class="analysis-position-label">
      <strong>第 {{ ordinal }} 处</strong>
      <small>正文第 {{ position.line }} 行 · 第 {{ position.column }} 列</small>
    </span>
    <span class="analysis-context">{{ position.before }}<mark>{{ quote }}</mark>{{ position.after }}</span>
  </span>
</template>
