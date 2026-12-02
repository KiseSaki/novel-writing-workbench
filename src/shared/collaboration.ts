import { countBodyWords, isUnicodeText, normalizeBody } from './library.ts'

export const collaborationChannel = 'collaboration:review'
export const collaborationPath = '/v1/review'
export const collaborationLimit = 64 * 1024 * 1024
export const roles = { read: '阅读', review: '阅读并提建议' } as const
export type ReviewRole = keyof typeof roles

export interface ManuscriptChapter {
  id: string
  title: string
  volume: string
  revision: number
  body: string
}

export interface Manuscript {
  id: string
  title: string
  chapters: ManuscriptChapter[]
}

export interface ReviewConnection { endpoint: string; token: string }
export interface Identity { id: string; name: string }
export interface ReviewWork { id: string; title: string; role: 'author' | ReviewRole }
export interface ReviewSession { identity: Identity; author: boolean; works: ReviewWork[] }
export interface PinnedChapter extends ManuscriptChapter { version: string; publishedAt: number }
export interface Suggestion {
  id: string
  chapterId: string
  chapterTitle: string
  author: Identity
  version: string
  revision: number
  start: number
  end: number
  line: number
  original: string
  replacement: string
  createdAt: number
  status: 'pending' | 'applying' | 'accepted'
  acceptedAt?: number
}

export interface ReviewDetails {
  work: ReviewWork
  chapters: Omit<PinnedChapter, 'body'>[]
  suggestions: Suggestion[]
  grants?: (Identity & { role: ReviewRole })[]
  people?: Identity[]
}

export interface ReviewApplication {
  workId: string
  chapter: PinnedChapter
  suggestion: Suggestion
}

export type AdoptionResult =
  | { kind: 'conflict' | 'accepted' }
  | { kind: 'saved'; chapterId: string; warning?: string; pending?: boolean }

export interface ReviewCommands {
  session: { input: object; result: ReviewSession }
  work: { input: { workId: string }; result: ReviewDetails }
  chapter: { input: { workId: string; chapterId: string }; result: PinnedChapter }
  suggest: { input: { workId: string; chapterId: string; version: string; start: number; end: number; replacement: string }; result: ReviewDetails }
  grant: { input: { workId: string; personId: string; role: ReviewRole | null }; result: ReviewDetails }
}

export interface CollaborationApi {
  request<K extends keyof ReviewCommands>(connection: ReviewConnection, op: K, args: ReviewCommands[K]['input']): Promise<ReviewCommands[K]['result']>
  manuscript(workId: string): Promise<Manuscript>
  publish(connection: ReviewConnection, workId: string): Promise<ReviewDetails>
  adopt(connection: ReviewConnection, workId: string, suggestionId: string, deviceId: string): Promise<AdoptionResult>
  copy(text: string): Promise<void>
}

export function reviewSelection(body: string, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > body.length ||
      /[\uDC00-\uDFFF]/u.test(body.charAt(start)) || /[\uDC00-\uDFFF]/u.test(body.charAt(end))) return
  const selection = body.slice(start, end)
  if (selection.trim() && isUnicodeText(selection)) return selection
}

export function replacementText(value: string) {
  const normalized = normalizeBody(value)
  if (normalized.length > 160_000 || normalized.includes('\0') || !isUnicodeText(normalized)) {
    throw new Error('请输入有效的替换文字，最多 16 万字符。')
  }
  return normalized
}

export function applyReviewTo(body: string, app: ReviewApplication) {
  const { chapter, suggestion } = app
  const original = reviewSelection(body, suggestion.start, suggestion.end)
  if (body !== chapter.body || original === undefined || original !== suggestion.original) return
  const replacement = replacementText(suggestion.replacement)
  if (original === replacement) return
  return body.slice(0, suggestion.start) + replacement + body.slice(suggestion.end)
}

export const previewTargets = { manuscript: '通用稿件', submission: '投稿纯文本' } as const
export type PreviewTarget = keyof typeof previewTargets

export function manuscriptPreview(chapters: ManuscriptChapter[], target: PreviewTarget, chinesePunctuation = false, chapterId?: string) {
  const punctuation: Record<string, string> = { ',': '，', ';': '；', ':': '：', '?': '？', '!': '！' }
  const sections = chapters.flatMap((chapter, index) => {
    if (chapterId && chapter.id !== chapterId) return []
    const formatted = target === 'submission' ? chapter.body.split('\n').map((line) => line.trim())
      .filter(Boolean).join('\n\n') : chapter.body
    const body = chinesePunctuation ? formatted.replace(/(\p{Script=Han})([,;:?!]+)/gu,
      (_, han: string, marks: string) => han + [...marks].map((mark) => punctuation[mark]).join('')) : formatted
    return [{ id: chapter.id, heading: target === 'submission' ? `第${index + 1}章 ${chapter.title}` : chapter.title,
      body, words: countBodyWords(chapter.body) }]
  })
  return { sections, words: sections.reduce((sum, chapter) => sum + chapter.words, 0),
    text: sections.map(({ heading, body }) => body ? `${heading}\n\n${body}` : heading).join('\n\n') }
}
