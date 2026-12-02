import { isUnicodeText, normalizeBody, validTitle } from './library.ts'
import { factKey, itemFields, personFields } from './continuity.ts'
import { plotChapterIds, plotEvidence } from './plot.ts'
import type { WorkSnapshot } from './webdav'

export const sandboxChannel = 'library:story-sandbox'
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
export const sandboxFields = {
  body: '章节正文', account: '事件叙述', result: '事件结果', effect: '伏笔回收效果',
  authorAnswer: '伏笔作者答案', relationship: '人物关系', status: '状态', description: '设定描述',
} as const
export type SandboxField = keyof typeof sandboxFields
export type SandboxValue = string | number | null
type Key = `${string}:${SandboxField}`
type Impact = { id: string; label: string; via: string }
export type SandboxTarget = { key: Key; label: string; value: SandboxValue; impacts: Impact[];
  mode?: 'person' | 'number'; nullable?: boolean; slot?: string }
type AncestorDraft = { chapterId: string; chapterTitle: string; targets: SandboxTarget[] }
type Ancestor = AncestorDraft & { kind: 'ancestor'; id: string }
type Branch = { kind: 'branch'; id: string; ancestorId: string; title: string }
type Change = { kind: 'change'; id: string; branchId: string; key: Key; value: SandboxValue }
type Selection = { key: Key; current: SandboxValue; candidate: SandboxValue; overwrite: boolean }
type Receipt = { kind: 'receipt'; id: string; branchId: string; entries: Selection[] }
export type SandboxRecord = Ancestor | Branch | Change | Receipt
export type SandboxCommand = { op: 'create'; id: string; fromAncestorId?: string; chapterId: string; title: string } |
  { op: 'edit'; branchId: string; key: Key; expected?: SandboxValue; value: SandboxValue } |
  { op: 'apply'; id: string; branchId: string; entries: Selection[] }
export type SandboxResult = { applied?: Key[]; warning?: string }
export interface SandboxApi {
  state(): Promise<SandboxState>
  write(command: SandboxCommand): Promise<SandboxResult>
}
export type SandboxState = { records: SandboxRecord[]; chapters: { id: string; title: string }[];
  people: { id: string; name: string }[]; targets: SandboxTarget[] }

