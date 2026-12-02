import { randomUUID } from 'node:crypto'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import { AnalysisUserError } from './analysis-error.ts'
import { requestBookQa } from './analysis-provider.ts'
import { bookQaFactQuestion, bookQaFirstSubject, isBookQaAgeSentence, matchesBookQaSubject } from './book-qa-facts.ts'
import type { FactContext } from './book-qa-facts'
import { bodyDigest, receivedAnchor } from './text-anchor.ts'
import type { SavedSearchChapter } from '../shared/book-search'
import { qaFailure } from '../shared/book-qa.ts'
import type { QaAnswer, QaEvidence, QaInput, QaPreview, QaSource } from '../shared/book-qa'
import type { ChapterSource, CharacterCard, OccurrenceKind, WorldReferenceView } from '../shared/library'

type Range = { start: number; end: number }
type Match = Range & { chapter: SavedSearchChapter; formalId?: string }
type Passage = Match & { evidence: QaEvidence }
type Capture = { input: QaInput; passages: Passage[]; facts: FactContext; formalIds: string[] }
type Connection = NonNullable<ModelConnection['current']>
type Session = { token: string; library: Library; workId: string; question: string; context: Capture; connection: Connection
  running?: AbortController; accepted?: Set<string> }

const maxEvidence = 20
const maxQuote = 240
const sentenceEnd = /[。！？!?；;\n]/u
const closingQuote = /[”’」』）】》]/u
const questionWords = /(?:请问|我想知道|本书(?:中|里)?|第一次|最开始|最早|最先|最初|首次|初次|首见于?|初见于?|首现|初现|见于|见到|见诸|出场|登场|出现|提及|在哪里|在何处|在?哪(?:一|个)?(?:章节?|卷|回|幕|里|处)|第几章|有什么关系|是什么|是多少|怎么样|怎样|什么时候|发生了什么|的|吗|呢)/gu
const relationshipQuestion = /关系|关联|联系|有关|属于|持有|[和跟与]谁/u

function boundary(body: string, offset: number, direction: number) {
  return /[\uDC00-\uDFFF]/u.test(body.charAt(offset)) ? offset + direction : offset
}

function sentence(body: string, at: number, length: number): Range {
  let start = at, end = at + length
  const from = Math.max(0, at - 100), to = Math.min(body.length, at + length + 120)
  while (start > from && !sentenceEnd.test(body[start - 1]!)) start--
  while (end < to && !sentenceEnd.test(body[end - 1]!)) end++
  while (end < to && closingQuote.test(body[end]!)) end++
  while (start < at && /\s/u.test(body[start]!)) start++
  while (end > at + length && /\s/u.test(body[end - 1]!)) end--
  start = boundary(body, start, -1)
  end = boundary(body, Math.min(end, start + maxQuote - 1), 1)
  return { start, end }
}

function names({ name, aliases }: { name: string; aliases: string[] }) { return [name, ...aliases] }

function searchTerms(terms: string[]) {
  return [...new Set(terms.filter((term) => term && term.length <= 100))].slice(0, 30)
}

function located(chapter: SavedSearchChapter, { location, quote }: Pick<ChapterSource, 'location' | 'quote'>) {
  return location && chapter.revision === location.revision && location.start >= 0 && location.end <= chapter.body.length &&
    location.end - location.start === quote.length && chapter.body.slice(location.start, location.end) === quote
}

