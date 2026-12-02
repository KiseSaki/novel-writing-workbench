import { projectCharacterSelection } from './character-anchor.ts'
import { factKey, itemFields, personFields } from './continuity.ts'
import type { ContinuityFact } from './continuity'
import type { EvidenceSnapshot, WorkSnapshot } from './webdav'
import { editorialLabels, focusedReviewHeading, reviewInput, ruleLabels } from './work-review.ts'
import type { ReviewCategory, ReviewChapter, ReviewFinding, ReviewInput, ReviewScope, ReviewSource } from './work-review'

export async function reviewDigest(value: string) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

type Passage = { start: number; end: number; quote: string }
function position(source: EvidenceSnapshot | ReviewSource) {
  return 'position' in source ? source.position ?? source.start : source.start
}
function distinct(a: EvidenceSnapshot | ReviewSource, b: EvidenceSnapshot | ReviewSource) {
  return a.chapterId !== b.chapterId || position(a) + a.quote.length <= position(b) || position(b) + b.quote.length <= position(a)
}

function anchor({ chapterId, start, end, quote, before, after, bodyHash, unique }: EvidenceSnapshot): EvidenceSnapshot {
  return { chapterId, start, end, quote, before, after, bodyHash, unique }
}

export class ReviewManuscript {
  readonly chapters: Map<string, ReviewChapter & { number: number }>
  private readonly hashes = new Map<string, Promise<string>>()
  private readonly history = new Map<string, string[]>()

  constructor(work: WorkSnapshot) {
    this.chapters = new Map(reviewInput(work, { kind: 'work' }).chapters.map((chapter, index) =>
      [chapter.id, { ...chapter, number: index + 1 }]))
    for (const version of work.history ?? []) {
      const bodies = this.history.get(version.chapterId)
      if (bodies) bodies.push(version.body)
      else this.history.set(version.chapterId, [version.body])
    }
  }

  private hash(chapter: ReviewChapter) {
    let hash = this.hashes.get(chapter.id)
    if (!hash) this.hashes.set(chapter.id, hash = reviewDigest(chapter.body))
    return hash
  }

  async capture(chapter: ReviewChapter, { start, end, quote }: Passage): Promise<EvidenceSnapshot> {
    const left = Math.max(0, start - 32), right = Math.min(chapter.body.length, end + 32)
    return { chapterId: chapter.id, start, end, quote,
      before: chapter.body.slice(left, start).replace(/^[\uDC00-\uDFFF]/u, ''),
      after: chapter.body.slice(end, right).replace(/[\uD800-\uDBFF]$/u, ''),
      unique: chapter.body.indexOf(quote) === start && chapter.body.indexOf(quote, start + 1) === -1,
      bodyHash: await this.hash(chapter) }
  }

  async resolve(source: EvidenceSnapshot): Promise<ReviewSource> {
    const chapter = this.chapters.get(source.chapterId)
    const label = chapter ? `第 ${chapter.number} 章 · ${chapter.title}` : '原章节不可用'
    let position = null
    if (chapter && source.bodyHash) {
      const exact = (body: string) => body.slice(source.start, source.end) === source.quote &&
        body.slice(Math.max(0, source.start - source.before.length), source.start) === source.before &&
        body.slice(source.end, source.end + source.after.length) === source.after
      if (source.bodyHash === await this.hash(chapter) && exact(chapter.body)) position = source.start
      else if (source.unique) {
        // 唯一同文可能是搬到别处的副本。必须先找到哈希匹配的原版，才能投影旧选区。
        for (const body of this.history.get(chapter.id) ?? []) {
          if (!exact(body) || await reviewDigest(body) !== source.bodyHash) continue
          position = projectCharacterSelection(body, chapter.body, source.start, source.end) ?? null
          break
        }
      }
    }
    return { ...source, chapter: label, position }
  }
}

function names<T extends { id: string; name: string; aliases: string[] }>(records: readonly T[]) {
  const byName = new Map<string, T | null>()
  for (const record of records) for (const name of new Set([record.name, ...record.aliases])) {
    byName.set(name, byName.has(name) ? null : record)
  }
  return (name: string) => byName.get(name)
}

