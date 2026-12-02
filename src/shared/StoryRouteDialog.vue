<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { emptyStoryRoute, formatKm, journeyTime, mapDistance, mapUnits, readStoryRoute, routeBasis, storyDates, storyEvents } from './story-route'
import type { StoryRoute, StoryRouteApi } from './story-route'
import type { WorkSnapshot } from './webdav'

const props = defineProps<{ mobile?: boolean; state: () => Promise<WorkSnapshot>; api: StoryRouteApi }>()
const emit = defineEmits<{ saved: [warning?: string] }>()
const dialog = ref<HTMLDialogElement>(), previewTitle = ref<HTMLElement>()
const work = shallowRef<WorkSnapshot>()
const route = ref(emptyStoryRoute())
const preview = shallowRef<StoryRoute>()
const mapId = ref(''), placeId = ref('')
const selection = ref<string[]>([])
const pinX = ref<number | ''>(''), pinY = ref<number | ''>('')
const panel = ref<'map' | 'dates'>('map')
const busy = ref(false), error = ref(''), notice = ref('')
let trigger: HTMLElement | null = null

const maps = computed(() => route.value.maps)
const selectedMap = computed(() => maps.value.find(({ id }) => id === mapId.value))
const children = computed(() => maps.value.filter(({ parentId }) => parentId === (selectedMap.value?.id ?? null)))
const overviewMaps = computed(() => maps.value.filter(({ parentId }) => parentId === null))
const places = computed(() => (work.value?.world?.entries ?? []).filter(({ kind }) => kind === 'place'))
const events = computed(() => work.value ? storyEvents(work.value).sort((a, b) =>
  (a.storyOrder ?? Infinity) - (b.storyOrder ?? Infinity) || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id)) : [])
const eventName = (id: string) => events.value.find((event) => id === event.id)?.name ?? '选择事件'
const placeName = (id: string) => places.value.find((place) => id === place.id)?.name ?? '原地点资料不可用'
const dateRows = computed(() => storyDates(work.value?.storyRoute ?? emptyStoryRoute(), events.value))
const timeline = computed(() => [...events.value].sort((a, b) =>
  (dateRows.value.get(a.id)?.day ?? Infinity) - (dateRows.value.get(b.id)?.day ?? Infinity) || 0))
const previewDates = computed(() => preview.value ? storyDates(preview.value, events.value) : undefined)
const hasConflict = computed(() => [...(previewDates.value?.values() ?? [])].some(({ conflict }) => conflict))
const distance = computed(() => mapDistance(selectedMap.value, selection.value[0] ?? null, selection.value[1] ?? null))
const pinById = computed(() => new Map(selectedMap.value?.pins.map((pin) => [pin.placeId, pin])))
const measured = computed(() => selection.value.flatMap((id) => pinById.value.get(id) ?? []))
const previewRows = computed(() => events.value.filter(({ id }) => {
  const next = previewDates.value?.get(id), previous = dateRows.value.get(id)
  return next && (next.conflict || JSON.stringify(next) !== JSON.stringify(previous))
}))
const changed = computed(() => JSON.stringify(route.value) !== JSON.stringify(work.value?.storyRoute ?? emptyStoryRoute()))
const changes = computed(() => {
  if (!preview.value) return []
  const previous = work.value?.storyRoute ?? emptyStoryRoute()
  return ([
    ['地图与标点', previous.maps, preview.value.maps, (row) => 'pins' in row ?
      `${row.name}，${row.scaleKm === null ? '比例尺未知' : `整图宽 ${row.scaleKm} 公里`}，${row.pins.length} 个标点` : ''],
    ['日期锚点', previous.anchors, preview.value.anchors, (row) => 'date' in row ? `${row.name}（${row.date ?? '未知'}）` : ''],
    ['相对日期', previous.dates, preview.value.dates, (row) => 'eventId' in row ? `${eventName(row.eventId)}，偏移 ${row.days} 天` : ''],
    ['先后与最短时距', previous.orders, preview.value.orders, (row) => 'fromId' in row && 'days' in row ?
      `${pairLabel(row)}，至少 ${row.days} 天` : ''],
    ['行程', previous.journeys, preview.value.journeys, (row) => 'mode' in row ?
      `${pairLabel(row)}，${journeyTime(preview.value!, row).basis}` : ''],
  ] satisfies [string, RecordRow[], RecordRow[], (row: RecordRow) => string][])
    .flatMap(([label, oldRows, nextRows, describe]) => {
      const key = (row: RecordRow) => 'id' in row ? row.id : row.eventId
      const before = new Map(oldRows.map((row) => [key(row), row])), after = new Map(nextRows.map((row) => [key(row), row]))
      return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
        const old = before.get(id), current = after.get(id)
        if (JSON.stringify(old) === JSON.stringify(current)) return []
        return [`${label} · ${old ? current ? '调整' : '移除' : '新增'} ${describe(current ?? old!)}`]
      })
    })
})
type RecordRow = StoryRoute[keyof StoryRoute][number]
const pairLabel = ({ fromId, toId }: { fromId: string; toId: string }) => `${eventName(fromId)} → ${eventName(toId)}`
const numberOrNull = (value: number | '') => value === '' ? null : value
const amountValue = (event: Event) => {
  const input = event.target as HTMLInputElement
  return input.value === '' ? null : input.valueAsNumber
}

