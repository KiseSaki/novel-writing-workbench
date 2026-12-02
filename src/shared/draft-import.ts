import { maximumTitleLength, normalizeBody, validTitle } from './library.ts'
import type { ImportChapter } from './library'

export const maximumDraftBytes = 16 * 1024 * 1024
export const draftSizeMessage = '旧稿文件超过 16 MiB，请拆成较小的 TXT 后再导入。'
const heading = /^[\t \u3000]*(第[0-9〇零一二三四五六七八九十百千万两]+章)(?:(?:[\t \u3000]*[：:、][\t \u3000]*|[\t \u3000]+)([\s\S]*))?$/u

export function parseDraft(bytes: Uint8Array): ImportChapter[] {
  if (bytes.byteLength > maximumDraftBytes) throw new Error(draftSizeMessage)
  let body: string
  try {
    body = normalizeBody(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new Error('这份旧稿不是有效的 UTF-8 文本，请另存为 UTF-8 TXT 后再试。')
  }
  if (body.includes('\0')) throw new Error('旧稿包含 NUL 字符，请使用纯文本 TXT。')
  if (!body.trim()) throw new Error('旧稿没有可导入的内容。')

  const chapters: ImportChapter[] = []
  let chapterTitle: string | undefined
  let chapterStart = 0
  for (let start = 0, line = 1; start < body.length; line++) {
    const newline = body.indexOf('\n', start)
    const end = newline === -1 ? body.length : newline
    const next = newline === -1 ? end : end + 1
    const match = heading.exec(body.slice(start, end))
    if (match) {
      const title = match[2]?.trim() || match[1]
      const length = title.length
      if (!validTitle(title)) {
        const reason = length > maximumTitleLength
          ? `超过 ${maximumTitleLength} 个字符的上限（表情等字符可能按两个计）`
          : '含控制字符或无效的文字'
        throw new Error(`第 ${line} 行的章名${reason}。请修改 TXT 副本中的该行章名，再重新选择。`)
      }
      const preceding = body.slice(chapterStart, start)
      if (chapterTitle) chapters.push({ title: chapterTitle, body: preceding })
      else if (preceding.trim()) chapters.push({ title: '前言', body: preceding })
      chapterTitle = title
      chapterStart = next
    }
    start = next
  }
  if (!chapterTitle) return [{ title: '正文', body }]
  chapters.push({ title: chapterTitle, body: body.slice(chapterStart) })
  return chapters
}

export function isDraftFileName(fileName: string) {
  return fileName.length > 4 && fileName.toLowerCase().endsWith('.txt')
}

export function readDraftBytes(fileName: string, bytes: Uint8Array) {
  if (!isDraftFileName(fileName)) throw new Error('请选择一份 UTF-8 .txt 旧稿。')
  const bookTitle = fileName.slice(0, -4).replace(/[\u0000-\u001f]/gu, ' ').trim().slice(0, maximumTitleLength).toWellFormed().trim()
  return { fileName, bookTitle: bookTitle || '未命名作品', chapters: parseDraft(bytes) }
}
