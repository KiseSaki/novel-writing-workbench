import { chapterStatuses, characterFields, isUnicodeText, normalizeBody, sceneTextFields, validTitle, workPlanFields, worldKinds } from './library.ts'
import type { ChapterStatus, WorldKind } from './library'
import type { ChapterVersionSnapshot, CharacterSnapshot, EvidenceSnapshot, IdeaSnapshot, OccurrenceSnapshot, PlanningSnapshot, SceneSnapshot, SummarySnapshot, SyncSummary, WorkSnapshot, WorldReferenceSnapshot,
  WorldSnapshot, WorldSourceSnapshot, WritingSnapshot } from './webdav'

import { readPlotDraft, validatePlotLinks } from './plot.ts'
import { readContinuityDraft, validateEventLinks, validateFact } from './continuity.ts'
import { readSecretDraft, validateSecrets } from './secret-knowledge.ts'
import { readTestimonyDraft, validateTestimonies } from './testimony.ts'
import { readBlindRounds } from './blind-reading.ts'
import { readReviewDecision } from './work-review.ts'
import { readStyleProfile } from './style-profile.ts'
import { readSandbox } from './story-sandbox.ts'
import { readWorkflowDefinitions } from './ai-workflows.ts'
import { readAutoReports } from './auto-review.ts'
import { readSeriesSnapshot } from './series.ts'
import type { PlotRecord } from './plot'

import { validHandoffText } from './handoff.ts'
import type { HandoffNote } from './handoff'
import { isProofingRecord, readDeskRecord } from './writing-desk.ts'
import { readDraftRecord } from './draft-notebook.ts'

import { activeChapters, readChapterFlow } from './chapter-flow.ts'
import { readPublication, samePublicationIdentity } from './publication.ts'
import { readStoryRoute, routeBasis } from './story-route.ts'
import { readExplanation } from './revision-impact.ts'
import { checkFeedbackLinks, feedbackKey, readFeedbackList } from './reader-feedback.ts'

export class SyncError extends Error {}
export { validTitle } from './library.ts'

export const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u
export const snapshotLimit = 64 * 1024 * 1024
const invalid = '远端作品快照不完整或含有无效数据。本机稿保持原样。'

function object(value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key)) ||
    !keys.every((key) => Object.hasOwn(value, key))) {
    throw new SyncError(invalid)
  }
  return value as Record<string, unknown>
}

export function outlineField(outline: string | undefined) {
  return outline === undefined ? {} : { outline }
}

export function usesOutlines(work: Omit<WorkSnapshot, 'version'>): boolean {
  return work.outline !== undefined || work.volumes.some((volume) => volume.outline !== undefined ||
    volume.chapters.some((chapter) => chapter.outline !== undefined))
}

export function snapshotVersion(work: Omit<WorkSnapshot, 'version'>): WorkSnapshot['version'] {
  if (work.feedback?.length) return 29
  if (work.storyRoute || work.publication?.some((record) => record.kind === 'sent' && record.copyId === null)) return 28
  if (work.revisionExplanations?.length) return 27
  if (work.blindReading?.length) return 26
  if (work.testimonies?.length) return 25
  if (work.publication?.length) return 24
  if (work.chapterFlow?.length) return 23
  if (work.writingDesk?.some(isProofingRecord)) return 22
  if (work.draftNotebook?.length) return 21
  if (work.writingDesk?.length) return 20
  if (work.handoff?.length) return 19
  if (work.series) return 18
  if (work.autoReview?.length) return 17
  if (work.workflows?.length) return 16
  if (work.sandbox?.length) return 15
  if (work.styleProfile) return 14
  if (work.reviews?.length) return 13
  if (work.secrets?.length) return 12
  if (work.continuity?.length || work.plot?.some((item) => item.kind === 'event' && item.links)) return 11
  if (work.plot?.some((item) => item.kind === 'clue' && item.payoffEvidence)) return 10
  return work.plot ? 9 : work.writing ? 8 : work.planning ? 7 : work.history ? 6 : work.summaries ? 5 : work.world ? 4 : work.characters ? 3 : usesOutlines(work) ? 2 : 1
}