function goMap(id = '') {
  mapId.value = id
  selection.value = []
  choosePlace('')
}

function choosePlace(id: string) {
  placeId.value = id
  const pin = pinById.value.get(id)
  pinX.value = pin?.x ?? ''
  pinY.value = pin?.y ?? ''
}

function addMap(parentId: string | null) {
  if (maps.value.length >= 64) return
  const id = crypto.randomUUID()
  route.value.maps.push({ id, name: parentId ? '新子图' : '新总图', parentId, scaleKm: null, pins: [] })
  goMap(id)
}

function removeMap() {
  const map = selectedMap.value
  if (!map || children.value.length || route.value.journeys.some(({ mapId }) => mapId === map.id)) return
  route.value.maps = maps.value.filter(({ id }) => id !== map.id)
  goMap(map.parentId ?? overviewMaps.value[0]?.id)
}

function addAnchor() {
  route.value.anchors.push({ id: crypto.randomUUID(), name: '新锚点', date: null })
}

function setDate(eventId: string, anchorId: string) {
  const old = route.value.dates.find((row) => row.eventId === eventId)
  route.value.dates = route.value.dates.filter((row) => row.eventId !== eventId)
  if (anchorId) route.value.dates.push({ eventId, anchorId, days: old?.days ?? 0 })
}

const setting = (eventId: string) => route.value.dates.find((row) => row.eventId === eventId)
const anchorUsed = (id: string) => route.value.dates.some(({ anchorId }) => anchorId === id)
const firstPair = () => ({ id: crypto.randomUUID(), fromId: events.value[0]!.id, toId: events.value[1]!.id })

function addOrder() { route.value.orders.push({ ...firstPair(), days: 0 }) }
function addJourney() {
  route.value.journeys.push({ ...firstPair(), mapId: selectedMap.value?.id ?? null, fromPlaceId: selection.value[0] ?? null,
    toPlaceId: selection.value[1] ?? null, mode: 'days', amount: null })
}

function tapPin(id: string) {
  selection.value = selection.value.length >= 2 ? [id] : selection.value.includes(id) ? [] : [...selection.value, id]
}

