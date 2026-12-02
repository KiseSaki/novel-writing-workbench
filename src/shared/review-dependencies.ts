import { reviewChangeLabels, reviewEvidenceVersion } from './auto-review.ts'
import type { LocalReviewCapture, ReviewBasis, ReviewCheckpoint, ReviewImpact } from './auto-review'
import { reviewDigest, reviewSentences, reviewTerms } from './review-rules.ts'
import { factKey } from './continuity.ts'
import type { ContinuityFact } from './continuity'
import type { PlotRecord } from './plot'
import type { SecretRecord } from './secret-knowledge'
import type { DeletedRecord, EvidenceSnapshot, WorldSourceSnapshot } from './webdav'

const version = (value: string | null) => value === null ? null : reviewDigest(value)
const names = (kind: string, values: string[]) => values.map((value) => kind + ':' + value)
const indexById = <T extends { id: string }>(items?: T[]) => new Map(items?.map((row) => [row.id, row]))
const parse = <T>(value: string | null): T | null => value === null ? null : JSON.parse(value)

function changedSentences(before: string, after: string) {
  const old = reviewSentences(before), next = reviewSentences(after)
  const differences = new Map<string, number>()
  for (const quote of old) differences.set(quote, (differences.get(quote) ?? 0) + 1)
  for (const quote of next) differences.set(quote, (differences.get(quote) ?? 0) - 1)
  const removed = [...differences].filter(([, count]) => count > 0).map(([quote]) => quote)
  const added = [...differences].filter(([, count]) => count < 0).map(([quote]) => quote)
  // 相同句子的顺序变化也可能改变交接先后。
  const beforeRules = old.filter((quote) => reviewTerms(quote).subjects.length)
  const afterRules = next.filter((quote) => reviewTerms(quote).subjects.length)
  if (beforeRules.length === afterRules.length && ![...removed, ...added].some((quote) => reviewTerms(quote).subjects.length)) {
    for (const [index, quote] of beforeRules.entries()) if (quote !== afterRules[index]) {
      removed.push(quote)
      added.push(afterRules[index])
    }
  }
  return { removed, added }
}

function secretVersion(record: SecretRecord | null | undefined) {
  if (!record) return null
  // 规则只使用秘密标题与人物知情记录。
  if (record.kind === 'secret') return JSON.stringify([record.id, record.title])
  if (record.kind === 'knowledge') return JSON.stringify(record)
  return null
}

