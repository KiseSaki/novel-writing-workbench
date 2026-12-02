import { countBodyWords, isUnicodeText, normalizeBody, validTitle } from './library.ts'
import { readingParagraphs } from './reading-proof.ts'
import { secretSlot } from './secret-knowledge.ts'
import type { ChapterVersionSnapshot, EvidenceSnapshot, WorkSnapshot } from './webdav'

export const chapterFlowChannel = 'library:chapter-flow'
export const staleChapterFlow = '正文或目录已经变化，请重新打开后核对。'
export const staleReplay = '现稿里的句子位置无法唯一确认，请回到正文核对。'
export const replayContext = 72
const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const reviewKinds = ['场景', '设定出处', '人物出场', '章节知识', '剧情出处', '事实原文', '知情原文', '停笔便签', '正文待补', '证词出处'] as const
type Chapter = WorkSnapshot['volumes'][number]['chapters'][number]
export type FlowManuscript = Pick<WorkSnapshot, 'volumes' | 'chapterFlow'>
export type PendingCutSource = { recordId: string; label: typeof reviewKinds[number]; chapterId: string; quote: string }
export type CutRecord = { id: string; kind: 'split' | 'merge'; left: string; right: string; at: number;
  versions: string[]; pending: PendingCutSource[] }
export type ReplaySave = { id: string; kind: 'save'; chapterId: string; at: number; start: number;
  before: string; after: string; left: string; right: string }
export type ChapterFlowRecord = CutRecord | ReplaySave
export type FlowDraft = { workId: string; chapterId: string; body: string }
export type SaveFlowDraft = <T>(draft: FlowDraft, commit: (revision: number) => Promise<T>) => Promise<T>
export type CutPlan = { id: string; chapterId: string; body: string; title: string } & (
  { kind: 'split'; offset: number; rightId: string; rightTitle: string } |
  { kind: 'merge'; neighborId: string; neighborBody: string; neighborTitle: string })
export type CutCommand = CutPlan & { revision: number }
export type CutResult = { chapterId: string; warning?: string }
export type ReplayCommand = { chapterId: string; revision: number; saveId: string; sentence: number }
export type FlowApi = {
  state(workId: string): Promise<WorkSnapshot>
  cut(workId: string, command: CutCommand): Promise<CutResult>
  recover(workId: string, command: ReplayCommand): Promise<{ start: number; end: number; warning?: string }>
}

export function absorbedChapters(flow: ChapterFlowRecord[] | undefined) {
  return new Map(flow?.flatMap((record) => record.kind === 'merge' ? [[record.right, record.left] as const] : []))
}

export function activeChapters(work: FlowManuscript) {
  const absorbed = absorbedChapters(work.chapterFlow)
  return work.volumes.flatMap((volume) => volume.chapters.filter(({ id }) => !absorbed.has(id)))
}

export function resolveAbsorbed(id: string, absorbed: ReadonlyMap<string, string>) {
  const seen = new Set<string>()
  while (absorbed.has(id) && !seen.has(id)) {
    seen.add(id)
    id = absorbed.get(id)!
  }
  return id
}

export function readChapterFlow(raw: unknown, chapters: ReadonlySet<string>, history: ChapterVersionSnapshot[]) {
  const invalid = () => { throw new Error('章节拆并或回放记录无效。') }
  const body = (value: unknown): value is string => typeof value === 'string' && isUnicodeText(value) &&
    !value.includes('\0') && normalizeBody(value) === value
  const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const versions = new Map(history.map((record) => [record.id, record.chapterId]))
  if (!Array.isArray(raw) || !raw.length) return invalid()
  const ids = new Set<string>()
  const records: ChapterFlowRecord[] = raw.map((value: ChapterFlowRecord) => {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !idPattern.test(value.id) ||
        ids.has(value.id) || !time(value.at)) return invalid()
    ids.add(value.id)
    if (value.kind === 'save') {
      const { id, kind, chapterId, at, start, before, after, left, right } = value
      if (Object.keys(value).length !== 9 || !chapters.has(chapterId) || !time(start) ||
          !body(before) || !body(after) || before === after || !body(left) || !body(right) ||
          left.length > replayContext || right.length > replayContext || left.length > start) return invalid()
      return { id, kind, chapterId, at, start, before, after, left, right }
    }
    const { id, kind, left, right, at, versions: kept, pending } = value
    if (Object.keys(value).length !== 7 || kind !== 'split' && kind !== 'merge' || left === right ||
        !chapters.has(left) || !chapters.has(right) || !Array.isArray(kept) ||
        kept.length !== (kind === 'split' ? 1 : 2) || versions.get(kept[0]) !== left ||
        kind === 'merge' && versions.get(kept[1]) !== right || !Array.isArray(pending)) return invalid()
    const sources = pending.map((source) => {
      if (!source || Object.keys(source).length !== 4 || !idPattern.test(source.recordId) || !reviewKinds.includes(source.label) ||
          source.chapterId !== left && (kind !== 'merge' || source.chapterId !== right) || !body(source.quote) || !source.quote.trim()) {
        return invalid()
      }
      return { recordId: source.recordId, label: source.label, chapterId: source.chapterId, quote: source.quote }
    })
    return { id, kind, left, right, at, versions: kept, pending: sources }
  })
  const merged = records.filter((record): record is CutRecord => record.kind === 'merge')
  const absorbed = absorbedChapters(merged)
  if (absorbed.size !== merged.length || merged.some(({ right }) => absorbed.has(resolveAbsorbed(right, absorbed)))) return invalid()
  return records.sort((a, b) => a.id.localeCompare(b.id))
}

