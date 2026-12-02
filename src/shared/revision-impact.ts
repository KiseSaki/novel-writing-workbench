import type { InjectionKey } from 'vue'
import { absorbedChapters, activeChapters, resolveAbsorbed } from './chapter-flow.ts'
import { isUnicodeText, normalizeBody } from './library.ts'
import { copySection } from './publication.ts'
import { readingParagraphs } from './reading-proof.ts'
import { ReviewManuscript, reviewSentences } from './review-rules.ts'
import type { Claim } from './testimony'
import type { EvidenceSnapshot, WorkSnapshot } from './webdav'

export const revisionImpactChannel = 'library:revision-impact'
export const staleImpact = '改稿依据已变化，请重新预览。'
export const impactTextLimit = 8000
export type ImpactQuote = { chapterId: string; start: number; quote: string }
export type RevisionChange = { kind: 'scene'; source: ImpactQuote } | { kind: 'fact'; fact: Claim & { kind: 'fact' }; next: string; nextChapterId: string }
export type ImpactFinding = { kind: RevisionChange['kind']; before: ImpactQuote; after: ImpactQuote; reason: string;
  next?: string; factId?: string; copyId?: string; related: Claim[] }
export type SavedExplanation = Omit<ImpactFinding, 'related'> & { id: string; explanation: string }
export interface RevisionImpactApi {
  save(workId: string, record: SavedExplanation): Promise<{ warning?: string }>
}
export const previewFactImpact: InjectionKey<(change: Extract<RevisionChange, { kind: 'fact' }>,
  apply: () => Promise<void>) => Promise<void>> = Symbol('改稿影响')

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
const id = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
const validText = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() &&
  value.length <= max && isUnicodeText(value) && !value.includes('\0') && normalizeBody(value) === value
const invalid = (): never => { throw new Error('改稿解释无效，或原文已不可用。') }

export function readExplanation(input: unknown, chapters?: ReadonlySet<string>): SavedExplanation {
  if (!input || typeof input !== 'object') return invalid()
  const row = input as Partial<SavedExplanation>
  const readQuote = (raw: unknown): ImpactQuote => {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 3) return invalid()
    const { chapterId, start, quote } = raw as Partial<ImpactQuote>
    if (!id(chapterId) || chapters && !chapters.has(chapterId) || typeof start !== 'number' ||
      !Number.isSafeInteger(start) || start < 0 || !validText(quote, impactTextLimit)) return invalid()
    return { chapterId, start, quote }
  }
  const { kind, next, factId, copyId, reason, explanation } = row
  if (!id(row.id) || !validText(reason, impactTextLimit) || !validText(explanation, impactTextLimit) ||
    explanation.trim() !== explanation || copyId !== undefined && !id(copyId) ||
    (kind !== 'fact' && kind !== 'scene') || (kind === 'fact' ? !id(factId) || !validText(next, impactTextLimit)
      : factId !== undefined || next !== undefined) || Object.keys(row).length !== 6 + Number(!!copyId) + (kind === 'fact' ? 2 : 0)) return invalid()
  return { id: row.id, kind, before: readQuote(row.before), after: readQuote(row.after), reason,
    ...(kind === 'fact' ? { next, factId } : {}), ...(copyId ? { copyId } : {}), explanation }
}

export function sameImpact(left: Omit<ImpactFinding, 'related'>, right: Omit<ImpactFinding, 'related'>) {
  const sameQuote = (a: ImpactQuote, b: ImpactQuote) => a.chapterId === b.chapterId && a.start === b.start && a.quote === b.quote
  return left.kind === right.kind && left.factId === right.factId && left.next === right.next &&
    sameQuote(left.before, right.before) && sameQuote(left.after, right.after)
}

export function matchesImpactQuote(body: string, source: ImpactQuote) {
  return body.slice(source.start, source.start + source.quote.length) === source.quote
}

