import type { AnalysisPosition } from '../shared/chapter-analysis'
import { clampPosition } from '../shared/library.ts'
import { quoteOffsets } from './text-anchor.ts'

const nearby = 32

function excerpt(body: string, start: number, end: number, radius: number) {
  const edges = clampPosition(body, { selectionStart: start - radius, selectionEnd: end + radius, scrollTop: 0 })
  return { before: body.slice(edges.selectionStart, start), after: body.slice(end, edges.selectionEnd) }
}

function withinParagraph(text: string, side: 'before' | 'after') {
  // 保留最近的原句旁文。在扩展部分遇到空行时，收在相邻段落的边界。
  if (side === 'before') {
    if (text.length <= nearby + 1) return text
    const breakAt = text.lastIndexOf('\n\n', text.length - nearby - 2)
    return breakAt < 0 ? text : text.slice(breakAt + 2)
  }
  const breakAt = text.indexOf('\n\n', nearby)
  return breakAt < 0 ? text : text.slice(0, breakAt)
}

function indistinguishable(positions: AnalysisPosition[]) {
  const grouped = new Map<string, AnalysisPosition[]>()
  for (const position of positions) {
    const key = JSON.stringify([position.before, position.after])
    const group = grouped.get(key)
    if (group) group.push(position)
    else grouped.set(key, [position])
  }
  return [...grouped.values()].filter((group) => group.length > 1)
}

export function reviewPositions(body: string, quote: string): AnalysisPosition[] {
  let cursor = 0
  let line = 1
  let column = 1
  const positions: AnalysisPosition[] = []
  for (const start of quoteOffsets(body, quote)) {
    // 章内行列按作者可核对的换行与 Unicode 字符计数，采纳仍使用原有 UTF-16 选区。
    while (cursor < start) {
      const codePoint = body.codePointAt(cursor)!
      if (codePoint === 10) {
        line++
        column = 1
      } else column++
      cursor += codePoint > 0xffff ? 2 : 1
    }
    const end = start + quote.length
    positions.push({ start, end, line, column, ...excerpt(body, start, end, nearby) })
  }

  // 只扩展仍相同的摘录，留出窄窗阅读空间。仍无法区分时交给作者核对章内原文。
  for (const radius of [64, 128]) {
    for (const side of ['before', 'after'] as const) {
      const groups = indistinguishable(positions)
      if (!groups.length) return positions
      for (const group of groups) {
        const expanded = group.map(({ start, end }) => withinParagraph(excerpt(body, start, end, radius)[side], side))
        if (new Set(expanded).size > 1) group.forEach((position, index) => { position[side] = expanded[index] })
      }
    }
  }
  return positions
}