export function splitAt(body: string, offset: number) {
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= body.length ||
      /[\ud800-\udbff]/u.test(body.charAt(offset - 1)) && /[\udc00-\udfff]/u.test(body.charAt(offset))) return
  const left = body.slice(0, offset), right = body.slice(offset)
  if (left.trim() && right.trim()) return [left, right] as const
}

export function suggestedCuts(body: string, offset: number) {
  const points = readingParagraphs(body).filter(({ text }) => text.trim()).slice(1).map(({ start }) => start)
  if (points.length < 2) {
    for (const match of body.matchAll(/[。！？!?；;]+[”’」』）)]*/gu)) points.push(match.index + match[0].length)
  }
  const first = body.search(/\S/u)
  const last = body.trimEnd().length
  const inside = (point: number) => point > first && point < last && !/[\udc00-\udfff]/u.test(body.charAt(point))
  const valid = new Set(points.filter(inside))
  if (valid.size < 2) for (let index = first + 1; index < last && valid.size < 2; index++) {
    if (inside(index)) valid.add(index)
  }
  return [...valid].sort((a, b) => Math.abs(a - offset) - Math.abs(b - offset) || a - b)
}

export function cutPreview(left: string, right: string) {
  const paragraphs = (body: string) => readingParagraphs(body).filter(({ text }) => text.trim())
  return { before: paragraphs(left).at(-1)?.text ?? '', after: paragraphs(right)[0]?.text ?? '',
    leftWords: countBodyWords(left), rightWords: countBodyWords(right) }
}

export function joinChapters(left: string, right: string) {
  if (!left || !right) return { body: left + right, offset: left.length }
  const boundary = (left.match(/\n*$/u)?.[0].length ?? 0) + (right.match(/^\n*/u)?.[0].length ?? 0)
  const separator = '\n'.repeat(Math.max(0, 2 - boundary))
  return { body: left + separator + right, offset: left.length + separator.length }
}

export function replaySave(id: string, chapterId: string, at: number, before: string, after: string): ReplaySave {
  let start = 0
  let end = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  if (/[\ud800-\udbff]/u.test(before.charAt(start - 1))) start--
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++
  if (end && /[\udc00-\udfff]/u.test(before.charAt(before.length - end))) end--
  const left = before.slice(Math.max(0, start - replayContext), start).replace(/^[\udc00-\udfff]/u, '')
  const right = before.slice(before.length - end, before.length - end + replayContext).replace(/[\ud800-\udbff]$/u, '')
  return { id, kind: 'save', chapterId, at, start, before: before.slice(start, before.length - end),
    after: after.slice(start, after.length - end), left, right }
}

function savedSentences(save: ReplaySave) {
  return [...save.before.matchAll(/[^\n。！？!?]+[。！？!?]+[”’」』）)]*/gu)]
    .map(({ 0: text, index: start }) => ({ text: text.trim(), start: start + (text.length - text.trimStart().length) }))
    .filter(({ text, start }) => text && (start > 0 || !save.left || /[\n。！？!?…”’」』）)]\s*$/u.test(save.left)))
}

export function replaySentences(save: ReplaySave) {
  return savedSentences(save).filter(({ text }) => !save.after.includes(text))
}