function capture(library: Library, workId: string, question: string, token: string): Capture {
  const factQuestion = bookQaFactQuestion(question)
  const named = (entry: Parameters<typeof names>[0]) => names(entry).some((term) => term && question.includes(term))
  const profiles = library.characters.list(workId).filter(named)
  const entries = library.world.list(workId)
  const namedEntries = entries.filter(named)
  const keywords = searchTerms(question.replace(questionWords, ' ').match(/[\p{L}\p{N}]+/gu) ?? [])
  const checkFirst = factQuestion?.kind === 'first'
  const firstItems = checkFirst ? namedEntries.flatMap((entry) => {
    const subject = entry.kind === 'item' && bookQaFirstSubject(entry, question, true)
    return subject ? [{ entry, subject }] : []
  }) : []
  const firstPeople = checkFirst ? profiles.filter((profile) => bookQaFirstSubject(profile, question)) : []
  const firstItem = firstItems.length === 1 && !firstPeople.length ? firstItems[0] : undefined
  const firstProfile = firstPeople.length === 1 && !firstItems.length ? firstPeople[0] : undefined
  const selected = profiles.slice(0, 6)
  // 主体必须在完整档案中唯一，避免受发送人数上限影响。
  if (firstProfile && !selected.includes(firstProfile)) selected[selected.length - 1] = firstProfile
  const cards = selected.map(({ id }) => library.characters.read(workId, id))
  const refs = new Map<string, { ref: WorldReferenceView; from: string; to: string }>()
  const worldSelection = new Set(namedEntries.map(({ id }) => id))
  const asksRelationships = relationshipQuestion.test(question)
  function addRelations(focus: { id: string; name: string }, kind: 'entry' | 'character') {
    for (const ref of library.world.references(workId, { kind, id: focus.id })) {
      const otherNamed = [ref.otherName, ...ref.otherAliases].some((term) => term && question.includes(term))
      if (!otherNamed && !question.includes(ref.label) && !(asksRelationships && profiles.length + namedEntries.length === 1)) continue
      refs.set(ref.id, { ref, from: ref.incoming ? ref.otherName : focus.name, to: ref.incoming ? focus.name : ref.otherName })
      if (refs.size >= 12) break
    }
  }
  for (const entry of namedEntries.slice(0, 6)) {
    if (refs.size >= 12) break
    addRelations(entry, 'entry')
  }
  for (const profile of cards) {
    if (refs.size >= 12) break
    addRelations(profile, 'character')
  }
  for (const { ref } of refs.values()) {
    worldSelection.add(ref.fromId)
    if (ref.to.kind === 'entry') worldSelection.add(ref.to.id)
  }
  const worldEntries = [...namedEntries, ...entries.filter((entry) => !namedEntries.includes(entry) &&
    (worldSelection.has(entry.id) || keywords.some((term) => term.length >= 2 && entry.description.includes(term))))].slice(0, 6)
  if (firstItem && !worldEntries.includes(firstItem.entry)) worldEntries[worldEntries.length - 1] = firstItem.entry
  const worldCards = worldEntries.map(({ id }) => library.world.read(workId, id))
  const firstCard = cards.find(({ id }) => id === firstProfile?.id)
  // 正式记录按卷、章及原文位置排序。最早一条失位时不能把后来的记录当成首次。
  const firstAppearance = firstCard?.occurrences.find(({ kind }) => kind === 'appearance')
  const occurrences = cards.flatMap((card) => {
    const eligible = card.occurrences.filter(({ location, quote }) => location && quote.length && quote.length <= maxQuote)
    const selected = eligible.slice(0, 6)
    if (card === firstCard && firstAppearance && eligible.includes(firstAppearance) && !selected.includes(firstAppearance)) {
      selected.push(firstAppearance)
    }
    return selected.map((record) => ({ card, record }))
  })
  const entityTerms = [...cards, ...namedEntries].flatMap(names)
  const terms = factQuestion?.kind === 'age' && factQuestion.subject &&
    !cards.some((card) => matchesBookQaSubject(card, factQuestion.subject)) ? [factQuestion.subject] :
    searchTerms(entityTerms.length ? entityTerms : keywords)
  const summaryTerms = searchTerms([...terms, ...keywords.filter((term) => term.length >= 2)])
  const summaries = library.summaries.snapshots(workId, { question, terms: summaryTerms }) ?? []
  const worldSources = worldCards.flatMap(({ id, sources }) => sources.filter(({ location, quote }) =>
    location && quote.length && quote.length <= maxQuote).slice(0, 6).map((source) => ({ owner: id, source })))
  const chapterIds = new Set([...occurrences.map(({ record }) => record.chapterId), ...worldSources.map(({ source }) => source.chapterId)])
  // 摘要可能命中全书，按章逐条回证并遵守发送上限，避免扩大正文查询参数。
  const freshSummaries: { id: string; text: string; match: Match }[] = []
  const summaryChapters = new Map<string, { chapter: SavedSearchChapter; digest: string }>()
  for (const { id, text, evidence } of summaries) {
    if (freshSummaries.length >= 6) break
    let saved = summaryChapters.get(evidence.chapterId)
    if (!saved) {
      const chapter = library.bookSearchChapter(workId, evidence.chapterId)
      if (!chapter) continue
      saved = { chapter, digest: bodyDigest(chapter.body) }
      summaryChapters.set(evidence.chapterId, saved)
    }
    if (evidence.bodyHash !== saved.digest || !evidence.quote.length || evidence.quote.length > maxQuote) continue
    const anchor = receivedAnchor(saved.chapter, evidence, saved.digest, () => undefined)
    if (!anchor) continue
    freshSummaries.push({ id, text, match: { chapter: saved.chapter, start: anchor.start, end: anchor.end, formalId: `summary:${id}` } })
    chapterIds.add(evidence.chapterId)
  }
  const chapters = library.bookQaChapters(workId, terms, [...chapterIds])
  const passages: Passage[] = []
  const ordered = new Map(chapters.map(({ chapterId }, i) => [chapterId, i]))
  const reserved = new Map<string, { range: Range; kind: OccurrenceKind; card: CharacterCard }[]>()
  let firstProof: (Range & { chapter: SavedSearchChapter }) | undefined
  for (const { card, record } of occurrences) {
    const { chapterId, location, quote, kind } = record
    const chapter = chapters[ordered.get(chapterId) ?? -1]
    if (!chapter || !location || !located(chapter, { location, quote })) continue
    const records = reserved.get(chapterId) ?? []
    records.push({ range: location, kind, card })
    reserved.set(chapterId, records)
    if (record === firstAppearance) firstProof = { chapter, start: location.start, end: location.end }
  }
  const formalWorld = worldSources.flatMap(({ owner, source }) => {
    const chapter = chapters[ordered.get(source.chapterId) ?? -1]
    return chapter && located(chapter, source) ? [{ owner, match: { chapter, start: source.location!.start,
      end: source.location!.end, formalId: `world:${source.id}` } }] : []
  })
  const firstWorldSources = worldCards.find(({ id }) => id === firstItem?.entry.id)?.sources ?? []
  const firstWorld = firstWorldSources[0]
  const firstWorldChapter = firstWorld && chapters[ordered.get(firstWorld.chapterId) ?? -1]
  // 最早一章内如仍有失位的正式记录，无法确认这一章当前的原文先后。
  const firstWorldProof = firstWorld && firstWorldChapter && firstWorldSources.every((source) =>
    source.chapterId !== firstWorld.chapterId || located(firstWorldChapter, source)) ?
    formalWorld.find(({ owner, match }) => owner === firstItem?.entry.id && match.formalId === `world:${firstWorld.id}`)?.match : undefined
  const matches: Match[] = []
  const seen = new Set<string>()
  const seenFormal = new Set<string>()
  const locatedRanges = new Set<string>()
  const rangeKey = (chapter: SavedSearchChapter, { start, end }: Range) => `${chapter.chapterId}:${start}:${end}`
  function add(chapter: SavedSearchChapter, range: Range, formalId?: string) {
    const key = rangeKey(chapter, range)
    if (matches.length >= maxEvidence || (formalId ? seenFormal.has(formalId) : seen.has(key))) return
    if (formalId) seenFormal.add(formalId)
    else seen.add(key)
    locatedRanges.add(key)
    matches.push({ chapter, start: range.start, end: range.end, formalId })
  }
  // 先保留可回读的正式资料，再用剩余名额补充正文命中。
  if (firstProof) add(firstProof.chapter, firstProof)
  if (firstWorldProof) add(firstWorldProof.chapter, firstWorldProof, firstWorldProof.formalId)
  for (const { match } of freshSummaries) add(match.chapter, match, match.formalId)
  for (const { match } of formalWorld) add(match.chapter, match, match.formalId)
  for (const chapter of chapters) {
    for (const { range } of reserved.get(chapter.chapterId) ?? []) add(chapter, range)
  }
  for (const chapter of chapters) {
    if (matches.length >= maxEvidence) break
    const offsets = terms.map((term) => chapter.body.indexOf(term))
    while (matches.length < maxEvidence) {
      const start = Math.min(...offsets.filter((offset) => offset >= 0))
      if (!Number.isFinite(start)) break
      const length = Math.max(...terms.filter((_, index) => offsets[index] === start).map((term) => term.length))
      const range = sentence(chapter.body, start, length)
      if (!locatedRanges.has(rangeKey(chapter, range))) add(chapter, range)
      offsets.forEach((offset, index) => {
        if (offset >= 0 && offset < range.end) offsets[index] = chapter.body.indexOf(terms[index]!, range.end)
      })
    }
  }
  matches.sort((a, b) => ordered.get(a.chapter.chapterId)! - ordered.get(b.chapter.chapterId)! || a.start - b.start || a.end - b.end)
  for (const { chapter, start, end, formalId } of matches) {
    const { volumeTitle, chapterTitle } = chapter
    const evidence = { id: `${token}#${passages.length + 1}`, volumeTitle, chapterTitle, quote: chapter.body.slice(start, end) }
    passages.push({ chapter, start, end, formalId, evidence })
  }
  const people = cards.map((card) => {
    const { name, aliases, notes, details } = card
    const records = passages.flatMap(({ chapter, start, end, evidence, formalId }) => formalId ? [] :
      (reserved.get(chapter.chapterId) ?? []).filter((record) => record.card === card && record.range.start === start && record.range.end === end)
        .map(({ kind }) => ({ kind, evidenceId: evidence.id })))
    return { name, aliases, notes, details, records }
  })
  const firstId = firstProof && passages.find(({ chapter, start, end, formalId }) =>
    !formalId && chapter === firstProof.chapter && start === firstProof.start && end === firstProof.end)?.evidence.id
  const evidenceByFormalId = new Map(passages.flatMap(({ formalId, evidence }) => formalId ? [[formalId, evidence.id]] : []))
  const firstWorldId = firstWorldProof?.formalId && evidenceByFormalId.get(firstWorldProof.formalId)
  const world = worldCards.map(({ id, kind, name, aliases, description, sources }) => ({ kind, name, aliases, description,
    evidenceIds: sources.flatMap(({ id }) => evidenceByFormalId.get(`world:${id}`) ?? []),
    ...(id === firstItem?.entry.id && firstWorldId ? { firstEvidenceId: firstWorldId } : {}),
  }))
  const summaryInput = freshSummaries.flatMap(({ id, text }) => {
    const evidenceId = evidenceByFormalId.get(`summary:${id}`)
    return evidenceId ? [{ text, evidenceId }] : []
  })
  const relationIds: string[] = []
  const relations = [...refs.values()].flatMap(({ ref, from, to }) => {
    const fromEntry = worldCards.findIndex(({ id }) => id === ref.fromId) + 1
    if (!fromEntry) return []
    const target = ref.to.kind === 'entry' ? worldCards : cards
    const toRecord = target.findIndex(({ id }) => id === ref.to.id) + 1
    relationIds.push(`${ref.id}:${ref.fromId}:${ref.to.kind}:${ref.to.id}`)
    return [{ from, fromEntry, label: ref.label, to, toKind: ref.to.kind, ...(toRecord ? { toRecord } : {}) }]
  })
  const ageSentences = factQuestion?.kind === 'age' ? passages.filter(({ chapter, start, end }) =>
    isBookQaAgeSentence(chapter.body, start, end)).map(({ evidence }) => evidence) : []
  const first = firstCard && firstId ? { id: firstId, name: firstCard.name } :
    firstItem && firstWorldId ? { id: firstWorldId, name: firstItem.subject, item: true as const } : undefined
  const formalIds = [...cards.map(({ id }) => id), ...worldCards.map(({ id }) => id), ...relationIds]
  return { input: { question, evidence: passages.map(({ evidence }) => evidence), people, world, summaries: summaryInput, relations },
    passages, facts: { first, ageSentences }, formalIds }
}