const usePattern = /^(.+?)(?:使用了?|动用了?|举起了?|点燃了?)(.+)$/u
const transferPattern = /^(.+?)(?:把|将)(.+?)(?:归还给|还给|交还给|交给|交由|转交给)(.+?)(?:代管|保管)?$/u
const holdingPattern = /^(.+?)(?:目前|仍)?(?:由)(.+?)(?:持有|代管|保管)$/u
const sentences = /[^。！？!?\n]+[。！？!?]*/gu
const states = /^(.*?)(?:当前|此时)(?:的)?(身份|境界|所属势力|年龄)(?:为|是)(.+)$/u
const stateFields = { 身份: 'identity', 境界: 'rank', 所属势力: 'faction', 年龄: 'age' } as const
const lifeSentence = /^(.+?)(?:却)?(?:仍活着|还活着|依然活着)$/u
const placeSentence = /^(.+?)(?:此刻|此时|同时)(?:正)?(?:位于|身在|在)(.+)$/u
const knowledgeSentence = /^(.+?)(?:早已|一直|本就)(?:知道|知晓)(?:了)?(.+)$/u
const dateSentence = /^(.+?)(?:发生于|发生在)(第.+?天)$/u
const prohibition = (quote: string) => /^禁止(?:任何人)?使用(.+)$/u.exec(quote.trim().replace(/[。！]$/u, '')) ??
  /^[^。！？\n]+(?:规定|明令)[，：:]?禁止(?:任何人)?使用(.+)$/u.exec(quote.trim().replace(/[。！]$/u, ''))
const death = /^(?:已死|已死亡|死亡|死|身亡|死亡了|已身亡|已去世|去世)$/u
const days = /^第([1-9]\d{0,5}|[一二三四五六七八九两]?[百千][零一二三四五六七八九两十百]{0,4}|[一二三四五六七八九两]?十[一二三四五六七八九]?|[一二三四五六七八九])天$/u

function day(value: string) {
  const label = days.exec(value.trim())?.[1]
  if (!label) return
  if (/^\d+$/u.test(label)) return Number(label)
  const digits = '零一二三四五六七八九'
  let result = 0, digit = 0
  for (const symbol of label) {
    const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000 }[symbol]
    if (unit) {
      result += (digit || 1) * unit
      digit = 0
    } else {
      digit = symbol === '两' ? 2 : symbol === '〇' ? 0 : digits.indexOf(symbol)
    }
  }
  return result + digit
}

export function reviewSentences(body: string) {
  return Array.from(body.matchAll(sentences), ([quote]) => quote.trim())
    .filter(({ length }) => length >= 4 && length <= 4000)
}

export function reviewTerms(quote: string): { subjects: string[]; terms: string[]; transfer?: string } {
  const line = quote.replace(/[。！？!?]+$/u, '')
  const use = usePattern.exec(line)
  if (use) return { subjects: ['item:' + use[2]], terms: ['item:' + use[2], 'person:' + use[1]] }
  const holding = holdingPattern.exec(line)
  if (holding) return { subjects: ['item:' + holding[1]], terms: ['item:' + holding[1], 'person:' + holding[2]] }
  const transfer = transferPattern.exec(line)
  if (transfer) return { subjects: ['item:' + transfer[2]],
    terms: ['item:' + transfer[2], 'person:' + transfer[1], 'person:' + transfer[3]], transfer: 'item:' + transfer[2] }
  const banned = prohibition(quote)
  if (banned) return { subjects: ['item:' + banned[1]], terms: ['item:' + banned[1]] }
  const alive = lifeSentence.exec(line)
  const state = states.exec(line)
  if (alive || state) {
    const person = 'person:' + (alive ?? state)![1]
    return { subjects: [person], terms: [person] }
  }
  const place = placeSentence.exec(line)
  if (place) return { subjects: ['person:' + place[1], 'place:' + place[2]], terms: ['person:' + place[1], 'place:' + place[2]] }
  const secret = knowledgeSentence.exec(line)
  if (secret) return { subjects: ['secret:' + secret[2]], terms: ['secret:' + secret[2], 'person:' + secret[1]] }
  const date = dateSentence.exec(line)
  if (date) return { subjects: ['event:' + date[1]], terms: ['event:' + date[1]] }
  return { subjects: [], terms: [] }
}

type Anchored<T> = { value: T; source?: ReviewSource }

export async function inspectWork(work: WorkSnapshot, scope: ReviewScope, manuscript = new ReviewManuscript(work)) {
  const selected = new Set(reviewInput(work, scope).chapters.map(({ id }) => id))
  const results: ReviewFinding[] = []
  for await (const [, findings] of inspectReviewTargets(work, selected, manuscript)) results.push(...findings)
  return results
}

