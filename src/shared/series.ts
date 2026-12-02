import { isUnicodeText, normalizeBody, validTitle, worldKinds } from './library.ts'
import type { TitledItem, WorldEntry } from './library'

export type SeriesInfo = TitledItem & { revision: number; editId: string }
export type SharedVersion = { id: string; seriesId: string; number: number; entry: WorldEntry; digest: string }
export type SharedPin = { entryId: string; versionId: string; number: number; name: string; digest: string; override: string | null; fixed?: SharedVersion }
export type SeriesSnapshot = { info: SeriesInfo | null; pins: SharedPin[] }
export type SeriesState = {
  work: TitledItem; snapshot?: SeriesSnapshot; catalog: SeriesInfo[]; versions: SharedVersion[]
  members: (TitledItem & { pins: SharedPin[] })[]
}
export type SeriesChange =
  | { kind: 'save'; info: SeriesInfo; expected: string | null }
  | { kind: 'join'; id: string | null; expected: string | null }
  | { kind: 'publish'; version: SharedVersion; source: string | null; useHere: boolean; expected: SharedPin | null }
  | { kind: 'pin'; versionId: string; expected: SharedPin | null }
  | { kind: 'override'; entryId: string; description: string | null; expected: SharedPin }
  | { kind: 'unpin'; entryId: string; expected: SharedPin }

export type SeriesCommit = { expected: SeriesSnapshot | null; next: SeriesSnapshot; published?: SharedVersion }
export type SeriesApi = {
  state: (workId: string) => Promise<SeriesState>
  save: (workId: string, change: SeriesChange) => Promise<{ dailyBackupWarning?: string }>
  recover: (workId: string, versionId: string) => Promise<{ dailyBackupWarning?: string }>
}
export const seriesChannel = 'library:series'
export const seriesRecoverChannel = 'webdav:recover-shared-version'
export const sharedTextLimit = 16000
export const invalidSeries = '系列资料不完整或版本不受支持，作品保持原样。'
export const staleSeries = '系列或作品引用已变化，请重新打开后再编辑。'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{64}$/u.test(value)
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const isBody = (value: unknown): value is string => typeof value === 'string' && value.length <= sharedTextLimit &&
  isUnicodeText(value) && !value.includes('\0') && normalizeBody(value) === value

function record(value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !keys.every((key) => Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))) throw new Error(invalidSeries)
  return value as Record<string, unknown>
}

export function readSeriesInfo(value: unknown): SeriesInfo {
  const { id, title, revision, editId } = record(value, ['id', 'title', 'revision', 'editId'])
  if (!isId(id) || !validTitle(title) || !isRevision(revision) || !isId(editId)) throw new Error(invalidSeries)
  return { id, title, revision, editId }
}

export function readSharedVersion(value: unknown): SharedVersion {
  const version = record(value, ['id', 'seriesId', 'number', 'entry', 'digest'])
  const { id, kind, name, aliases, description } = record(version.entry, ['id', 'kind', 'name', 'aliases', 'description'])
  if (!isId(version.id) || !isId(version.seriesId) || !isRevision(version.number) || !isDigest(version.digest) || !isId(id) || !validTitle(name) ||
    typeof kind !== 'string' || !Object.hasOwn(worldKinds, kind) || !Array.isArray(aliases) || aliases.length > 40 ||
    !aliases.every(validTitle) || aliases.includes(name) || new Set(aliases).size !== aliases.length || !isBody(description)) {
    throw new Error(invalidSeries)
  }
  return { id: version.id, seriesId: version.seriesId, number: version.number,
    entry: { id, kind: kind as WorldEntry['kind'], name, aliases, description }, digest: version.digest }
}