const invalid = (): never => { throw new Error('沙盘记录有误，请重新打开作品。') }
const changed = (): never => { throw new Error('预览中的内容已变化。请重新核对当前值，再确认。') }
const compare = (a: string, b: string) => a < b ? -1 : a === b ? 0 : 1
const compareImpact = (a: Impact, b: Impact) => compare(a.id, b.id) || compare(a.via, b.via)
export const changeId = (branchId: string, key: Key) => `change:${branchId}:${key}`
export function sandboxKey(key: Key) {
  const [id, field] = key.split(':') as [string, SandboxField]
  return { id, field }
}
function targetKey(value: unknown): Key {
  if (typeof value !== 'string') return invalid()
  const { id, field } = sandboxKey(value as Key)
  return uuid.test(id) && Object.hasOwn(sandboxFields, field) && value === `${id}:${field}` ? value as Key : invalid()
}
function record(value: unknown, keys?: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || keys &&
      (!keys.every((key) => Object.hasOwn(value, key)) || Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key)))) return invalid()
  return value as Record<string, unknown>
}
function identifier(value: unknown) { return typeof value === 'string' && uuid.test(value) ? value : invalid() }
function text(value: unknown) {
  return typeof value === 'string' && isUnicodeText(value) && normalizeBody(value) === value && !value.includes('\0') ? value : invalid()
}
function title(value: unknown) { return typeof value === 'string' && validTitle(value) ? value : invalid() }
function sandboxValue(value: unknown): SandboxValue {
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : text(value)
}
function list<T>(value: unknown, parse: (row: unknown) => T): T[] {
  return Array.isArray(value) ? value.map(parse) : invalid()
}
function unique<T>(rows: T[], key: (row: T) => string) {
  if (new Set(rows.map(key)).size !== rows.length) return invalid()
  return rows
}
function readSelection(value: unknown): Selection {
  const row = record(value, ['key', 'current', 'candidate', 'overwrite'])
  if (typeof row.overwrite !== 'boolean') return invalid()
  return { key: targetKey(row.key), current: sandboxValue(row.current), candidate: sandboxValue(row.candidate), overwrite: row.overwrite }
}
function readTarget(value: unknown): SandboxTarget {
  const row = record(value, ['key', 'label', 'value', 'impacts'], ['mode', 'nullable', 'slot'])
  if (row.mode !== undefined && row.mode !== 'person' && row.mode !== 'number' || row.nullable !== undefined && row.nullable !== true) return invalid()
  const target = { key: targetKey(row.key), label: text(row.label), value: sandboxValue(row.value),
    impacts: list(row.impacts, (entry) => {
      const item = record(entry, ['id', 'label', 'via'])
      return { id: identifier(item.id), label: text(item.label), via: text(item.via) }
    }), ...(row.mode ? { mode: row.mode as SandboxTarget['mode'] } : {}), ...(row.nullable ? { nullable: true } : {}),
    ...(row.slot === undefined ? {} : { slot: text(row.slot) }) }
  return validValue(target, target.value) ? target : invalid()
}
export function readSandbox(value: unknown, chapters: ReadonlySet<string>): SandboxRecord[] {
  const rows = unique(list<SandboxRecord>(value, (raw) => {
    const row = record(raw)
    if (row.kind === 'ancestor') {
      record(raw, ['kind', 'id', 'chapterId', 'chapterTitle', 'targets'])
      const chapterId = identifier(row.chapterId)
      const targets = unique(list(row.targets, readTarget), (target) => target.key)
      if (!chapters.has(chapterId) || !targets.some(({ key }) => key === `${chapterId}:body`)) return invalid()
      return { kind: row.kind, id: identifier(row.id), chapterId, chapterTitle: title(row.chapterTitle), targets }
    }
    if (row.kind === 'branch') {
      record(raw, ['kind', 'id', 'ancestorId', 'title'])
      return { kind: row.kind, id: identifier(row.id), ancestorId: identifier(row.ancestorId), title: title(row.title) }
    }
    if (row.kind === 'receipt') {
      record(raw, ['kind', 'id', 'branchId', 'entries'])
      return { kind: row.kind, id: identifier(row.id), branchId: identifier(row.branchId), entries: unique(list(row.entries, readSelection), (entry) => entry.key) }
    }
    if (row.kind !== 'change') return invalid()
    record(raw, ['kind', 'id', 'branchId', 'key', 'value'])
    const branchId = identifier(row.branchId), key = targetKey(row.key)
    const id = changeId(branchId, key)
    if (id !== row.id) return invalid()
    return { kind: row.kind, id, branchId, key, value: sandboxValue(row.value) }
  }), (row) => row.id)
  const ancestors = new Map(rows.filter((row) => row.kind === 'ancestor').map((row) => [row.id, new Map(row.targets.map((target) => [target.key, target]))]))
  const branches = new Map(rows.filter((row) => row.kind === 'branch').map((row) => [row.id, ancestors.get(row.ancestorId)]))
  for (const row of rows) {
    if (row.kind === 'branch' && !branches.get(row.id)) return invalid()
    if (row.kind === 'change' || row.kind === 'receipt') {
      const targets = branches.get(row.branchId)
      const entries = row.kind === 'change' ? [{ key: row.key, candidate: row.value }] : row.entries
      if (!targets || !entries.length) return invalid()
      for (const entry of entries) {
        const target = targets.get(entry.key)
        if (!target || !validValue(target, entry.candidate)) return invalid()
      }
    }
  }
  return rows.sort((a, b) => compare(a.id, b.id))
}

