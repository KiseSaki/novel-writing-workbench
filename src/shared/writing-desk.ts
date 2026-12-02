import { isUnicodeText, normalizeBody, validTitle } from './library.ts'
import type { LibraryWrite, TitledItem, WritingPosition } from './library'
import type { SavedSearchChapter } from './book-search'

export const referenceKinds = { chapter: '章节正文', outline: '章纲', material: '资料' } as const
export type ReferenceKind = keyof typeof referenceKinds
export const wordKinds = { person: '人物', place: '地名', term: '术语', phrase: '短语' } as const
export type WordKind = keyof typeof wordKinds

export type DeskReference = {
  id: string; kind: 'reference'; source: ReferenceKind; sourceId: string; title: string; body: string
}
export type DeskWord = { id: string; kind: 'word'; group: WordKind; text: string; approved: boolean; pronunciation?: string }
export type DeskHomophones = { id: string; kind: 'homophones'; text: string; other: string }
export type DeskRecord = DeskReference | DeskWord | DeskHomophones
export type DeskChange = { chapterId: string; revision: number; before: string; after: string }
export type DeskReceipt = { chapterId: string; revision: number }
export type DeskChapter = TitledItem & { volume: string }
export type DeskApi = {
  records(): Promise<DeskRecord[]>
  write(record: DeskRecord, expected: DeskRecord | null): Promise<LibraryWrite<void>>
  chapters(): Promise<DeskChapter[]>
  materials(): Promise<TitledItem[]>
  people(): Promise<string[]>
  source(kind: ReferenceKind, id: string): Promise<string>
  search(query: string): Promise<SavedSearchChapter[]>
  batch(changes: DeskChange[], undo: boolean): Promise<LibraryWrite<DeskReceipt[]>>
}

const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
export const referenceId = (source: ReferenceKind, sourceId: string) => source + ':' + sourceId
export const staleDeskBatch = '稿件已变化或有待处理草稿。请确认各章正文后重试，整批操作未写入。'
export const staleDeskRecord = '这条案头资料已变化。请保留当前文字，重新打开查看已保存版本。'

export function validDeskText(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && isUnicodeText(value) && normalizeBody(value) === value
}

export function validDeskWord(text: unknown): text is string {
  return validDeskText(text) && text.trim() === text && text.length > 0 && text.length <= 160 && !text.includes('\n')
}

export function validPronunciation(text: unknown): text is string {
  return typeof text === 'string' && text.length <= 80 && /^\p{Script=Han}+$/u.test(text)
}

export function isProofingRecord(record: DeskRecord) {
  return record.kind === 'homophones' || record.kind === 'word' && record.pronunciation !== undefined
}

export function readDeskRecord(input: unknown): DeskRecord {
  if (!input || typeof input !== 'object') throw new Error('案头资料无效。')
  const row = input as Record<string, unknown>
  const { id, kind } = row
  if (kind === 'reference' && Object.keys(row).length === 6) {
    const { source, sourceId, title, body } = row
    if (typeof source === 'string' && Object.hasOwn(referenceKinds, source) && typeof sourceId === 'string' &&
      idPattern.test(sourceId) && id === referenceId(source as ReferenceKind, sourceId) && validTitle(title) && validDeskText(body)) {
      return { id, kind, source: source as ReferenceKind, sourceId, title, body } as DeskReference
    }
  }
  if (kind === 'word' && Object.keys(row).length === (Object.hasOwn(row, 'pronunciation') ? 6 : 5)) {
    const { group, text, approved, pronunciation } = row
    if (typeof id === 'string' && idPattern.test(id) && typeof group === 'string' && Object.hasOwn(wordKinds, group) &&
      validDeskWord(text) && typeof approved === 'boolean' && (group !== 'phrase' || !approved) &&
      (!Object.hasOwn(row, 'pronunciation') || group !== 'phrase' && validPronunciation(pronunciation))) {
      return { id, kind, group: group as WordKind, text, approved, ...(typeof pronunciation === 'string' ? { pronunciation } : {}) }
    }
  }
  if (kind === 'homophones' && Object.keys(row).length === 4 && typeof id === 'string' && idPattern.test(id) &&
      validDeskWord(row.text) && validDeskWord(row.other) && row.text < row.other) {
    return { id, kind, text: row.text, other: row.other }
  }
  throw new Error('案头资料无效。')
}

export function readDeskChanges(input: unknown): DeskChange[] {
  if (!Array.isArray(input) || !input.length) throw new Error('请选择要修改的命中。')
  const seen = new Set<string>()
  return input.map((row: Partial<DeskChange>) => {
    if (!row || typeof row.chapterId !== 'string' || !idPattern.test(row.chapterId) || seen.has(row.chapterId) ||
      !Number.isSafeInteger(row.revision) || row.revision! < 0 || !validDeskText(row.before) || !validDeskText(row.after) ||
      row.before === row.after) throw new Error('替换稿无效。')
    seen.add(row.chapterId)
    return { chapterId: row.chapterId, revision: row.revision!, before: row.before, after: row.after }
  })
}

