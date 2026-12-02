import { clampPosition } from '../shared/library.ts'
import { createHash } from 'node:crypto'
import { projectCharacterSelection } from '../shared/character-anchor.ts'
import { joinChapters } from '../shared/chapter-flow.ts'
import type { ReplaySave } from '../shared/chapter-flow'
import type { Chapter, TextSelection } from '../shared/library'
import type { EvidenceSnapshot, WorkSnapshot } from '../shared/webdav'
import { readSnapshot } from '../shared/work-snapshot.ts'
import type Database from 'better-sqlite3'

export type TextAnchor = Omit<TextSelection, 'chapterId'> & { quote: string; before: string; after: string }
export type TextChapter = Pick<Chapter, 'body' | 'revision'>
type ChapterSources = ((chapterId: string, digest: string) => string | undefined) & {
  retained?: (source: EvidenceSnapshot, current: string) => number | undefined
}

const contextSize = 32
const editLimit = 256
const comparisonLimit = 1_000_000

function onBoundaries(body: string, start: number, end: number) {
  const safe = clampPosition(body, { selectionStart: start, selectionEnd: end, scrollTop: 0 })
  return safe.selectionStart === start && safe.selectionEnd === end
}

function evidence(body: string, revision: number, start: number, end: number): TextAnchor {
  const left = Math.max(0, start - contextSize)
  const right = Math.min(body.length, end + contextSize)
  return {
    revision, start, end, quote: body.slice(start, end),
    before: body.slice(onBoundaries(body, left, start) ? left : left + 1, start),
    after: body.slice(end, onBoundaries(body, end, right) ? right : right - 1),
  }
}

export function* quoteOffsets(body: string, quote: string) {
  for (let start = body.indexOf(quote); start !== -1; start = body.indexOf(quote, start + 1)) {
    if (onBoundaries(body, start, start + quote.length)) yield start
  }
}

function contextAt(body: string, anchor: Pick<TextAnchor, 'quote' | 'before' | 'after'>, start: number) {
  const end = start + anchor.quote.length
  return {
    before: body.slice(Math.max(0, start - anchor.before.length), start),
    after: body.slice(end, end + anchor.after.length),
  }
}

function matchesContext(body: string, anchor: Pick<TextAnchor, 'quote' | 'before' | 'after'>, start: number) {
  const { before, after } = contextAt(body, anchor, start)
  return before === anchor.before && after === anchor.after
}

function editDistance(before: string, after: string, limit: number): number | undefined {
  let start = 0
  let oldEnd = before.length
  let newEnd = after.length
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const oldLength = oldEnd - start
  const newLength = newEnd - start
  if (Math.abs(oldLength - newLength) > limit) return undefined
  if (!oldLength || !newLength) return oldLength + newLength

  // Myers 的每条对角线只记录当前编辑次数下能走到的最远旧稿位置。
  const offset = limit + 1
  const furthest = new Int32Array(2 * offset + 1)
  let comparisons = comparisonLimit
  for (let edits = 0; edits <= limit; edits++) {
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const index = offset + diagonal
      const insert = diagonal === -edits || (diagonal !== edits && furthest[index - 1] < furthest[index + 1])
      let oldPos = insert ? furthest[index + 1] : furthest[index - 1] + 1
      let newPos = oldPos - diagonal
      while (oldPos < oldLength && newPos < newLength && before[start + oldPos] === after[start + newPos]) {
        if (--comparisons === 0) return undefined
        oldPos++
        newPos++
      }
      if (oldPos >= oldLength && newPos >= newLength) return edits
      furthest[index] = oldPos
    }
  }
}

function passageSides(body: string, start: number, end: number) {
  const sides = new Map<string, number>()
  for (const match of body.matchAll(/[^\n\p{Sentence_Terminal}]+\p{Sentence_Terminal}*/gu)) {
    const passage = match[0].trim()
    if (!/[\p{Letter}\p{Number}]/u.test(passage)) continue
    const side = match.index + match[0].length <= start ? -1 : match.index >= end ? 1 : 0
    sides.set(passage, sides.has(passage) ? 0 : side)
  }
  return sides
}

function followsText(before: string, after: string, oldStart: number, newStart: number, quoteLength: number) {
  const oldLeft = before.slice(0, oldStart)
  const newLeft = after.slice(0, newStart)
  const oldRight = before.slice(oldStart + quoteLength)
  const newRight = after.slice(newStart + quoteLength)
  if (oldLeft === newLeft || oldRight === newRight) return true

  // 先排除引文本身，再比较分侧和整段的最小编辑量。跨过保留文字会丢掉本可匹配的内容。
  const leftEdits = editDistance(oldLeft, newLeft, editLimit)
  if (leftEdits === undefined) return false
  const rightEdits = editDistance(oldRight, newRight, editLimit - leftEdits)
  if (rightEdits === undefined) return false
  const splitEdits = leftEdits + rightEdits
  if (splitEdits === oldLeft.length + newLeft.length + oldRight.length + newRight.length) return false
  if (editDistance(oldLeft + oldRight, newLeft + newRight, splitEdits) !== splitEdits) return false

  // 同样短的编辑路径也可能跨过唯一保留的整句或整行；这种冲突仍交给作者重选。
  const oldSides = passageSides(before, oldStart, oldStart + quoteLength)
  const newSides = passageSides(after, newStart, newStart + quoteLength)
  for (const [passage, side] of oldSides) {
    if (side !== 0 && newSides.get(passage) === -side) return false
  }
  return true
}

