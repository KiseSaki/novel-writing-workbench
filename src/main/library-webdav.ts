import type Database from 'better-sqlite3'
import { checkFeedbackLinks, feedbackKey, mergeFeedback, readFeedbackList, sameRecord, staleRecords } from '../shared/reader-feedback.ts'
import type { ReaderFeedback } from '../shared/reader-feedback'
import { incomeKey, incomeScope, readIncomeList } from '../shared/income-ledger.ts'
import type { IncomeRow, LedgerScope } from '../shared/income-ledger'
import { readExplanation } from '../shared/revision-impact.ts'
import type { SavedExplanation } from '../shared/revision-impact'
import type { TitledItem, WritingGoals } from '../shared/library'
import type { ChapterVersionSnapshot, KeptCopy, KeptVersions, WorkSnapshot, WritingRecord, WritingSnapshot } from '../shared/webdav'
import type { Binding } from '../shared/webdav-plan'
import { writingRecordConflict } from '../shared/webdav-plan.ts'
import { outlineField, readHandoff, readEvidence, retainsDirectory, sameChapterVersion, snapshotVersion, SyncError } from '../shared/work-snapshot.ts'
import { checkPublicationLinks, checkPublicationWrite, readPublicationRecord, stalePublication } from '../shared/publication.ts'
import { confirmedStoryRoute, invalidStoryRoute, readStoryRoute } from '../shared/story-route.ts'
import type { StoryRoute } from '../shared/story-route'
import type { PublicationRecord } from '../shared/publication'
import { readReviewDecision, reviewDecisionVersion } from '../shared/work-review.ts'
import type { ReviewChapter, ReviewDecision, ReviewInput, ReviewScope, ReviewWrite } from '../shared/work-review'
import { AnalysisUserError } from './analysis-error.ts'
import { Characters } from './characters.ts'
import { World } from './world.ts'
import { Series } from './series.ts'
import { ChapterSummaries } from './chapter-summaries.ts'
import { Plot } from './plot.ts'
import { Continuity } from './continuity.ts'
import { Secrets } from './secrets.ts'
import { Planning } from './planning.ts'
import { bodyDigest, chapterSources, storedWork, workChapterAnchor } from './text-anchor.ts'
import { StyleProfiles } from './style-profiles.ts'
import { AutoReviewStore } from './auto-review-store.ts'
import type { SandboxRecord } from '../shared/story-sandbox'
import type { WorkflowDefinition, WorkflowWrite } from '../shared/ai-workflows'

import { handoffChanged } from '../shared/handoff.ts'
import type { HandoffNote, HandoffWrite, WorkSyncState } from '../shared/handoff'
import { staleDeskRecord } from '../shared/writing-desk.ts'
import type { DeskRecord } from '../shared/writing-desk'
import type { DraftRecord } from '../shared/draft-notebook'
import type { ChapterFlowRecord } from '../shared/chapter-flow'
import type { BlindRound } from '../shared/blind-reading'

type Chapter = WorkSnapshot['volumes'][number]['chapters'][number]
const versionColumns = 'id, chapter_id AS chapterId, revision, body, created_at AS createdAt, kind'

export class LibraryWebDav {
  private readonly db: Database.Database
  private readonly revise: (chapter: Chapter, timestamp: number) => void
  private readonly characters: Characters
  private readonly world: World
  private readonly series: Series
  private readonly summaries: ChapterSummaries
  private readonly planning: Planning
  private readonly plot: Plot
  private readonly continuity: Continuity
  private readonly secrets: Secrets
  readonly styles: StyleProfiles
  readonly automatic: AutoReviewStore

  constructor(db: Database.Database, revise: (chapter: Chapter, timestamp: number) => void) {
    this.db = db
    this.revise = revise
    this.characters = new Characters(db)
    this.world = new World(db)
    this.series = new Series(db)
    this.summaries = new ChapterSummaries(db)
    this.planning = new Planning(db)
    this.plot = new Plot(db)
    this.continuity = new Continuity(db, this.plot)
    this.secrets = new Secrets(db, this.plot)
    this.styles = new StyleProfiles(db)
    this.automatic = new AutoReviewStore(db)
  }