function placePin(event?: MouseEvent) {
  const map = selectedMap.value
  if (!map || !placeId.value) return
  if (event) {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const coordinate = (diff: number, side: number) => Math.max(0, Math.min(mapUnits, Math.round(diff / side * mapUnits)))
    pinX.value = coordinate(event.clientX - rect.left, rect.width)
    pinY.value = coordinate(event.clientY - rect.top, rect.height)
  }
  if (pinX.value === '' || pinY.value === '' || ![pinX.value, pinY.value].every((value) => Number.isInteger(value) && value >= 0 && value <= mapUnits)) return
  map.pins = [...map.pins.filter(({ placeId: id }) => id !== placeId.value), { placeId: placeId.value, x: pinX.value, y: pinY.value }]
  choosePlace('')
}

function removePin() {
  if (!selectedMap.value) return
  selectedMap.value.pins = selectedMap.value.pins.filter(({ placeId: id }) => id !== placeId.value)
  selection.value = selection.value.filter((id) => id !== placeId.value)
  choosePlace('')
}

function reset() {
  route.value = structuredClone(work.value?.storyRoute ?? emptyStoryRoute())
  preview.value = undefined
  notice.value = error.value = ''
  goMap(maps.value.find(({ id }) => id === mapId.value)?.id ?? overviewMaps.value[0]?.id)
}

async function open() {
  if (!dialog.value || dialog.value.open || busy.value) return
  trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  work.value = undefined
  mapId.value = ''
  panel.value = 'map'
  reset()
  dialog.value.showModal()
  busy.value = true
  try { work.value = await props.state(); reset() }
  catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = false }
}

function back() {
  if (busy.value) return
  if (preview.value) { preview.value = undefined; return }
  dialog.value?.close()
  trigger?.focus({ preventScroll: true })
}

async function prepare() {
  if (!work.value) return
  notice.value = error.value = ''
  try {
    const next = readStoryRoute(route.value, routeBasis(work.value))
    if (JSON.stringify(next) === JSON.stringify(work.value.storyRoute ?? emptyStoryRoute())) {
      notice.value = '没有需要确认的调整。'
      return
    }
    preview.value = next
    await nextTick()
    previewTitle.value?.focus()
  } catch (failure) { error.value = (failure as Error).message }
}

async function confirm() {
  if (!work.value || !preview.value || hasConflict.value || busy.value) return
  const next = preview.value
  busy.value = true
  error.value = ''
  try {
    const { warning } = await props.api.save(work.value.id, next, work.value.storyRoute ?? null)
    work.value = { ...work.value, storyRoute: next }
    reset()
    notice.value = '已确认地图与时间线调整。'
    emit('saved', warning)
  } catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = false }
}

defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="story-workbench" :class="{ 'story-mobile': mobile }" aria-label="故事日期与地图路程" @cancel.prevent="back">
    <header class="story-head"><h2>故事日期与地图路程</h2><button type="button" :disabled="busy" @click="back">{{ preview ? '返回调整' : '返回写作' }}</button></header>
    <p v-if="error" class="story-error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="busy && !work" role="status">正在读取地点与事件…</p>
    <section v-if="preview" class="route-preview" aria-label="调整预览">
      <h3 ref="previewTitle" tabindex="-1">调整预览</h3>
      <ul class="route-changes"><li v-for="(change, i) in changes" :key="i">{{ change }}</li></ul>
      <ol v-if="previewRows.length" class="date-list">
        <li v-for="event in previewRows" :key="event.id">
          <strong>{{ event.name }}</strong>
          <p class="route-date"><span>{{ dateRows.get(event.id)?.date ?? '未知' }}</span> → <strong>{{ previewDates?.get(event.id)?.date ?? '未知' }}</strong></p>
          <p v-for="basis in previewDates?.get(event.id)?.basis" :key="basis" class="story-meta">{{ basis }}</p>
        </li>
      </ol>
      <p v-else class="story-meta">事件日期与推算依据没有变化。</p>
      <p v-if="hasConflict" class="story-error" role="alert">请先解决时间约束冲突。</p>
      <div class="story-actions">
        <button type="button" class="story-primary" :disabled="busy || hasConflict" @click="confirm">确认调整</button>
        <button type="button" :disabled="busy" @click="reset">取消调整</button>
      </div>
    </section>
    <template v-else-if="work">
      <nav v-if="mobile" class="story-actions route-nav" aria-label="地图与时间线">
        <button type="button" :aria-pressed="panel === 'map'" @click="panel = 'map'">地图</button>
        <button type="button" :aria-pressed="panel === 'dates'" @click="panel = 'dates'">时间线</button>
      </nav>
      <div class="story-columns">
        <section v-show="!mobile || panel === 'map'" class="story-pane" aria-label="地图">
          <h3>地图</h3>
          <div class="story-actions">
            <button v-for="item in overviewMaps" :key="item.id" type="button" :aria-pressed="item.id === mapId" @click="goMap(item.id)">{{ item.name || '未命名总图' }}</button>
            <button type="button" @click="addMap(null)">新增总图</button>
          </div>
          <template v-if="selectedMap">
            <nav class="story-actions route-nav" aria-label="子图">
              <button v-if="selectedMap.parentId" type="button" @click="goMap(selectedMap.parentId)">返回上一级地图</button>
              <button v-for="item in children" :key="item.id" type="button" @click="goMap(item.id)">进入{{ item.name || '未命名子图' }}</button>
              <button type="button" @click="addMap(selectedMap.id)">新增子图</button>
            </nav>
            <h4 class="route-map-name">{{ selectedMap.name }}</h4>
            <div class="route-plane" :class="{ 'route-placing': placeId }" @click.self="placePin($event)">
              <div v-if="measured.length === 2" class="route-line" :style="{
                left: `${measured[0]!.x / 10}%`, top: `${measured[0]!.y / 10}%`,
                width: `${Math.hypot(measured[1]!.x - measured[0]!.x, measured[1]!.y - measured[0]!.y) / 10}%`,
                transform: `rotate(${Math.atan2(measured[1]!.y - measured[0]!.y, measured[1]!.x - measured[0]!.x)}rad)`,
              }" />
              <button v-for="pin in selectedMap.pins" :key="pin.placeId" type="button" class="route-pin" :aria-pressed="selection.includes(pin.placeId)"
                :style="{ left: `${pin.x / 10}%`, top: `${pin.y / 10}%` }" @click="tapPin(pin.placeId)">{{ placeName(pin.placeId) }}</button>
              <span v-if="selectedMap.scaleKm" class="route-scale">{{ formatKm(selectedMap.scaleKm / 5) }} 公里</span>
            </div>
            <p class="route-measure" aria-live="polite">{{ selection.length === 2
              ? `${placeName(selection[0]!)} 至 ${placeName(selection[1]!)} · ${distance === null ? '距离未知' : formatKm(distance) + ' 公里'}`
              : '点选两个地点测量直线距离。' }}</p>
            <details open>
              <summary>地图名称、比例尺与标点</summary>
              <div class="story-fields">
                <label>地图名称<input v-model.trim="selectedMap.name" maxlength="160"></label>
                <label>整图宽度（公里）<input type="number" min="0.001" max="1000000" step="0.001" :value="selectedMap.scaleKm" @change="selectedMap.scaleKm = amountValue($event)"></label>
                <button v-if="!children.length && !route.journeys.some(({ mapId }) => mapId === selectedMap?.id)" type="button" @click="removeMap">移除此地图</button>
              </div>
              <p v-if="!places.length" class="story-meta">请先在「设定」添加地点资料。</p>
              <div v-else class="story-fields">
                <label>要标注的地点<select :value="placeId" @change="choosePlace(($event.target as HTMLSelectElement).value)">
                  <option value="">选择地点</option><option v-for="place in places" :key="place.id" :value="place.id">{{ place.name }}</option>
                </select></label>
                <template v-if="placeId">
                  <label>横坐标（0–1000）<input v-model.number="pinX" type="number" min="0" max="1000"></label>
                  <label>纵坐标（0–1000）<input v-model.number="pinY" type="number" min="0" max="1000"></label>
                  <button type="button" @click="placePin()">记录标点</button>
                  <button v-if="pinById.has(placeId)" type="button" @click="removePin">移除该标点</button>
                </template>
              </div>
              <p v-if="placeId" class="story-meta">点地图空白处，或输入坐标并记录标点。</p>
            </details>
          </template>
        </section>
        <section v-show="!mobile || panel === 'dates'" class="story-pane" aria-label="时间线">
          <h3>时间线</h3>
          <p v-if="!events.length">先在「剧情资料」添加事件，随后可关联日期和行程。</p>
          <ol v-else class="date-list" aria-label="已确认事件日期">
            <li v-for="event in timeline" :key="event.id">
              <strong>{{ event.name }}</strong>
              <p class="route-date">{{ dateRows.get(event.id)?.date ?? '未知' }} <small v-if="dateRows.get(event.id)?.date" class="story-meta">{{ dateRows.get(event.id)?.fixed ? '锚定' : '最早' }}</small></p>
              <p v-if="event.storyTime" class="story-meta">原故事时间 · {{ event.storyTime }}</p>
              <p v-for="basis in dateRows.get(event.id)?.basis" :key="basis" class="story-meta">{{ basis }}</p>
            </li>
          </ol>
          <details class="route-edit">
            <summary>日期锚点与相对日期</summary>
            <div v-for="anchor in route.anchors" :key="anchor.id" class="story-fields">
              <label>锚点名称<input v-model.trim="anchor.name" maxlength="160"></label>
              <label>起点日期<input type="date" min="0001-01-01" max="9999-12-31" :value="anchor.date" @change="anchor.date = ($event.target as HTMLInputElement).value || null"></label>
              <button type="button" :disabled="anchorUsed(anchor.id)" @click="route.anchors = route.anchors.filter(({ id }) => id !== anchor.id)">移除锚点</button>
            </div>
            <button type="button" @click="addAnchor">新增日期锚点</button>
            <div v-for="event in events" :key="event.id" class="story-fields">
              <label>{{ event.name }}的锚点<select :value="setting(event.id)?.anchorId ?? ''" @change="setDate(event.id, ($event.target as HTMLSelectElement).value)">
                <option value="">未指定</option><option v-for="anchor in route.anchors" :key="anchor.id" :value="anchor.id">{{ anchor.name }}</option>
              </select></label>
              <template v-for="date in route.dates.filter(({ eventId }) => eventId === event.id)" :key="date.eventId">
                <label>偏移（天，可为负数）<input v-model.number="date.days" type="number" min="-1000000" max="1000000"></label>
              </template>
            </div>
          </details>
          <details class="route-edit">
            <summary>先后与最短时距</summary>
            <div v-for="order in route.orders" :key="order.id" class="story-fields">
              <label>先发生<select v-model="order.fromId"><option v-for="event in events" :key="event.id" :value="event.id">{{ event.name }}</option></select></label>
              <label>后发生<select v-model="order.toId"><option v-for="event in events" :key="event.id" :value="event.id">{{ event.name }}</option></select></label>
              <label>最短时距（天）<input v-model.number="order.days" type="number" min="0" max="1000000"></label>
              <button type="button" @click="route.orders = route.orders.filter(({ id }) => id !== order.id)">移除此约束</button>
            </div>
            <button type="button" :disabled="events.length < 2" @click="addOrder">新增先后约束</button>
          </details>
          <details class="route-edit">
            <summary>行程与抵达</summary>
            <div v-for="journey in route.journeys" :key="journey.id" class="route-journey">
              <div class="story-fields">
                <label>出发事件<select v-model="journey.fromId"><option v-for="event in events" :key="event.id" :value="event.id">{{ event.name }}</option></select></label>
                <label>抵达事件<select v-model="journey.toId"><option v-for="event in events" :key="event.id" :value="event.id">{{ event.name }}</option></select></label>
                <label>依据<select v-model="journey.mode" @change="journey.amount = null"><option value="days">作者提供的天数</option><option value="speed">地图距离与速度</option></select></label>
                <label>{{ journey.mode === 'days' ? '行程（天）' : '速度（公里/天）' }}
                  <input type="number" :min="journey.mode === 'days' ? 0 : 0.001" :step="journey.mode === 'days' ? 1 : 0.001" max="1000000"
                    :value="journey.amount" @change="journey.amount = amountValue($event)"></label>
              </div>
              <div class="story-fields">
                <label>行程地图<select v-model="journey.mapId"><option :value="null">未指定</option><option v-for="map in maps" :key="map.id" :value="map.id">{{ map.name }}</option></select></label>
                <label>出发地点<select v-model="journey.fromPlaceId"><option :value="null">未指定</option><option v-for="place in places" :key="place.id" :value="place.id">{{ place.name }}</option></select></label>
                <label>抵达地点<select v-model="journey.toPlaceId"><option :value="null">未指定</option><option v-for="place in places" :key="place.id" :value="place.id">{{ place.name }}</option></select></label>
              </div>
              <p class="story-meta">{{ journeyTime(route, journey).basis }}</p>
              <button type="button" @click="route.journeys = route.journeys.filter(({ id }) => id !== journey.id)">移除此行程</button>
            </div>
            <button type="button" :disabled="events.length < 2" @click="addJourney">新增行程</button>
          </details>
        </section>
      </div>
      <footer class="story-actions route-footer">
        <button type="button" class="story-primary" :disabled="!changed" @click="prepare">预览调整</button>
        <button type="button" :disabled="!changed" @click="reset">放弃草案</button>
      </footer>
    </template>
  </dialog>