const compact = (text: string) => text.replace(/[的\s]/gu, '')
const locationValue = (text: string) => compact(text).replace(/^了(?=.)/u, '').replace(/(?:里面|里边|里头|内部|之中|当中|之内|里|内|中)$/u, '')
const startsDialogue = /^[“‘「『]/u
const storeAction = /(?:塞|藏|放|锁|埋|搁|留|收|压)(?:进|入|在|到)([^，,；;。！？!?“”「」]+)[。！？!?]*$/u
const takeAction = /(?:取出|抽出|拿出|掏出|拿起|找到|摸出|取走|取回|捡起|拔出)/u
const assertion = /^(.+?)(藏在|放在|锁在|位于|是|由|在)(.+?)[。！？!?]*$/u
const directPlacement = /^(.+?)(?:把|将)(.+?)(?:塞|藏|放|锁|埋|搁|留|收|压)(?:进|入|在|到)(.+)$/u
const directLocation = /^(?:此刻|此时|目前|现在|仍然|仍|依旧|一直|确实|正|还|就)*(?:藏在|放在|锁在|位于|在)(.+)$/u
const directState = /^(?:此刻|此时|目前|现在|仍然|仍|依旧|一直|确实|正|还|就)*(?:是|由)(.+)$/u
const actionOrder = /(?:随后|随即|接着|然后|当即|便|又|顺手|已经|刚刚|终于)+$/u
const uncertainActor = /(?:猜|怀疑|认为|想|似乎|仿佛|可能|或许|也许|大概|恐怕|推测|不|未|没|别|莫|说|听|称|传|梦|差点|险些|试图|打算|准备|要|会|如果|假如|假设|倘|若|即使|即便|就算|哪怕|万一|难道|本可|本应|原可|原应|本来|原本|可以|应该)/u

function passages(chapterId: string, body: string) {
  return readingParagraphs(body).flatMap((paragraph) => {
    let offset = 0, partStart = 0
    const dialogue = paragraph.parts.flatMap((part) => {
      const start = partStart
      partStart += part.text.length
      return part.dialogue ? [{ start, end: partStart }] : []
    })
    return reviewSentences(paragraph.text).map((quote) => {
      const start = paragraph.text.indexOf(quote, offset)
      offset = start + quote.length
      return { source: { chapterId, start: paragraph.start + start, quote },
        spoken: dialogue.some((part) => part.start < offset && part.end > start) }
    })
  })
}

function affirmedValue(quote: string, names: string[], actors: ReadonlySet<string>, locationOnly: boolean) {
  const statement = quote.trim().replace(/[。！!]+$/u, '')
  // 抵消影响须有独立陈述。插入语、疑问、转述和含歧义的尾句留给作者回读。
  if (!statement || /[\n，,；;：:。！？!?“”‘’「」『』]/u.test(statement)) return
  const placement = directPlacement.exec(statement)
  if (placement && names.includes(placement[2])) {
    const actor = placement[1].replace(actionOrder, '')
    // 姓名、代词和简短称谓都可以作主语，带猜测或未完成动作的前缀不能证明放置发生。
    if (actors.has(actor) || /^\p{Script=Han}{1,4}$/u.test(actor) && !uncertainActor.test(actor)) return locationValue(placement[3])
  }
  for (const name of names) {
    if (!statement.startsWith(name)) continue
    const clause = statement.slice(name.length)
    const location = directLocation.exec(clause)
    if (location) return locationValue(location[1])
    const state = locationOnly ? null : directState.exec(clause)
    if (state) return compact(state[1])
  }
}

function publishedSource(work: WorkSnapshot, passage: ImpactQuote) {
  const records = work.publication ?? []
  const copies = new Map(records.flatMap((record) => record.kind === 'copy' ? [[record.id, record] as const] : []))
  for (const mark of records) {
    if (mark.kind !== 'sent' || mark.chapterId !== passage.chapterId) continue
    const copy = mark.copyId ? copies.get(mark.copyId) : undefined
    const body = copy && copySection(copy, passage.chapterId)?.body
    if (body && body.indexOf(passage.quote) !== -1 && body.indexOf(passage.quote) === body.lastIndexOf(passage.quote)) return copy.id
  }
}

