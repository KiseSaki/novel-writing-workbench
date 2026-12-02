import { isUnicodeText } from './library.ts'

export interface SavedSearchChapter {
  workId: string
  chapterId: string
  chapterTitle: string
  volumeTitle: string
  revision: number
  body: string
}

export interface BookSearchHit {
  chapter: SavedSearchChapter
  start: number
  end: number
  line: number
  column: number
  before: string
  match: string
  after: string
  cutBefore: boolean
  cutAfter: boolean
}

export function bookSearchQuery(input: string): string {
  const query = input.trim()
  return query.includes('\0') || !isUnicodeText(query) ? '' : query
}

export function findBookHits(workId: string, query: string, chapters: readonly SavedSearchChapter[]): BookSearchHit[] {
  if (!query) return []
  const hits: BookSearchHit[] = []
  // 存储端按当前卷章顺序给出已保存正文。重叠的命中也各有独立的选区。
  for (const chapter of chapters) {
    if (chapter.workId !== workId) continue
    const { body } = chapter
    let line = 1
    let lineStart = 0
    let newline = body.indexOf('\n')
    for (let start = body.indexOf(query); start !== -1; start = body.indexOf(query, start + 1)) {
      while (newline !== -1 && newline < start) {
        line++
        lineStart = newline + 1
        newline = body.indexOf('\n', lineStart)
      }
      const end = start + query.length
      const from = Math.max(0, start - 36)
      const to = Math.min(body.length, end + 40)
      // 不在代理对中间截断逐字片段。偏移仍使用原生选区所需的 UTF-16 单位。
      const excerptStart = /[\uDC00-\uDFFF]/u.test(body.charAt(from)) ? from - 1 : from
      const excerptEnd = /[\uDC00-\uDFFF]/u.test(body.charAt(to)) ? to + 1 : to
      hits.push({ chapter, start, end, line, column: start - lineStart + 1,
        before: body.slice(excerptStart, start), match: body.slice(start, end), after: body.slice(end, excerptEnd),
        cutBefore: excerptStart > 0, cutAfter: excerptEnd < body.length })
    }
  }
  return hits
}

export function isCurrentBookHit(hit: BookSearchHit, current: SavedSearchChapter | null): current is SavedSearchChapter {
  const original = hit.chapter
  // 即使书库替换后碰巧复用了修订号，也只在整章正文完全相同时接受原偏移。
  return current !== null && current.workId === original.workId && current.chapterId === original.chapterId &&
    current.revision === original.revision && current.body === original.body &&
    current.body.slice(hit.start, hit.end) === hit.match
}