function readOutline(item: Record<string, unknown>) {
  if (!Object.hasOwn(item, 'outline')) return {}
  const { outline } = item
  if (typeof outline !== 'string' || !isUnicodeText(outline) || outline.includes('\0') || normalizeBody(outline) !== outline) {
    throw new SyncError(invalid)
  }
  return { outline }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && isUnicodeText(value) && normalizeBody(value) === value
}

export function orderedDetails(details: Record<string, unknown>) {
  return Object.fromEntries(characterFields.filter((key) => Object.hasOwn(details, key)).map((key) => {
    const value = details[key]
    if (!validText(value)) throw new SyncError(invalid)
    return [key, value]
  }))
}

function snapshotId(id: unknown, seen: Set<string>) {
  if (typeof id !== 'string' || !uuidPattern.test(id) || seen.has(id)) throw new SyncError(invalid)
  seen.add(id)
  return id
}

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0

export function readEvidence(value: unknown, chapters: ReadonlySet<string>): EvidenceSnapshot {
  const { chapterId, start, end, quote, before, after, bodyHash, unique, pending } =
    object(value, ['chapterId', 'start', 'end', 'quote', 'before', 'after', 'bodyHash', 'unique'], ['pending'])
  if (typeof chapterId !== 'string' || !chapters.has(chapterId) || typeof start !== 'number' || typeof end !== 'number' ||
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || !validText(quote) || !quote.trim() ||
    end - start !== quote.length || !validText(before) || before.length > 32 || !validText(after) || after.length > 32 ||
    quote.includes('\0') || before.includes('\0') || after.includes('\0') || typeof unique !== 'boolean' || (unique && bodyHash === null) ||
    pending !== undefined && (pending !== true || unique) ||
    !(bodyHash === null || (typeof bodyHash === 'string' && /^[a-f0-9]{64}$/u.test(bodyHash)))) throw new SyncError(invalid)
  return { chapterId, start, end, quote, before, after, bodyHash, unique, ...(pending ? { pending: true as const } : {}) }
}

function readCharacters(value: unknown, seen: Set<string>, chapters: Set<string>): CharacterSnapshot {
  const data = object(value, ['people', 'occurrences'])
  if (!Array.isArray(data.people) || !Array.isArray(data.occurrences) || !(data.people.length || data.occurrences.length)) {
    throw new SyncError(invalid)
  }
  const personIds = new Set<string>()
  const idOf = (id: unknown) => snapshotId(id, seen)
  const people = data.people.map((value) => {
    const person = object(value, ['id', 'name', 'aliases', 'notes'], ['details'])
    const id = idOf(person.id)
    const { name, aliases, notes } = person
    if (!validTitle(name) || !Array.isArray(aliases) || !aliases.every(validTitle) || !validText(notes)) throw new SyncError(invalid)
    personIds.add(id)
    return { id, name, aliases, notes, ...(Object.hasOwn(person, 'details') ? {
      details: orderedDetails(object(person.details, [], characterFields)),
    } : {}) }
  })
  const occurrences = data.occurrences.map((value): OccurrenceSnapshot => {
    if (value?.deleted === true) return { id: idOf(object(value, ['id', 'deleted']).id), deleted: true }
    const item = object(value, ['id', 'characterId', 'kind', 'source', 'evidence'])
    const id = idOf(item.id)
    const { characterId, kind, source } = item
    if (typeof characterId !== 'string' || !personIds.has(characterId) || (kind !== 'mention' && kind !== 'appearance') ||
      (source !== 'manual' && source !== 'analysis')) throw new SyncError(invalid)
    return { id, characterId, kind, source, evidence: readEvidence(item.evidence, chapters) }
  })
  return { people: people.sort(byId), occurrences: occurrences.sort(byId) }
}