type Edit = { start: number; end: number; text: string }
export type DeskHit = Edit & { original: string }
export type DeskEdits = Map<string, DeskHit[]>
export type Correction = DeskHit & { category: '错字' | '病句'; explanation: string }

const spelling = [
  ['再接再励', '再接再厉'], ['迫不急待', '迫不及待'], ['一愁莫展', '一筹莫展'],
  ['按步就班', '按部就班'], ['目不瑕接', '目不暇接'], ['莫明其妙', '莫名其妙'],
  ['相形见拙', '相形见绌'], ['川流不息息', '川流不息'], ['张慌失措', '张皇失措'],
  ['谈笑风声', '谈笑风生'], ['一鼓做气', '一鼓作气'], ['以逸代劳', '以逸待劳'],
  ['望尘莫急', '望尘莫及'], ['一如继往', '一如既往'], ['不径而走', '不胫而走'],
  ['走头无路', '走投无路'], ['穿流不息', '川流不息'], ['声名雀起', '声名鹊起'],
  ['墨守陈规', '墨守成规'], ['天经地仪', '天经地义'], ['不知所错', '不知所措'],
  ['集思广议', '集思广益'], ['消声匿迹', '销声匿迹'], ['真知卓见', '真知灼见'],
] as const
const phrases = [
  [/仿佛好像|好像仿佛/gu, '仿佛', '两个词都表示相似，可留一个。'],
  [/忍俊不禁地笑了起来/gu, '忍俊不禁', '“忍俊不禁”已经表示忍不住发笑。'],
  [/首次第一次|第一次首次/gu, '第一次', '两个词都表示第一次。'],
  [/大约([零一二两三四五六七八九十百千万亿半\d.]+(?:个)?(?:天|年|米|人|分钟|小时|里|岁|斤|次))左右/gu, '大约$1', '“大约”和“左右”都表示估计。'],
] as const

export function literalDeskHits(body: string, query: string, text: string): DeskHit[] {
  if (!query) return []
  const hits: DeskHit[] = []
  for (let start = body.indexOf(query); start !== -1; start = body.indexOf(query, start + query.length)) {
    hits.push({ start, end: start + query.length, original: query, text })
  }
  return hits
}

export function chineseCorrections(body: string, words: DeskWord[], start = 0, end = body.length): Correction[] {
  const scope = body.slice(start, end)
  const approved = words.filter((word) => word.approved).flatMap(({ text }) => literalDeskHits(body, text, ''))
  const spellingHits: Correction[] = spelling.flatMap(([word, text]) =>
    literalDeskHits(scope, word, text).map((hit) => ({ ...hit, category: '错字', explanation: '通常写作“' + text + '”。' })))
  const phraseHits: Correction[] = phrases.flatMap(([rule, text, explanation]) =>
    Array.from(scope.matchAll(rule), ({ index, 0: original }) => ({
      start: index, end: index + original.length, original, text: original.replace(rule, text), category: '病句', explanation,
    })))
  return [...spellingHits, ...phraseHits].map((hit) => ({ ...hit, start: hit.start + start, end: hit.end + start }))
    .filter((hit) => !approved.some((word) => word.start < hit.end && hit.start < word.end))
    .sort((left, right) => left.start - right.start)
}

export function deskExcerpt(body: string, start: number, end: number) {
  const punctuation = /[。！？!?\n]/u
  let from = start
  let to = end
  while (from > 0 && !punctuation.test(body.charAt(from - 1)) && start - from < 48) from--
  while (to < body.length && !punctuation.test(body.charAt(to)) && to - end < 48) to++
  if (punctuation.test(body.charAt(to))) to++
  if (/[\uDC00-\uDFFF]/u.test(body.charAt(from))) from--
  if (/[\uDC00-\uDFFF]/u.test(body.charAt(to))) to++
  return { before: body.slice(from, start), after: body.slice(end, to) }
}

export function editedDeskText(body: string, edits: Edit[]) {
  let cursor = 0
  const parts = []
  for (const { start, end, text } of edits) {
    parts.push(body.slice(cursor, start), text)
    cursor = end
  }
  return parts.join('') + body.slice(cursor)
}

export function deskPosition(position: WritingPosition, edits: Edit[], reverse = false): WritingPosition {
  const move = (offset: number) => {
    let delta = 0
    for (const { start, end, text } of edits) {
      const length = end - start
      const from = reverse ? start + delta : start
      const original = reverse ? text.length : length
      const now = reverse ? length : text.length
      if (offset <= from) return reverse ? offset - delta : offset + delta
      if (offset < from + original) return (reverse ? start : start + delta) + Math.min(offset - from, now)
      delta += text.length - length
    }
    return reverse ? offset - delta : offset + delta
  }
  return { ...position, selectionStart: move(position.selectionStart), selectionEnd: move(position.selectionEnd) }
}