  private manuscript(workId: string, activeOnly: boolean) {
    const work = this.db.prepare<[string], TitledItem & { outline: string | null }>(`
      SELECT w.id, w.title, o.body AS outline FROM works w LEFT JOIN work_outlines o ON o.owner_id = w.id WHERE w.id = ?
    `).get(workId)
    if (!work) return
    const volumes = this.db.prepare<[string], TitledItem & { outline: string | null }>(`
      SELECT v.id, v.title, o.body AS outline FROM volumes v LEFT JOIN volume_outlines o ON o.owner_id = v.id
      WHERE v.work_id = ? ORDER BY v.sort_order
    `).all(workId).map(({ id, title, outline }) => ({ id, title, ...outlineField(outline ?? undefined), chapters: [] as Chapter[] }))
    const byVolume = new Map(volumes.map((volume) => [volume.id, volume]))
    const chapters = this.db.prepare<[string], Omit<Chapter, 'outline'> & { volumeId: string; outline: string | null }>(`
      SELECT c.id, c.title, c.body, c.volume_id AS volumeId, o.body AS outline
      FROM ${activeOnly ? 'active_chapters' : 'chapters'} c JOIN volumes v ON v.id = c.volume_id LEFT JOIN chapter_outlines o ON o.owner_id = c.id
      WHERE v.work_id = ? ORDER BY c.sort_order
    `).all(workId)
    for (const { volumeId, outline, ...chapter } of chapters) {
      byVolume.get(volumeId)!.chapters.push({ ...chapter, ...outlineField(outline ?? undefined) })
    }
    return { id: work.id, title: work.title, ...outlineField(work.outline ?? undefined), volumes }
  }

  readableBook(workId: string) {
    return this.db.transaction(() => {
      const manuscript = this.manuscript(workId, true)
      if (!manuscript) throw new Error('作品不存在。')
      return { ...manuscript, people: this.characters.list(workId), plot: this.plot.records(workId) }
    })()
  }

  snapshot(workId: string, forReview = false): WorkSnapshot | undefined {
    const manuscript = this.manuscript(workId, false)
    if (!manuscript) return
    const characters = this.characters.syncSnapshot(workId)
    const world = this.world.syncSnapshot(workId)
    const summaries = forReview ? [] : this.summaries.snapshots(workId)
    const planning = forReview ? undefined : this.planning.snapshot(workId)
    const history = this.db.prepare<[string], ChapterVersionSnapshot>(`
      WITH owned AS (SELECT c.id FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ?)
      SELECT ${versionColumns} FROM chapter_versions WHERE chapter_id IN (SELECT id FROM owned)
      AND (kind <> 'manual' OR id IN (SELECT version_id FROM chapter_version_shares))
      UNION ALL SELECT ${versionColumns} FROM synced_chapter_versions WHERE chapter_id IN (SELECT id FROM owned)
      ORDER BY id
    `).all(workId)
    const writing = forReview ? undefined : this.writingSnapshot(workId)
    const plot = this.plot.records(workId)
    const continuity = this.continuity.records(workId)
    const secrets = this.secrets.records(workId)
    const reviews = this.reviewDecisions(workId)
    const automatic = this.automatic.reports(workId)
    const styleProfile = forReview ? null : this.styles.read(workId)
    const sandbox = forReview ? undefined : this.readSandbox(workId)
    const workflows = forReview ? [] : this.workflows(workId)
    const series = forReview ? undefined : this.series.snapshot(workId)
    const handoff = forReview ? [] : this.notes(workId)
    const writingDesk = forReview ? [] : this.deskRecords(workId)
    const draftNotebook = forReview ? [] : this.draftRecords(workId)
    const chapterFlow = this.flowRecords(workId)
    const publication = forReview ? [] : this.publicationRecords(workId)
    const feedback = forReview ? [] : this.feedback(workId)
    const storyRoute = forReview ? null : this.storyRoute(workId)
    const testimonies = forReview ? [] : this.secrets.testimonyRecords(workId)
    const blindReading = forReview ? [] : this.blindRounds(workId)
    const revisionExplanations = forReview ? [] : this.db.prepare<[string], string>(
      'SELECT record FROM revision_explanations WHERE work_id = ? ORDER BY id').pluck().all(workId)
      .map((record) => readExplanation(JSON.parse(record)))
    const payload = { ...manuscript,
      ...(characters ? { characters } : {}), ...(world ? { world } : {}), ...(summaries ? { summaries } : {}),
      ...(history.length ? { history } : {}), ...(planning ? { planning } : {}), ...(writing ? { writing } : {}), ...(plot.length ? { plot } : {}),
      ...(continuity.length ? { continuity } : {}), ...(secrets.length ? { secrets } : {}), ...(reviews.length ? { reviews } : {}),
      ...(styleProfile ? { styleProfile } : {}), ...(sandbox?.length ? { sandbox } : {}),
      ...(workflows.length ? { workflows } : {}), ...(automatic.length ? { autoReview: automatic } : {}), ...(series ? { series } : {}),
      ...(handoff.length ? { handoff } : {}), ...(writingDesk.length ? { writingDesk } : {}),
      ...(draftNotebook.length ? { draftNotebook } : {}), ...(chapterFlow.length ? { chapterFlow } : {}),
      ...(publication.length ? { publication } : {}), ...(testimonies.length ? { testimonies } : {}),
      ...(blindReading.length ? { blindReading } : {}), ...(revisionExplanations.length ? { revisionExplanations } : {}),
      ...(storyRoute ? { storyRoute } : {}), ...(feedback.length ? { feedback } : {}) }
    return { version: snapshotVersion(payload), ...payload }
  }

