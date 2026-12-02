import { clampPosition, isUnicodeText, normalizeBody, validTitle } from './library.ts'
import type { LibraryWrite } from './library'
import type { SavedSearchChapter } from './book-search'
import { readDeskChanges, validDeskText } from './writing-desk.ts'
import type { DeskChange } from './writing-desk'
import { bodyDigest as draftDigest, handoffSource } from './handoff.ts'

export { draftDigest }

export const taskKinds = { research: '待查', name: '待命名', dialogue: '待补对白' } as const
export type TaskKind = keyof typeof taskKinds
export type DraftSource = {
  chapterId: string; title: string; start: number; quote: string; before: string; after: string; digest: string
}
export type DraftTask = {
  id: string; kind: 'task'; source: DraftSource; category: TaskKind; person: string; place: string; tag: string;
  state: 'open' | 'later' | 'filled'; ideaId: string | null
}
export type DraftScrap = {
  id: string; kind: 'scrap'; source: DraftSource; remainder: string; state: 'archived' | 'restored'
}
export type DraftRecord = DraftTask | DraftScrap
export type DraftWrite = { record: DraftRecord; expected: DraftRecord | null; change?: DeskChange; manual?: { start: number; end: number } }
export type DraftApi = {
  records(workId: string): Promise<DraftRecord[]>
  write(workId: string, command: DraftWrite): Promise<LibraryWrite<number | null>>
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const hash = /^[\da-f]{64}$/u
const draftError = '待补或弃稿记录无效。'
export const draftChannel = 'library:draft-notebook'
export const staleDraft = '记录或正文已变化。请重读当前版本后再操作。'

function label(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value) && isUnicodeText(value)
}

export function readDraftRecord(input: unknown): DraftRecord {
  if (!input || typeof input !== 'object') throw new Error(draftError)
  const { id, kind, source, state, category, person, place, tag, ideaId, remainder } = input as Record<string, unknown>
  if (typeof id !== 'string' || !uuid.test(id) || !source || typeof source !== 'object') throw new Error(draftError)
  const { chapterId, title, start, quote, before, after, digest } = source as Record<string, unknown>
  if (Object.keys(source).length !== 7 || typeof chapterId !== 'string' || !uuid.test(chapterId) || !validTitle(title) ||
    typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || !validDeskText(quote) || !quote.trim() ||
    !validDeskText(before) || !validDeskText(after) || before.length > 50 || after.length > 50 ||
    typeof digest !== 'string' || !hash.test(digest)) throw new Error(draftError)
  const anchor = { chapterId, title, start, quote, before, after, digest }
  if (kind === 'task' && Object.keys(input).length === 9 && typeof category === 'string' && Object.hasOwn(taskKinds, category) &&
    label(person) && label(place) && label(tag) && (state === 'open' || state === 'later' || state === 'filled') &&
    (ideaId === null || (state === 'filled' && typeof ideaId === 'string' && uuid.test(ideaId)))) {
    return { id, kind, source: anchor, category: category as TaskKind, person, place, tag, state, ideaId }
  }
  if (kind === 'scrap' && Object.keys(input).length === 5 && typeof remainder === 'string' && hash.test(remainder) &&
    (state === 'archived' || state === 'restored')) return { id, kind, source: anchor, remainder, state }
  throw new Error(draftError)
}

export function readDraftWrite(command: DraftWrite): DraftWrite {
  const { manual } = command
  if (manual && (!Number.isSafeInteger(manual.start) || !Number.isSafeInteger(manual.end) || manual.start < 0 ||
    manual.start >= manual.end)) throw new Error(draftError)
  return { record: readDraftRecord(command.record), expected: command.expected === null ? null : readDraftRecord(command.expected),
    ...(command.change ? { change: readDeskChanges([command.change])[0] } : {}),
    ...(manual ? { manual: { start: manual.start, end: manual.end } } : {}) }
}

export async function draftSource(chapter: SavedSearchChapter, start: number, end: number): Promise<DraftSource> {
  const { body, chapterId, chapterTitle: title } = chapter
  const safe = clampPosition(body, { selectionStart: start, selectionEnd: end, scrollTop: 0 })
  const quote = body.slice(start, end)
  if (safe.selectionStart !== start || safe.selectionEnd !== end || !quote.trim()) throw new Error('请先选中完整且非空的正文。')
  const { before, after, bodyHash } = await handoffSource(chapterId, body, safe)
  return { chapterId, title, start, quote, before, after, digest: bodyHash }
}

export async function locateDraft(source: DraftSource, body: string) {
  const end = source.start + source.quote.length
  if (body.slice(source.start, end) !== source.quote || await draftDigest(body) !== source.digest) return
  return { start: source.start, end }
}

export function appendScrap(body: string, quote: string) {
  return body ? body + (body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n') + quote : quote
}

export function draftChange(chapter: SavedSearchChapter, start: number, end: number, text: string): DeskChange {
  const { chapterId, revision, body } = chapter
  return { chapterId, revision, before: body, after: body.slice(0, start) + normalizeBody(text) + body.slice(end) }
}