function sameContext(before: Capture, after: Capture) {
  return JSON.stringify(before.facts.first) === JSON.stringify(after.facts.first) &&
    JSON.stringify(before.formalIds) === JSON.stringify(after.formalIds) &&
    JSON.stringify(before.input) === JSON.stringify(after.input) &&
    before.passages.every(({ chapter, start, end, formalId }, i) => {
      const current = after.passages[i]
      return current?.chapter.workId === chapter.workId && current.chapter.chapterId === chapter.chapterId &&
        current.chapter.revision === chapter.revision && current.chapter.body === chapter.body &&
        current.start === start && current.end === end && current.formalId === formalId
    })
}

export class BookQa {
  private session?: Session
  private readonly store: LibraryStore
  private readonly settings: ModelConnection

  constructor(store: LibraryStore, settings: ModelConnection) {
    this.store = store
    this.settings = settings
  }

  prepare(workId: string, value: string): Promise<QaPreview> {
    const question = value.trim()
    if (!question || question.length > 500 || question.includes('\0') || !question.isWellFormed()) {
      throw new AnalysisUserError('请输入 500 字以内的本书问题。')
    }
    return this.store.using((library): QaPreview => {
      if (this.session) this.cancel(this.session.token)
      const token = randomUUID()
      const context = capture(library, workId, question, token)
      if (!context.passages.length) return { status: 'insufficient' }
      if (JSON.stringify(context.input).length > 30_000) throw new AnalysisUserError('相关资料超出发送上限，请缩小问题范围。')
      const connection = this.settings.forTask('qa')
      if (!connection) return { status: 'settings' }
      this.session = { token, library, workId, question, context, connection }
      return { status: 'ready', token, endpoint: connection.endpoint, model: connection.model, ...context.input }
    })
  }

