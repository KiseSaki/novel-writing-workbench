import { clampPosition, isUnicodeText, normalizeBody } from './library.ts'
import { paragraphSelection } from './plot.ts'
import type { WritingPosition } from './library'
import type { EvidenceSnapshot } from './webdav'

export type HandoffNote = { id: string; text: string; createdAt: number; done: boolean; source: EvidenceSnapshot }
export type HandoffWrite = { expected?: HandoffNote; note: HandoffNote; revision?: number }
export type HandoffApi = {
  notes(workId: string): Promise<HandoffNote[]>
  write(workId: string, write: HandoffWrite): Promise<void>
}
export type WorkSyncState = { bound: boolean; enabled: boolean; status: 'local' | 'synced' | 'conflict' }

export const handoffTextLimit = 1000
export const handoffChanged = '便签或正文已变化，请重读后再操作。'
export const syncLabels = { local: '仅在本机', synced: '已同步', conflict: '有冲突' } as const

export function validHandoffText(text: unknown): text is string {
  return typeof text === 'string' && text.length <= handoffTextLimit && text.trim() === text &&
    Boolean(text) && isUnicodeText(text) && !text.includes('\0') && normalizeBody(text) === text
}

export function activeHandoffs(notes: HandoffNote[]) {
  return notes.filter(({ done }) => !done).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

export async function bodyDigest(body: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function handoffSource(chapterId: string, body: string, position: WritingPosition): Promise<EvidenceSnapshot & { bodyHash: string }> {
  const safe = clampPosition(body, position)
  const { start, end } = paragraphSelection(body, safe.selectionStart, safe.selectionEnd)
  const quote = body.slice(start, end)
  if (!quote.trim()) throw new Error('请把光标放在有正文的段落，或选中要接写的原句。')
  const context = clampPosition(body, { selectionStart: Math.max(0, start - 32), selectionEnd: Math.min(body.length, end + 32), scrollTop: 0 })
  const left = context.selectionStart < start - 32 ? context.selectionStart + 2 : context.selectionStart
  return { chapterId, start, end, quote, before: body.slice(left, start), after: body.slice(end, context.selectionEnd),
    bodyHash: await bodyDigest(body), unique: body.indexOf(quote) === body.lastIndexOf(quote) }
}

export function showHandoffSelection(field: HTMLTextAreaElement, { start, end }: { start: number; end: number }) {
  field.focus({ preventScroll: true })
  field.setSelectionRange(start, end)
  // 用文本框的实际排版测量选区所在行，包括软换行。
  const mirror = document.createElement('div')
  const style = getComputedStyle(field)
  Object.assign(mirror.style, { position: 'fixed', top: '0', left: '0', visibility: 'hidden',
    boxSizing: 'border-box', width: field.clientWidth + 'px', font: style.font, lineHeight: style.lineHeight,
    letterSpacing: style.letterSpacing, padding: style.padding, whiteSpace: 'pre-wrap', overflowWrap: 'break-word' })
  const text = document.createTextNode(field.value)
  mirror.append(text)
  document.body.append(mirror)
  const caret = document.createRange()
  caret.setStart(text, start)
  caret.collapse(true)
  field.scrollTop = caret.getBoundingClientRect().top - mirror.getBoundingClientRect().top - field.clientHeight / 2
  mirror.remove()
}

export async function locateHandoff(body: string, source: EvidenceSnapshot) {
  if (source.pending) return
  const { start, end, quote, before, after, bodyHash, unique } = source
  if (body.slice(start, end) === quote && await bodyDigest(body) === bodyHash) return { start, end }
  const at = body.indexOf(quote)
  // 改动后的重复原句需要作者确认，避免跳到另一处相同对白。
  if (!unique || at < 0 || body.lastIndexOf(quote) !== at) return
  const nextEnd = at + quote.length
  if (before.trim() && body.slice(Math.max(0, at - before.length), at) === before ||
      after.trim() && body.slice(nextEnd, nextEnd + after.length) === after) return { start: at, end: nextEnd }
}
