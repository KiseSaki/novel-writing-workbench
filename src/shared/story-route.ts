import { validTitle } from './library.ts'
import type { PlotEvent } from './plot'
import type { WorkSnapshot } from './webdav'

export const storyRouteChannel = 'library:story-route'
export const invalidStoryRoute = '日期、地图或引用已变化，请检查后重新预览。'
export const mapUnits = 1000
const dayMs = 86_400_000
const dateMin = Date.parse('0001-01-01') / dayMs
const dateMax = Date.parse('9999-12-31') / dayMs
const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const fail = (): never => { throw new Error(invalidStoryRoute) }

export type MapPin = { placeId: string; x: number; y: number }
export type StoryMap = { id: string; name: string; parentId: string | null; scaleKm: number | null; pins: MapPin[] }
export type StoryAnchor = { id: string; name: string; date: string | null }
export type EventDate = { eventId: string; anchorId: string; days: number }
export type StoryOrder = { id: string; fromId: string; toId: string; days: number }
export type StoryJourney = { id: string; fromId: string; toId: string; mapId: string | null;
  fromPlaceId: string | null; toPlaceId: string | null; mode: 'days' | 'speed'; amount: number | null }
export type StoryRoute = { maps: StoryMap[]; anchors: StoryAnchor[]; dates: EventDate[]; orders: StoryOrder[]; journeys: StoryJourney[] }
export type RouteBasis = { events: ReadonlySet<string>; places: ReadonlySet<string> }
export interface StoryRouteApi {
  save(workId: string, route: StoryRoute, expected: StoryRoute | null): Promise<{ warning?: string }>
}

export const emptyStoryRoute = (): StoryRoute => ({ maps: [], anchors: [], dates: [], orders: [], journeys: [] })
export const storyEvents = (work: Pick<WorkSnapshot, 'plot'>) =>
  (work.plot ?? []).filter((record): record is PlotEvent => record.kind === 'event')
export const routeBasis = (work: Pick<WorkSnapshot, 'plot' | 'world'>): RouteBasis => ({
  events: new Set(storyEvents(work).map(({ id }) => id)),
  places: new Set((work.world?.entries ?? []).map(({ id }) => id)),
})

function dayNumber(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return
  const time = Date.parse(date)
  if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date && time / dayMs >= dateMin) return time / dayMs
}

function object(value: unknown, keys: string): Record<string, unknown> {
  const required = keys.split(' ')
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== required.length || !required.every((key) => Object.hasOwn(value, key))) return fail()
  return value as Record<string, unknown>
}

const id = (value: unknown) => typeof value === 'string' && idPattern.test(value) ? value : fail()
const optionalId = (value: unknown) => value === null ? null : id(value)
const name = (value: unknown) => validTitle(value) ? value : fail()
const whole = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value || 0 : fail()
const measure = (value: unknown) => value === null ? null :
  typeof value === 'number' && value >= 0.001 && value <= 1_000_000 && Number(value.toFixed(3)) === value ? value : fail()

function rows<T>(value: unknown, read: (row: unknown) => T, key: (row: T) => string, limit = 256) {
  if (!Array.isArray(value) || value.length > limit) return fail()
  const items = value.map(read).sort((a, b) => key(a).localeCompare(key(b)))
  if (new Set(items.map(key)).size !== items.length) return fail()
  return items
}

export function readStoryRoute(value: unknown, basis?: RouteBasis): StoryRoute {
  const route = object(value, 'maps anchors dates orders journeys')
  const maps = rows(route.maps, (value): StoryMap => {
    const data = object(value, 'id name parentId scaleKm pins')
    const pins = rows(data.pins, (raw): MapPin => {
      const { placeId, x, y } = object(raw, 'placeId x y')
      return { placeId: id(placeId), x: whole(x, 0, mapUnits), y: whole(y, 0, mapUnits) }
    }, (row) => row.placeId)
    if (basis && pins.some((pin) => !basis.places.has(pin.placeId))) fail()
    return { id: id(data.id), name: name(data.name), parentId: optionalId(data.parentId), scaleKm: measure(data.scaleKm), pins }
  }, (row) => row.id, 64)
  const mapById = new Map(maps.map((map) => [map.id, map]))
  for (const map of maps) {
    const visited = new Set([map.id])
    let parentId = map.parentId
    while (parentId !== null) {
      const candidate = mapById.get(parentId)
      if (!candidate || visited.has(parentId)) return fail()
      visited.add(parentId)
      parentId = candidate.parentId
    }
  }
  const anchors = rows(route.anchors, (value): StoryAnchor => {
    const data = object(value, 'id name date')
    if (data.date !== null && (typeof data.date !== 'string' || dayNumber(data.date) === undefined)) return fail()
    return { id: id(data.id), name: name(data.name), date: data.date }
  }, (row) => row.id)
  const anchorIds = new Set(anchors.map(({ id }) => id))
  const eventId = (raw: unknown) => {
    const value = id(raw)
    return !basis || basis.events.has(value) ? value : fail()
  }
  const dates = rows(route.dates, (value): EventDate => {
    const data = object(value, 'eventId anchorId days')
    const anchorId = id(data.anchorId)
    if (!anchorIds.has(anchorId)) fail()
    return { eventId: eventId(data.eventId), anchorId, days: whole(data.days, -1_000_000, 1_000_000) }
  }, (row) => row.eventId)
  const pair = (data: Record<string, unknown>) => {
    const fromId = eventId(data.fromId), toId = eventId(data.toId)
    if (fromId === toId) fail()
    return { fromId, toId }
  }
  const orders = rows(route.orders, (value): StoryOrder => {
    const data = object(value, 'id fromId toId days')
    return { id: id(data.id), ...pair(data), days: whole(data.days, 0, 1_000_000) }
  }, (row) => row.id)
  const journeys = rows(route.journeys, (value): StoryJourney => {
    const data = object(value, 'id fromId toId mapId fromPlaceId toPlaceId mode amount')
    if (data.mode !== 'days' && data.mode !== 'speed') return fail()
    const mapId = optionalId(data.mapId), fromPlaceId = optionalId(data.fromPlaceId), toPlaceId = optionalId(data.toPlaceId)
    if (mapId && !mapById.has(mapId) || fromPlaceId && toPlaceId === fromPlaceId ||
      basis && (fromPlaceId && !basis.places.has(fromPlaceId) || toPlaceId && !basis.places.has(toPlaceId))) fail()
    return { id: id(data.id), ...pair(data), mapId, fromPlaceId, toPlaceId, mode: data.mode,
      amount: data.mode === 'days' && data.amount !== null ? whole(data.amount, 0, 1_000_000) : measure(data.amount) }
  }, (row) => row.id)
  return { maps, anchors, dates, orders, journeys }
}