  private current(library: Library, session: Session) {
    if (this.session !== session || session.library !== library) return undefined
    const fresh = capture(library, session.workId, session.question, session.token)
    return sameContext(session.context, fresh) ? fresh : undefined
  }

  async send(token: string): Promise<QaAnswer> {
    const session = this.session
    if (!session || session.token !== token || session.running || session.accepted) return { status: 'stale' }
    const controller = new AbortController()
    session.running = controller
    const { connection, context } = session
    try {
      const key = await this.settings.unlock(connection)
      const pending = await this.store.using((library) => {
        if (connection !== this.settings.forTask('qa') || !this.current(library, session)) return
        // 只在核对过的书库队列中发起请求，网络等待留在队列之外。
        return { result: requestBookQa(connection.endpoint, connection.model, key, context.input, context.facts, controller.signal) }
      })
      if (!pending) return { status: 'stale' }
      const answer = await pending.result.catch(() => undefined)
      return await this.store.using((library) => {
        if (!this.current(library, session)) return { status: 'stale' }
        if (!answer) throw new AnalysisUserError(qaFailure)
        if (answer.status === 'answered') session.accepted = new Set(answer.citations.map(({ id }) => id))
        return answer
      })
    } catch (error) {
      if (this.session !== session) return { status: 'stale' }
      if (error instanceof AnalysisUserError) throw error
      throw new AnalysisUserError(qaFailure)
    } finally {
      session.running = undefined
      // 确认令牌只能发送一次。只有可核对的答案需要继续持有本次出处。
      if (!session.accepted && this.session === session) this.session = undefined
    }
  }

  source(token: string, id: string): Promise<QaSource> {
    const session = this.session
    if (!session || session.token !== token || !session.accepted?.has(id)) return Promise.resolve({ status: 'stale' })
    return this.store.using((library) => {
      const found = this.current(library, session)?.passages.find(({ evidence }) => evidence.id === id)
      if (!found) {
        this.cancel(token)
        return { status: 'stale' }
      }
      const { chapter, start, end } = found
      return { status: 'ready', chapter, start, end }
    })
  }

  cancel(token: string) {
    if (this.session?.token !== token) return
    this.session.running?.abort()
    this.session = undefined
  }
}