function containsAnchor(body: string, anchor: Pick<TextAnchor, 'start' | 'end' | 'quote'>) {
  return anchor.end - anchor.start === anchor.quote.length && onBoundaries(body, anchor.start, anchor.end) &&
    body.startsWith(anchor.quote, anchor.start)
}

export function bodyDigest(body: string) {
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

export function evidenceSnapshot(chapterId: string, anchor: TextAnchor, body?: string, bodyHash?: string): EvidenceSnapshot {
  const { start, end, quote, before, after } = anchor
  const offsets = body !== undefined && containsAnchor(body, anchor) ? quoteOffsets(body, quote) : undefined
  const unique = offsets?.next().value === start && offsets.next().done === true
  return { chapterId, start, end, quote, before, after, bodyHash: bodyHash ?? (body === undefined ? null : bodyDigest(body)), unique }
}

export function storedWork(json: string | null | undefined, workId: string): WorkSnapshot | undefined {
  if (!json) return
  try { return readSnapshot(json, workId) } catch {
    // 无法核对的共同稿不能用作出处原版。
  }
}

export function chapterSources(received: WorkSnapshot | undefined, ...works: (WorkSnapshot | undefined)[]) {
  const bodies = new Map<string, Set<string>>()
  const digests = new Map<string, Map<string, string>>()
  for (const work of works) for (const volume of work?.volumes ?? []) for (const { id, body } of volume.chapters) {
    let versions = bodies.get(id)
    if (!versions) bodies.set(id, versions = new Set())
    versions.add(body)
  }
  function find(chapterId: string, digest: string) {
    let byDigest = digests.get(chapterId)
    if (!byDigest) {
      byDigest = new Map([...bodies.get(chapterId) ?? []].map((body) => [bodyDigest(body), body]))
      digests.set(chapterId, byDigest)
    }
    return byDigest.get(digest)
  }
  const history = new Map(received?.history?.map((version) => [version.id, version]))
  const candidates = new Map<string, Map<string, { body: string; at: number }[]>>()
  const saved = new Map<string, ReplaySave[]>()
  function add(chapterId: string, body: string, at: number) {
    let chapter = candidates.get(chapterId)
    if (!chapter) candidates.set(chapterId, chapter = new Map())
    const digest = bodyDigest(body)
    let copies = chapter.get(digest)
    if (!copies) chapter.set(digest, copies = [])
    copies.push({ body, at })
  }
  for (const record of received?.chapterFlow ?? []) {
    if (record.kind === 'save') {
      let chapter = saved.get(record.chapterId)
      if (!chapter) saved.set(record.chapterId, chapter = [])
      chapter.push(record)
      continue
    }
    const [left, right] = record.versions.map((id) => history.get(id))
    if (!left || left.chapterId !== record.left || left.createdAt !== record.at || left.kind !== 'manual') continue
    if (record.kind === 'split') add(left.chapterId, left.body, record.at)
    else if (right && right.chapterId === record.right && right.createdAt === record.at && right.kind === 'manual') {
      add(left.chapterId, left.body, record.at)
      add(right.chapterId, right.body, record.at)
      add(left.chapterId, joinChapters(left.body, right.body).body, record.at)
    }
  }
  for (const changes of saved.values()) changes.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  function retained(source: EvidenceSnapshot, current: string) {
    const originals = candidates.get(source.chapterId)?.get(source.bodyHash!)
    if (!originals) return
    const offsets = quoteOffsets(current, source.quote)
    const { value: expected, done } = offsets.next()
    if (done || !offsets.next().done) return
    const changes = saved.get(source.chapterId) ?? []
    for (const original of originals) {
      if (!containsAnchor(original.body, source) || !matchesContext(original.body, source, source.start)) continue
      const occurrences = quoteOffsets(original.body, source.quote)
      if (occurrences.next().value !== source.start || !occurrences.next().done) continue
      let body = original.body, start = source.start, end = source.end
      let verified = true
      // 对同章留版逐次重放。每次差异须与其原文吻合，并且不接触选区内部。
      for (const edit of changes) {
        if (edit.at <= original.at) continue
        const from = edit.start, to = from + edit.before.length
        if (from < edit.left.length || to > body.length || !body.startsWith(edit.left + edit.before + edit.right, from - edit.left.length) ||
            (to > start && from < end)) {
          verified = false
          break
        }
        if (to <= start) {
          const shift = edit.after.length - edit.before.length
          start += shift
          end += shift
        }
        body = body.slice(0, from) + edit.after + body.slice(to)
      }
      if (verified && body === current && start === expected) return start
    }
  }
  return Object.assign(find, { retained })
}

export function receivedAnchor(chapter: TextChapter, source: EvidenceSnapshot, bodyHash: string,
  original: ChapterSources): TextAnchor | undefined {
  const { body, revision } = chapter
  if (!source.bodyHash || source.pending) return
  if (source.bodyHash === bodyHash) {
    return containsAnchor(body, source) && matchesContext(body, source, source.start)
      ? evidence(body, revision, source.start, source.end) : undefined
  }
  if (!source.unique) return
  // 从摘要核对过的原版追踪选区。唯一同文及局部上下文都可能来自异处副本。
  const previous = original(source.chapterId, source.bodyHash)
  const start = (previous !== undefined && containsAnchor(previous, source) && matchesContext(previous, source, source.start)
    ? projectCharacterSelection(previous, body, source.start, source.end) : undefined) ?? original.retained?.(source, body)
  if (start !== undefined) return evidence(body, revision, start, start + source.quote.length)
}

export function projectEditedCharacter(previous: TextChapter, body: string, anchor: TextAnchor, desktopLocal: boolean): TextAnchor | undefined {
  if (anchor.revision !== previous.revision || !containsAnchor(previous.body, anchor)) return
  const start = projectCharacterSelection(previous.body, body, anchor.start, anchor.end, desktopLocal)
  if (start !== undefined) return evidence(body, previous.revision + 1, start, start + anchor.quote.length)
}

function relocate(previous: string, body: string, anchor: TextAnchor): number | undefined {
  let first: number | undefined
  let repeated = false
  let contextual: number | undefined
  const hasContext = Boolean(anchor.before || anchor.after)
  for (const start of quoteOffsets(body, anchor.quote)) {
    if (first === undefined) first = start
    else repeated = true
    if (hasContext && matchesContext(body, anchor, start)) {
      if (contextual !== undefined) return undefined
      contextual = start
    }
  }
  if (first === undefined) return undefined
  const candidate = contextual ?? (repeated ? undefined : first)
  if (candidate === undefined) return undefined
  for (const start of quoteOffsets(previous, anchor.quote)) {
    // 旧稿有同文时，当前候选及原选区都必须能用已存上下文和旧稿中的其他命中区分。
    if (start !== anchor.start && (contextual === undefined || matchesContext(previous, anchor, start))) return undefined
  }
  if (followsText(previous, body, anchor.start, candidate, anchor.quote.length)) return candidate
}

function restoreEarlierAnchor(previous: string, body: string, anchor: TextAnchor): number | undefined {
  if (!quoteOffsets(previous, anchor.quote).next().done) return undefined
  const offsets = quoteOffsets(body, anchor.quote)
  const { value: start, done } = offsets.next()
  if (done || !offsets.next().done) return undefined
  const { before, after } = contextAt(body, anchor, start)
  // 更早的版本只容许章边界截短已存上下文，至少一侧仍须完整吻合。
  if (!anchor.before.endsWith(before) || !anchor.after.startsWith(after)) return undefined
  if ((before && before === anchor.before) || (after && after === anchor.after)) return start
}

export function selectedAnchor(chapter: TextChapter, { revision, start, end }: TextSelection): TextAnchor {
  if (chapter.revision !== revision) throw new Error('章节正文已更新，请重读后重新选择原句。')
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > chapter.body.length ||
    start >= end || !onBoundaries(chapter.body, start, end) || !chapter.body.slice(start, end).trim()) {
    throw new Error('请选择完整且非空的原文。')
  }
  return evidence(chapter.body, revision, start, end)
}

