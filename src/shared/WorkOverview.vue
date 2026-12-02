<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { chapterStatusLabels } from './library'
import type { WorkbenchApi, TitledItem, WorkOverview, WritingGoals } from './library'
import { finishEstimate, periodRange, shiftDays, summarizePeriod, weekday, writingStreak } from './writing-calendar'
import type { WritingPeriod } from './writing-calendar'

const props = defineProps<{ api: Pick<WorkbenchApi, 'readWorkOverview' | 'saveWritingGoals'>; mobile?: boolean }>()
const emit = defineEmits<{ closed: []; warning: [message: string]; 'goals-saved': [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const goalButton = ref<HTMLButtonElement | null>(null)
const firstGoal = ref<HTMLInputElement | null>(null)
const work = shallowRef<TitledItem>()
const overview = shallowRef<WorkOverview>()
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const goalError = ref('')
const goalReceipt = ref('')
const editingGoals = ref(false)
const dailyInput = ref('')
const finishInput = ref('')
const period = ref<WritingPeriod>('day')
const selected = ref('')
const periods = { day: '日', week: '周', month: '月' } as const
const weekdays = ['一', '二', '三', '四', '五', '六', '日']
const minDate = '0001-01-01'
const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const pace = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const count = (words: number) => format.format(words)
const dayWords = computed(() => new Map(overview.value?.days.map(({ date, words }) => [date, words])))
const today = computed(() => overview.value?.today ?? '')
const todayWords = computed(() => dayWords.value.get(today.value) ?? 0)
const dailyGoal = computed(() => overview.value?.goals.dailyWords ?? null)
const remaining = computed(() => dailyGoal.value === null ? null : Math.max(0, dailyGoal.value - todayWords.value))
const range = computed(() => periodRange(selected.value, period.value))
const previousDate = computed(() => range.value.start <= minDate ? '' : shiftDays(range.value.start, -1))
const nextDate = computed(() => range.value.end >= today.value ? '' : shiftDays(range.value.end, 1))
const summary = computed(() => summarizePeriod(dayWords.value, range.value))
const streak = computed(() => writingStreak(dayWords.value, today.value))
const estimate = computed(() => finishEstimate(dayWords.value, today.value, overview.value!.words, overview.value!.goals.finishWords))
const calendar = computed(() => {
  const month = periodRange(selected.value, 'month')
  const result: (string | null)[] = Array.from({ length: weekday(month.start) }, () => null)
  for (let date = month.start; date <= month.end; date = shiftDays(date, 1)) result.push(date)
  return result
})

async function load() {
  if (!work.value || loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await props.api.readWorkOverview(work.value.id)
    selected.value = snapshot.today
    overview.value = snapshot
  } catch {
    loadError.value = '作品概览未能读取，请重试。'
  } finally {
    loading.value = false
  }
}

async function open(owner: TitledItem) {
  if (!dialog.value || dialog.value.open || loading.value) return
  work.value = owner
  overview.value = undefined
  period.value = 'day'
  editingGoals.value = false
  goalReceipt.value = ''
  dialog.value.showModal()
  dialog.value.scrollTop = 0
  await load()
}

function close() {
  if (!saving.value) dialog.value?.close()
}

function cancel(event: Event) {
  event.preventDefault()
  if (editingGoals.value) stopEditing()
  else close()
}

function chooseDate(event: Event) {
  const field = event.target as HTMLInputElement
  if (field.value && field.validity.valid) selected.value = field.value
  else field.value = selected.value
}

function editGoals() {
  if (!overview.value) return
  dailyInput.value = String(overview.value.goals.dailyWords ?? '')
  finishInput.value = String(overview.value.goals.finishWords ?? '')
  goalError.value = goalReceipt.value = ''
  editingGoals.value = true
  void nextTick(() => firstGoal.value?.focus())
}

function stopEditing() {
  if (saving.value) return
  editingGoals.value = false
  void nextTick(() => goalButton.value?.focus())
}

async function saveGoals() {
  if (!work.value || !overview.value || saving.value) return
  const goals: WritingGoals = {
    dailyWords: dailyInput.value === '' ? null : Number(dailyInput.value),
    finishWords: finishInput.value === '' ? null : Number(finishInput.value),
  }
  if (Object.values(goals).some((value) => value !== null && (!Number.isSafeInteger(value) || value < 1))) {
    goalError.value = '请为每项目标填写正整数字数，或留空清除。'
    return
  }
  saving.value = true
  goalError.value = ''
  try {
    const result = await props.api.saveWritingGoals(work.value.id, goals)
    overview.value = { ...overview.value, goals: result.value }
    goalReceipt.value = '写作目标已保存。'
    emit('warning', result.dailyBackupWarning ?? '')
    emit('goals-saved')
  } catch {
    goalError.value = '写作目标未能保存，请重试。'
    return
  } finally {
    saving.value = false
  }
  stopEditing()
}

defineExpose({ open, saving })
</script>

<template>
  <dialog ref="dialog" class="work-overview" :class="mobile ? 'manuscript-dialog' : 'title-dialog'" aria-labelledby="overview-title"
    @cancel="cancel" @close="emit('closed')">
    <header class="overview-heading">
      <div>
        <p>作品概览</p>
        <h2 id="overview-title">{{ work?.title }}</h2>
      </div>
      <button type="button" class="primary" autofocus :disabled="saving" @click="close">继续写作</button>
    </header>
    <p v-if="loading" role="status">正在读取概览…</p>
    <div v-else-if="loadError">
      <p class="form-error" role="alert">{{ loadError }}</p>
      <button type="button" @click="load">重试</button>
    </div>
    <template v-else-if="overview">
      <section class="writing-today" aria-labelledby="today-title">
        <div>
          <h3 id="today-title">今日已写 <time :datetime="today">{{ today }}</time></h3>
          <p class="today-count"><strong>{{ count(todayWords) }}</strong> 字</p>
          <p v-if="remaining === null">尚未设置每日目标</p>
          <p v-else-if="remaining > 0">距每日目标还差 <strong>{{ count(remaining) }}</strong> 字</p>
          <p v-else>已达成每日目标</p>
        </div>
        <div class="today-goal">
          <template v-if="dailyGoal !== null">
            <p>每日目标 {{ count(dailyGoal) }} 字</p>
            <progress :value="Math.min(todayWords, dailyGoal)" :max="dailyGoal" aria-label="每日目标进度"></progress>
          </template>
          <button v-if="!editingGoals" ref="goalButton" type="button" @click="editGoals">
            {{ dailyGoal === null ? '设置写作目标' : '调整写作目标' }}
          </button>
          <p v-if="goalReceipt" role="status">{{ goalReceipt }}</p>
        </div>
      </section>
      <form v-if="editingGoals" class="overview-goals" @submit.prevent="saveGoals">
        <p>留空可清除对应目标。</p>
        <div class="goal-fields">
          <label>每日目标（字）
            <input ref="firstGoal" v-model="dailyInput" type="number" inputmode="numeric" step="1" min="1" max="9007199254740991" :disabled="saving">
          </label>
          <label>预计完结字数
            <input v-model="finishInput" type="number" inputmode="numeric" step="1" min="1" max="9007199254740991" :disabled="saving">
          </label>
        </div>
        <p v-if="goalError" class="form-error" role="alert">{{ goalError }}</p>
        <div class="dialog-actions">
          <button type="button" :disabled="saving" @click="stopEditing">取消</button>
          <button type="submit" class="primary" :disabled="saving">{{ saving ? '保存中…' : '保存目标' }}</button>
        </div>
      </form>

      <section class="overview-section" aria-labelledby="writing-period-title">
        <div class="overview-section-heading">
          <h3 id="writing-period-title">写作统计</h3>
          <div class="period-options" role="group" aria-label="统计周期">
            <button v-for="(label, key) in periods" :key="key" type="button" :aria-pressed="period === key" @click="period = key">
              {{ label }}
            </button>
          </div>
        </div>
        <div class="period-navigation">
          <button type="button" :disabled="!previousDate" :aria-label="`上一${periods[period]}`" @click="selected = previousDate">‹</button>
          <input type="date" aria-label="统计日期" :value="selected" :min="minDate" :max="today" @change="chooseDate">
          <button type="button" :disabled="!nextDate" :aria-label="`下一${periods[period]}`" @click="selected = nextDate">›</button>
          <button type="button" :disabled="selected === today" @click="selected = today">回到今天</button>
        </div>
        <p class="overview-range">{{ range.start }}<template v-if="range.start !== range.end"> 至 {{ range.end }}</template></p>
        <dl class="period-metrics" aria-live="polite">
          <div><dt>当期写作量</dt><dd><strong>{{ count(summary.words) }}</strong> 字</dd></div>
          <div><dt>平均码字速度</dt><dd>{{ summary.speed === null ? '暂无速度' : `${count(summary.speed)} 字／创作日` }}</dd></div>
          <div><dt>当前连续创作</dt><dd>{{ count(streak) }} 天</dd></div>
        </dl>
        <h4>{{ selected.slice(0, 4) }} 年 {{ Number(selected.slice(5, 7)) }} 月写作日历</h4>
        <div class="writing-calendar">
          <span v-for="day in weekdays" :key="day" class="weekday">{{ day }}</span>
          <template v-for="(day, index) in calendar" :key="day ?? index">
            <button v-if="day" type="button" :disabled="day > today" :aria-current="day === today ? 'date' : undefined"
              :aria-pressed="day === selected" :class="{ written: dayWords.has(day), 'in-period': period === 'week' && day >= range.start && day <= range.end }"
              :aria-label="`${day}，写作 ${count(dayWords.get(day) ?? 0)} 字`" @click="selected = day">
              <span>{{ Number(day.slice(8)) }}</span>
              <small v-if="dayWords.has(day)">{{ count(dayWords.get(day)!) }}</small>
            </button>
            <span v-else aria-hidden="true"></span>
          </template>
        </div>
      </section>

      <section class="overview-section finish-estimate" aria-labelledby="finish-title">
        <h3 id="finish-title">完结估算</h3>
        <p v-if="estimate.remaining === null">设置预计完结字数后可估算。</p>
        <template v-else>
          <p>预计完结字数 {{ count(overview.goals.finishWords!) }} 字 · 剩余 {{ count(estimate.remaining) }} 字</p>
          <p v-if="estimate.remaining === 0"><strong>已达成预计完结字数</strong></p>
          <p v-else-if="estimate.duration === null">最近 7 天尚无写作增量，暂无法估算。</p>
          <p v-else><strong>预计还需 {{ count(estimate.duration) }} 天</strong></p>
        </template>
        <p class="overview-range">{{ estimate.range.start }} 至 {{ estimate.range.end }}，共写 {{ count(estimate.recentWords) }} 字，日均 {{ pace.format(estimate.average) }} 字（按 7 个自然日计算）</p>
      </section>

      <section class="overview-section" aria-labelledby="progress-title">
        <h3 id="progress-title">卷章进度</h3>
        <dl class="period-metrics progress-metrics">
          <div><dt>正文总字数</dt><dd><strong>{{ count(overview.words) }}</strong> 字</dd></div>
          <div><dt>已完成</dt><dd>{{ count(overview.status.done) }} 章</dd></div>
          <div><dt>修订中</dt><dd>{{ count(overview.status.revising) }} 章</dd></div>
          <div><dt>待写</dt><dd>{{ count(overview.status.draft) }} 章</dd></div>
          <div><dt>人物档案</dt><dd>{{ count(overview.characterCount) }} 人</dd></div>
        </dl>
        <details v-for="volume in overview.volumes" :key="volume.id" class="volume-progress" open>
          <summary>
            <span>第{{ volume.order }}卷 {{ volume.title }}</span>
            <span>{{ count(volume.words) }} 字</span>
          </summary>
          <ul v-if="volume.chapters.length">
            <li v-for="chapter in volume.chapters" :key="chapter.id">
              <span>第{{ chapter.order }}章 {{ chapter.title }}</span>
              <span>{{ chapterStatusLabels[chapter.status] }}</span>
              <span>{{ count(chapter.words) }} 字</span>
            </li>
          </ul>
          <p v-else>本卷还没有章节。</p>
        </details>
      </section>
    </template>
  </dialog>
</template>