  private feedback(workId: string) {
    return readFeedbackList(this.db.prepare<[string], string>('SELECT record FROM reader_feedback WHERE work_id = ?')
      .pluck().all(workId).map((record) => JSON.parse(record)))
  }

  private putFeedback(workId: string, records: ReaderFeedback[]) {
    const put = this.db.prepare(`INSERT INTO reader_feedback VALUES (?, ?, ?)
      ON CONFLICT(work_id, key) DO UPDATE SET record = excluded.record`)
    for (const record of records) put.run(workId, feedbackKey(record), JSON.stringify(record))
  }

  writeFeedback(workId: string, expected: ReaderFeedback[], records: ReaderFeedback[]) {
    this.db.transaction(() => {
      const work = this.snapshot(workId)
      const current = work?.feedback ?? []
      if (!work || !sameRecord(current, expected)) throw new SyncError(staleRecords)
      checkFeedbackLinks(work, records, current)
      this.putFeedback(workId, mergeFeedback(current, records))
    }).immediate()
  }

  incomeRows(scope?: LedgerScope) {
    const records = scope ? this.db.prepare<[string], string>('SELECT record FROM income_rows WHERE scope = ?').pluck().all(scope)
      : this.db.prepare<[], string>('SELECT record FROM income_rows').pluck().all()
    return readIncomeList(records.map((record) => JSON.parse(record)), scope)
  }

  incomeConsent(destination: string, scope: LedgerScope, enabled?: boolean) {
    if (scope !== 'account' && !this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(scope)) throw new SyncError(staleRecords)
    if (enabled === true) this.db.prepare('INSERT OR IGNORE INTO income_consent VALUES (?, ?)').run(destination, scope)
    if (enabled === false) this.db.prepare('DELETE FROM income_consent WHERE destination = ? AND scope = ?').run(destination, scope)
    return Boolean(this.db.prepare('SELECT 1 FROM income_consent WHERE destination = ? AND scope = ?').get(destination, scope))
  }

  writeIncome(expected: IncomeRow[], rows: IncomeRow[], consent?: { destination: string; scope: LedgerScope }) {
    return this.db.transaction(() => {
      const current = this.incomeRows(consent?.scope)
      if (!sameRecord(current, expected) || (consent && !this.incomeConsent(consent.destination, consent.scope))) {
        throw new SyncError(staleRecords)
      }
      const put = this.db.prepare(`INSERT INTO income_rows VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET record = excluded.record`)
      const previous = new Map(current.map((record) => [incomeKey(record), record]))
      const known = this.db.prepare('SELECT 1 FROM works WHERE id = ?')
      let changed = false
      for (const row of rows) {
        const key = incomeKey(row)
        if (row.workId && !known.get(row.workId)) throw new SyncError(staleRecords)
        if (sameRecord(previous.get(key), row)) continue
        put.run(key, incomeScope(row), JSON.stringify(row))
        changed = true
      }
      return changed
    }).immediate()
  }