export function sandboxState(work: WorkSnapshot): SandboxState {
  const chapters = work.volumes.flatMap((volume) => volume.chapters)
  const chapterIds = new Set(chapters.map(({ id }) => id))
  const people = work.characters?.people ?? []
  const plot = work.plot ?? [], facts = work.continuity ?? [], world = work.world?.entries ?? []
  const labels = new Map([...chapters.map(({ id, title }) => [id, title] as const),
    ...[...people, ...plot, ...world].map(({ id, name }) => [id, name] as const)])
  const factLabels = new Map(facts.map((fact) => {
    const subjects = [fact.subjectId, fact.relatedId].flatMap((id) => id ? [labels.get(id) ?? id] : [])
    const field = fact.relationType ?? (fact.field === 'question' ? '未决疑问' :
      personFields[fact.field as keyof typeof personFields] ?? itemFields[fact.field as keyof typeof itemFields])
    return [fact.id, [...subjects, field].join(' · ')]
  }))
  for (const [id, label] of factLabels) labels.set(id, label)
  const linked = new Map<string, Impact[]>()
  function link(left: string, right: string | null | undefined, via: string) {
    if (!right || left === right || !labels.has(right) || !labels.has(left)) return
    for (const [id, other] of [[left, right], [right, left]]) {
      const links = linked.get(id) ?? []
      if (!links.some((entry) => entry.id === other && entry.via === via)) links.push({ id: other, label: labels.get(other)!, via })
      linked.set(id, links)
    }
  }
  for (const item of plot) {
    for (const id of plotChapterIds(item)) link(item.id, id, item.kind === 'clue' ? '伏笔埋设或回收章节' : '事件叙述或揭示章节')
    for (const { source } of plotEvidence(item)) link(item.id, source.chapterId, '剧情出处章节')
    if ('eventIds' in item) for (const id of item.eventIds) link(item.id, id, '关联事件')
    if (item.kind === 'event' && item.links) {
      for (const id of item.links.personIds) link(item.id, id, '事件人物')
      for (const id of [...item.links.entryIds, item.links.placeId]) link(item.id, id, '事件设定')
    }
  }
  for (const fact of facts) {
    for (const id of [fact.effectiveChapterId, fact.revealChapterId]) link(fact.id, id, '关系或状态的生效与揭示章节')
    link(fact.id, fact.eventId, '关系或状态的关联事件')
    for (const id of [fact.subjectId, fact.relatedId]) link(fact.id, id, '关系或状态主体')
  }
  for (const row of work.world?.sources ?? []) if (!('deleted' in row)) link(row.entryId, row.evidence.chapterId, '设定出处章节')
  for (const row of work.world?.references ?? []) if (!('deleted' in row)) link(row.fromId, row.to.id, '设定关联')
  for (const links of linked.values()) links.sort(compareImpact)
  const targets: SandboxTarget[] = []
  function add(id: string, field: SandboxField, value: SandboxValue, rules?: Pick<SandboxTarget, 'mode' | 'nullable' | 'slot'>) {
    const direct = linked.get(id) ?? []
    // 顺着直接记录核对相邻事件、伏笔和出处，保留每一条影响依据。
    const impacts = [...direct]
    for (const entry of direct) {
      if (chapterIds.has(entry.id)) continue
      for (const other of linked.get(entry.id) ?? []) {
        if (other.id !== id && !impacts.some((known) => known.id === other.id))
          impacts.push({ ...other, via: `${entry.label} → ${other.via}` })
      }
    }
    impacts.sort(compareImpact)
    targets.push({ key: `${id}:${field}`, label: labels.get(id)!, value, impacts, ...rules })
  }
  for (const chapter of chapters) add(chapter.id, 'body', chapter.body)
  for (const item of plot) {
    if (item.kind === 'event') { add(item.id, 'account', item.account); add(item.id, 'result', item.result) }
    if (item.kind === 'clue') { add(item.id, 'authorAnswer', item.authorAnswer); add(item.id, 'effect', item.effect) }
  }
  for (const fact of facts) {
    const mode = fact.field === 'owner' || fact.field === 'holder' ? 'person' :
      fact.field === 'quantity' || fact.field === 'consumption' ? 'number' : undefined
    const nullable = fact.field === 'question' || fact.field === 'consumption' ? undefined : true
    add(fact.id, fact.field === 'relationship' ? 'relationship' : 'status', fact.value,
      { ...(mode ? { mode } : {}), ...(nullable ? { nullable } : {}), slot: factKey(fact) })
  }
  for (const entry of world) add(entry.id, 'description', entry.description)
  return { records: work.sandbox ?? [], chapters: chapters.map(({ id, title }) => ({ id, title })),
    people: people.map(({ id, name }) => ({ id, name })), targets }
}