export function mapDistance(map: StoryMap | undefined, fromId: string | null, toId: string | null) {
  if (!map?.scaleKm || !fromId || !toId || fromId === toId) return null
  const from = map.pins.find(({ placeId }) => placeId === fromId)
  const to = map.pins.find(({ placeId }) => placeId === toId)
  if (!from || !to) return null
  return Math.hypot(to.x - from.x, to.y - from.y) * map.scaleKm / mapUnits
}

export function journeyTime(route: StoryRoute, journey: StoryJourney) {
  const distance = mapDistance(route.maps.find(({ id }) => id === journey.mapId), journey.fromPlaceId, journey.toPlaceId)
  if (journey.mode === 'days') return { distance, days: journey.amount,
    basis: journey.amount === null ? '缺少作者提供的行程天数' : `作者指定行程 ${journey.amount} 天` }
  if (distance === null || journey.amount === null) return { distance, days: null,
    basis: [distance === null && '缺少地图标点或比例尺', journey.amount === null && '缺少速度'].filter(Boolean).join('、') }
  const quotient = distance / journey.amount
  // 消除恰好为整天时的浮点尾差。其余部分天按一天计。
  const nearest = Math.round(quotient)
  const days = Math.abs(quotient - nearest) <= 4 * Number.EPSILON * Math.max(quotient, 1) ? nearest : Math.ceil(quotient)
  return { distance, days, basis: `${formatKm(distance)} 公里 ÷ ${journey.amount} 公里/天，按整天向上取整为 ${days} 天` }
}

export const formatKm = (km: number) => Number(km.toFixed(6)).toString()
type DateResult = { date: string | null; day: number | null; fixed: boolean; basis: string[]; conflict?: boolean }
type Dependency = { fromId: string; toId: string; days: number | null; basis: string }
type DateBound = { fromId: string; toId: string; days: number; source: Dependency }