function readWorld(value: unknown, seen: Set<string>, chapters: Set<string>, characters?: CharacterSnapshot): WorldSnapshot {
  const data = object(value, ['entries', 'references', 'sources'])
  if (!Array.isArray(data.entries) || !Array.isArray(data.references) || !Array.isArray(data.sources) ||
    !(data.entries.length || data.references.length || data.sources.length)) throw new SyncError(invalid)
  const idOf = (id: unknown) => snapshotId(id, seen)
  const entries = data.entries.map((value) => {
    const { id, kind, name, aliases, description } = object(value, ['id', 'kind', 'name', 'aliases', 'description'])
    if (typeof kind !== 'string' || !Object.hasOwn(worldKinds, kind) || !validTitle(name) || !Array.isArray(aliases) ||
      !aliases.every(validTitle) || aliases.includes(name) || new Set(aliases).size !== aliases.length ||
      !validText(description) || description.includes('\0')) throw new SyncError(invalid)
    return { id: idOf(id), kind: kind as WorldKind, name, aliases, description }
  })
  const entryIds = new Set(entries.map(({ id }) => id))
  const personIds = new Set(characters?.people.map(({ id }) => id))
  const references = data.references.map((value): WorldReferenceSnapshot => {
    if (value?.deleted === true) return { id: idOf(object(value, ['id', 'deleted']).id), deleted: true }
    const reference = object(value, ['id', 'fromId', 'to', 'label'])
    const { fromId, label } = reference
    const { kind, id } = object(reference.to, ['kind', 'id'])
    if (typeof fromId !== 'string' || !entryIds.has(fromId) || !validTitle(label) || typeof id !== 'string' ||
      (kind === 'entry' ? !entryIds.has(id) || id === fromId : kind !== 'character' || !personIds.has(id))) throw new SyncError(invalid)
    return { id: idOf(reference.id), fromId, to: { kind: kind === 'entry' ? 'entry' : 'character', id }, label }
  })
  const sources = data.sources.map((value): WorldSourceSnapshot => {
    if (value?.deleted === true) return { id: idOf(object(value, ['id', 'deleted']).id), deleted: true }
    const { id, entryId, evidence } = object(value, ['id', 'entryId', 'evidence'])
    if (typeof entryId !== 'string' || !entryIds.has(entryId)) throw new SyncError(invalid)
    return { id: idOf(id), entryId, evidence: readEvidence(evidence, chapters) }
  })
  return { entries: entries.sort(byId), references: references.sort(byId), sources: sources.sort(byId) }
}

function readSummaries(value: unknown, seen: Set<string>, chapters: Set<string>): SummarySnapshot[] {
  if (!Array.isArray(value) || !value.length) throw new SyncError(invalid)
  return value.map((item) => {
    const { id, revision, text, evidence } = object(item, ['id', 'revision', 'text', 'evidence'])
    const source = readEvidence(evidence, chapters)
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      !validText(text) || !text.trim() || text.length > 4000 || text.includes('\0') || !source.bodyHash) throw new SyncError(invalid)
    return { id: snapshotId(id, seen), revision, text, evidence: source }
  }).sort(byId)
}

function readHistory(value: unknown, seen: Set<string>, chapters: Set<string>): ChapterVersionSnapshot[] {
  if (!Array.isArray(value) || !value.length) throw new SyncError(invalid)
  return value.map((item): ChapterVersionSnapshot => {
    const { id, chapterId, revision, body, createdAt, kind } = object(item, ['id', 'chapterId', 'revision', 'body', 'createdAt', 'kind'])
    if (typeof chapterId !== 'string' || !chapters.has(chapterId) || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 0 || !validText(body) || body.includes('\0') ||
      typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8_640_000_000_000_000 ||
      (kind !== 'import' && kind !== 'manual' && kind !== 'before-rollback' && kind !== 'rollback')) throw new SyncError(invalid)
    return { id: snapshotId(id, seen), chapterId, revision, body, createdAt, kind }
  }).sort(byId)
}

export function sameChapterVersion(left: ChapterVersionSnapshot, right: ChapterVersionSnapshot): boolean {
  return left.chapterId === right.chapterId && left.revision === right.revision && left.body === right.body &&
    left.createdAt === right.createdAt && left.kind === right.kind
}