function validValue(target: SandboxTarget, value: SandboxValue) {
  const { field } = sandboxKey(target.key)
  if (value === null) return target.nullable === true
  if (target.mode === 'person') return typeof value === 'string' && uuid.test(value)
  if (target.mode === 'number') return typeof value === 'number' && Number.isSafeInteger(value) && value >= (target.nullable ? 0 : 1)
  if (typeof value !== 'string') return false
  if (field === 'body' || field === 'description') return true
  return value.length <= 8000 && (field !== 'relationship' && field !== 'status' || !!value.trim())
}

export function sandboxRows(state: SandboxState, branchId: string) {
  const branch = state.records.find((row) => row.kind === 'branch' && row.id === branchId) as Branch | undefined
  const ancestor = state.records.find((row) => row.kind === 'ancestor' && row.id === branch?.ancestorId) as Ancestor | undefined
  const current = new Map(state.targets.map((target) => [target.key, target]))
  const changes = new Map(state.records.filter((row): row is Change => row.kind === 'change' && row.branchId === branchId)
    .map((row) => [row.key, row.value]))
  const receipts = new Map<Key, Set<SandboxValue>>()
  for (const row of state.records) if (row.kind === 'receipt' && row.branchId === branchId) {
    for (const entry of row.entries) {
      const values = receipts.get(entry.key) ?? new Set<SandboxValue>()
      values.add(entry.candidate)
      receipts.set(entry.key, values)
    }
  }
  const rows = (ancestor?.targets ?? []).map((target) => {
    const formal = current.get(target.key), proposal = changes.get(target.key)
    const live = formal?.slot === target.slot ? formal : undefined
    const diverged = !!live && live.value !== target.value && live.value !== proposal
    return { target, live, proposal, diverged, applied: proposal !== undefined && receipts.get(target.key)?.has(proposal) === true }
  })
  return { branch, ancestor, rows }
}

export function captureSandboxAncestor(state: SandboxState, command: SandboxCommand): AncestorDraft | undefined {
  if (command.op !== 'create' || command.fromAncestorId !== undefined ||
      state.records.some((row) => row.kind === 'ancestor' && row.chapterId === command.chapterId)) return
  const chapterIndex = state.chapters.findIndex(({ id }) => id === command.chapterId)
  if (chapterIndex < 0) return changed()
  const writableChapters = new Set(state.chapters.slice(chapterIndex).map(({ id }) => id))
  // 保留正式章节顺序，其他资料按稳定字段标识排列，避免各端数据库读出次序影响祖先身份。
  const chapters = state.targets.filter(({ key }) => {
    const { id, field } = sandboxKey(key)
    return field === 'body' && writableChapters.has(id)
  })
  const records = state.targets.filter(({ key }) => sandboxKey(key).field !== 'body').sort((a, b) => compare(a.key, b.key))
  const targets = [...chapters, ...records]
  return { chapterId: command.chapterId, chapterTitle: state.chapters[chapterIndex].title, targets }
}

export function identifySandboxAncestor(draft: AncestorDraft, sha256: string): Ancestor {
  // 以摘要生成 UUID，沿用已有快照中的祖先标识格式。
  const id = `${sha256.slice(0, 8)}-${sha256.slice(8, 12)}-8${sha256.slice(13, 16)}-8${sha256.slice(17, 20)}-${sha256.slice(20, 32)}`
  return { kind: 'ancestor', id, ...draft }
}

