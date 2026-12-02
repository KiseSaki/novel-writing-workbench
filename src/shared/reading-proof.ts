import { pinyin } from 'pinyin-pro'
import { handoffSource, locateHandoff, bodyDigest } from './handoff.ts'
import { validDeskWord } from './writing-desk.ts'
import type { DeskRecord, DeskWord } from './writing-desk'
import type { ManuscriptChapter } from './collaboration'
import type { CharacterProfile, SceneCard } from './library'

import { proofSpeechLimit } from './proof-voice.ts'
export const staleProof = '原章正文已变化，无法确认这一处。可以回到原章重新选择。'

export type TextRange = { start: number; end: number }
export type ProofTarget = TextRange & { chapter: ManuscriptChapter }
export type ReadingPart = { text: string; dialogue: boolean }
export type ReadingParagraph = TextRange & { text: string; parts: ReadingPart[] }
type PersonWord = { identity: string; term: string; aliases: string[] }
export type NameOccurrence = TextRange & { name: PersonWord; sentence: string }
export type NamePair = { id: string; scene: string; entries: [NameOccurrence, NameOccurrence] }

export function readingParagraphs(body: string): ReadingParagraph[] {
  const closes = new Map([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']])
  const stack: string[] = []
  let offset = 0
  return body.split('\n').map((text) => {
    const start = offset
    offset += text.length + 1
    const parts: ReadingPart[] = []
    const append = (char: string, dialogue: boolean) => {
      const last = parts.at(-1)
      if (last?.dialogue === dialogue) last.text += char
      else parts.push({ text: char, dialogue })
    }
    let head = true
    for (const char of text) {
      const closing = closes.get(char)
      if (closing && !(head && stack.at(-1) === closing)) stack.push(closing)
      append(char, stack.length > 0)
      if (char === stack.at(-1)) stack.pop()
      if (char.trim()) head = false
    }
    return { start, end: start + text.length, text, parts }
  })
}

export function pronunciationWords(records: DeskRecord[]) {
  const words = new Map<string, DeskWord>()
  for (const record of records) {
    if (record.kind === 'word' && record.group !== 'phrase' &&
      (!words.has(record.text) || record.pronunciation && !words.get(record.text)?.pronunciation)) {
      words.set(record.text, record)
    }
  }
  return words
}

export function proofTerms(terms: Iterable<string>) {
  const ordered = [...new Set(Array.from(terms).filter(validDeskWord))].sort((a, b) => b.length - a.length)
  return ordered.length ? new RegExp(ordered.map((term) => term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu') : undefined
}

export function readAs(text: string, words: Map<string, DeskWord>, terms: RegExp | undefined) {
  return terms ? text.replace(terms, (term) => words.get(term)?.pronunciation ?? term) : text
}

export function splitSpeech(text: string): string[] {
  const result: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + proofSpeechLimit, text.length)
    if (end < text.length) {
      const first = start + Math.floor(proofSpeechLimit / 2)
      const punctuation = [...text.slice(first, end).matchAll(/[。！？!?；;，、\s]/gu)].at(-1)
      if (punctuation) end = first + punctuation.index + 1
      if (/[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--
    }
    const chunk = text.slice(start, end).trim()
    if (chunk) result.push(chunk)
    start = end
  }
  return result
}

export async function locateProofing(body: string, target: ProofTarget) {
  if (body === target.chapter.body) return { start: target.start, end: target.end }
  const source = await handoffSource(target.chapter.id, target.chapter.body,
    { selectionStart: target.start, selectionEnd: target.end, scrollTop: 0 })
  return locateHandoff(body, source)
}

export function orderedNames(a: string, b: string) {
  return a < b ? [a, b] as const : [b, a] as const
}

export async function proofRecordId(kind: 'word' | 'pair', terms: readonly string[]) {
  const hash = await bodyDigest(JSON.stringify(['reading', kind, ...terms]))
  return [hash.slice(0, 8), hash.slice(8, 12), '5' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-')
}

function personWords(people: CharacterProfile[], words: Map<string, DeskWord>) {
  const matches = new Map<string, PersonWord | null>()
  for (const person of people) {
    const labels = [...new Set([person.name, ...person.aliases])].filter(validDeskWord)
    for (const term of labels) {
      matches.set(term, matches.has(term) ? null : { term, identity: person.id, aliases: labels.filter((label) => label !== term) })
    }
  }
  for (const word of words.values()) {
    if (word.group === 'person' && !matches.has(word.text)) {
      matches.set(word.text, { term: word.text, identity: word.id, aliases: [] })
    }
  }
  return new Map([...matches].flatMap(([term, person]) => person ? [[term, person] as const] : []))
}

function sceneRanges(chapter: ManuscriptChapter, scenes: SceneCard[], paragraphs: ReadingParagraph[]) {
  const { body, id, revision } = chapter
  const separators = [...body.matchAll(/^[\t \u3000]*(?:[*＊·—-]{3,})[\t \u3000]*$/gmu)]
  const boundaries: TextRange[] = []
  let start = 0
  for (const separator of separators) {
    boundaries.push({ start, end: separator.index })
    start = separator.index + separator[0].length
  }
  boundaries.push({ start, end: body.length })
  const anchored = scenes.flatMap(({ title, source }) => {
    const at = source?.location
    return at && at.chapterId === id && at.revision === revision && body.slice(at.start, at.end) === source.quote
      ? [{ start: at.start, end: at.end, title }] : []
  })
  if (anchored.length) {
    return anchored.flatMap((scene) => boundaries.map(({ start, end }) => ({
      start: Math.max(start, scene.start), end: Math.min(end, scene.end), title: scene.title,
    })).filter(({ start, end }) => end > start))
  }
  // 缺少场景锚点时，只在分场符明确的区间或单段内比较。
  if (separators.length) return boundaries.map((range, index) => ({ ...range, title: '第 ' + (index + 1) + ' 场' }))
  return paragraphs.filter(({ text }) => text.trim()).map(({ start, end }) => ({ start, end, title: '同一段' }))
}

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' })
const syllables = (text: string, useSurname: boolean) => pinyin(text, {
  type: 'array', toneType: 'none', surname: useSurname ? 'head' : 'off',
}).map((syllable) => syllable.toLowerCase())

function soundsClose(left: string[], right: string[]) {
  if (left.length !== right.length) return false
  const normalize = (syllable: string) => syllable.replace(/^(zh|ch|sh)/u, (value) => value[0])
    .replace(/^n/u, 'l').replace(/([aueio])ng$/u, '$1n')
  const differences = left.filter((syllable, index) => syllable !== right[index])
  return !differences.length || left.length > 1 && differences.length === 1 &&
    left.every((syllable, index) => normalize(syllable) === normalize(right[index]))
}

export function sameScenePairs(chapter: ManuscriptChapter, scenes: SceneCard[], people: CharacterProfile[], records: DeskRecord[]) {
  const words = pronunciationWords(records)
  const names = personWords(people, words)
  const matcher = proofTerms(names.keys())
  if (!matcher || names.size < 2) return []
  const sounds = new Map([...names.keys()].map((name) => [name,
    syllables(words.get(name)?.pronunciation ?? name, !words.get(name)?.pronunciation)]))
  const confirmed = new Set(records.flatMap((record) => record.kind === 'homophones' ? [JSON.stringify([record.text, record.other])] : []))
  const found = new Map<string, NamePair>()
  const paragraphs = readingParagraphs(chapter.body)
  const occurrences: NameOccurrence[] = []
  for (const paragraph of paragraphs) {
    for (const sentence of sentenceSegmenter.segment(paragraph.text)) {
      for (const match of sentence.segment.matchAll(matcher)) {
        const term = match[0], start = paragraph.start + sentence.index + match.index
        occurrences.push({ name: names.get(term)!, start, end: start + term.length, sentence: sentence.segment })
      }
    }
  }
  for (const range of sceneRanges(chapter, scenes, paragraphs)) {
    const present = new Map<string, NameOccurrence>()
    let left = 0, right = occurrences.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (occurrences[mid].start < range.start) left = mid + 1
      else right = mid
    }
    for (let i = left; i < occurrences.length && occurrences[i].start < range.end; i++) {
      const entry = occurrences[i]
      if (entry.end <= range.end && !present.has(entry.name.term)) present.set(entry.name.term, entry)
    }
    const entries = [...present.values()]
    for (let i = 0; i < entries.length; i++) {
      const first = entries[i]
      for (const second of entries.slice(i + 1)) {
        const a = first.name, b = second.name
        if (a.identity === b.identity || !soundsClose(sounds.get(a.term)!, sounds.get(b.term)!)) continue
        const key = JSON.stringify(orderedNames(a.term, b.term))
        if (confirmed.has(key)) continue
        const id = JSON.stringify([first.start, second.start])
        found.set(id, { id, scene: range.title, entries: [first, second] })
      }
    }
  }
  return [...found.values()]
}