function planningFields<K extends string>(value: Record<string, unknown>, keys: readonly K[]): Record<K, string> {
  return Object.fromEntries(keys.map((key) => {
    const field = value[key]
    if (!validText(field) || field.includes('\0')) throw new SyncError(invalid)
    return [key, field]
  })) as Record<K, string>
}

function readPlanning(value: unknown, seen: Set<string>, chapters: Set<string>, characters?: CharacterSnapshot): PlanningSnapshot {
  const data = object(value, ['plan', 'ideas', 'scenes', 'progress'])
  if (!Array.isArray(data.ideas) || !Array.isArray(data.scenes) || !Array.isArray(data.progress) ||
    !(data.plan !== null || data.ideas.length || data.scenes.length || data.progress.length)) throw new SyncError(invalid)
  const plan = data.plan === null ? null : planningFields(object(data.plan, [...workPlanFields]), workPlanFields)
  const people = new Set(characters?.people.map(({ id }) => id))
  const belongs = (group: Set<string>, id: unknown): id is string => typeof id === 'string' && group.has(id)
  const ideas = data.ideas.map((item): IdeaSnapshot => {
    if (item?.deleted === true) return { id: snapshotId(object(item, ['id', 'deleted']).id, seen), deleted: true }
    const { id, body, chapterId, characterId, createdAt } = object(item, ['id', 'body', 'chapterId', 'characterId', 'createdAt'])
    if (!validText(body) || !body.trim() || body.includes('\0') || (chapterId !== null && !belongs(chapters, chapterId)) ||
      (characterId !== null && !belongs(people, characterId)) || typeof createdAt !== 'number' ||
      !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8_640_000_000_000_000) throw new SyncError(invalid)
    return { id: snapshotId(id, seen), body, chapterId, characterId, createdAt }
  }).sort(byId)
  const chapterOrder = new Map([...chapters].map((id, index) => [id, index]))
  const scenes = data.scenes.map((item): SceneSnapshot => {
    const scene = object(item, ['id', 'chapterId', 'title', 'characterIds', 'evidence', ...sceneTextFields])
    const { id, chapterId, title, characterIds } = scene
    if (!belongs(chapters, chapterId) || !validTitle(title) || !Array.isArray(characterIds) ||
      !characterIds.every((person) => belongs(people, person)) || new Set(characterIds).size !== characterIds.length) throw new SyncError(invalid)
    const evidence = scene.evidence === null ? null : readEvidence(scene.evidence, chapters)
    if (evidence && evidence.chapterId !== chapterId) throw new SyncError(invalid)
    return { id: snapshotId(id, seen), chapterId, title, ...planningFields(scene, sceneTextFields), characterIds: [...characterIds].sort(), evidence }
  }).sort((a, b) => chapterOrder.get(a.chapterId)! - chapterOrder.get(b.chapterId)!)
  const progressIds = new Set<string>()
  const progress = data.progress.map((item) => {
    const { chapterId, status } = object(item, ['chapterId', 'status'])
    if (!belongs(chapters, chapterId) || progressIds.has(chapterId) || !chapterStatuses.includes(status as ChapterStatus)) throw new SyncError(invalid)
    progressIds.add(chapterId)
    return { chapterId, status: status as ChapterStatus }
  }).sort((a, b) => a.chapterId < b.chapterId ? -1 : 1)
  return { plan, ideas, scenes, progress }
}

function positiveWords(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function readWriting(value: unknown, seen: Set<string>): WritingSnapshot {
  const { goals, records } = object(value, ['records'], ['goals'])
  if (!Array.isArray(records)) throw new SyncError(invalid)
  let total = 0
  const entries = records.map((item) => {
    const { id, date, words } = object(item, ['id', 'date', 'words'])
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || date.startsWith('0000') || !positiveWords(words)) {
      throw new SyncError(invalid)
    }
    const day = new Date(`${date}T00:00:00Z`)
    if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(date)) throw new SyncError(invalid)
    total += words
    if (!Number.isSafeInteger(total)) throw new SyncError(invalid)
    return { id: snapshotId(id, seen), date, words }
  }).sort((a, b) => a.id < b.id ? -1 : 1)
  if (goals === undefined) {
    if (!entries.length) throw new SyncError(invalid)
    return { records: entries }
  }
  const { dailyWords, finishWords } = object(goals, ['dailyWords', 'finishWords'])
  if ((dailyWords !== null && !positiveWords(dailyWords)) || (finishWords !== null && !positiveWords(finishWords))) throw new SyncError(invalid)
  return { goals: { dailyWords, finishWords }, records: entries }
}