  blindRounds(workId: string): BlindRound[] {
    return this.db.prepare<[string], string>('SELECT record FROM blind_reading_rounds WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => JSON.parse(record) as BlindRound)
  }

  private storyRoute(workId: string) {
    const found = this.db.prepare<[string], string>('SELECT record FROM story_routes WHERE work_id = ?').pluck().get(workId)
    return found ? readStoryRoute(JSON.parse(found)) : null
  }

  private putStoryRoute(workId: string, route: StoryRoute) {
    this.db.prepare(`INSERT INTO story_routes VALUES (?, ?)
      ON CONFLICT (work_id) DO UPDATE SET record = excluded.record`).run(workId, JSON.stringify(route))
  }

  saveStoryRoute(workId: string, route: StoryRoute, expected: StoryRoute | null) {
    this.db.transaction(() => {
      const current = this.storyRoute(workId)
      if (JSON.stringify(current) === JSON.stringify(route)) return
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new SyncError(invalidStoryRoute)
      const work = this.snapshot(workId)
      if (!work) throw new SyncError(invalidStoryRoute)
      this.putStoryRoute(workId, confirmedStoryRoute(route, work))
    }).immediate()
  }

  saveRevisionExplanation(workId: string, record: SavedExplanation) {
    const chapterIds = this.db.prepare<[string], string>(`SELECT c.id FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ?`).pluck().all(workId)
    this.insertRevisionExplanation(workId, readExplanation(record, new Set(chapterIds)))
  }

  private insertRevisionExplanation(workId: string, record: SavedExplanation) {
    const json = JSON.stringify(record)
    const prior = this.db.prepare<[string, string], string>('SELECT record FROM revision_explanations WHERE work_id = ? AND id = ?')
      .pluck().get(workId, record.id)
    if (prior === json) return
    if (prior) throw new SyncError('同一条改稿解释的内容不同。已保留原记录。')
    this.db.prepare('INSERT INTO revision_explanations VALUES (?, ?, ?)').run(workId, record.id, json)
  }

  blindRound(workId: string, id: string): BlindRound | undefined {
    const found = this.db.prepare<[string, string], string>('SELECT record FROM blind_reading_rounds WHERE work_id = ? AND id = ?')
      .pluck().get(workId, id)
    return found ? JSON.parse(found) as BlindRound : undefined
  }

  insertBlindRound(workId: string, round: BlindRound) {
    const previous = this.blindRound(workId, round.id)
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(round)) throw new SyncError('同一固定问题的判断内容不同。已保留两端稿件。')
      return
    }
    this.db.prepare('INSERT INTO blind_reading_rounds VALUES (?, ?, ?)').run(workId, round.id, JSON.stringify(round))
  }

  private publicationRecords(workId: string): PublicationRecord[] {
    return this.db.prepare<[string], string>('SELECT record FROM publication_records WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => readPublicationRecord(JSON.parse(record)))
  }

  private putPublication(workId: string, record: PublicationRecord) {
    this.db.prepare(`INSERT INTO publication_records VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record`).run(workId, record.id, JSON.stringify(record))
  }

  writePublication(workId: string, record: PublicationRecord, expected: PublicationRecord | null) {
    this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new SyncError(stalePublication)
      const items = new Map(this.publicationRecords(workId).map((entry) => [entry.id, entry]))
      if (!checkPublicationWrite(record, expected, items.get(record.id))) return
      const chapterIds = this.db.prepare<[string], string>(`SELECT c.id FROM chapters c JOIN volumes v ON v.id = c.volume_id
        WHERE v.work_id = ?`).pluck().all(workId)
      checkPublicationLinks(record, items, new Set(chapterIds))
      this.putPublication(workId, record)
    }).immediate()
  }

  flowRecords(workId: string): ChapterFlowRecord[] {
    return this.db.prepare<[string], string>('SELECT record FROM chapter_flow WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => JSON.parse(record))
  }

  putFlowRecord(workId: string, record: ChapterFlowRecord) {
    const known = this.db.prepare<[string, string], string>('SELECT record FROM chapter_flow WHERE work_id = ? AND id = ?')
      .pluck().get(workId, record.id)
    const value = JSON.stringify(record)
    if (known === value) return
    if (known) throw new SyncError('相同拆并或回放记录已有其他内容。')
    this.db.prepare('INSERT INTO chapter_flow VALUES (?, ?, ?, ?)').run(workId, record.id, value,
      record.kind === 'merge' ? record.right : null)
  }

  workflows(workId: string): WorkflowDefinition[] {
    return this.db.prepare<[string], { record: string }>(
      'SELECT record FROM ai_workflows WHERE work_id = ? ORDER BY id').all(workId).map(({ record }) => JSON.parse(record))
  }

  draftRecords(workId: string): DraftRecord[] {
    return this.db.prepare<[string], string>('SELECT record FROM draft_notebook WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => JSON.parse(record))
  }

  putDraftRecord(workId: string, record: DraftRecord) {
    this.db.prepare(`INSERT INTO draft_notebook VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record`).run(workId, record.id, JSON.stringify(record))
  }

  deskRecords(workId: string): DeskRecord[] {
    return this.db.prepare<[string], string>('SELECT record FROM writing_desk WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => JSON.parse(record))
  }

  private putDeskRecord(workId: string, record: DeskRecord) {
    this.db.prepare(`INSERT INTO writing_desk VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record`).run(workId, record.id, JSON.stringify(record))
  }

  writeDeskRecord(workId: string, record: DeskRecord, expected: DeskRecord | null) {
    this.db.transaction(() => {
      const original = this.db.prepare<[string, string], string>('SELECT record FROM writing_desk WHERE work_id = ? AND id = ?')
        .pluck().get(workId, record.id)
      const next = JSON.stringify(record)
      if (original === next) return
      if ((original ?? 'null') !== JSON.stringify(expected)) throw new SyncError(staleDeskRecord)
      this.putDeskRecord(workId, record)
    }).immediate()
  }

  saveWorkflow(workId: string, { record, expected }: WorkflowWrite) {
    this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new AnalysisUserError('这部作品已找不到。')
      const stored = this.db.prepare<[string, string], { record: string }>(
        'SELECT record FROM ai_workflows WHERE work_id = ? AND id = ?').get(workId, record.id)
      if ((stored?.record ?? null) !== expected || stored && JSON.parse(stored.record).kind !== record.kind) {
        throw new AnalysisUserError('这项定义已变化，请重新打开后再编辑。')
      }
      this.putWorkflow(workId, record)
    }).immediate()
  }

  private putWorkflow(workId: string, record: WorkflowDefinition) {
    this.db.prepare(`INSERT INTO ai_workflows VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record WHERE record <> excluded.record`)
      .run(workId, record.id, JSON.stringify(record))
  }

  private readSandbox(workId: string): SandboxRecord[] | undefined {
    const row = this.db.prepare<[string], { record: string }>('SELECT record FROM story_sandboxes WHERE work_id = ?').get(workId)
    return row && JSON.parse(row.record)
  }

  putSandbox(workId: string, records: SandboxRecord[]) {
    this.db.prepare(`INSERT INTO story_sandboxes VALUES (?, ?)
      ON CONFLICT (work_id) DO UPDATE SET record = excluded.record WHERE record <> excluded.record`).run(workId, JSON.stringify(records))
  }

  private reviewDecisions(workId: string): ReviewDecision[] {
    return this.db.prepare<[string], { record: string }>(
      'SELECT record FROM review_decisions WHERE work_id = ? ORDER BY id').all(workId).map(({ record }) => JSON.parse(record))
  }

  reviewInput(workId: string, scope: Exclude<ReviewScope, { kind: 'range' }>): ReviewInput {
    if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) {
      throw new AnalysisUserError('这部作品已找不到，请返回书架。')
    }
    const filter = scope.kind === 'chapter' ? 'AND c.id = ?' : scope.kind === 'volume' ? 'AND v.id = ?' : ''
    const chapters = this.db.prepare<string[], ReviewChapter>(`
      SELECT c.id, c.title, c.body FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ${filter} ORDER BY v.sort_order, c.sort_order
    `).all(workId, ...(scope.kind === 'work' ? [] : [scope.id]))
    if (scope.kind === 'chapter' && !chapters.length || scope.kind === 'volume' &&
      !this.db.prepare('SELECT 1 FROM volumes WHERE work_id = ? AND id = ?').get(workId, scope.id)) {
      throw new AnalysisUserError('审查范围失效，请重新打开作品审查。')
    }
    return { chapters }
  }

  saveReview(workId: string, write: ReviewWrite) {
    this.db.transaction(() => {
      const chapters = new Set(this.plot.chapters(workId).map(({ id }) => id))
      const decision = readReviewDecision(write.decision, (value) => readEvidence(value, chapters), chapters)
      const previous = this.db.prepare<[string, string], { record: string }>(
        'SELECT record FROM review_decisions WHERE work_id = ? AND id = ?').get(workId, decision.id)
      if (reviewDecisionVersion(previous && JSON.parse(previous.record)) !== write.expected) {
        throw new AnalysisUserError('这项处置已变化。请重新审查后再保存。')
      }
      this.putReview(workId, decision)
    }).immediate()
  }

  private putReview(workId: string, decision: ReviewDecision) {
    this.db.prepare(`
      INSERT INTO review_decisions (work_id, id, record) VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record
    `).run(workId, decision.id, JSON.stringify(decision))
  }

  writingGoals(workId: string) {
    return this.db.prepare<[string], WritingGoals>(`
      SELECT daily_words AS dailyWords, finish_words AS finishWords FROM writing_goals WHERE work_id = ?
    `).get(workId)
  }

  saveWritingGoals(workId: string, goals: WritingGoals) {
    this.db.prepare(`
      INSERT INTO writing_goals (work_id, daily_words, finish_words) VALUES (?, ?, ?)
      ON CONFLICT (work_id) DO UPDATE SET daily_words = excluded.daily_words, finish_words = excluded.finish_words
    `).run(workId, goals.dailyWords, goals.finishWords)
  }

  private writingSnapshot(workId: string): WritingSnapshot | undefined {
    const goals = this.writingGoals(workId)
    const records = this.db.prepare<[string], WritingRecord>(`
      SELECT id, writing_date AS date, words FROM writing_records WHERE work_id = ? ORDER BY id
    `).all(workId)
    if (goals || records.length) return { ...(goals ? { goals } : {}), records }
  }

  hasWritingConflict(workId: string, writing?: WritingSnapshot) {
    if (!writing?.records.length) return false
    const read = this.db.prepare<[string], WritingRecord & { workId: string }>(`
      SELECT work_id AS workId, writing_date AS date, words FROM writing_records WHERE id = ?
    `)
    return writing.records.some((record) => {
      const known = read.get(record.id)
      return known && (known.workId !== workId || known.date !== record.date || known.words !== record.words)
    })
  }

  private applyWriting(workId: string, writing: WritingSnapshot) {
    if (this.hasWritingConflict(workId, writing)) throw new SyncError(writingRecordConflict)
    if (writing.goals) this.saveWritingGoals(workId, writing.goals)
    const insert = this.db.prepare(`
      INSERT INTO writing_records (id, work_id, writing_date, words) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
    `)
    for (const { id, date, words } of writing.records) insert.run(id, workId, date, words)
  }

  notes(workId: string): HandoffNote[] {
    return this.db.prepare<[string], string>('SELECT record FROM handoff_notes WHERE work_id = ? ORDER BY id')
      .pluck().all(workId).map((record) => JSON.parse(record))
  }

  private putNote(workId: string, note: HandoffNote) {
    this.db.prepare(`INSERT INTO handoff_notes VALUES (?, ?, ?)
      ON CONFLICT (work_id, id) DO UPDATE SET record = excluded.record`).run(workId, note.id, JSON.stringify(note))
  }

  writeNote(workId: string, write: HandoffWrite) {
    this.db.transaction(() => {
      const chapters = new Set(this.plot.chapters(workId).map(({ id }) => id))
      const note = readHandoff(write.note, chapters)
      const existing = this.notes(workId).find(({ id }) => id === note.id)
      const { revision } = write
      const expected = write.expected && readHandoff(write.expected, chapters)
      if (JSON.stringify(existing) !== JSON.stringify(expected) || existing?.done) throw new SyncError(handoffChanged)
      if (existing && (existing.text !== note.text || existing.createdAt !== note.createdAt ||
          existing.source.chapterId !== note.source.chapterId)) throw new SyncError(handoffChanged)
      if (note.done) {
        if (!existing || JSON.stringify(note.source) !== JSON.stringify(existing.source)) throw new SyncError(handoffChanged)
      } else {
        const { chapterId, start, end, quote, bodyHash } = note.source
        const source = workChapterAnchor(this.db, workId, { chapterId, start, end, revision: revision! })
        const body = this.db.prepare<[string], string>('SELECT body FROM chapters WHERE id = ?').pluck().get(chapterId)!
        if (source.quote !== quote || bodyDigest(body) !== bodyHash) throw new SyncError(handoffChanged)
      }
      this.putNote(workId, note)
    }).immediate()
  }

  syncState(destination: string, workId: string): WorkSyncState {
    const binding = this.binding(destination, workId)
    if (!binding?.base) return { bound: false, enabled: false, status: 'local' }
    const preferences = this.db.prepare<[string, string], { automatic: number; conflict: number }>(
      'SELECT automatic, conflict FROM webdav_work_preferences WHERE destination = ? AND work_id = ?').get(destination, workId)
    const clean = !binding.pending && binding.base === JSON.stringify(this.snapshot(workId))
    return { bound: true, enabled: Boolean(preferences?.automatic), status: preferences?.conflict ? 'conflict' : clean ? 'synced' : 'local' }
  }

  setAutomatic(destination: string, workId: string, enabled: boolean) {
    if (!this.binding(destination, workId)?.base) throw new SyncError('请先手动同步并绑定这部作品。')
    this.db.prepare(`INSERT INTO webdav_work_preferences (destination, work_id, automatic) VALUES (?, ?, ?)
      ON CONFLICT (destination, work_id) DO UPDATE SET automatic = excluded.automatic`).run(destination, workId, Number(enabled))
    return this.syncState(destination, workId)
  }

  markConflict(destination: string, workId: string, conflict: boolean) {
    if (!conflict) {
      this.db.prepare('UPDATE webdav_work_preferences SET conflict = 0 WHERE destination = ? AND work_id = ?').run(destination, workId)
      return
    }
    this.db.prepare(`INSERT INTO webdav_work_preferences (destination, work_id, conflict) VALUES (?, ?, 1)
      ON CONFLICT (destination, work_id) DO UPDATE SET conflict = 1`).run(destination, workId)
  }

  binding(destination: string, workId: string) {
    return this.db.prepare<[string, string], Binding>(`
      SELECT base, etag, synced_at AS syncedAt, pending FROM webdav_works WHERE destination = ? AND work_id = ?
    `).get(destination, workId)
  }

  startUpload(destination: string, workId: string, pending: string) {
    this.db.prepare(`
      INSERT INTO webdav_works (destination, work_id, pending) VALUES (?, ?, ?)
      ON CONFLICT (destination, work_id) DO UPDATE SET pending = excluded.pending
    `).run(destination, workId, pending)
  }

  rejectUpload(destination: string, workId: string, previous: Binding | undefined) {
    if (previous?.pending || previous?.base) {
      this.db.prepare('UPDATE webdav_works SET pending = ? WHERE destination = ? AND work_id = ?')
        .run(previous.pending, destination, workId)
    } else {
      this.db.prepare('DELETE FROM webdav_works WHERE destination = ? AND work_id = ? AND base IS NULL').run(destination, workId)
    }
  }

  confirm(destination: string, workId: string, base: string, etag: string, syncedAt: number) {
    this.markConflict(destination, workId, false)
    this.db.prepare(`
      INSERT INTO webdav_works (destination, work_id, base, etag, synced_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (destination, work_id) DO UPDATE SET
        base = excluded.base, etag = excluded.etag, synced_at = excluded.synced_at, pending = NULL
    `).run(destination, workId, base, etag, syncedAt)
  }

  preserve(id: string, destination: string, workId: string, title: string, local: string, remote: string, base: string | null) {
    this.db.prepare('INSERT OR IGNORE INTO webdav_divergences VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, destination, workId, title, Date.now(), local, remote, base)
  }

  copies(workId: string) {
    return this.db.prepare<[string], KeptCopy>(`
      SELECT id, title, saved_at AS savedAt FROM webdav_divergences WHERE work_id = ? ORDER BY saved_at DESC, id
    `).all(workId)
  }

  copy(id: string) {
    const copy = this.db.prepare<[string], KeptVersions>('SELECT local, remote, base FROM webdav_divergences WHERE id = ?').get(id)
    if (!copy) throw new SyncError('找不到这份保留稿。请返回作品重新读取。')
    return copy
  }

  apply(destination: string | undefined, expected: string | undefined, snapshot: WorkSnapshot, etag: string, timestamp: number,
    base = JSON.stringify(snapshot), ...earlier: (WorkSnapshot | undefined)[]) {
    return this.db.transaction(() => {
      const { id: workId } = snapshot
      const current = this.snapshot(workId)
      const hadActiveReview = Boolean(this.automatic.status(workId))
      if ((current && JSON.stringify(current)) !== expected) return false
      if (current && !retainsDirectory(current, snapshot)) {
        throw new SyncError('远端目录缺少本机已有的卷或章。已暂停同步，本机稿保持原样。')
      }
      if (current && JSON.stringify(snapshot) === expected) {
        if (destination !== undefined) this.confirm(destination, workId, base, etag, timestamp)
        return true
      }

      const previousVolumes = new Set(current?.volumes.map(({ id }) => id))
      const previousChapters = new Map(current?.volumes.flatMap(({ chapters }) => chapters.map((chapter) => [chapter.id, chapter])))
      const originals = (snapshot.characters || snapshot.world || snapshot.planning) && chapterSources(snapshot, current,
        storedWork(destination === undefined ? undefined : this.binding(destination, workId)?.base, workId), ...earlier)
      if (current) {
        this.db.prepare('UPDATE works SET title = ? WHERE id = ?').run(snapshot.title, workId)
        const order = (work: WorkSnapshot) => JSON.stringify(work.volumes.map(({ id, chapters }) => [id, chapters.map(({ id }) => id)]))
        if (order(current) !== order(snapshot)) {
          // 临时顺序高于现有和目标顺序，交换顺序和跨卷移动时不会触发同级唯一约束。
          const last = this.db.prepare<[string, string], number>(`
            SELECT MAX(n) FROM (
              SELECT COALESCE(MAX(sort_order), 0) AS n FROM volumes WHERE work_id = ?
              UNION ALL
              SELECT COALESCE(MAX(c.sort_order), 0) FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ?
            )
          `).pluck().get(workId, workId)!
          const offset = snapshot.volumes.reduce((max, volume) => Math.max(max, volume.chapters.length), Math.max(last, snapshot.volumes.length))
          if (!Number.isSafeInteger(last + offset)) throw new Error('目录顺序超出范围。')
          this.db.prepare('UPDATE volumes SET sort_order = sort_order + ? WHERE work_id = ?').run(offset, workId)
          this.db.prepare(`
            UPDATE chapters SET sort_order = sort_order + ? WHERE volume_id IN (SELECT id FROM volumes WHERE work_id = ?)
          `).run(offset, workId)
        }
      } else {
        this.db.prepare('INSERT INTO works (id, title) VALUES (?, ?)').run(workId, snapshot.title)
      }
      const writeOutline = (table: string) => this.db.prepare(`
        INSERT INTO ${table} (owner_id, body, revision) VALUES (?, ?, 1)
        ON CONFLICT (owner_id) DO UPDATE SET body = excluded.body, revision = revision + 1 WHERE body <> excluded.body
      `)
      if (snapshot.outline !== undefined) writeOutline('work_outlines').run(workId, snapshot.outline)
      const writeVolumeOutline = writeOutline('volume_outlines')
      const writeChapterOutline = writeOutline('chapter_outlines')

      const insertVolume = this.db.prepare('INSERT INTO volumes (title, sort_order, id, work_id) VALUES (?, ?, ?, ?)')
      const updateVolume = this.db.prepare('UPDATE volumes SET title = ?, sort_order = ? WHERE id = ? AND work_id = ?')
      const insertChapter = this.db.prepare(`
        INSERT INTO chapters (title, sort_order, volume_id, id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      `)
      const updateChapter = this.db.prepare('UPDATE chapters SET title = ?, sort_order = ?, volume_id = ? WHERE id = ?')
      for (const [volumeIndex, volume] of snapshot.volumes.entries()) {
        const writeVolume = previousVolumes.has(volume.id) ? updateVolume : insertVolume
        writeVolume.run(volume.title, volumeIndex + 1, volume.id, workId)
        if (volume.outline !== undefined) writeVolumeOutline.run(volume.id, volume.outline)
        for (const [chapterIndex, chapter] of volume.chapters.entries()) {
          const fields = [chapter.title, chapterIndex + 1, volume.id, chapter.id]
          const previous = previousChapters.get(chapter.id)
          if (previous) {
            updateChapter.run(...fields)
            if (previous.body !== chapter.body) this.revise(chapter, timestamp)
          } else {
            insertChapter.run(...fields, chapter.body, timestamp)
          }
          if (chapter.outline !== undefined) writeChapterOutline.run(chapter.id, chapter.outline)
        }
      }
      if (snapshot.characters && originals) this.characters.applySync(workId, snapshot.characters, current?.characters, originals)
      if (snapshot.world && originals) this.world.applySync(workId, snapshot.world, originals)
      if (snapshot.series) this.series.apply(workId, snapshot.series)
      for (const summary of snapshot.summaries ?? []) this.summaries.put(summary, workId)
      if (snapshot.history) this.applyHistory(workId, snapshot.history)
      if (snapshot.planning && originals) this.planning.applySync(workId, snapshot.planning, originals)
      if (snapshot.writing) this.applyWriting(workId, snapshot.writing)
      if (snapshot.plot) this.plot.apply(workId, snapshot.plot)
      if (snapshot.version >= 11) this.continuity.replaceSynced(workId, snapshot.continuity ?? [])
      if (snapshot.secrets) this.secrets.replaceSynced(workId, snapshot.secrets)
      if (snapshot.testimonies) this.secrets.replaceTestimonies(workId, snapshot.testimonies)
      for (const round of snapshot.blindReading ?? []) this.insertBlindRound(workId, round)
      for (const record of snapshot.revisionExplanations ?? []) this.insertRevisionExplanation(workId, record)
      for (const decision of snapshot.reviews ?? []) this.putReview(workId, decision)
      if (snapshot.styleProfile) this.styles.put(workId, snapshot.styleProfile)
      if (snapshot.sandbox) this.putSandbox(workId, snapshot.sandbox)
      for (const record of snapshot.workflows ?? []) this.putWorkflow(workId, record)
      if (snapshot.autoReview) this.automatic.put(workId, snapshot.autoReview)
      for (const note of snapshot.handoff ?? []) this.putNote(workId, note)
      for (const record of snapshot.writingDesk ?? []) this.putDeskRecord(workId, record)
      for (const record of snapshot.draftNotebook ?? []) this.putDraftRecord(workId, record)
      for (const record of snapshot.chapterFlow ?? []) this.putFlowRecord(workId, record)
      for (const record of snapshot.publication ?? []) this.putPublication(workId, record)
      if (snapshot.storyRoute) this.putStoryRoute(workId, snapshot.storyRoute)
      if (snapshot.feedback) this.putFeedback(workId, mergeFeedback(current?.feedback ?? [], snapshot.feedback))
      this.db.prepare(`UPDATE work_recents SET chapter_id = (SELECT c.id FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
        WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order LIMIT 1) WHERE work_id = ?
        AND NOT EXISTS (SELECT 1 FROM active_chapters WHERE id = work_recents.chapter_id)`)
        .run(workId, workId)
      if (!hadActiveReview) this.automatic.clear(workId)
      if (destination !== undefined) this.confirm(destination, workId, base, etag, timestamp)
      return true
    }).immediate()
  }

  private applyHistory(workId: string, history: ChapterVersionSnapshot[]) {
    const read = this.db.prepare<[string, string], ChapterVersionSnapshot>(`
      SELECT ${versionColumns} FROM chapter_versions WHERE id = ?
      UNION ALL SELECT ${versionColumns} FROM synced_chapter_versions WHERE id = ?
    `)
    const insert = this.db.prepare(`
      INSERT INTO synced_chapter_versions (id, chapter_id, revision, body, created_at, kind)
      SELECT @id, c.id, @revision, @body, @createdAt, @kind
      FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE c.id = @chapterId AND v.work_id = @workId
    `)
    const markShared = this.db.prepare(`
      INSERT OR IGNORE INTO chapter_version_shares SELECT id FROM chapter_versions WHERE id = ? AND kind = 'manual'
    `)
    for (const item of history) {
      const known = read.get(item.id, item.id)
      if (known) {
        if (!sameChapterVersion(known, item)) throw new SyncError('历史版本 ID 已对应其他正文或章节。本机稿保持原样。')
        markShared.run(item.id)
      } else if (insert.run({ ...item, workId }).changes !== 1) throw new SyncError('历史版本不属于所选作品。')
    }
  }
}
