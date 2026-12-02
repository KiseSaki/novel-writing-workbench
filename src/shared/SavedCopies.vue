<script setup lang="ts">
import { computed, ref } from 'vue'
import type { KeptCopy, KeptVersions, WorkSnapshot } from './webdav'
import { readSnapshot } from './work-snapshot'
import { workPlanFields } from './library'

const props = defineProps<{ entries: KeptCopy[]; workId: string; load: (id: string) => Promise<KeptVersions> }>()
const versions = ref<Partial<Record<'local' | 'remote' | 'base', WorkSnapshot>>>({})
const selected = ref('')
const active = ref<'local' | 'remote' | 'base'>('local')
const error = ref('')
const busy = ref(false)
const labels = { local: '本机稿', remote: '远端稿', base: '共同底稿' } as const
const available = computed(() => (['local', 'remote', 'base'] as const).filter((key) => versions.value[key]))
const work = computed(() => versions.value[active.value])
const chapterNames = computed(() => new Map(work.value?.volumes.flatMap(({ chapters }) => chapters.map(({ id, title }) => [id, title]))))
const personNames = computed(() => new Map(work.value?.characters?.people.map(({ id, name }) => [id, name])))
const planLabels = { pitch: '一句话简介', genre: '题材', theme: '主题', synopsis: '梗概', sellingPoints: '核心卖点' }

async function read(id: string) {
  busy.value = true
  error.value = ''
  try {
    const reply = await props.load(id)
    const parse = (body: string) => readSnapshot(body, props.workId)
    const next = { local: parse(reply.local), remote: parse(reply.remote), base: reply.base ? parse(reply.base) : undefined }
    versions.value = next
    selected.value = id
    active.value = 'local'
  } catch { error.value = '无法读取保留的版本。请重试。' }
  finally { busy.value = false }
}
</script>

<template>
  <div class="saved-copies">
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <ul class="rule-list">
      <li v-for="entry in entries" :key="entry.id">
        <button class="book-row" :disabled="busy" :aria-pressed="selected === entry.id" @click="read(entry.id)">
          <span>{{ entry.title }}</span><small>{{ new Date(entry.savedAt).toLocaleString('zh-CN') }}</small>
        </button>
      </li>
    </ul>
    <div v-if="work" class="kept-copy">
      <div class="actions" aria-label="稿件版本">
        <button v-for="key in available" :key="key" type="button" :class="{ 'ink-button': active === key }" :aria-pressed="active === key" @click="active = key">{{ labels[key] }}</button>
      </div>
      <details v-if="work.planning?.ideas.length" :key="`${active}-ideas`" class="copy-chapter">
        <summary>灵感与归属</summary>
        <ul class="kept-ideas">
          <li v-for="idea in work.planning.ideas" :key="idea.id">
            <p v-if="'deleted' in idea">已从本作品移出 · {{ idea.id }}</p>
            <template v-else>
              <pre>{{ idea.body }}</pre>
              <p>章 {{ (idea.chapterId && chapterNames.get(idea.chapterId)) || '未指定' }} · 人物 {{ (idea.characterId && personNames.get(idea.characterId)) || '未指定' }}</p>
            </template>
          </li>
        </ul>
      </details>
      <details v-if="work.planning?.plan" :key="`${active}-plan`" class="copy-chapter">
        <summary>作品策划</summary>
        <dl>
          <template v-for="field in workPlanFields" :key="field">
            <dt>{{ planLabels[field] }}</dt><dd><pre>{{ work.planning.plan[field] }}</pre></dd>
          </template>
        </dl>
      </details>
      <details v-if="work.outline !== undefined" :key="`${active}-outline`" class="copy-chapter">
        <summary>{{ work.title }} · 总纲</summary>
        <pre>{{ work.outline || '（空大纲）' }}</pre>
      </details>
      <section v-for="volume in work.volumes" :key="`${active}-${volume.id}`" class="volume-group">
        <h2>{{ volume.title }}</h2>
        <details v-if="volume.outline !== undefined" class="copy-chapter">
          <summary>{{ volume.title }} · 卷纲</summary>
          <pre>{{ volume.outline || '（空大纲）' }}</pre>
        </details>
        <template v-for="chapter in volume.chapters" :key="chapter.id">
          <details class="copy-chapter">
            <summary>{{ chapter.title }}</summary>
            <pre>{{ chapter.body || '（空章）' }}</pre>
          </details>
          <details v-if="chapter.outline !== undefined" class="copy-chapter">
            <summary>{{ chapter.title }} · 章纲</summary>
            <pre>{{ chapter.outline || '（空大纲）' }}</pre>
          </details>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped>
.saved-copies ul { padding: 0; list-style: none; }
.saved-copies .book-row { width: 100%; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; text-align: start; }
.saved-copies .actions { display: flex; flex-wrap: wrap; gap: 8px; }
.saved-copies pre { overflow: auto; max-height: 40dvh; white-space: pre-wrap; overflow-wrap: anywhere; font: 1rem/1.75 var(--song); }
.kept-ideas li + li { border-block-start: 1px solid var(--rule); }
</style>