function readPlot(value: unknown, seen: Set<string>, chapters: Set<string>, version: number): PlotRecord[] {
  if (!Array.isArray(value) || !value.length) throw new SyncError(invalid)
  const evidence = (value: unknown) => {
    if (value === null) return null
    const reference = readEvidence(value, chapters)
    if (!reference.bodyHash) throw new SyncError(invalid)
    return reference
  }
  try {
    const records = value.map((raw): PlotRecord => {
      const draft = readPlotDraft(raw, true)
      const fields = Object.keys(draft)
      snapshotId(draft.id, seen)
      if (draft.kind === 'event') {
        if (draft.links && version < 11) throw new SyncError(invalid)
        const row = object(raw, [...fields, 'evidence'])
        return { ...draft, evidence: evidence(row.evidence) }
      }
      if (draft.kind === 'clue') {
        const row = object(raw, [...fields, 'evidence', 'relatedEvidence'], version >= 10 ? ['payoffEvidence'] : [])
        if (!Array.isArray(row.relatedEvidence)) throw new SyncError(invalid)
        const relatedEvidence = row.relatedEvidence.map((source) => {
          const reference = evidence(source)
          if (!reference) throw new SyncError(invalid)
          return reference
        })
        const base = { ...draft, evidence: evidence(row.evidence), relatedEvidence }
        if (!Object.hasOwn(row, 'payoffEvidence')) return base
        const payoffEvidence = evidence(row.payoffEvidence)
        if (!payoffEvidence) throw new SyncError(invalid)
        return { ...base, payoffEvidence }
      }
      object(raw, fields)
      return draft
    })
    const kinds = new Map(records.map(({ id, kind }) => [id, kind]))
    for (const record of records) validatePlotLinks(record, chapters, kinds)
    return records.sort(byId)
  } catch {
    throw new SyncError(invalid)
  }
}

export function readHandoff(value: unknown, chapters: ReadonlySet<string>): HandoffNote {
  const { id, text, createdAt, done, source } = object(value, ['id', 'text', 'createdAt', 'done', 'source'])
  const evidence = readEvidence(source, chapters)
  if (typeof id !== 'string' || !uuidPattern.test(id) || !validHandoffText(text) ||
      typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
      typeof done !== 'boolean' || !evidence.bodyHash) throw new SyncError(invalid)
  return { id, text, createdAt, done, source: evidence }
}