export async function inspectRevision(work: WorkSnapshot, change: RevisionChange): Promise<ImpactFinding[]> {
  if (change.kind === 'fact') {
    const saved = work.testimonies?.find((record) => record.id === change.fact.id)
    if (saved?.kind !== 'fact' || saved.eventId !== change.fact.eventId || saved.text !== change.fact.text ||
        saved.chapterId !== change.fact.chapterId || JSON.stringify(saved.evidence) !== JSON.stringify(change.fact.evidence)) throw new Error(staleImpact)
  }
  const chapters = activeChapters(work)
  const order = new Map(chapters.map(({ id }, index) => [id, index]))
  const manuscript = new ReviewManuscript(work)
  const resolved = change.kind === 'fact' ? await manuscript.resolve(change.fact.evidence) : undefined
  const before: ImpactQuote = change.kind === 'scene' ? change.source : {
    chapterId: change.fact.evidence.chapterId, quote: change.fact.evidence.quote, start: resolved?.position ?? change.fact.evidence.start,
  }
  const originIndex = order.get(before.chapterId)
  if (originIndex === undefined) return []
  const body = chapters[originIndex].body
  if (change.kind === 'scene' && !matchesImpactQuote(body, before)) throw new Error(staleImpact)
  const all = chapters.flatMap(({ id, body }) => passages(id, body))
  const removed = passages(before.chapterId, before.quote).filter(({ spoken }) => !spoken)
  const entities = (work.world?.entries ?? []).filter(({ kind }) => kind === 'item').map(({ name, aliases }) => [name, ...aliases])
  const actors = new Set(['我', '他', '她', '他们', '她们', ...(work.characters?.people.flatMap(({ name, aliases }) => [name, ...aliases]) ?? [])])
  const found = new Map<string, ImpactFinding>()
  const factText = change.kind === 'fact' ? assertion.exec(change.fact.text) : null
  const factSourceIsCurrent = change.kind === 'scene' || resolved?.position != null
  const copyId = publishedSource(work, before)
  if (!factSourceIsCurrent && !copyId) return []
  const related = change.kind === 'fact' ? (work.testimonies ?? []).filter((record): record is Claim =>
    record.kind !== 'event' && record.eventId === change.fact.eventId && record.id !== change.fact.id) : []

  for (const { source: { quote } } of removed) {
    const storage = storeAction.exec(quote)
    const subject = /(?:把|将)([^，,。]+)$/u.exec(quote.slice(0, storage?.index))?.[1]
    const names = entities.find((group) => group.some((name) => name === subject || !!storage && quote.slice(0, storage.index).includes(name) || name === factText?.[1]))
      ?? [subject ?? factText?.[1] ?? ''].filter(Boolean)
    const oldPlace = factText?.[3] ?? storage?.[1]
    const place = oldPlace && (factText?.[2] === '是' || factText?.[2] === '由' ? compact(oldPlace) : locationValue(oldPlace))
    if (!names.length || !place || change.kind === 'scene' && !storage) continue
    const mentions = (text: string) => names.some((name) => text.includes(name)) && compact(text).includes(place)
    const confirmedNext = change.kind === 'fact' && affirmedValue(change.next, names, actors, false) === place
    for (const { source: after, spoken } of all) {
      if (!mentions(after.quote)) continue
      const index = order.get(after.chapterId)!
      if (change.kind === 'scene') {
        // 用正文中的其他独立交代核对唯一性，人物转述和事后取物不能充当预先铺垫。
        const overlaps = after.chapterId === before.chapterId && after.start < before.start + before.quote.length &&
          after.start + after.quote.length > before.start
        if (overlaps) continue
        if (!spoken && affirmedValue(after.quote, names, actors, true) === place) break
      } else if (change.fact.text === change.next && change.fact.chapterId === change.nextChapterId ||
        confirmedNext && (order.get(change.nextChapterId) ?? Infinity) <= index) continue
      if (index < originIndex || index === originIndex && after.start < before.start + before.quote.length) continue
      if (startsDialogue.test(after.quote) || !(takeAction.test(after.quote) || !storage && assertion.test(after.quote))) continue
      const item = names[0]
      const reason = change.kind === 'scene'
        ? `这处是取物前唯一找到的明确铺垫，交代了${item}在「${oldPlace}」。删去后，后文从此处取物缺少可核对的依据。`
        : takeAction.test(after.quote) ? `后文仍从「${oldPlace}」取出${item}。拟改事实为「${change.next}」，取物动作与新事实需要核对。`
          : `后文仍按「${oldPlace}」交代${item}。拟改事实为「${change.next}」，两处说法需要核对。`
      found.set(JSON.stringify(after), { kind: change.kind, before, after, reason, ...(copyId ? { copyId } : {}), related,
        ...(change.kind === 'fact' ? { next: change.next, factId: change.fact.id } : {}) })
    }
  }
  return [...found.values()]
}

export type RescueParagraph = ImpactQuote & { number: number; before: string; after: string; people: string[]; castKnown: boolean }
export type RescueScope = { boundary: number; allowed: Set<string>; latest: number; required: string[]; forbidden: string[] }
export const paragraphKey = ({ chapterId, start }: ImpactQuote) => `${chapterId}:${start}`

export function publishedBoundary(work: WorkSnapshot, destinationId?: string) {
  const absorbed = absorbedChapters(work.chapterFlow)
  const order = new Map(activeChapters(work).map(({ id }, index) => [id, index + 1]))
  return Math.max(0, ...(work.publication ?? []).flatMap((record) => record.kind === 'sent' && (!destinationId || record.destinationId === destinationId)
    ? [order.get(resolveAbsorbed(record.chapterId, absorbed)) ?? 0] : []))
}

