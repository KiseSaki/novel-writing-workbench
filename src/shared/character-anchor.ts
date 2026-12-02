const passageSeparator = /[\n\r。！？.!?；;]+/u

function boundary(body: string, offset: number) {
  const left = body.charCodeAt(offset - 1), right = body.charCodeAt(offset)
  return !(left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff)
}

function uniqueAt(body: string, text: string, offset: number) {
  return body.indexOf(text) === offset && body.indexOf(text, offset + 1) < 0
}

function repeatsPassage(retained: string, extra: string, ignoredSelection: string) {
  // 重复的独立句段或分节标记只能否决章边变化，不能用于证明章内移位。
  const parts = (body: string) => body.split(passageSeparator).map((part) => part.replace(/^[ \t　]+|[ \t　]+$/gu, '')).filter(Boolean)
  const ignored = parts(ignoredSelection)
  const original = new Set(parts(retained))
  return parts(extra).some((text) => !(ignored.length === 1 && text === ignored[0]) && original.has(text))
}

export function projectCharacterSelection(previous: string, body: string, start: number, end: number,
  desktopLocal = false): number | undefined {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > previous.length ||
    start >= end || !boundary(previous, start) || !boundary(previous, end)) return
  if (previous === body) return start

  // 正文快照没有逐次编辑范围。只接受整份较短稿连续留在较长稿唯一的一端。
  const growing = body.length > previous.length
  const retained = growing ? previous : body
  const extended = growing ? body : previous
  if (!retained) return
  const offset = extended.indexOf(retained)
  const delta = extended.length - retained.length
  if ((offset !== 0 && offset !== delta) || !boundary(extended, offset) ||
    !boundary(extended, offset + retained.length) || !uniqueAt(extended, retained, offset)) return
  const retainedStart = growing ? start : start - offset
  const size = end - start
  if (retainedStart < 0 || retainedStart + size > retained.length) return

  const quote = retained.slice(retainedStart, retainedStart + size)
  if (!uniqueAt(retained, quote, retainedStart)) return
  const extendedStart = offset + retainedStart
  const extra = offset ? extended.slice(0, offset) : extended.slice(retained.length)
  // 桌面旧行为可区分很靠前的独立同句：前插必须在原选区的原偏移之前结束。
  const distinctLocalContext = desktopLocal && offset > 0 && offset <= retainedStart &&
    retainedStart + size < retained.length && extra.includes(quote)
  if (!uniqueAt(extended, quote, extendedStart) && !distinctLocalContext) return
  if (repeatsPassage(retained, extra, distinctLocalContext ? quote : '')) return
  return growing ? extendedStart : retainedStart
}