export async function* inspectReviewTargets(work: WorkSnapshot, selected: ReadonlySet<string>, manuscript = new ReviewManuscript(work)) {
  const chapters = [...manuscript.chapters.values()]
  const number = (id: string) => manuscript.chapters.get(id)?.number ?? Infinity
  const reports = new Map<string, Map<string, ReviewFinding>>()
  const people = work.characters?.people ?? []
  const entries = work.world?.entries ?? []
  const person = names(people)
  const item = names(entries.filter(({ kind }) => kind === 'item'))
  const location = names(entries.filter(({ kind }) => kind === 'place'))
  const personName = new Map(people.map(({ id, name }) => [id, name]))
  const entryName = new Map(entries.map(({ id, name }) => [id, name]))
  const history = new Map<string, Anchored<ContinuityFact>[]>()
  const compareFacts = (a: ContinuityFact, b: ContinuityFact) => number(a.effectiveChapterId) - number(b.effectiveChapterId) ||
    a.order - b.order || number(a.revealChapterId) - number(b.revealChapterId)
  const anchored = (source: EvidenceSnapshot | null) => source ? manuscript.resolve(source) : undefined
  for (const fact of (work.continuity ?? []).slice().sort(compareFacts)) {
    const key = factKey(fact)
    const prior = history.get(key) ?? []
    prior.push({ value: fact, source: await anchored(fact.evidence) })
    history.set(key, prior)
  }
  const priorTo = (source: ReviewSource, chapterId: string, offset: number) =>
    number(source.chapterId) < number(chapterId) ||
    source.chapterId === chapterId && source.position !== null && source.position + source.quote.length <= offset
  function latest(field: ContinuityFact['field'], subjectId: string, target: ReviewChapter, start: number) {
    const facts = history.get(factKey({ field, subjectId, relatedId: null, relationType: null } as ContinuityFact)) ?? []
    let candidate: Anchored<ContinuityFact> | undefined
    let ambiguous = false
    for (const fact of facts) {
      const { effectiveChapterId, revealChapterId } = fact.value
      if (number(effectiveChapterId) > number(target.id) || number(revealChapterId) > number(target.id)) continue
      if (fact.source?.position != null && !priorTo(fact.source, target.id, start)) continue
      if (!candidate || compareFacts(candidate.value, fact.value) !== 0) ambiguous = false
      else if (candidate.value.value !== fact.value.value) ambiguous = true
      candidate = fact
    }
    return !ambiguous && candidate?.source?.position != null ? candidate : undefined
  }

  async function report(category: keyof typeof ruleLabels, subject: string, target: EvidenceSnapshot | ReviewSource, other: EvidenceSnapshot | ReviewSource,
    identity: string, reason: string) {
    if (!selected.has(target.chapterId) || !distinct(target, other) || target.quote.length > 4000 || other.quote.length > 4000) return
    const id = await reviewDigest(JSON.stringify(['rule', category, work.id, target.chapterId, subject, identity]))
    let rows = reports.get(target.chapterId)
    if (!rows) reports.set(target.chapterId, rows = new Map())
    rows.set(id, { id, category, targetId: target.chapterId, reason, sources: [anchor(other), anchor(target)] })
  }

  for (const records of history.values()) {
    // 同一生效槽的两份登记如果有不同原句，无法从顺序确定哪项为准。
    const slots = new Map<string, Anchored<ContinuityFact>[]>()
    for (const record of records) {
      const { value: fact, source } = record
      if (source?.position == null || fact.value === null || ['question', 'consumption'].includes(fact.field)) continue
      const key = JSON.stringify([fact.effectiveChapterId, fact.order])
      const group = slots.get(key) ?? []
      group.push(record)
      slots.set(key, group)
    }
    for (const slot of slots.values()) {
      slot.sort((a, b) => number(a.source!.chapterId) - number(b.source!.chapterId) ||
        a.source!.position! - b.source!.position!)
      for (let index = 1; index < slot.length; index++) {
        const { value: right, source: target } = slot[index]
        const { value: left, source: basis } = slot[index - 1]
        if (right.value === left.value) continue
        const field = right.field
        const category = field === 'location' ? 'place' : field === 'life' ? 'life' : field === 'quantity' ? 'quantity' :
          field === 'holder' || field === 'owner' ? 'holder' : 'state'
        const label = { ...itemFields, ...personFields, relationship: '人物关系', question: '未决问题' }[field]
        const subject = personName.get(right.subjectId!) ?? entryName.get(right.subjectId!) ?? label
        const display = (value: string | number | null) => personName.get(String(value)) ?? clip(String(value))
        await report(category, right.subjectId!, target!, basis!, right.id,
          `${subject}的${label}在同一生效章和顺序中有两项不同登记（${display(left.value)}、${display(right.value)}）。`)
      }
    }
  }

  for (const records of history.values()) for (const { value: fact, source } of records) {
    if (fact.field !== 'consumption' || typeof fact.value !== 'number' || source?.position == null) continue
    const chapter = manuscript.chapters.get(source.chapterId)
    if (!chapter || !selected.has(chapter.id)) continue
    const stock = latest('quantity', fact.subjectId!, chapter, source.position)
    if (stock && typeof stock.value.value === 'number' && compareFacts(stock.value, fact) < 0 && stock.value.value < fact.value) {
      await report('quantity', fact.subjectId!, source, stock.source!, fact.id,
        `${entryName.get(fact.subjectId!) ?? '该物品'}此前登记剩余 ${stock.value.value}，本次登记消耗 ${fact.value}。请核对补充数量。`)
    }
  }

  const secrets = new Map((work.secrets ?? []).filter((record) => record.kind === 'secret').map((record) => [record.id, record]))
  const secretNames = names([...secrets.values()].map((record) => ({ ...record, name: record.title, aliases: [] })))
  const knowledge = new Map<string, Anchored<Extract<NonNullable<WorkSnapshot['secrets']>[number], { kind: 'knowledge' }>>[]>()
  for (const record of work.secrets ?? []) if (record.kind === 'knowledge') {
    const key = `${record.personId}:${record.secretId}`
    const group = knowledge.get(key) ?? []
    group.push({ value: record, source: await anchored(record.evidence) })
    knowledge.set(key, group)
  }
  for (const group of knowledge.values()) group.sort((a, b) => number(a.value.chapterId) - number(b.value.chapterId))

  type EventDate = { declared: number; label: string; source: ReviewSource; id: string; name: string; order: number | null }
  const timed = new Map<string, EventDate | null>()
  const datedEvents: EventDate[] = []
  for (const event of work.plot ?? []) if (event.kind === 'event' && event.state === 'realized') {
    const declared = day(event.storyTime)
    const source = await anchored(event.evidence)
    if (declared === undefined || source?.position == null || !source.quote.includes(event.storyTime.trim())) continue
    const date = { declared, label: event.storyTime.trim(), source, id: event.id, name: event.name, order: event.storyOrder }
    datedEvents.push(date)
    timed.set(event.name, timed.has(event.name) ? null : date)
  }
  const ordered = datedEvents.filter(({ order }) => order !== null).sort((a, b) => a.order! - b.order!)
  for (let index = 1; index < ordered.length; index++) {
    const [first, next] = ordered.slice(index - 1, index + 1)
    if (first.order === next.order || first.declared <= next.declared) continue
    const [early, late] = priorTo(first.source, next.source.chapterId, next.source.position!) ? [first, next] : [next, first]
    await report('time', [first.id, next.id].sort().join(':'), late.source, early.source, late.id,
      `事件顺序把「${first.name}」排在「${next.name}」之前，两处已确认原句的日期却分别为${first.label}和${next.label}。`)
  }
  const restrictions = new Map<string, { id: string; name: string; source: ReviewSource }[]>()
  const rules = new Map(entries.filter(({ kind }) => kind === 'rule').map((entry) => [entry.id, entry]))
  for (const record of work.world?.sources ?? []) if (!('deleted' in record)) {
    const rule = rules.get(record.entryId)
    if (!rule) continue
    const source = await anchored(record.evidence)
    if (source?.position == null) continue
    const match = prohibition(source.quote)
    const subject = match && item(match[1])
    if (!subject) continue
    const group = restrictions.get(subject.id) ?? []
    group.push({ id: rule.id, name: rule.name, source })
    restrictions.set(subject.id, group)
  }

  const transfers = new Map<string, { holder: string; source: EvidenceSnapshot }>()
  function possessionAt(subject: string, chapter: ReviewChapter, start: number) {
    const recorded = latest('holder', subject, chapter, start)
    if (!recorded || typeof recorded.value.value !== 'string') return
    const transfer = transfers.get(subject)
    // 从有原句的有效登记出发。生效较晚或原句在移交之后的正式登记优先。
    if (transfer && number(recorded.value.effectiveChapterId) <= number(transfer.source.chapterId) &&
      priorTo(recorded.source!, transfer.source.chapterId, transfer.source.start)) {
      return { ...transfer, fromText: true }
    }
    return { holder: recorded.value.value, source: recorded.source!, fromText: false }
  }

  let remaining = selected.size
  for (const chapter of chapters) {
    if (!remaining) break
    const checking = selected.has(chapter.id)
    const seen = new Map<string, number>()
    for (const match of chapter.body.matchAll(sentences)) {
      const raw = match[0]
      const quote = raw.trim()
      if (quote.length < 4 || quote.length > 4000) continue
      const start = match.index + raw.length - raw.trimStart().length
      const line = quote.replace(/[。！？!?]+$/u, '')
      const passage = { start, end: start + quote.length, quote }
      const transfer = transferPattern.exec(line)
      if (transfer) {
        const object = item(transfer[2]), recipient = person(transfer[3]), giver = person(transfer[1])
        if (object && recipient && giver && giver.id !== recipient.id && possessionAt(object.id, chapter, start)?.holder === giver.id) {
          transfers.set(object.id, { holder: recipient.id, source: await manuscript.capture(chapter, passage) })
        }
      }
      if (!checking) continue
      const occurrence = (seen.get(quote) ?? 0) + 1
      seen.set(quote, occurrence)
      const stable = JSON.stringify([quote, occurrence])
      const checked = async (category: keyof typeof ruleLabels, subject: string, source: EvidenceSnapshot | ReviewSource, reason: string) =>
        report(category, subject, await manuscript.capture(chapter, passage), source, stable, reason)
      const use = usePattern.exec(line)
      const holding = holdingPattern.exec(line)
      const user = use ? person(use[1]) : holding && person(holding[2])
      const object = use ? item(use[2]) : holding && item(holding[1])
      if (user && object) {
        const current = possessionAt(object.id, chapter, start)
        if (current && current.holder !== user.id) {
          const name = personName.get(current.holder) ?? '另一人物'
          const basis = current.fromText ? `前文写明${object.name}已交给${name}` : `已确认${object.name}由${name}持有`
          await checked('holder', object.id, current.source,
            `${basis}，此处却由${user.name}${use ? '直接使用' : '持有'}。请核对中间是否已有交还或移交。`)
        }
        if (use) for (const rule of restrictions.get(object.id) ?? []) if (priorTo(rule.source, chapter.id, start)) {
          await checked('rule', rule.id, rule.source,
            `${rule.name}的已确认出处禁止使用${object.name}，此处${user.name}使用了它。请核对例外条件。`)
        }
      }
      const life = lifeSentence.exec(line)
      const living = life && person(life[1])
      if (living) {
        const fact = latest('life', living.id, chapter, start)
        if (fact && death.test(String(fact.value.value))) {
          await checked('life', living.id, fact.source!, `${living.name}此前登记为死亡，此处仍然活着。请核对复生、倒叙或叙述者视角。`)
        }
      }
      const at = placeSentence.exec(line)
      const placed = at && person(at[1]), place = at && location(at[2])
      if (placed && place) {
        const fact = latest('location', placed.id, chapter, start)
        const prior = fact && typeof fact.value.value === 'string' && location(fact.value.value)
        if (prior && prior.id !== place.id && fact.value.effectiveChapterId === chapter.id) {
          await checked('place', placed.id, fact.source!, `${placed.name}本章已登记位于${prior.name}，此处同一时点写在${place.name}。请核对是否已移动。`)
        }
      }
      const state = states.exec(line)
      const actor = state && person(state[1])
      if (state && actor) {
        const field = stateFields[state[2] as keyof typeof stateFields]
        const fact = latest(field, actor.id, chapter, start)
        if (fact && fact.value.value !== null && fact.value.effectiveChapterId === chapter.id && fact.value.value !== state[3]) {
          await checked('state', `${actor.id}:${field}`, fact.source!,
            `${actor.name}本章登记的${state[2]}为「${clip(String(fact.value.value))}」，此处写为「${clip(state[3])}」。请核对两处是否属于同一状态。`)
        }
      }
      const knows = knowledgeSentence.exec(line)
      const knower = knows && person(knows[1]), secret = knows && secretNames(knows[2])
      if (knower && secret) {
        const prior = (knowledge.get(`${knower.id}:${secret.id}`) ?? []).findLast(({ value, source }) =>
          number(value.chapterId) <= chapter.number && (!source || source.position === null || priorTo(source, chapter.id, start)))
        if (prior?.source?.position != null && prior.value.status === 'unknown') {
          await checked('knowledge', `${knower.id}:${secret.id}`, prior.source,
            `${knower.name}此前明确登记不知道「${secret.title}」，此处却写早已知晓。请核对何时获知。`)
        }
      }
      const dated = dateSentence.exec(line)
      const event = dated && timed.get(dated[1]), stated = dated && day(dated[2])
      if (event && typeof stated === 'number' && event.declared !== stated && priorTo(event.source, chapter.id, start)) {
        await checked('time', event.id, event.source, `「${dated![1]}」已确认发生在${event.label}，此处写为${dated![2]}。`)
      }
    }
    if (checking) {
      const rows = [...(reports.get(chapter.id)?.values() ?? [])]
      rows.sort((a, b) => a.sources[1].start - b.sources[1].start || a.category.localeCompare(b.category))
      yield [chapter.id, rows] as const
      remaining--
    }
  }
}