export function restoreReplaySentence(current: string, save: ReplaySave, sentence: number) {
  const selected = replaySentences(save)[sentence]
  if (!selected || current.includes(selected.text)) return
  const { left, before, after, right, start } = save
  const context = left + after + right
  if (!context) return
  const match = current.indexOf(context)
  if (match < 0 || current.indexOf(context, match + 1) >= 0 || (!left && start === 0 && match !== 0)) return
  // 仅用原顺序保留的唯一整句切开本次差异，把旧句放回它自己所在的改写范围。
  let previousEnd = 0
  let insertion = 0
  for (const retained of savedSentences(save)) {
    const offset = after.indexOf(retained.text)
    if (offset < 0) continue
    if (before.indexOf(retained.text) !== retained.start || before.indexOf(retained.text, retained.start + 1) >= 0 ||
        after.indexOf(retained.text, offset + 1) >= 0 || offset < previousEnd) return
    previousEnd = offset + retained.text.length
    if (retained.start < selected.start) insertion = previousEnd
  }
  const position = match + left.length + insertion
  return { body: current.slice(0, position) + selected.text + current.slice(position), start: position, end: position + selected.text.length }
}

export function cutOperation(work: WorkSnapshot, command: CutCommand, at: number, makeId: () => string, digest: (body: string) => string,
  revisionOf: (chapterId: string) => number) {
  const next = structuredClone(work)
  const absorbed = absorbedChapters(next.chapterFlow)
  const volume = next.volumes.find(({ chapters }) => chapters.some(({ id }) => id === command.chapterId))
  const current = volume?.chapters.find(({ id }) => id === command.chapterId)
  if (!volume || !current || absorbed.has(current.id) || current.body !== command.body || current.title !== command.title) {
    throw new Error(staleChapterFlow)
  }
  const active = activeChapters(next)
  const index = active.indexOf(current)
  let left = current
  let right: Chapter
  let kept: Chapter[]
  let projection: Map<string, { source: Chapter; target: (start: number, end: number) => { chapter: Chapter; start: number } | undefined }>
  if (command.kind === 'split') {
    const halves = splitAt(current.body, command.offset)
    if (!halves || !validTitle(command.rightTitle) || next.volumes.some(({ chapters }) => chapters.some(({ id }) => id === command.rightId))) {
      throw new Error('请核对断点和新章标题。')
    }
    kept = [{ ...current }]
    left.body = halves[0]
    right = { id: command.rightId, title: command.rightTitle, body: halves[1] }
    volume.chapters.splice(volume.chapters.indexOf(left) + 1, 0, right)
    projection = new Map([[current.id, { source: kept[0], target: (start, end) => end <= command.offset ? { chapter: left, start } :
      start >= command.offset ? { chapter: right, start: start - command.offset } : undefined }]])
  } else {
    const neighbor = active.find(({ id }) => id === command.neighborId)
    if (!neighbor || Math.abs(active.indexOf(neighbor) - index) !== 1 || neighbor.body !== command.neighborBody ||
        neighbor.title !== command.neighborTitle) throw new Error(staleChapterFlow)
    if (active.indexOf(neighbor) < index) left = neighbor
    right = left === neighbor ? current : neighbor
    kept = [{ ...left }, { ...right }]
    const joined = joinChapters(left.body, right.body)
    left.body = joined.body
    projection = new Map([
      [left.id, { source: kept[0], target: (start) => ({ chapter: left, start }) }],
      [right.id, { source: kept[1], target: (start) => ({ chapter: left, start: start + joined.offset }) }],
    ])
  }
  const pending: PendingCutSource[] = []
  const hashes = new Map<string, string>()
  const hash = (body: string) => {
    if (!hashes.has(body)) hashes.set(body, digest(body))
    return hashes.get(body)!
  }
  function move(evidence: EvidenceSnapshot, recordId: string, label: PendingCutSource['label']): EvidenceSnapshot {
    const edit = projection.get(evidence.chapterId)
    if (!edit) return evidence
    const { source } = edit
    const { start, end, quote } = evidence
    const target = edit.target(start, end)
    const unique = (body: string, offset: number) => body.indexOf(quote) === offset && body.indexOf(quote, offset + 1) < 0
    if (!evidence.pending && evidence.bodyHash === hash(source.body) && unique(source.body, start) && target && unique(target.chapter.body, target.start)) {
      const { chapter, start } = target
      const end = start + quote.length
      const before = chapter.body.slice(Math.max(0, start - 32), start).replace(/^[\udc00-\udfff]/u, '')
      const after = chapter.body.slice(end, end + 32).replace(/[\ud800-\udbff]$/u, '')
      return { chapterId: chapter.id, start, end, quote, before, after, bodyHash: hash(chapter.body), unique: true }
    }
    pending.push({ recordId, label, chapterId: source.id, quote })
    return { ...evidence, unique: false, pending: true }
  }
  for (const item of next.characters?.occurrences ?? []) if (!('deleted' in item)) item.evidence = move(item.evidence, item.id, '人物出场')
  for (const item of next.world?.sources ?? []) if (!('deleted' in item)) item.evidence = move(item.evidence, item.id, '设定出处')
  for (const scene of next.planning?.scenes ?? []) if (scene.evidence) {
    scene.evidence = move(scene.evidence, scene.id, '场景')
    scene.chapterId = scene.evidence.chapterId
  }
  for (const item of next.summaries ?? []) item.evidence = move(item.evidence, item.id, '章节知识')
  for (const item of next.plot ?? []) {
    if (item.kind === 'event' && item.evidence) {
      const original = item.evidence.chapterId
      item.evidence = move(item.evidence, item.id, '剧情出处')
      item.chapterId = item.evidence.chapterId
      if (item.links?.revealChapterId === original) item.links.revealChapterId = item.evidence.chapterId
    }
    if (item.kind === 'clue') {
      if (item.evidence) {
        item.evidence = move(item.evidence, item.id, '剧情出处')
        item.setupChapterId = item.evidence.chapterId
      }
      if (item.payoffEvidence) {
        item.payoffEvidence = move(item.payoffEvidence, item.id, '剧情出处')
        item.payoffChapterId = item.payoffEvidence.chapterId
      }
      item.relatedEvidence = item.relatedEvidence.map((source) => move(source, item.id, '剧情出处'))
    }
  }
  for (const item of next.continuity ?? []) if (item.evidence) {
    const original = item.revealChapterId
    item.evidence = move(item.evidence, item.id, '事实原文')
    item.revealChapterId = item.evidence.chapterId
    if (item.effectiveChapterId === original) item.effectiveChapterId = item.evidence.chapterId
  }
  for (const item of next.secrets ?? []) if (item.evidence) {
    const candidate = move(item.evidence, item.id, '知情原文')
    if (candidate.chapterId !== item.chapterId && next.secrets?.some((other) => other !== item &&
      secretSlot(other) === secretSlot({ ...item, chapterId: candidate.chapterId }))) {
      pending.push({ recordId: item.id, label: '知情原文', chapterId: item.chapterId, quote: item.evidence.quote })
      item.evidence = { ...item.evidence, unique: false, pending: true }
    } else {
      item.evidence = candidate
      item.chapterId = candidate.chapterId
    }
  }
  for (const item of next.testimonies ?? []) if (item.kind !== 'event') {
    item.evidence = move(item.evidence, item.id, '证词出处')
    if (command.kind === 'merge' && item.chapterId === right.id) item.chapterId = left.id
  }
  for (const note of next.handoff ?? []) note.source = move(note.source, note.id, '停笔便签')
  for (const item of next.draftNotebook ?? []) if (item.kind === 'task') {
    const { chapterId, start, quote, before, after, digest } = item.source
    const target = move({ chapterId, start, end: start + quote.length, quote, before, after, bodyHash: digest, unique: false }, item.id, '正文待补')
    if (target.unique) item.source = { chapterId: target.chapterId, title: target.chapterId === left.id ? left.title : right.title,
      start: target.start, quote, before: target.before, after: target.after, digest: target.bodyHash! }
  }
  const versions: ChapterVersionSnapshot[] = kept.map((chapter) => ({ id: makeId(), chapterId: chapter.id,
    body: chapter.body, revision: revisionOf(chapter.id), createdAt: at, kind: 'manual' }))
  const result: CutRecord = { id: command.id, kind: command.kind, left: left.id, right: right.id, at,
    versions: versions.map(({ id }) => id), pending }
  next.history = [...next.history ?? [], ...versions].sort((a, b) => a.id.localeCompare(b.id))
  next.chapterFlow = [...next.chapterFlow ?? [], result].sort((a, b) => a.id.localeCompare(b.id))
  next.version = next.blindReading?.length ? 26 : next.testimonies?.length ? 25 : next.publication?.length ? 24 : 23
  return { next, result }
}