export function workChapterAnchor(db: Database.Database, workId: string, selection: TextSelection): TextAnchor {
  const chapter = db.prepare<[string, string], TextChapter>(`
    SELECT c.body, c.revision FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE c.id = ? AND v.work_id = ?
  `).get(selection.chapterId, workId)
  if (!chapter) throw new Error('出处章节不属于当前作品。')
  return selectedAnchor(chapter, selection)
}

export function relocateAnchor(previous: TextChapter, body: string, anchor: TextAnchor, restoredRevision?: number): TextAnchor | undefined {
  const revision = previous.revision + 1
  if (restoredRevision === anchor.revision && containsAnchor(body, anchor)) return { ...anchor, revision }
  if (anchor.revision !== previous.revision) {
    // 待定位后没有连续的已确认选区，普通编辑无法区分原出处和保留下来的副本。
    if (restoredRevision === undefined || restoredRevision >= anchor.revision) return undefined
    const start = restoreEarlierAnchor(previous.body, body, anchor)
    return start === undefined ? undefined : evidence(body, revision, start, start + anchor.quote.length)
  }
  if (previous.body === body) return { ...anchor, revision }
  if (!containsAnchor(previous.body, anchor)) return undefined
  const start = relocate(previous.body, body, anchor)
  if (start !== undefined) return evidence(body, revision, start, start + anchor.quote.length)
}