</template>

<style scoped src="./story-workbench.css"></style>
<style scoped>
.route-nav { margin-block: 8px; }
.route-map-name { margin: 12px 0 8px; }
.route-plane {
  position: relative; width: calc(100% - 48px); margin-inline: auto; max-width: 460px; aspect-ratio: 1;
  background: color-mix(in srgb, var(--rule) 23%, var(--paper));
  background-image: linear-gradient(to right, var(--rule) 1px, transparent 1px), linear-gradient(to bottom, var(--rule) 1px, transparent 1px);
  background-size: 10% 10%; outline: 1px solid var(--rule);
}
.route-placing { cursor: crosshair; }
.route-pin { position: absolute; z-index: 1; transform: translate(-50%, -50%); min-width: 44px; padding: 4px 8px; white-space: normal; }
.route-pin[aria-pressed='true'] { z-index: 2; }
.route-line { position: absolute; height: 0; border-top: 2px dashed var(--ink); transform-origin: left center; pointer-events: none; }
.route-scale { position: absolute; left: 3%; bottom: 3%; width: 20%; border-bottom: 2px solid var(--ink); font-size: .8em; pointer-events: none; }
.route-measure, .route-date { font-variant-numeric: tabular-nums; }
.date-list { margin: 0; padding: 0; list-style: none; }
.date-list li { padding: 8px 0 8px 12px; border-inline-start: 2px solid var(--rule); }
.date-list p { margin: 4px 0 0; overflow-wrap: anywhere; }
.route-date { font-size: 1.1em; }
.route-edit { padding-block: 12px; border-bottom: 1px solid var(--rule); }
.route-edit[open] > summary { margin-bottom: 8px; }
.route-journey { margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid var(--rule); }
.route-footer { position: sticky; bottom: -16px; padding-block: 8px; background: var(--paper); border-top: 1px solid var(--rule); }
.story-mobile .route-footer { bottom: -12px; }
.route-preview .story-actions { margin-top: 12px; }
.route-changes { padding-inline-start: 20px; }
</style>