function clip(value: string) {
  return value.length <= 150 ? value : `${Array.from(value).slice(0, 145).join('')}…`
}

export async function inspectEditorial(work: WorkSnapshot, content: string, input: ReviewInput,
  manuscript = new ReviewManuscript(work)) {
  const findings = new Map<string, ReviewFinding>()
  const sent = new Map(input.chapters.map((chapter) => [chapter.id, chapter]))
  const modelText = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() &&
    value.isWellFormed() && value.length <= max && !/[\r\0]/u.test(value)
  let items: unknown
  try { items = JSON.parse(content)?.suggestions } catch { return { findings: [], rejected: 0, invalid: true } }
  if (!Array.isArray(items) || items.length > 40) return { findings: [], rejected: 0, invalid: true }
  let rejected = 0
  const focus = input.focus
  for (const raw of items) {
    const { category, chapterId, text, sources, gap } = raw ?? {}
    if (typeof category !== 'string' || (focus ? category !== focus.dimension : !Object.hasOwn(editorialLabels, category)) ||
      !sent.has(chapterId) || !modelText(text, 1000) || !Array.isArray(sources) || sources.length > 2 ||
      focus && !sources.length) { rejected++; continue }
    const excerpts: EvidenceSnapshot[] = []
    let invalid = false
    for (const ref of sources) {
      const chapter = sent.get(ref?.chapterId)
      if (!chapter) { invalid = true; break }
      if (!modelText(ref.quote, 4000)) { invalid = true; break }
      const start = chapter.body.indexOf(ref.quote)
      if (start < 0 || chapter.body.indexOf(ref.quote, start + 1) !== -1) { invalid = true; break }
      excerpts.push(await manuscript.capture(chapter, { start, end: start + ref.quote.length, quote: ref.quote }))
    }
    if (invalid || excerpts.length && !excerpts.some((source) => source.chapterId === chapterId) ||
      excerpts.length === 2 && !distinct(excerpts[0], excerpts[1]) || !excerpts.length && !modelText(gap, 1000)) { rejected++; continue }
    const evidenceKey = excerpts.map((source) => JSON.stringify([source.chapterId, source.quote])).sort()
    const id = await reviewDigest(JSON.stringify(focus ? ['focused', work.id, category, chapterId, evidenceKey, text] :
      ['editorial', work.id, category, chapterId, excerpts.length ? evidenceKey : [text.trim(), gap.trim()]]))
    const storedCategory = category === 'dialogue' ? 'motivation' : category as ReviewCategory
    const reason = focus ? `${focusedReviewHeading(focus.dimension)}\n${text}` : text
    if (!findings.has(id)) findings.set(id, { id, category: storedCategory, targetId: chapterId, reason,
      sources: excerpts, ...(!excerpts.length ? { gap } : {}) })
  }
  return { findings: [...findings.values()], rejected, invalid: items.length > 0 && rejected === items.length }
}