export function readSnapshot(json: string, workId: string): WorkSnapshot {
  let value: unknown
  try { value = JSON.parse(json) } catch { throw new SyncError(invalid) }
  const version = value && typeof value === 'object' && 'version' in value ? value.version : undefined
  if (version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > 29)) {
    throw new SyncError('远端作品使用当前版本无法同步的格式。本机稿保持原样。')
  }
  const outlines = version === 1 ? [] : ['outline']
  const withPlot = version !== undefined && version >= 9
  const work = object(value,
    ['version', 'id', 'title', 'volumes', ...(version === 29 ? ['feedback'] : version === 27 ? ['revisionExplanations'] : version === 26 ? ['blindReading'] : version === 25 ? ['testimonies'] : version === 24 ? ['publication'] : version === 23 ? ['chapterFlow'] : version === 22 || version === 20 ? ['writingDesk'] : version === 21 ? ['draftNotebook'] : version === 19 ? ['handoff'] : version === 18 ? ['series'] : version === 17 ? ['autoReview'] : version === 16 ? ['workflows'] : version === 15 ? ['sandbox'] : version === 14 ? ['styleProfile'] : version === 13 ? ['reviews'] : version === 12 ? ['secrets'] : version === 3 ? ['characters'] : version === 4 ? ['world'] :
      version === 5 ? ['summaries'] : version === 6 ? ['history'] : version === 7 ? ['planning'] : version === 8 ? ['writing'] : version === 9 || version === 10 ? ['plot'] : [])],
    withPlot ? [...outlines, 'characters', 'world', 'summaries', 'history', 'planning', 'writing',
      ...(version >= 11 ? ['plot', 'continuity'] : []), ...(version >= 13 ? ['secrets'] : []), ...(version >= 14 ? ['reviews'] : []),
      ...(version >= 15 ? ['styleProfile'] : []), ...(version >= 16 ? ['sandbox'] : []), ...(version >= 17 ? ['workflows'] : []),
      ...(version >= 18 ? ['autoReview'] : []), ...(version >= 19 ? ['series'] : []), ...(version >= 20 ? ['handoff'] : []),
      ...(version === 21 || version >= 23 ? ['writingDesk'] : []), ...(version >= 22 ? ['draftNotebook'] : []),
      ...(version >= 24 ? ['chapterFlow'] : []), ...(version >= 25 ? ['publication'] : []),
      ...(version >= 26 ? ['testimonies'] : []), ...(version >= 27 ? ['blindReading'] : []),
      ...(version >= 28 ? ['revisionExplanations', 'storyRoute'] : [])] :
    version === 8 ? [...outlines, 'characters', 'world', 'summaries', 'history', 'planning'] :
      version === 7 ? [...outlines, 'characters', 'world', 'summaries', 'history'] :
      version === 6 ? [...outlines, 'characters', 'world', 'summaries'] :
      version === 5 ? [...outlines, 'characters', 'world'] : version === 4 ? [...outlines, 'characters'] : outlines)
  if (version === undefined || work.id !== workId || !uuidPattern.test(workId) ||
    !validTitle(work.title) || !Array.isArray(work.volumes) || !work.volumes.length) throw new SyncError(invalid)
  const seen = new Set([workId])
  const chapterIds = new Set<string>()
  function identify(item: Record<string, unknown>) {
    if (typeof item.id !== 'string' || !uuidPattern.test(item.id) || seen.has(item.id) || !validTitle(item.title)) {
      throw new SyncError(invalid)
    }
    seen.add(item.id)
    return { id: item.id, title: item.title }
  }
  let chapterCount = 0
  const volumes = work.volumes.map((value) => {
    const volume = object(value, ['id', 'title', 'chapters'], outlines)
    const identity = identify(volume)
    if (!Array.isArray(volume.chapters)) throw new SyncError(invalid)
    const chapters = volume.chapters.map((value) => {
      const chapter = object(value, ['id', 'title', 'body'], outlines)
      const identity = identify(chapter)
      const { body } = chapter
      if (typeof body !== 'string' || !isUnicodeText(body) || body.includes('\0') || normalizeBody(body) !== body) {
        throw new SyncError(invalid)
      }
      chapterCount++
      chapterIds.add(identity.id)
      return { ...identity, body, ...readOutline(chapter) }
    })
    return { ...identity, ...readOutline(volume), chapters }
  })
  if (!chapterCount) throw new SyncError(invalid)
  const characters = Object.hasOwn(work, 'characters') ? readCharacters(work.characters, seen, chapterIds) : undefined
  const result: WorkSnapshot = { version: version as WorkSnapshot['version'], id: workId, title: work.title, ...readOutline(work), volumes,
    ...(characters ? { characters } : {}), ...(Object.hasOwn(work, 'world') ? { world: readWorld(work.world, seen, chapterIds, characters) } : {}),
    ...(Object.hasOwn(work, 'summaries') ? { summaries: readSummaries(work.summaries, seen, chapterIds) } : {}),
    ...(Object.hasOwn(work, 'history') ? { history: readHistory(work.history, seen, chapterIds) } : {}),
    ...(Object.hasOwn(work, 'planning') ? { planning: readPlanning(work.planning, seen, chapterIds, characters) } : {}),
    ...(Object.hasOwn(work, 'writing') ? { writing: readWriting(work.writing, seen) } : {}),
    ...(Object.hasOwn(work, 'plot') ? { plot: readPlot(work.plot, seen, chapterIds, version) } : {}) }
  if (version >= 11) {
    const catalog = {
      people: (result.characters?.people ?? []).map(({ id, name }) => ({ id, title: name })),
      entries: (result.world?.entries ?? []).map(({ id, name, kind }) => ({ id, title: name, kind })),
      scenes: result.planning?.scenes ?? [],
    }
    const plot = new Map((result.plot ?? []).map((record) => [record.id, record]))
    try {
      for (const record of plot.values()) {
        if (record.kind === 'event' && record.links) validateEventLinks(record.links, catalog, chapterIds)
      }
      if (Object.hasOwn(work, 'continuity')) {
        if (!Array.isArray(work.continuity) || !work.continuity.length) throw new SyncError(invalid)
        result.continuity = work.continuity.map((entry) => {
          const draft = readContinuityDraft(entry)
          snapshotId(draft.id, seen)
          const row = object(entry, [...Object.keys(draft), 'evidence'])
          const evidence = row.evidence === null ? null : readEvidence(row.evidence, chapterIds)
          if (evidence && !evidence.bodyHash) throw new SyncError(invalid)
          const fact = { ...draft, evidence }
          validateFact(fact, catalog, chapterIds, plot)
          return fact
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'secrets')) {
        if (!Array.isArray(work.secrets) || !work.secrets.length) throw new SyncError(invalid)
        result.secrets = work.secrets.map((entry) => {
          const draft = readSecretDraft(entry, true)
          snapshotId(draft.id, seen)
          const row = object(entry, [...Object.keys(draft), 'evidence'])
          return { ...draft, evidence: row.evidence === null ? null : readEvidence(row.evidence, chapterIds) }
        }).sort(byId)
        validateSecrets(result.secrets, chapterIds, new Set(catalog.people.map(({ id }) => id)))
      }
      if (Object.hasOwn(work, 'reviews')) {
        if (!Array.isArray(work.reviews) || !work.reviews.length) throw new SyncError(invalid)
        const reviewIds = new Set<string>()
        result.reviews = work.reviews.map((entry) => {
          const decision = readReviewDecision(entry, (source) => readEvidence(source, chapterIds), chapterIds)
          object(entry, Object.keys(decision))
          if (reviewIds.has(decision.id)) throw new SyncError(invalid)
          reviewIds.add(decision.id)
          return decision
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'styleProfile')) {
        result.styleProfile = readStyleProfile(work.styleProfile, chapterIds, new Set(catalog.people.map(({ id }) => id)))
      }
      if (Object.hasOwn(work, 'sandbox')) result.sandbox = readSandbox(work.sandbox, chapterIds)
      if (Object.hasOwn(work, 'workflows')) result.workflows = readWorkflowDefinitions(work.workflows)
      if (Object.hasOwn(work, 'autoReview')) result.autoReview = readAutoReports(work.autoReview, chapterIds, (source) => readEvidence(source, chapterIds))
      if (Object.hasOwn(work, 'series')) result.series = readSeriesSnapshot(work.series)
      if (Object.hasOwn(work, 'handoff')) {
        if (!Array.isArray(work.handoff) || !work.handoff.length) throw new SyncError(invalid)
        const noteIds = new Set<string>()
        result.handoff = work.handoff.map((entry) => {
          const note = readHandoff(entry, chapterIds)
          snapshotId(note.id, noteIds)
          return note
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'writingDesk')) {
        if (!Array.isArray(work.writingDesk) || !work.writingDesk.length) throw new SyncError(invalid)
        const ids = new Set<string>()
        result.writingDesk = work.writingDesk.map((value) => {
          const record = readDeskRecord(value)
          if (ids.has(record.id)) throw new SyncError(invalid)
          ids.add(record.id)
          return record
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'draftNotebook')) {
        if (!Array.isArray(work.draftNotebook) || !work.draftNotebook.length) throw new SyncError(invalid)
        const ids = new Set<string>()
        result.draftNotebook = work.draftNotebook.map((value) => {
          const record = readDraftRecord(value)
          snapshotId(record.id, ids)
          if (!chapterIds.has(record.source.chapterId)) throw new SyncError(invalid)
          return record
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'chapterFlow')) result.chapterFlow = readChapterFlow(work.chapterFlow, chapterIds, result.history ?? [])
      if (Object.hasOwn(work, 'publication')) result.publication = readPublication(work.publication, chapterIds)
      if (Object.hasOwn(work, 'testimonies')) {
        if (!Array.isArray(work.testimonies) || !work.testimonies.length) throw new SyncError(invalid)
        result.testimonies = work.testimonies.map((entry) => {
          const draft = readTestimonyDraft(entry, true)
          snapshotId(draft.id, seen)
          if (draft.kind === 'event') {
            object(entry, Object.keys(draft))
            return draft
          }
          const { evidence } = object(entry, [...Object.keys(draft), 'evidence'])
          return { ...draft, evidence: readEvidence(evidence, chapterIds) }
        }).sort(byId)
        validateTestimonies(result.testimonies, chapterIds, new Set(catalog.people.map(({ id }) => id)))
      }
      if (Object.hasOwn(work, 'blindReading')) result.blindReading = readBlindRounds(work.blindReading, chapterIds, result.history ?? [])
      if (Object.hasOwn(work, 'revisionExplanations')) {
        if (!Array.isArray(work.revisionExplanations) || !work.revisionExplanations.length) throw new SyncError(invalid)
        const ids = new Set<string>()
        result.revisionExplanations = work.revisionExplanations.map((raw) => {
          const row = readExplanation(raw, chapterIds)
          snapshotId(row.id, ids)
          return row
        }).sort(byId)
      }
      if (Object.hasOwn(work, 'storyRoute')) result.storyRoute = readStoryRoute(work.storyRoute, routeBasis(result))
      if (Object.hasOwn(work, 'feedback')) {
        result.feedback = readFeedbackList(work.feedback)
        checkFeedbackLinks(result, result.feedback)
      }
    } catch { throw new SyncError(invalid) }
  }
  if ((version === 2 && !usesOutlines(result)) || (version >= 10 && snapshotVersion(result) !== version)) throw new SyncError(invalid)
  return result
}

export function summarize(work: WorkSnapshot): SyncSummary {
  return { id: work.id, title: work.title, volumes: work.volumes.length, chapters: activeChapters(work).length }
}

export function retainsDirectory(previous: WorkSnapshot, next: WorkSnapshot): boolean {
  const volumes = new Set(next.volumes.map(({ id }) => id))
  const chapters = new Set(next.volumes.flatMap(({ chapters }) => chapters.map(({ id }) => id)))
  const flow = new Map(next.chapterFlow?.map((record) => [record.id, record]))
  const publication = new Map(next.publication?.map((record) => [record.id, record]))
  const testimonies = new Map(next.testimonies?.map((record) => [record.id, record]))
  const blindReading = new Map(next.blindReading?.map((record) => [record.id, record]))
  const explanations = new Map(next.revisionExplanations?.map((record) => [record.id, record]))
  const feedback = new Set(next.feedback?.map(feedbackKey))
  return (!previous.storyRoute || !!next.storyRoute) && (previous.feedback ?? []).every((item) => feedback.has(feedbackKey(item))) &&
    previous.volumes.every((volume) => volumes.has(volume.id) && volume.chapters.every(({ id }) => chapters.has(id))) &&
    (previous.chapterFlow ?? []).every((record) => record.kind === 'save' || JSON.stringify(record) === JSON.stringify(flow.get(record.id))) &&
    (previous.blindReading ?? []).every((record) => JSON.stringify(record) === JSON.stringify(blindReading.get(record.id))) &&
    (previous.revisionExplanations ?? []).every((record) => JSON.stringify(record) === JSON.stringify(explanations.get(record.id))) &&
    (previous.testimonies ?? []).every((record) => {
      const candidate = testimonies.get(record.id)
      return candidate?.kind === record.kind && (record.kind === 'event' || candidate.kind !== 'event' && record.eventId === candidate.eventId)
    }) && (previous.publication ?? []).every((record) => {
      const candidate = publication.get(record.id)
      return candidate !== undefined && samePublicationIdentity(record, candidate)
    })
}