export async function planReview({ work, changes }: LocalReviewCapture, input: string): Promise<ReviewCheckpoint> {
  const chapters = new Map<string, { id: string; title: string; body: string; number: number }>()
  const order = new Map<string, string>()
  for (const [v, volume] of work.volumes.entries()) {
    order.set(volume.id, 'volume:' + v)
    for (const [c, chapter] of volume.chapters.entries()) {
      chapters.set(chapter.id, { ...chapter, number: chapters.size + 1 })
      order.set(chapter.id, volume.id + ':' + c)
    }
  }
  const people = indexById(work.characters?.people), entries = indexById(work.world?.entries)
  const facts = indexById(work.continuity), plot = indexById(work.plot), secrets = indexById(work.secrets)
  const sources = indexById(work.world?.sources.filter((source): source is Exclude<WorldSourceSnapshot, DeletedRecord> => !('deleted' in source)))
  let dependencies: { targets: Map<string, Set<string>>; transfers: Map<string, Set<string>> } | undefined
  function indexTerms() {
    if (dependencies) return dependencies
    const targets = new Map<string, Set<string>>(), transfers = new Map<string, Set<string>>()
    const index = (table: Map<string, Set<string>>, key: string, value: string) => {
      const matches = table.get(key) ?? new Set<string>()
      matches.add(value)
      table.set(key, matches)
    }
    for (const chapter of chapters.values()) for (const quote of reviewSentences(chapter.body)) {
      const { terms, transfer } = reviewTerms(quote)
      for (const term of terms) {
        index(targets, term, chapter.id)
        if (transfer && term.startsWith('person:')) index(transfers, term, transfer)
      }
    }
    return dependencies = { targets, transfers }
  }
  const aliases = new Map<string, Set<string>>()
  for (const { id, name, aliases: rest } of people.values()) aliases.set(id, new Set(names('person', [name, ...rest])))
  for (const { id, kind, name, aliases: rest } of entries.values()) aliases.set(id, new Set(names(kind, [name, ...rest])))
  for (const secret of secrets.values()) if (secret.kind === 'secret') aliases.set(secret.id, new Set(names('secret', [secret.title])))
  const equivalent = new Map<string, Set<string>>()
  for (const group of aliases.values()) for (const name of group) {
    const merged = equivalent.get(name) ?? new Set<string>()
    for (const alias of group) merged.add(alias)
    equivalent.set(name, merged)
  }
  const impacts = new Map<string, ReviewImpact>()
  function mark(chapterId: string | undefined, reason: string) {
    const chapter = chapterId && chapters.get(chapterId)
    if (!chapter) return
    let target = impacts.get(chapter.id)
    if (!target) {
      target = { chapterId: chapter.id, number: chapter.number, reasons: [] }
      impacts.set(chapter.id, target)
    }
    if (target.reasons.length < 8 && !target.reasons.includes(reason)) target.reasons.push(reason)
  }
  const versionChanges: ReviewBasis[] = []
  for (const { kind, id, previous, reference } of changes) {
    let before = previous, after: string | null = null
    let origin: string | undefined
    let removed: string[] = [], added: string[] = []
    const affected = new Set<string>(), linked = new Set<string>()
    const addTerms = (quote: string) => {
      for (const term of reviewTerms(quote).subjects) affected.add(term)
    }
    const addAliases = (id: string | null | undefined) => {
      for (const alias of id ? aliases.get(id) ?? [] : []) affected.add(alias)
    }
    const addFact = (fact: ContinuityFact) => {
      if (fact.field === 'question') return
      addAliases(fact.subjectId)
      linked.add(fact.effectiveChapterId)
      linked.add(fact.revealChapterId)
      if (fact.evidence) linked.add(fact.evidence.chapterId)
      for (const other of facts.values()) {
        if (factKey(other) === factKey(fact) || fact.field === 'quantity' && other.field === 'consumption' &&
          other.subjectId === fact.subjectId) {
          if (other.evidence) linked.add(other.evidence.chapterId)
        }
      }
    }
    const addEvent = (event: PlotRecord) => {
      if (event.kind !== 'event' || event.state !== 'realized') return
      affected.add('event:' + event.name)
      if (event.evidence) linked.add(event.evidence.chapterId)
      // 相邻事件的顺序判定也使用不同名称的事件登记。
      for (const other of plot.values()) if (other.kind === 'event' && other.state === 'realized' && other.evidence) {
        linked.add(other.evidence.chapterId)
      }
    }
    const addSecret = (record: SecretRecord) => {
      if (record.kind === 'secret') affected.add('secret:' + record.title)
      if (record.kind === 'knowledge') {
        addAliases(record.secretId)
        linked.add(record.chapterId)
        if (record.evidence) linked.add(record.evidence.chapterId)
      }
    }
    if (kind === 'chapter') {
      const chapter = chapters.get(id)
      if (!chapter) continue
      after = chapter.body
      origin = id
      const difference = changedSentences(previous ?? '', after)
      removed = difference.removed
      added = difference.added
      const delta = [...removed, ...added]
      for (const quote of delta) addTerms(quote)
      const changedAnchor = (evidence: EvidenceSnapshot | null) => evidence?.chapterId === id &&
        (delta.some((sentence) => sentence.includes(evidence.quote) || evidence.quote.includes(sentence)) ||
          (previous ?? '').includes(evidence.quote) !== chapter.body.includes(evidence.quote))
      for (const fact of facts.values()) if (changedAnchor(fact.evidence)) addFact(fact)
      for (const event of plot.values()) if (event.kind === 'event' && changedAnchor(event.evidence)) addEvent(event)
      for (const secret of secrets.values()) if (secret.kind === 'knowledge' && changedAnchor(secret.evidence)) addSecret(secret)
      for (const source of sources.values()) if (changedAnchor(source.evidence)) addTerms(source.evidence.quote)
    } else if (kind === 'person' || kind === 'entry') {
      const item = kind === 'person' ? people.get(id) : entries.get(id)
      const [group, oldName] = kind === 'person' ? ['person', reference] : reference?.split('\u001f') ?? []
      const oldAliases = parse<string[]>(previous) ?? []
      if (oldName) for (const term of names(group!, [oldName, ...oldAliases])) affected.add(term)
      if (item) {
        const type = 'kind' in item ? item.kind : 'person'
        after = JSON.stringify([type, item.name, item.aliases])
        addAliases(id)
      }
      before = oldName ? JSON.stringify([group, oldName, oldAliases]) : null
      if (group === 'rule' || item && 'kind' in item && item.kind === 'rule') for (const source of sources.values()) {
        if (source.entryId !== id) continue
        linked.add(source.evidence.chapterId)
        addTerms(source.evidence.quote)
      }
      for (const fact of facts.values()) if (fact.subjectId === id || fact.relatedId === id || fact.value === id ||
        fact.field === 'location' && typeof fact.value === 'string' && affected.has('place:' + fact.value)) {
        addFact(fact)
      }
    } else if (kind === 'source') {
      const selected = sources.get(id)
      const [entryId, chapterId, start] = reference?.split('\u001f') ?? []
      const oldSource = previous && entryId && !chapterId ? parse<EvidenceSnapshot>(previous) : null
      const quote = oldSource?.quote ?? previous
      const oldRule = entryId ? entries.get(entryId) : undefined
      const nextRule = selected && entries.get(selected.entryId)
      if (!quote && !selected || oldRule && oldRule.kind !== 'rule' && nextRule && nextRule.kind !== 'rule' ||
        !quote && nextRule?.kind !== 'rule') continue
      const beforeChapter = oldSource?.chapterId ?? chapterId
      const beforeStart = oldSource?.start ?? (start === undefined ? null : Number(start))
      before = oldSource && entryId ? reviewEvidenceVersion(entryId, oldSource) :
        quote ? JSON.stringify([entryId, beforeChapter, quote, beforeStart]) : null
      if (selected) after = oldSource || !quote ? reviewEvidenceVersion(selected.entryId, selected.evidence) :
        JSON.stringify([selected.entryId, selected.evidence.chapterId, selected.evidence.quote, selected.evidence.start])
      origin = selected?.evidence.chapterId ?? beforeChapter
      if (beforeChapter) linked.add(beforeChapter)
      if (quote) { addTerms(quote); removed = [quote] }
      if (selected) { addTerms(selected.evidence.quote); added = [selected.evidence.quote] }
    } else if (kind === 'continuity') {
      const old = parse<ContinuityFact>(previous), next = facts.get(id)
      if (old) addFact(old)
      if (next) addFact(next)
      origin = (next ?? old)?.evidence?.chapterId
      before = old ? JSON.stringify(old) : null
      after = next ? JSON.stringify(next) : null
    } else if (kind === 'event') {
      const old = parse<PlotRecord>(previous), next = plot.get(id)
      if (old) addEvent(old)
      if (next) addEvent(next)
      const event = next ?? old
      origin = event?.kind === 'event' ? event.evidence?.chapterId : undefined
      before = old?.kind === 'event' && old.state === 'realized' ? JSON.stringify(old) : null
      after = next?.kind === 'event' && next.state === 'realized' ? JSON.stringify(next) : null
    } else if (kind === 'secret') {
      const old = parse<SecretRecord>(previous), next = secrets.get(id)
      if (old) addSecret(old)
      if (next) addSecret(next)
      const record = next ?? old
      origin = record?.kind === 'knowledge' ? record.chapterId : undefined
      before = secretVersion(old)
      after = secretVersion(next)
    } else {
      after = order.get(id) ?? null
      origin = chapters.has(id) ? id : undefined
      for (const chapterId of chapters.keys()) linked.add(chapterId)
    }
    if (before === after) continue
    const [oldVersion, newVersion] = await Promise.all([version(before), version(after)])
    const excerpts = (values: string[]) => [...new Set(values)].filter((quote) => reviewTerms(quote).subjects.length)
      .slice(0, 4).map((quote) => Array.from(quote).slice(0, 190).join(''))
    const oldClues = excerpts(removed), newClues = excerpts(added)
    versionChanges.push({ kind, id, ...(origin && chapters.has(origin) ? { chapterId: origin } : {}),
      before: oldVersion, after: newVersion, ...(oldClues.length ? { removed: oldClues } : {}),
      ...(newClues.length ? { added: newClues } : {}) })
    const label = reviewChangeLabels[kind]
    mark(origin, kind === 'chapter' ? '本章正文有保存改动' : label + '的原文所在章')
    for (const chapterId of linked) mark(chapterId, label + '关联的登记所在章')
    const expand = () => {
      for (const term of [...affected]) for (const alias of equivalent.get(term) ?? []) affected.add(alias)
    }
    expand()
    // 改名可能使原来成立的移交失效。同一物品的后文也需要复查。
    if (!affected.size) continue
    const { targets, transfers } = indexTerms()
    if (kind === 'person') {
      for (const term of [...affected]) for (const item of transfers.get(term) ?? []) affected.add(item)
      expand()
    }
    const first = origin && chapters.get(origin)?.number || 1
    for (const term of affected) {
      const name = Array.from(term.slice(term.indexOf(':') + 1)).slice(0, 65).join('')
      for (const chapterId of targets.get(term) ?? []) {
        if (kind !== 'chapter' || chapters.get(chapterId)!.number >= first || linked.has(chapterId)) mark(chapterId, `${label}涉及「${name}」`)
      }
    }
  }
  return { input, changes: versionChanges, impacts: [...impacts.values()].sort((a, b) => a.number - b.number), done: [] }
}