export async function rescueParagraphs(work: WorkSnapshot): Promise<RescueParagraph[]> {
  const manuscript = new ReviewManuscript(work)
  const sources = new Map<string, { start: number; end: number; people: string[]; castKnown: boolean }[]>()
  async function add(evidence: EvidenceSnapshot, people: string[], castKnown: boolean) {
    const source = await manuscript.resolve(evidence)
    if (source.position === null) return
    const rows = sources.get(source.chapterId) ?? []
    rows.push({ start: source.position, end: source.position + source.quote.length, people, castKnown })
    sources.set(source.chapterId, rows)
  }
  await Promise.all([
    ...(work.planning?.scenes ?? []).flatMap(({ evidence, characterIds }) => evidence ? [add(evidence, characterIds, true)] : []),
    ...(work.characters?.occurrences ?? []).flatMap((row) => !('deleted' in row) && row.kind === 'appearance'
      ? [add(row.evidence, [row.characterId], false)] : []),
  ])
  return activeChapters(work).flatMap(({ id: chapterId, body }) => {
    const paragraphs = readingParagraphs(body).filter(({ text }) => text.trim() && !/^[*＊·—-]{3,}$/u.test(text.trim()))
    return paragraphs.map(({ start, end, text }, index) => {
      const near = (sources.get(chapterId) ?? []).filter((row) => row.start < end && row.end > start)
      const castKnown = near.some((row) => row.castKnown && row.start <= start + text.length - text.trimStart().length &&
        row.end >= start + text.trimEnd().length)
      return { chapterId, start, quote: text, number: index + 1, before: paragraphs[index - 1]?.text ?? '',
        after: paragraphs[index + 1]?.text ?? '', people: [...new Set(near.flatMap((row) => row.people))], castKnown }
    })
  })
}

export const rescueReasons = {
  published: '处于已发边界内', scope: '超出可改章段', late: '晚于最晚揭晓章',
  payoff: '在后文原句处或其后', removed: '该段属于拟删场景', required: '缺少须在场人物', forbidden: '不能在场的人物已出现',
  unknown: '这一段的在场名单无法核实',
} as const

export function findRescues(work: WorkSnapshot, finding: Pick<ImpactFinding, 'kind' | 'before' | 'after'>,
  paragraphs: readonly RescueParagraph[], scope: RescueScope, destinationId?: string) {
  const chapters = activeChapters(work)
  const order = new Map(chapters.map(({ id }, index) => [id, index + 1]))
  const sourceChapter = chapters.find(({ id }) => id === finding.before.chapterId)
  const sourceStillPresent = !!sourceChapter && matchesImpactQuote(sourceChapter.body, finding.before)
  const payoff = order.get(finding.after.chapterId) ?? 0
  const excluded = new Map<keyof typeof rescueReasons, number>()
  const boundary = Math.max(publishedBoundary(work, destinationId), scope.boundary)
  const conflicts = scope.required.filter((person) => scope.forbidden.includes(person))
  const candidates = conflicts.length ? [] : paragraphs.flatMap((paragraph) => {
    const chapter = order.get(paragraph.chapterId) ?? 0
    const reasons: (keyof typeof rescueReasons)[] = []
    if (chapter <= boundary) reasons.push('published')
    if (!scope.allowed.has(paragraphKey(paragraph))) reasons.push('scope')
    if (chapter > scope.latest) reasons.push('late')
    if (chapter > payoff || chapter === payoff && paragraph.start + paragraph.quote.length >= finding.after.start) reasons.push('payoff')
    if (finding.kind === 'scene' && sourceStillPresent && paragraph.chapterId === finding.before.chapterId &&
      paragraph.start < finding.before.start + finding.before.quote.length && paragraph.start + paragraph.quote.length > finding.before.start) reasons.push('removed')
    if (scope.required.some((person) => !paragraph.people.includes(person))) reasons.push('required')
    if (scope.forbidden.some((person) => paragraph.people.includes(person))) reasons.push('forbidden')
    else if (scope.forbidden.length && !paragraph.castKnown) reasons.push('unknown')
    for (const reason of reasons) excluded.set(reason, (excluded.get(reason) ?? 0) + 1)
    return reasons.length ? [] : [{ ...paragraph, chaptersEarly: payoff - chapter }]
  })
  return { candidates, excluded, conflicts }
}