export function sandboxSyncNotice(work: WorkSnapshot) {
  const chapters = new Set<string>()
  for (const row of work.sandbox ?? []) if (row.kind === 'ancestor') {
    if (chapters.has(row.chapterId)) return '同一起始章有不同的固定祖先。同步会保留各组及其分支，可在剧情沙盘选择祖先后比较。'
    chapters.add(row.chapterId)
  }
}

export function sandboxWrite(state: SandboxState, command: SandboxCommand, newAncestor?: Ancestor):
  { records: SandboxRecord[]; entries: Selection[]; applied?: Key[] } {
  const rows = new Map(state.records.map((row) => [row.id, row]))
  let entries: Selection[] = []
  let applied: Key[] | undefined
  if (command.op === 'create') {
    const id = identifier(command.id), chapterId = identifier(command.chapterId)
    const name = title(command.title)
    if (!state.chapters.some((chapter) => chapter.id === chapterId)) return changed()
    const existing = rows.get(id)
    const prior = existing?.kind === 'branch' ? rows.get(existing.ancestorId) : undefined
    if (existing?.kind === 'branch' && existing.title === name && prior?.kind === 'ancestor' && prior.chapterId === chapterId &&
        (command.fromAncestorId === undefined || prior.id === command.fromAncestorId)) return { records: state.records, entries }
    if (existing) return invalid()
    const known = state.records.filter((row) => row.kind === 'ancestor').filter((row) => row.chapterId === chapterId)
    const requested = command.fromAncestorId === undefined ? undefined : identifier(command.fromAncestorId)
    let ancestor = requested ? known.find((row) => row.id === requested) : known.length === 1 ? known[0] : undefined
    if (!ancestor && (known.length || requested)) throw new Error('请先选择此起始章要沿用的固定祖先。')
    if (!ancestor) {
      if (!newAncestor || newAncestor.chapterId !== chapterId || rows.has(newAncestor.id) || newAncestor.id === id) return invalid()
      ancestor = newAncestor
      rows.set(newAncestor.id, newAncestor)
    }
    rows.set(id, { kind: 'branch', id, ancestorId: ancestor.id, title: name })
  } else {
    const branchId = identifier(command.branchId)
    const branch = sandboxRows(state, branchId)
    if (!branch.ancestor) return changed()
    const targets = new Map(branch.rows.map((row) => [row.target.key, row]))
    if (command.op === 'edit') {
      const key = targetKey(command.key), value = sandboxValue(command.value)
      const row = targets.get(key)
      if (!row || !validValue(row.target, value)) throw new Error('候选值与正式字段的格式不符。')
      if (row.proposal !== value) {
        if (row.proposal !== command.expected) return changed()
        const id = changeId(branchId, key)
        rows.set(id, { kind: 'change', id, branchId, key, value })
      }
    } else if (command.op === 'apply') {
      const id = identifier(command.id)
      const selections = unique(list(command.entries, readSelection), (entry) => entry.key)
      if (!selections.length) return invalid()
      const previous = rows.get(id)
      if (previous) {
        if (previous.kind !== 'receipt' || previous.branchId !== branchId || JSON.stringify(previous.entries) !== JSON.stringify(selections)) return invalid()
        return { records: state.records, entries, applied: selections.map((entry) => entry.key) }
      }
      for (const entry of selections) {
        const row = targets.get(entry.key)
        if (!row?.live || row.live.value !== entry.current || row.proposal !== entry.candidate || row.applied ||
            row.proposal === row.target.value || !validValue(row.live, entry.candidate) || row.diverged !== entry.overwrite) return changed()
        if (row.live.mode === 'person' && entry.candidate !== null && !state.people.some((person) => person.id === entry.candidate)) return changed()
      }
      entries = selections.filter((entry) => entry.current !== entry.candidate)
      applied = selections.map((entry) => entry.key)
      rows.set(id, { kind: 'receipt', id, branchId, entries: selections })
    } else return invalid()
  }
  return { records: [...rows.values()].sort((a, b) => compare(a.id, b.id)), entries, applied }
}