export function storyDates(route: StoryRoute, events: readonly Pick<PlotEvent, 'id' | 'name'>[]) {
  const names = new Map(events.map(({ id, name }) => [id, name]))
  const label = (id: string) => names.get(id) ?? '事件不可用'
  const anchors = new Map(route.anchors.map((anchor) => [anchor.id, anchor]))
  const fixed = new Map(route.dates.map((row) => [row.eventId, row]))
  const incoming = new Map<string, Dependency[]>()
  const bounds: DateBound[] = []
  function link(edge: Dependency, exact: boolean) {
    const list = incoming.get(edge.toId) ?? []
    list.push(edge)
    incoming.set(edge.toId, list)
    if (edge.days === null) return
    bounds.push({ fromId: edge.fromId, toId: edge.toId, days: edge.days, source: edge })
    // 精确耗时同时给出上下界。最短时距只有下界。
    if (exact) bounds.push({ fromId: edge.toId, toId: edge.fromId, days: -edge.days, source: edge })
  }
  for (const order of route.orders) link({ fromId: order.fromId, toId: order.toId, days: order.days,
    basis: order.days ? `${label(order.fromId)}后至少 ${order.days} 天` : `先发生 ${label(order.fromId)}，可在同一日` }, false)
  for (const journey of route.journeys) {
    const result = journeyTime(route, journey)
    link({ fromId: journey.fromId, toId: journey.toId, days: result.days,
      basis: `${label(journey.fromId)}出发 · ${result.basis}` }, true)
  }
  const anchored = new Map<string, number>()
  for (const date of route.dates) {
    const anchor = anchors.get(date.anchorId)?.date
    const start = anchor ? dayNumber(anchor) : undefined
    if (start !== undefined) anchored.set(date.eventId, start + date.days)
  }
  const participants = new Set(bounds.flatMap(({ fromId, toId }) => [fromId, toId]))
  const conflicts = new Map<string, string[]>()
  function conflict(id: string, reason: string) {
    const reasons = conflicts.get(id) ?? []
    if (!reasons.includes(reason)) reasons.push(reason)
    conflicts.set(id, reasons)
  }
  const describe = (rule: Dependency) => `${label(rule.toId)}（${rule.basis}）`
  // 从同一任意原点尝试只满足相对时距。最后一轮仍被推迟的事件可追溯到互斥约束。
  const relative = new Map([...participants].map((id) => [id, 0]))
  const predecessors = new Map<string, DateBound>()
  let changed = new Set<string>()
  for (let pass = 0; pass < participants.size; pass++) {
    changed = new Set()
    for (const edge of bounds) {
      const next = relative.get(edge.fromId)! + edge.days
      if (next <= relative.get(edge.toId)!) continue
      relative.set(edge.toId, next)
      predecessors.set(edge.toId, edge)
      changed.add(edge.toId)
    }
    if (!changed.size) break
  }
  const traced = new Set<string>()
  for (const id of changed) {
    let vertex = id
    for (let step = 0; step < participants.size; step++) vertex = predecessors.get(vertex)!.fromId
    if (traced.has(vertex)) continue
    const cycle = new Set<Dependency>()
    for (let next = vertex; !traced.has(next);) {
      traced.add(next)
      const edge = predecessors.get(next)!
      cycle.add(edge.source)
      next = edge.fromId
    }
    const reason = `以下时距不能同时成立：${[...cycle].map(describe).join('；')}`
    for (const rule of cycle) conflict(rule.toId, reason)
  }
  // 用作者锚定的日期求能同时满足其余条件的最早日期，保留锚点作为硬约束。
  const earliest = new Map(anchored)
  for (let pass = 0; pass < participants.size; pass++) {
    let advanced = false
    for (const edge of bounds) {
      const from = earliest.get(edge.fromId)
      if (from === undefined || conflicts.has(edge.fromId) || conflicts.has(edge.toId)) continue
      const next = from + edge.days
      if (next <= (earliest.get(edge.toId) ?? -Infinity)) continue
      if (anchored.has(edge.toId)) {
        conflict(edge.source.toId, `${describe(edge.source)}与「${label(edge.toId)}」的锚定日期冲突`)
        continue
      }
      earliest.set(edge.toId, next)
      advanced = true
    }
    if (!advanced) break
  }
  const calculated = new Map<string, DateResult>(), visiting = new Set<string>()
  function visit(id: string): DateResult {
    const earlier = calculated.get(id)
    if (earlier) return earlier
    if (visiting.has(id)) return { day: null, date: null, fixed: false, basis: ['事件先后形成循环'], conflict: true }
    visiting.add(id)
    const date = fixed.get(id), anchor = date && anchors.get(date.anchorId)
    const exact = anchored.get(id)
    const basis = date ? [anchor?.date ? `${anchor.name}（${anchor.date}）${date.days < 0 ? '前' : '后'} ${Math.abs(date.days)} 天`
      : `${anchor?.name ?? '相对日期锚点'}缺少起点日期`] : []
    let missing = !!date && exact === undefined
    let hasConflict = conflicts.has(id)
    for (const edge of incoming.get(id) ?? []) {
      const source = visit(edge.fromId)
      hasConflict ||= !!source.conflict
      const ready = edge.days !== null && source.day !== null
      if (!ready) missing = true
      basis.push(ready ? `${edge.basis}（${source.date}）` : `${edge.basis} · ${source.conflict ? '前序事件约束冲突' :
        source.date ? '耗时未知' : '前序日期未知'}`)
    }
    basis.push(...conflicts.get(id) ?? [])
    const candidate = earliest.get(id)
    if (candidate !== undefined && (candidate < dateMin || candidate > dateMax)) { hasConflict = true; basis.push('超出可表示的日期范围') }
    const day = hasConflict || missing || candidate === undefined ? null : candidate
    const result = { day, date: day === null ? null : new Date(day * dayMs).toISOString().slice(0, 10),
      fixed: exact !== undefined, basis: basis.length ? basis : ['缺少日期锚点或前序约束'], ...(hasConflict ? { conflict: true } : {}) }
    calculated.set(id, result)
    visiting.delete(id)
    return result
  }
  for (const event of events) visit(event.id)
  return calculated
}

export function confirmedStoryRoute(value: unknown, work: Pick<WorkSnapshot, 'plot' | 'world'>) {
  const route = readStoryRoute(value, routeBasis(work))
  if ([...storyDates(route, storyEvents(work)).values()].some(({ conflict }) => conflict)) {
    throw new Error('时间约束存在冲突，请调整后重新预览。')
  }
  return route
}