export async function sharedVersionDigest({ id, seriesId, number, entry }: Omit<SharedVersion, 'digest'>) {
  const bytes = new TextEncoder().encode(JSON.stringify({ id, seriesId, number, entry }))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function pinReference({ entryId, versionId, number, name, digest, override }: SharedPin): Omit<SharedPin, 'fixed'> {
  return { entryId, versionId, number, name, digest, override }
}

export function attachVersion(pin: SharedPin, seriesId: string, version: SharedVersion | undefined) {
  if (!version) return pinReference(pin)
  if (version.id !== pin.versionId || version.seriesId !== seriesId || version.entry.id !== pin.entryId ||
    version.number !== pin.number || version.entry.name !== pin.name || version.digest !== pin.digest) throw new Error(invalidSeries)
  return { ...pinReference(pin), fixed: version }
}

export function readSeriesSnapshot(value: unknown, wire = false): SeriesSnapshot {
  const { info, pins } = record(value, ['info', 'pins'])
  const series = info === null ? null : readSeriesInfo(info)
  if (!Array.isArray(pins) || !series && pins.length) throw new Error(invalidSeries)
  const seen = new Set<string>()
  const versions = new Set<string>()
  return { info: series, pins: pins.map((value): SharedPin => {
    const row = record(value, ['entryId', 'versionId', 'number', 'name', 'digest', 'override'], wire ? [] : ['fixed'])
    const { entryId, versionId, number, name, digest, override } = row
    if (!isId(entryId) || !isId(versionId) || !isRevision(number) || !validTitle(name) || !isDigest(digest) || override !== null && !isBody(override) ||
      seen.has(entryId) || versions.has(versionId)) throw new Error(invalidSeries)
    seen.add(entryId)
    versions.add(versionId)
    return attachVersion({ entryId, versionId, number, name, digest, override }, series!.id,
      Object.hasOwn(row, 'fixed') ? readSharedVersion(row.fixed) : undefined)
  }).sort((left, right) => left.entryId.localeCompare(right.entryId)) }
}

export function newerSeries(left: SeriesInfo, right: SeriesInfo) {
  return right.revision > left.revision || right.revision === left.revision && right.editId > left.editId ? right : left
}

export const fixedLabel = (number: number, id: string) => `V${number} · ${id.slice(0, 8)}`

export function seriesTransferScope(series: SeriesSnapshot | undefined) {
  if (!series?.info) return undefined
  const pins = series.pins.map((pin) => `${pin.name} ${fixedLabel(pin.number, pin.versionId)}${pin.override === null ? '' : '（含本书覆盖）'}`)
  return pins.length ? `随本书同步「${series.info.title}」中的 ${pins.join('、')}。` : `随本书同步系列「${series.info.title}」。`
}

export function needsSharedVersion(series: SeriesSnapshot | undefined) {
  return series?.pins.find((pin) => !pin.fixed)
}

export function prepareSeriesChange(state: SeriesState, change: SeriesChange): SeriesCommit {
  const expected = state.snapshot ?? null
  const info = expected?.info ?? null
  const pins = expected?.pins ?? []
  const result = (next: SeriesSnapshot, published?: SharedVersion) => ({ expected, next, ...(published ? { published } : {}) })
  const stale = () => { throw new Error(staleSeries) }
  if (change.kind === 'save') {
    const next = readSeriesInfo(change.info)
    if (change.expected === null) {
      if (info || next.revision !== 1 || state.catalog.some(({ id }) => id === next.id)) stale()
    } else if (!info || next.id !== info.id || change.expected !== info.editId || next.revision !== info.revision + 1 ||
      next.editId === info.editId) stale()
    return result({ info: next, pins })
  }
  if (change.kind === 'join') {
    if ((info?.id ?? null) !== change.expected) stale()
    const next = change.id === null ? null : state.catalog.find(({ id }) => id === change.id)
    if (next === undefined) stale()
    if (pins.length && info?.id !== change.id) throw new Error('请先移除本书的共享引用，再更改所属系列。')
    return result({ info: next ?? null, pins })
  }
  if (!info) throw new Error('请先把作品加入系列。')
  const find = (entryId: string, expectedPin: SharedPin | null) => {
    const current = pins.find((pin) => pin.entryId === entryId)
    if (JSON.stringify(current ? pinReference(current) : null) !==
      JSON.stringify(expectedPin ? pinReference(expectedPin) : null)) stale()
    return current
  }
  const withPin = (entryId: string, pin?: SharedPin) => readSeriesSnapshot({ info,
    pins: [...pins.filter((item) => item.entryId !== entryId), ...(pin ? [pin] : [])] })
  const use = (version: SharedVersion, override: string | null) => ({
    entryId: version.entry.id, versionId: version.id, number: version.number, name: version.entry.name, digest: version.digest, override, fixed: version,
  })
  if (change.kind === 'publish') {
    const version = readSharedVersion(change.version)
    const source = state.versions.find(({ id }) => id === change.source)
    if (version.seriesId !== info.id || typeof change.useHere !== 'boolean' ||
      (change.source === null ? version.number !== 1 || state.versions.some(({ entry }) => entry.id === version.entry.id) :
        !source || source.entry.id !== version.entry.id || version.number !== source.number + 1)) stale()
    const current = change.useHere ? find(version.entry.id, change.expected) : undefined
    return result(change.useHere ? withPin(version.entry.id, use(version, current?.override ?? null)) : { info, pins }, version)
  }
  if (change.kind === 'pin') {
    const version = state.versions.find(({ id }) => id === change.versionId)
    if (!version) throw new Error('固定版尚未下载。请在作品同步中重试。')
    const current = find(version.entry.id, change.expected)
    return result(withPin(version.entry.id, use(version, current?.override ?? null)))
  }
  if (change.kind !== 'override' && change.kind !== 'unpin') throw new Error(invalidSeries)
  const current = find(change.entryId, change.expected)
  if (!current) throw new Error(staleSeries)
  if (change.kind === 'unpin') return result(withPin(change.entryId))
  if (!current.fixed) throw new Error('请先恢复该固定版本。')
  return result(withPin(change.entryId, { ...current, override: change.description }))
}
