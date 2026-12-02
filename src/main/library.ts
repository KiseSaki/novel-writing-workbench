import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { applyReviewTo } from '../shared/collaboration.ts'
import type { Manuscript, ReviewApplication } from '../shared/collaboration'
import { clampPosition, countBodyWords, defaultWritingLayout, normalizeBody } from '../shared/library.ts'
import type {
  Chapter, ChapterHistory, ChapterListing, ChapterRevision, ChapterTransfer, ChapterWrite, DailyWriting, DirectoryChange, ImportChapter,
  NewWork, OpenedDesk, Outline, OutlineLevel, OutlineOwner, OutlineWrite, PositionWrite, RetainVersionResult,
  RollbackResult, TitledItem, VersionInfo, VersionKind, VolumeListing, WorkDirectory, WorkOverview, WriteResult,
  WritingGoals, WritingLayout, WritingPosition,
} from '../shared/library'
import { localDate } from '../shared/writing-calendar.ts'
import { initializeLibrary, isCurrentLibrary } from './library-schema.ts'
import { Characters } from './characters.ts'
import type { AnalysisCandidateRef, AnalysisDisposition } from '../shared/chapter-analysis'
import type { KnowledgeAcceptance, KnowledgeDecision, KnowledgeResolution } from '../shared/chapter-knowledge'
import { ChapterSummaries } from './chapter-summaries.ts'
import { bodyDigest, evidenceSnapshot } from './text-anchor.ts'
import type { TextAnchor } from './text-anchor'
import { AnalysisUserError } from './analysis-error.ts'
import { Planning } from './planning.ts'
import { World } from './world.ts'
import { Series } from './series.ts'
import type { TextChapter } from './text-anchor.ts'
import { LibraryWebDav } from './library-webdav.ts'
import type { SavedSearchChapter } from '../shared/book-search'
import { Plot } from './plot.ts'
import { captureSandboxAncestor, identifySandboxAncestor, sandboxKey, sandboxState, sandboxWrite } from '../shared/story-sandbox.ts'
import type { SandboxCommand } from '../shared/story-sandbox'
import { Continuity } from './continuity.ts'
import { Secrets } from './secrets.ts'
import { isFactCandidate } from '../shared/chapter-knowledge.ts'
import { itemFields, personFields, readContinuityDraft } from '../shared/continuity.ts'
import { writingFragment } from '../shared/writing-tools.ts'
import type { WritingScope } from '../shared/writing-tools'
import { staleDeskBatch, staleDeskRecord } from '../shared/writing-desk.ts'
import type { DeskChange, DeskReceipt, DeskRecord } from '../shared/writing-desk'
import { appendScrap, staleDraft } from '../shared/draft-notebook.ts'
import type { DraftWrite } from '../shared/draft-notebook'
import { absorbedChapters, cutOperation, replaySave, resolveAbsorbed, restoreReplaySentence, staleChapterFlow, staleReplay } from '../shared/chapter-flow.ts'
import type { CutCommand, ReplayCommand } from '../shared/chapter-flow'
import { readSnapshot } from '../shared/work-snapshot.ts'
import { blindLimit, blindSize, matchesBlindExcerpt, sameBlindQuestion } from '../shared/blind-reading.ts'
import type { BlindChapter, BlindInput, BlindRound, BlindScope, BlindSource, BlindWrite } from '../shared/blind-reading'

const startPosition: WritingPosition = { selectionStart: 0, selectionEnd: 0, scrollTop: 0 }
const versionFields = 'id, revision, created_at AS createdAt, kind'
const outlineTables = {
  chapter: ['chapter_outlines', 'chapterId'],
  volume: ['volume_outlines', 'volumeId'],
  work: ['work_outlines', 'workId'],
} as const

const chapterSelect = `
  SELECT w.id AS workId, w.title AS bookTitle, v.id AS volumeId, v.title AS volumeTitle,
         c.id AS chapterId, c.title AS chapterTitle,
         (SELECT COUNT(*) FROM active_chapters a WHERE a.volume_id = c.volume_id AND a.sort_order <= c.sort_order) AS chapterOrder,
         c.body, c.revision, COALESCE(p.selection_start, 0) AS selectionStart,
         COALESCE(p.selection_end, 0) AS selectionEnd, COALESCE(p.scroll_top, 0) AS scrollTop
  FROM active_chapters AS c
  JOIN volumes AS v ON v.id = c.volume_id
  JOIN works AS w ON w.id = v.work_id
  LEFT JOIN chapter_positions AS p ON p.chapter_id = c.id
`

const searchChapterSelect = `
  SELECT v.work_id AS workId, c.id AS chapterId, c.title AS chapterTitle, v.title AS volumeTitle, c.body, c.revision
  FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
  WHERE v.work_id = ?
`

type ChapterRow = Omit<Chapter, 'position'> & WritingPosition

function toChapter(row: ChapterRow): Chapter {
  const { selectionStart, selectionEnd, scrollTop, ...chapter } = row
  return { ...chapter, position: clampPosition(chapter.body, { selectionStart, selectionEnd, scrollTop }) }
}

export class Library {
  private readonly db: Database.Database
  private readonly versionInsert: Database.Statement
  readonly characters: Characters
  readonly planning: Planning
  readonly plot: Plot
  readonly continuity: Continuity
  readonly secrets: Secrets
  readonly world: World
  readonly series: Series
  readonly summaries: ChapterSummaries
  readonly webdav: LibraryWebDav

  constructor(source: string | Database.Database) {
    this.db = typeof source === 'string' ? new Database(source) : source
    try {
      this.db.pragma('foreign_keys = ON')
      this.db.pragma('journal_mode = DELETE')
      this.db.pragma('synchronous = FULL')
      this.db.pragma('secure_delete = ON')
      if (typeof source === 'string' && this.db.pragma('user_version', { simple: true }) === 0) {
        initializeLibrary(this.db)
      }
      if (!isCurrentLibrary(this.db)) throw new Error('书库版本或标识无法打开。')
      this.characters = new Characters(this.db)
      this.planning = new Planning(this.db)
      this.plot = new Plot(this.db)
      this.continuity = new Continuity(this.db, this.plot)
      this.secrets = new Secrets(this.db, this.plot)
      this.world = new World(this.db)
      this.series = new Series(this.db)
      this.summaries = new ChapterSummaries(this.db)
      this.webdav = new LibraryWebDav(this.db, ({ id, body }, timestamp) => {
        const current = this.readChapter(id)
        this.keepVersion(id, current.revision, current.body, 'manual', timestamp)
        this.reviseChapter(id, current, body, timestamp, true)
        this.writePosition(id, clampPosition(body, current.position))
      })
      this.versionInsert = this.db.prepare(`
        INSERT INTO chapter_versions (id, chapter_id, revision, body, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)
      `)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  describe() {
    return {
      sqlite: this.db.prepare('SELECT sqlite_version() AS version').pluck().get(),
      schema: this.db.pragma('user_version', { simple: true }),
      applicationId: this.db.pragma('application_id', { simple: true }),
      foreignKeys: this.db.pragma('foreign_keys', { simple: true }),
      journal: this.db.pragma('journal_mode', { simple: true }),
      synchronous: this.db.pragma('synchronous', { simple: true }),
    }
  }

  close() {
    this.db.close()
  }

  async backup(file: string, keepLocalReview = false) {
    const result = await this.db.backup(file)
    if (!keepLocalReview) {
      const copy = new Database(file, { fileMustExist: true })
      try {
        copy.pragma('foreign_keys = ON')
        copy.pragma('secure_delete = ON')
        copy.exec('DELETE FROM auto_review_queue')
      } finally {
        copy.close()
      }
    }
    return result
  }

  createWork(titles: NewWork): OpenedDesk {
    const workId = randomUUID()
    const volumeId = randomUUID()
    const chapterId = randomUUID()
    return this.db.transaction(() => {
      this.db.prepare('INSERT INTO works (id, title) VALUES (?, ?)').run(workId, titles.bookTitle)
      this.db.prepare('INSERT INTO volumes (id, work_id, title, sort_order) VALUES (?, ?, ?, 1)')
        .run(volumeId, workId, titles.volumeTitle)
      this.db.prepare(`
        INSERT INTO chapters (id, volume_id, title, sort_order, updated_at)
        VALUES (?, ?, ?, 1, ?)
      `).run(chapterId, volumeId, titles.chapterTitle, Date.now())
      this.writePosition(chapterId, startPosition)
      return this.activate(this.readChapter(chapterId))
    }).immediate()
  }

  importWork(workId: string, bookTitle: string, chapters: ImportChapter[]): OpenedDesk {
    return this.db.transaction(() => {
      // 预览 ID 同时标识这一次导入。若提交结果不明，重试仍只打开同一作品。
      if (this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) return this.openWork(workId)
      if (!chapters.length) throw new Error('旧稿没有可导入的章节。')
      const volumeId = randomUUID()
      const timestamp = Date.now()
      this.db.prepare('INSERT INTO works (id, title) VALUES (?, ?)').run(workId, bookTitle)
      this.db.prepare('INSERT INTO volumes (id, work_id, title, sort_order) VALUES (?, ?, ?, 1)')
        .run(volumeId, workId, '正文')
      const insert = this.db.prepare(`
        INSERT INTO chapters (id, volume_id, title, sort_order, body, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      const firstId = randomUUID()
      for (const [index, chapter] of chapters.entries()) {
        const id = index === 0 ? firstId : randomUUID()
        insert.run(id, volumeId, chapter.title, index + 1, chapter.body, timestamp)
        this.insertVersion(id, 0, chapter.body, 'import', timestamp)
      }
      this.writePosition(firstId, startPosition)
      return this.activate(this.readChapter(firstId))
    }).immediate()
  }

  openRecent({ remember = true }: { remember?: boolean } = {}): OpenedDesk | null {
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        ${chapterSelect}
        LEFT JOIN work_recents AS r ON r.work_id = w.id
        ORDER BY w.id = (SELECT work_id FROM library_recent WHERE singleton = 1) DESC,
                 c.id = r.chapter_id DESC, w.rowid, v.sort_order, c.sort_order
        LIMIT 1
      `).get() as ChapterRow | undefined
      if (!row) return null
      const chapter = toChapter(row)
      return remember ? this.activate(chapter) : this.desk(chapter)
    }).immediate()
  }

  openWork(workId: string): OpenedDesk {
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        ${chapterSelect}
        LEFT JOIN work_recents AS r ON r.work_id = w.id
        WHERE w.id = ?
        ORDER BY c.id = r.chapter_id DESC, v.sort_order, c.sort_order
        LIMIT 1
      `).get(workId) as ChapterRow | undefined
      if (!row) throw new Error('作品中没有可打开的章节')
      return this.activate(toChapter(row))
    }).immediate()
  }

  openChapter(workId: string, chapterId: string): OpenedDesk {
    return this.db.transaction(() => {
      const chapter = this.readChapter(chapterId)
      if (chapter.workId !== workId) throw new Error('章节不属于当前作品')
      return this.activate(chapter)
    }).immediate()
  }

  isCurrentChapter({ workId, chapterId }: { workId: string; chapterId: string }): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM library_recent l JOIN work_recents r ON r.work_id = l.work_id
      WHERE l.singleton = 1 AND l.work_id = ? AND r.chapter_id = ?
    `).get(workId, chapterId))
  }

  analysisDecisions(batchId: string) {
    const rows = this.db.prepare<[string], { index: number; occurrenceId: string | null }>(`
      SELECT candidate_index AS "index", occurrence_id AS occurrenceId FROM analysis_decisions WHERE batch_id = ?
    `).all(batchId)
    return new Map<number, AnalysisDisposition>(rows.map(({ index, occurrenceId }) => [index, occurrenceId ? 'accepted' : 'ignored']))
  }

  knowledgeChapters(workId: string) {
    return this.db.prepare<[string], { id: string; title: string; volume: string; eligible: number }>(`
      SELECT c.id, c.title, v.title AS volume, length(trim(c.body, char(9, 10, 13, 32, 12288))) > 0 AS eligible
      FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order
    `).all(workId).map(({ eligible, ...chapter }) => ({ ...chapter, eligible: Boolean(eligible) }))
  }

  knowledgeDecisions(batchId: string, chapterId: string) {
    return new Map(this.db.prepare<[string, string], { index: number; disposition: AnalysisDisposition; resolution: string | null }>(`
      SELECT candidate_index AS "index", disposition, resolution FROM knowledge_decisions WHERE batch_id = ? AND chapter_id = ?
    `).all(batchId, chapterId).map(({ index, disposition, resolution }) =>
      [index, { disposition, resolution: resolution ? JSON.parse(resolution) as KnowledgeResolution : undefined }]))
  }

  decideKnowledgeGroup(decisions: KnowledgeAcceptance[], validate: (decision: KnowledgeAcceptance) => { chapter: Chapter; anchor?: TextAnchor }) {
    return this.db.transaction(() => {
      const first = decisions[0]
      if (!first || new Set(decisions.map((item) => item.candidateIndex)).size !== decisions.length ||
        decisions.some((item) => item.batchId !== first.batchId || item.workId !== first.workId ||
          item.chapterId !== first.chapterId || item.revision !== first.revision)) throw new AnalysisUserError('请选择同一批次的不同候选。')
      const order = [...decisions].sort((a, b) => Number(b.kind === 'event') - Number(a.kind === 'event'))
      for (const item of order) {
        this.decideKnowledge(item, () => validate(item))
        if (this.knowledgeDecisions(item.batchId, item.chapterId).get(item.candidateIndex)?.disposition !== 'accepted') {
          throw new AnalysisUserError('所选候选中已有被忽略的条目。')
        }
      }
    }).immediate()
  }

  decideKnowledge(decision: KnowledgeDecision, validate: () => { chapter: Chapter; anchor?: TextAnchor }): AnalysisDisposition {
    return this.db.transaction(() => {
      const { chapter, anchor } = validate()
      const { workId, chapterId, batchId, candidateIndex } = decision
      const previous = this.knowledgeDecisions(batchId, chapterId).get(candidateIndex)
      if (previous) return previous.disposition
      let resolution: KnowledgeResolution | undefined
      if (decision.action === 'accept' && anchor) {
        const { kind, text, targetId, alias } = decision
        resolution = { kind, text }
        if (kind === 'summary') {
          this.summaries.put({ id: randomUUID(), revision: chapter.revision, text, evidence: evidenceSnapshot(chapterId, anchor, chapter.body) })
        } else if (kind === 'event' || kind === 'clue') {
          const record = this.plot.accept(workId, kind, text, evidenceSnapshot(chapterId, anchor, chapter.body), targetId)
          resolution = { kind, text: record.name, targetId: record.id }
        } else if (isFactCandidate(kind)) {
          const fact = readContinuityDraft(decision.fact)
          const fieldMatches = kind === 'personState' ? Object.hasOwn(personFields, fact.field)
            : kind === 'itemState' ? Object.hasOwn(itemFields, fact.field) : fact.field === kind
          if (!fieldMatches || fact.revealChapterId !== chapterId) throw new AnalysisUserError('请选择候选所属的状态维度与揭示章。')
          let eventId = fact.eventId
          if (decision.eventIndex !== undefined) {
            const event = this.knowledgeDecisions(batchId, chapterId).get(decision.eventIndex)?.resolution
            if (event?.kind !== 'event' || !event.targetId) throw new AnalysisUserError('请同时确认所关联的事件。')
            eventId = event.targetId
          }
          const id = randomUUID()
          this.continuity.apply(workId, [{ ...fact, id, eventId, evidence: evidenceSnapshot(chapterId, anchor, chapter.body) }])
          resolution.targetId = id
        } else if (kind === 'person') {
          const id = targetId ?? this.characters.save({ workId, name: text, aliases: [], notes: '' })
          this.characters.acceptAnalysis({ ...decision, kind: 'mention', target: { id, name: text }, alias }, anchor)
          resolution = { kind, text, targetId: id, alias }
        } else {
          const entry = targetId ? this.world.read(workId, targetId) : undefined
          if (kind !== 'place' && kind !== 'item') throw new AnalysisUserError('请选择有效的设定类别。')
          if (entry && (entry.kind !== kind || entry.name !== text)) throw new AnalysisUserError('设定名称或类别已变化，请重新核对归属。')
          const entryId = targetId ?? randomUUID()
          if (!entry) this.world.save({ id: entryId, workId, kind, name: text, aliases: [], description: '' })
          this.world.changeSource({ action: 'register', workId, entryId, selection: { ...decision, chapterId } })
          resolution.targetId = entryId
        }
      }
      const disposition = decision.action === 'accept' ? 'accepted' : 'ignored'
      this.db.prepare('INSERT INTO knowledge_decisions VALUES (?, ?, ?, ?, ?)')
        .run(batchId, candidateIndex, chapterId, disposition, resolution ? JSON.stringify(resolution) : null)
      return disposition
    }).immediate()
  }

  decideAnalysis({ batchId, candidateIndex, chapterId }: AnalysisCandidateRef,
    decide: (previous: AnalysisDisposition | undefined) => string | null): AnalysisDisposition {
    return this.db.transaction(() => {
      const decision = this.db.prepare<[string, number], { occurrenceId: string | null }>(`
        SELECT occurrence_id AS occurrenceId FROM analysis_decisions WHERE batch_id = ? AND candidate_index = ?
      `).get(batchId, candidateIndex)
      const previous = decision ? decision.occurrenceId ? 'accepted' : 'ignored' : undefined
      const occurrenceId = decide(previous)
      if (previous) return previous
      this.db.prepare(`INSERT INTO analysis_decisions (chapter_id, batch_id, candidate_index, occurrence_id)
        VALUES (?, ?, ?, ?)`).run(chapterId, batchId, candidateIndex, occurrenceId)
      return occurrenceId ? 'accepted' : 'ignored'
    }).immediate()
  }

  private activate(chapter: Chapter): OpenedDesk {
    this.db.prepare(`
      INSERT INTO work_recents (work_id, chapter_id) VALUES (?, ?)
      ON CONFLICT (work_id) DO UPDATE SET chapter_id = excluded.chapter_id
    `).run(chapter.workId, chapter.chapterId)
    this.db.prepare(`
      INSERT INTO library_recent (singleton, work_id) VALUES (1, ?)
      ON CONFLICT (singleton) DO UPDATE SET work_id = excluded.work_id
    `).run(chapter.workId)
    return this.desk(chapter)
  }

  private desk(chapter: Chapter): OpenedDesk {
    const layout = this.db.prepare<[string], Record<keyof WritingLayout, number>>(
      'SELECT directory, resources, focused FROM writing_layouts WHERE work_id = ?',
    ).get(chapter.workId)
    return {
      chapter,
      directory: this.directory(chapter.workId),
      outlines: {
        chapter: this.outlineSnapshot('chapter', chapter.chapterId),
        volume: this.outlineSnapshot('volume', chapter.volumeId),
        work: this.outlineSnapshot('work', chapter.workId),
      },
      layout: layout ? {
        directory: Boolean(layout.directory), resources: Boolean(layout.resources), focused: Boolean(layout.focused),
      } : { ...defaultWritingLayout },
    }
  }

  private outlineSnapshot(level: OutlineLevel, ownerId: string): Outline {
    return this.db.prepare<[string], Outline>(
      `SELECT body, revision FROM ${outlineTables[level][0]} WHERE owner_id = ?`,
    ).get(ownerId) ?? { body: '', revision: 0 }
  }

  readOutline(owner: OutlineOwner): Outline {
    const valid = this.db.prepare(`
      SELECT 1 FROM chapters AS c JOIN volumes AS v ON v.id = c.volume_id
      WHERE c.id = ? AND v.id = ? AND v.work_id = ?
    `).get(owner.chapterId, owner.volumeId, owner.workId)
    if (!valid) throw new Error('大纲对应的作品、卷和章不匹配。')
    return this.outlineSnapshot(owner.level, owner[outlineTables[owner.level][1]])
  }

  willChangeOutline(write: OutlineWrite): boolean {
    const current = this.readOutline(write)
    return current.revision === write.revision && current.body !== normalizeBody(write.body)
  }

  saveOutline(write: OutlineWrite): WriteResult {
    const body = normalizeBody(write.body)
    return this.db.transaction((): WriteResult => {
      const current = this.readOutline(write)
      // 相同文本重复提交时返回已确认的修订号，供回执丢失后重试。
      if (current.body === body) return { kind: 'saved', revision: current.revision }
      if (current.revision !== write.revision) return { kind: 'conflict' }
      const [table, ownerKey] = outlineTables[write.level]
      const revision = current.revision + 1
      const result = this.db.prepare(`
        INSERT INTO ${table} (owner_id, body, revision) VALUES (?, ?, ?)
        ON CONFLICT (owner_id) DO UPDATE SET body = excluded.body, revision = excluded.revision
      `).run(write[ownerKey], body, revision)
      if (result.changes !== 1) throw new Error('大纲未更新。')
      return { kind: 'saved', revision }
    }).immediate()
  }

  saveWritingLayout(workId: string, layout: WritingLayout) {
    this.db.prepare(`
      INSERT INTO writing_layouts (work_id, directory, resources, focused) VALUES (?, ?, ?, ?)
      ON CONFLICT (work_id) DO UPDATE SET
        directory = excluded.directory, resources = excluded.resources, focused = excluded.focused
    `).run(workId, Number(layout.directory), Number(layout.resources), Number(layout.focused))
  }

  listWorks(): TitledItem[] {
    return this.db.prepare<[], TitledItem>('SELECT id, title FROM works ORDER BY rowid').all()
  }

  bookSearchChapters(workId: string, query: string): SavedSearchChapter[] {
    if (!query) return []
    return this.db.prepare<[string, string], SavedSearchChapter>(`
      ${searchChapterSelect} AND instr(c.body, ?) > 0 ORDER BY v.sort_order, c.sort_order
    `).all(workId, query)
  }

  bookSearchChapter(workId: string, chapterId: string): SavedSearchChapter | null {
    return this.db.prepare<[string, string], SavedSearchChapter>(`${searchChapterSelect} AND c.id = ?`)
      .get(workId, chapterId) ?? null
  }

  blindChapters(workId: string) {
    return this.db.prepare<[string], BlindChapter>(`
      SELECT c.id AS chapterId, c.title AS chapterTitle, v.title AS volumeTitle
      FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order
    `).all(workId)
  }

  captureBlindReading(workId: string, scope: BlindScope) {
    const order = this.blindChapters(workId)
    const start = scope.startId === undefined ? 0 : order.findIndex(({ chapterId }) => chapterId === scope.startId)
    const end = order.findIndex(({ chapterId }) => chapterId === scope.cutoffId)
    if (start < 0 || end < start) throw new Error('所选阅读范围已变化，请重新选择。')
    const chapters: SavedSearchChapter[] = []
    const input: BlindInput = { ...scope, chapters: [] }
    let bytes = Buffer.byteLength(JSON.stringify(input))
    // 读取生效目录的连续正文，避免从常规问答继承卡片、摘要、历史或旧会话。
    for (const item of order.slice(start, end + 1)) {
      const chapter = this.bookSearchChapter(workId, item.chapterId)!
      const sent = { ...item, body: chapter.body }
      bytes += Buffer.byteLength(JSON.stringify(sent)) + 1
      if (bytes > blindLimit) throw new Error(blindSize)
      chapters.push(chapter)
      input.chapters.push(sent)
    }
    return { input, chapters }
  }

  saveBlindRound(workId: string, scope: BlindScope, chapters: SavedSearchChapter[], write: BlindWrite) {
    return this.db.transaction(() => {
      const id = randomUUID()
      const { fixedId = id, category, judgment } = write
      if (fixedId !== id) {
        const root = this.webdav.blindRound(workId, fixedId)
        if (!root || root.id !== root.fixedId || !sameBlindQuestion(root, scope)) throw new Error('固定问题已变化，请重新打开。')
      }
      const evidence = write.evidence.map((excerpt) => {
        const chapter = chapters.find(({ chapterId }) => chapterId === excerpt.chapterId)
        if (!chapter || !matchesBlindExcerpt(chapter.body, excerpt)) throw new Error('所选依据已变化，请重新盲读。')
        const saved = this.retainVersion(chapter)
        if (saved.kind !== 'saved') throw new Error('所选依据已变化，请重新盲读。')
        return { ...excerpt, versionId: saved.version.id }
      })
      const round: BlindRound = { id, fixedId, createdAt: Date.now(), ...scope, category, judgment, evidence }
      this.webdav.insertBlindRound(workId, round)
      return round
    }).immediate()
  }

  blindSource(workId: string, roundId: string, index: number): BlindSource {
    const excerpt = this.webdav.blindRound(workId, roundId)?.evidence[index]
    if (!excerpt) return { status: 'missing' }
    const { chapterId, versionId, start, quote } = excerpt
    const version = this.findVersion(chapterId, versionId)
    const chapter = this.bookSearchChapter(workId, chapterId)
    if (!version || !matchesBlindExcerpt(version.body, excerpt)) return { status: 'missing' }
    const anchor = this.db.prepare<[string, string], SavedSearchChapter>(`
      SELECT v.work_id AS workId, c.id AS chapterId, c.title AS chapterTitle, v.title AS volumeTitle, c.revision
      FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? AND c.id = ?
    `).get(workId, chapterId)
    if (!anchor) return { status: 'missing' }
    return chapter?.body === version.body ? { status: 'current', chapter, start, end: start + quote.length }
      : { status: 'historical', chapter: { ...anchor, body: version.body }, start, end: start + quote.length }
  }

  writeDeskRecord(workId: string, record: DeskRecord, expected: DeskRecord | null) {
    if (expected && expected.id !== record.id) throw new Error(staleDeskRecord)
    if (!expected && record.kind === 'reference') {
      const owned = record.source === 'material'
        ? this.world.list(workId).some(({ id }) => id === record.sourceId)
        : this.bookSearchChapter(workId, record.sourceId)
      if (!owned) throw new Error('参考来源不在当前作品中。')
    }
    this.webdav.writeDeskRecord(workId, record, expected)
  }

  writeDraftRecord(workId: string, { record, expected, change, manual }: DraftWrite): number | null {
    return this.db.transaction(() => {
      const { id, source } = record
      const current = this.bookSearchChapter(workId, source.chapterId)
      const original = this.db.prepare<[string, string], string>('SELECT record FROM draft_notebook WHERE work_id = ? AND id = ?')
        .pluck().get(workId, id)
      if (!current || (original ?? 'null') !== JSON.stringify(expected) ||
        expected && (expected.id !== id || expected.kind !== record.kind || JSON.stringify(expected.source) !== JSON.stringify(source)) ||
        change && (change.chapterId !== source.chapterId || current.body !== change.before || current.revision !== change.revision)) {
        throw new Error(staleDraft)
      }
      if (!expected && (bodyDigest(current.body) !== source.digest ||
        current.body.slice(source.start, source.start + source.quote.length) !== source.quote)) throw new Error(staleDraft)
      if (record.kind === 'scrap') {
        if (manual) throw new Error(staleDraft)
        const { start, quote } = source
        if (!change) throw new Error(staleDraft)
        const { before, after } = change
        if (!expected) {
          if (record.state !== 'archived' || record.remainder !== bodyDigest(after) ||
            after !== before.slice(0, start) + before.slice(start + quote.length)) throw new Error(staleDraft)
        } else if (expected.kind !== 'scrap' || expected.state !== 'archived' || record.state !== 'restored' ||
          record.remainder !== expected.remainder || after !== (record.remainder === bodyDigest(before)
            ? before.slice(0, start) + quote + before.slice(start) : appendScrap(before, quote))) throw new Error(staleDraft)
      } else {
        if (expected?.state === 'filled' || (record.state === 'filled') !== Boolean(change) ||
          !expected && record.state !== 'open' || manual && !change ||
          record.ideaId && !this.planning.ideas(workId).some((idea) => idea.id === record.ideaId)) throw new Error(staleDraft)
        if (change) {
          const { before, after } = change
          const { start, end } = manual ?? { start: source.start, end: source.start + source.quote.length }
          const bounds = clampPosition(before, { selectionStart: start, selectionEnd: end, scrollTop: 0 })
          if (!before.slice(start, end).trim() || bounds.selectionStart !== start || bounds.selectionEnd !== end ||
            !manual && bodyDigest(before) !== source.digest ||
            !after.startsWith(before.slice(0, start)) || !after.endsWith(before.slice(end)) ||
            after.length < start + before.length - end) throw new Error(staleDraft)
        }
      }
      const revision = change ? this.writeDeskBatch(workId, [change], false)[0].revision : null
      this.webdav.putDraftRecord(workId, record)
      return revision
    }).immediate()
  }

  writeDeskBatch(workId: string, changes: DeskChange[], undo: boolean): DeskReceipt[] {
    return this.db.transaction(() => {
      const pending = changes.map((change) => {
        const { chapterId, revision, before, after } = change
        const current = this.bookSearchChapter(workId, chapterId)
        if (!current || current.revision !== revision || current.body !== before) throw new Error(staleDeskBatch)
        const target = undo ? this.db.prepare<[string, number, string], string>(
          'SELECT id FROM chapter_versions WHERE chapter_id = ? AND revision = ? AND body = ?',
        ).pluck().get(chapterId, revision - 1, after) : undefined
        if (undo && !target) throw new Error(staleDeskBatch)
        return { change, target }
      })
      return pending.map(({ change: { chapterId, revision, after }, target }) => {
        if (target) {
          const result = this.rollbackChapter({ chapterId, revision, versionId: target })
          if (result.kind !== 'saved') throw new Error(staleDeskBatch)
          return { chapterId, revision: result.chapter.revision }
        }
        this.retainVersion({ chapterId, revision })
        const result = this.saveChapter({ chapterId, revision, body: after })
        if (result.kind !== 'saved') throw new Error(staleDeskBatch)
        return { chapterId, revision: result.revision }
      })
    }).immediate()
  }

  reviewManuscript(workId: string): Manuscript {
    const work = this.db.prepare<[string], { id: string; title: string }>('SELECT id, title FROM works WHERE id=?').get(workId)
    if (!work) throw new Error('作品不存在。')
    const chapters = this.db.prepare<[string], Manuscript['chapters'][number]>(`
      SELECT c.id, c.title, v.title AS volume, c.revision, c.body FROM active_chapters c
      JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? ORDER BY v.sort_order, c.sort_order
    `).all(workId)
    return { ...work, chapters }
  }

  adoptReview(application: ReviewApplication) {
    const { workId, chapter, suggestion } = application
    return this.db.transaction(() => {
      if (chapter.id !== suggestion.chapterId || chapter.version !== suggestion.version) return
      const body = applyReviewTo(chapter.body, application)
      const current = this.bookSearchChapter(workId, chapter.id)
      if (body === undefined || !current) return
      // 采纳后的已存版本同时是服务回执重试的凭据，后续手改或还原同文不影响核对。
      const applied = this.findVersion(chapter.id, suggestion.id)
      if (applied) return applied.body === body ? chapter.id : undefined
      if (current.chapterTitle !== chapter.title || current.body !== chapter.body) return
      this.retainVersion(current)
      const saved = this.saveChapter({ chapterId: chapter.id, revision: current.revision, body })
      if (saved.kind !== 'saved') throw new Error('协作建议未能保存。')
      this.versionInsert.run(suggestion.id, chapter.id, saved.revision, body, Date.now(), 'manual')
      this.shareChapterVersion(chapter.id, suggestion.id)
      return chapter.id
    }).immediate()
  }

  bookQaChapters(workId: string, terms: string[], chapterIds: string[]): SavedSearchChapter[] {
    const where = [...terms.map(() => 'instr(c.body, ?) > 0'), ...chapterIds.map(() => 'c.id = ?')].join(' OR ')
    if (!where) return []
    return this.db.prepare<string[], SavedSearchChapter>(`
      ${searchChapterSelect} AND (${where}) ORDER BY v.sort_order, c.sort_order
    `).all(workId, ...terms, ...chapterIds)
  }

  readWorkOverview(workId: string, today: string): WorkOverview {
    if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new Error('作品不存在。')
    const { volumes } = this.directory(workId)
    const chapterWords = new Map<string, number>()
    for (const { id, body } of this.db.prepare<[string], { id: string; body: string }>(`
      SELECT c.id, c.body FROM active_chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ?
    `).iterate(workId)) {
      chapterWords.set(id, countBodyWords(body))
    }
    const status = { draft: 0, revising: 0, done: 0 }
    const progress = volumes.map((volume) => {
      let words = 0
      const chapters = volume.chapters.map((chapter) => {
        status[chapter.status]++
        const count = chapterWords.get(chapter.id) ?? 0
        words += count
        return { ...chapter, words: count }
      })
      return { ...volume, words, chapters }
    })
    return {
      today,
      goals: this.webdav.writingGoals(workId) ?? { dailyWords: null, finishWords: null },
      words: progress.reduce((total, volume) => total + volume.words, 0),
      status,
      characterCount: this.db.prepare<[string], number>('SELECT COUNT(*) FROM characters WHERE work_id = ?').pluck().get(workId)!,
      volumes: progress,
      days: this.db.prepare<[string], DailyWriting>(`
        SELECT writing_date AS date, SUM(words) AS words FROM writing_records
        WHERE work_id = ? GROUP BY writing_date ORDER BY writing_date
      `).all(workId),
    }
  }

  saveWritingGoals(workId: string, goals: WritingGoals): WritingGoals {
    if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new Error('作品不存在。')
    this.webdav.saveWritingGoals(workId, goals)
    return goals
  }

  private directory(workId: string): WorkDirectory {
    const volumes = this.db.prepare<[string], Omit<VolumeListing, 'chapters'>>(`
      SELECT id, title, sort_order AS "order" FROM volumes WHERE work_id = ? ORDER BY sort_order
    `).all(workId).map((volume) => ({ ...volume, chapters: [] as ChapterListing[] }))
    const byVolume = new Map(volumes.map((volume) => [volume.id, volume]))
    const chapters = this.db.prepare<[string], ChapterListing & { volumeId: string }>(`
      SELECT c.id, c.title, ROW_NUMBER() OVER(PARTITION BY c.volume_id ORDER BY c.sort_order) AS "order",
             c.volume_id AS volumeId, COALESCE(p.status, 'draft') AS status
      FROM active_chapters c JOIN volumes v ON v.id = c.volume_id
      LEFT JOIN chapter_progress p ON p.chapter_id = c.id
      WHERE v.work_id = ? ORDER BY c.sort_order
    `).all(workId)
    for (const { volumeId, ...chapter } of chapters) byVolume.get(volumeId)?.chapters.push(chapter)
    return { works: this.listWorks(), volumes }
  }

  changeDirectory(change: DirectoryChange): WorkDirectory {
    return this.db.transaction(() => {
      const { workId } = change
      if (change.kind === 'add-volume') {
        const added = this.db.prepare(`
          INSERT INTO volumes (id, work_id, title, sort_order)
          SELECT ?, w.id, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM volumes WHERE work_id = w.id)
          FROM works w WHERE w.id = ?
        `).run(randomUUID(), change.title, workId)
        if (added.changes !== 1) throw new Error('未能新增卷')
      } else {
        const { volumeId } = change
        if (!this.db.prepare('SELECT 1 FROM volumes WHERE id = ? AND work_id = ?').get(volumeId, workId)) {
          throw new Error('卷不属于当前作品')
        }
        switch (change.kind) {
          case 'add-chapter': {
            const added = this.db.prepare(`
              INSERT INTO chapters (id, volume_id, title, sort_order, updated_at)
              SELECT ?, ?, ?, COALESCE(MAX(sort_order), 0) + 1, ? FROM chapters WHERE volume_id = ?
            `).run(randomUUID(), volumeId, change.title, Date.now(), volumeId)
            if (added.changes !== 1) throw new Error('未能新增章')
            break
          }
          case 'rename-volume':
            if (this.db.prepare('UPDATE volumes SET title = ? WHERE id = ?').run(change.title, volumeId).changes !== 1) {
              throw new Error('未能修改卷名')
            }
            break
          case 'rename-chapter':
            if (this.db.prepare('UPDATE chapters SET title = ? WHERE id = ? AND volume_id = ?')
              .run(change.title, change.chapterId, volumeId).changes !== 1) throw new Error('未能修改章题')
            break
          case 'move-chapter':
            this.reorder('chapters', volumeId, change.chapterId, change)
            break
          case 'reorder-chapter':
            this.reorder('chapters', volumeId, change.chapterId, change)
            break
          case 'transfer-chapter': {
            const undo = this.transferChapter(change)
            const volumeOutline = this.outlineSnapshot('volume', change.targetVolumeId)
            return { ...this.directory(workId), chapterMove: { undo, volumeOutline } }
          }
          case 'move-volume':
            this.reorder('volumes', workId, volumeId, change)
            break
          case 'chapter-status': {
            const updated = this.db.prepare(`
              INSERT INTO chapter_progress (chapter_id, status)
              SELECT id, ? FROM chapters WHERE id = ? AND volume_id = ?
              ON CONFLICT(chapter_id) DO UPDATE SET status = excluded.status
            `).run(change.status, change.chapterId, volumeId)
            if (updated.changes !== 1) throw new Error('章节不属于当前卷。')
            break
          }
        }
      }
      return this.directory(workId)
    }).immediate()
  }

  private transferChapter(change: ChapterTransfer): ChapterTransfer {
    const { workId, volumeId, chapterId, targetVolumeId, beforeChapterId } = change
    if (volumeId === targetVolumeId || !this.db.prepare('SELECT 1 FROM volumes WHERE id = ? AND work_id = ?').get(targetVolumeId, workId)) {
      throw new Error('请选择当前作品的另一卷。')
    }
    const source = this.db.prepare<[string, string], number>(
      'SELECT sort_order FROM active_chapters WHERE id = ? AND volume_id = ?',
    ).pluck().get(chapterId, volumeId)
    if (source === undefined) throw new Error('章节所在卷已变化，请重新选择。')
    const next = this.db.prepare<[string, number], string>(
      'SELECT id FROM active_chapters WHERE volume_id = ? AND sort_order > ? ORDER BY sort_order LIMIT 1',
    ).pluck().get(volumeId, source) ?? null
    if (beforeChapterId === chapterId) throw new Error('目标章节不属于目标卷。')
    // 先占用目标卷末尾的可用序号（包括隐藏章），再沿用卷内重排的唯一约束处理。
    this.db.prepare(`
      UPDATE chapters SET volume_id = ?, sort_order = (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM chapters WHERE volume_id = ?)
      WHERE id = ? AND volume_id = ?
    `).run(targetVolumeId, targetVolumeId, chapterId, volumeId)
    if (beforeChapterId !== null) this.reorder('chapters', targetVolumeId, chapterId, { targetId: beforeChapterId, edge: 'before' })
    return { workId, volumeId: targetVolumeId, chapterId, targetVolumeId: volumeId, beforeChapterId: next }
  }

  private reorder(
    table: 'chapters' | 'volumes', ownerId: string, itemId: string,
    change: { step: -1 | 1 } | { targetId: string; edge: 'before' | 'after' },
  ) {
    const owner = table === 'chapters' ? 'volume_id' : 'work_id'
    const rows = this.db.prepare<[string], { id: string; order: number }>(`
      SELECT id, sort_order AS "order" FROM ${table === 'chapters' ? 'active_chapters' : table} WHERE ${owner} = ? ORDER BY sort_order
    `).all(ownerId)
    const index = rows.findIndex(({ id }) => id === itemId)
    if (index < 0) throw new Error('编排条目不属于当前目录。')
    let destination: number
    if ('step' in change) {
      destination = index + change.step
    } else {
      const target = rows.findIndex(({ id }) => id === change.targetId)
      if (target < 0) throw new Error('目标章节不属于当前卷。')
      if (target === index) return
      destination = target + (change.edge === 'after' ? 1 : 0) - (index < target ? 1 : 0)
    }
    if (!rows[destination]) throw new Error('目录条目不能向该方向移动。')
    if (destination === index) return
    const update = this.db.prepare(`UPDATE ${table} SET sort_order = ? WHERE ${owner} = ? AND id = ?`)
    const set = (order: number, id: string) => {
      if (update.run(order, ownerId, id).changes !== 1) throw new Error('目录顺序未能更新。')
    }
    // 暂存被移动条目，依次填补空出的序号，避免碰撞同级唯一约束。
    const available = this.db.prepare<[string], number>(`SELECT MAX(sort_order) + 1 FROM ${table} WHERE ${owner} = ?`).pluck().get(ownerId)!
    set(available, itemId)
    const step = Math.sign(destination - index)
    for (let slot = index; slot !== destination; slot += step) set(rows[slot].order, rows[slot + step].id)
    set(rows[destination].order, itemId)
  }

  workText(workId: string): { title: string; body: string } {
    const rows = this.db.prepare<[string], {
      bookTitle: string; volumeTitle: string | null; volumeOrder: number | null
      chapterTitle: string | null; chapterOrder: number | null; body: string | null
    }>(`
      SELECT w.title AS bookTitle, v.title AS volumeTitle, v.sort_order AS volumeOrder,
             c.title AS chapterTitle, CASE WHEN c.id IS NOT NULL THEN ROW_NUMBER() OVER(PARTITION BY v.id ORDER BY c.sort_order) END AS chapterOrder, c.body
      FROM works w LEFT JOIN volumes v ON v.work_id = w.id LEFT JOIN active_chapters c ON c.volume_id = v.id
      WHERE w.id = ? ORDER BY v.sort_order, c.sort_order
    `).all(workId)
    if (!rows.length) throw new Error('作品不存在')
    const title = rows[0].bookTitle
    const sections = [title]
    let volumeOrder: number | null = null
    for (const row of rows) {
      if (row.volumeOrder !== volumeOrder) {
        volumeOrder = row.volumeOrder
        sections.push(`第${volumeOrder}卷 ${row.volumeTitle}`)
      }
      if (row.chapterOrder !== null) sections.push(`第${row.chapterOrder}章 ${row.chapterTitle}\n\n${row.body}`)
    }
    return { title, body: sections.join('\n\n') }
  }

  readChapter(chapterId: string): Chapter {
    const row = this.db.prepare(`${chapterSelect} WHERE c.id = ?`).get(chapterId) as ChapterRow | undefined
    if (!row) throw new Error('章节不存在')
    return toChapter(row)
  }

  cutChapter(workId: string, command: CutCommand) {
    return this.db.transaction(() => {
      const work = this.webdav.snapshot(workId)
      if (!work) throw new Error(staleChapterFlow)
      const receipt = work.chapterFlow?.find(({ id }) => id === command.id)
      if (receipt && receipt.kind === command.kind) return receipt.left
      if (this.readChapter(command.chapterId).revision !== command.revision) throw new Error(staleChapterFlow)
      const timestamp = Date.now()
      const { next, result } = cutOperation(work, command, timestamp, randomUUID, bodyDigest, (id) => this.readChapter(id).revision)
      const target = readSnapshot(JSON.stringify(next), workId)
      if (!this.webdav.apply(undefined, JSON.stringify(work), target, '', timestamp)) throw new Error(staleChapterFlow)
      return result.left
    }).immediate()
  }

  recoverSentence(workId: string, command: ReplayCommand) {
    return this.db.transaction(() => {
      const chapter = this.readChapter(command.chapterId)
      const records = this.webdav.flowRecords(workId)
      const save = records.find(({ id }) => id === command.saveId)
      if (chapter.workId !== workId || chapter.revision !== command.revision || save?.kind !== 'save' ||
          resolveAbsorbed(save.chapterId, absorbedChapters(records)) !== command.chapterId) {
        throw new Error(staleReplay)
      }
      const restored = restoreReplaySentence(chapter.body, save, command.sentence)
      if (!restored) throw new Error(staleReplay)
      const saved = this.saveChapter({ ...command, body: restored.body })
      if (saved.kind !== 'saved') throw new Error(staleReplay)
      return restored
    }).immediate()
  }

  chapterHistory(chapterId: string): ChapterHistory {
    return this.db.transaction(() => ({
      current: this.readChapter(chapterId),
      versions: this.db.prepare<[string, string], Omit<VersionInfo, 'localOnly'> & { localOnly: number }>(`
        SELECT ${versionFields}, kind = 'manual' AND id NOT IN (SELECT version_id FROM chapter_version_shares) AS localOnly
        FROM chapter_versions WHERE chapter_id = ?
        UNION ALL SELECT ${versionFields}, 0 FROM synced_chapter_versions WHERE chapter_id = ?
        ORDER BY createdAt DESC, revision DESC, id
      `).all(chapterId, chapterId).map(({ localOnly, ...row }) => localOnly ? { ...row, localOnly: true } : row),
    }))()
  }

  private findVersion(chapterId: string, versionId: string) {
    return this.db.prepare<[string, string, string, string], { body: string; localRevision: number | null }>(`
      SELECT body, revision AS localRevision FROM chapter_versions WHERE chapter_id = ? AND id = ?
      UNION ALL SELECT body, NULL FROM synced_chapter_versions WHERE chapter_id = ? AND id = ?
    `).get(chapterId, versionId, chapterId, versionId)
  }

  readChapterVersion(chapterId: string, versionId: string): string {
    const body = this.findVersion(chapterId, versionId)?.body
    if (body === undefined) throw new Error('所选版本不属于当前章节。')
    return body
  }

  shareChapterVersion(chapterId: string, versionId: string) {
    const owned = this.db.prepare("SELECT 1 FROM chapter_versions WHERE id = ? AND chapter_id = ? AND kind = 'manual'")
    if (!owned.get(versionId, chapterId)) throw new Error('所选本机版本不属于当前章节。')
    this.db.prepare('INSERT OR IGNORE INTO chapter_version_shares VALUES (?)').run(versionId)
  }

  private insertVersion(chapterId: string, revision: number, body: string, kind: VersionKind, createdAt: number): VersionInfo {
    const id = randomUUID()
    this.versionInsert.run(id, chapterId, revision, body, createdAt, kind)
    return { id, revision, createdAt, kind }
  }

  private keepVersion(chapterId: string, revision: number, body: string, kind: VersionKind, timestamp: number) {
    const kept = this.db.prepare<[string, number], VersionInfo>(`
      SELECT ${versionFields} FROM chapter_versions WHERE chapter_id = ? AND revision = ?
    `).get(chapterId, revision)
    return kept ?? this.insertVersion(chapterId, revision, body, kind, timestamp)
  }

  retainVersion(write: ChapterRevision): RetainVersionResult {
    return this.db.transaction((): RetainVersionResult => {
      const current = this.chapterSnapshot(write.chapterId)
      if (!current) throw new Error('章节不存在。')
      if (current.revision !== write.revision) return { kind: 'conflict' }
      const version = this.keepVersion(write.chapterId, current.revision, current.body, 'manual', Date.now())
      if (version.kind === 'manual') this.shareChapterVersion(write.chapterId, version.id)
      return { kind: 'saved', version }
    }).immediate()
  }

  private matchesWritingScope(owner: WritingScope) {
    const current = this.readChapter(owner.chapterId)
    return this.isCurrentChapter(owner) && current.workId === owner.workId && current.volumeId === owner.volumeId &&
      current.revision === owner.revision && current.body === owner.body &&
      writingFragment(current.body, owner.start, owner.end) !== undefined
  }

  adoptWriting(owner: WritingScope, placement: 'insert' | 'replace', text: string,
    source?: { level: OutlineLevel; outline: Outline }) {
    return this.db.transaction(() => {
      if (!this.matchesWritingScope(owner)) return
      if (source) {
        const current = this.readOutline({ ...owner, level: source.level })
        if (current.revision !== source.outline.revision || current.body !== source.outline.body) return
      }
      const { end } = owner
      const start = placement === 'insert' ? end : owner.start
      if (placement === 'replace' && start === end) return
      const body = owner.body.slice(0, start) + text + owner.body.slice(end)
      if (body === owner.body) return
      // 历史、字数记录、出处重定位与正文同笔提交。
      this.retainVersion(owner)
      const saved = this.saveChapter({ chapterId: owner.chapterId, revision: owner.revision, body })
      if (saved.kind !== 'saved') throw new Error('采用未能保存。')
      return { body, revision: saved.revision, start, end: start + text.length }
    }).immediate()
  }

  adoptWritingOutline(owner: WritingScope & { level: OutlineLevel }, previous: Outline, text: string) {
    return this.db.transaction(() => {
      if (!this.matchesWritingScope(owner)) return
      const current = this.readOutline(owner)
      if (current.revision !== previous.revision || current.body !== previous.body) return
      const body = current.body ? current.body + '\n\n' + text : text
      const saved = this.saveOutline({ ...owner, revision: current.revision, body })
      if (saved.kind !== 'saved') throw new Error('大纲采用未能保存。')
      return { body, revision: saved.revision }
    }).immediate()
  }

  willRollback(write: ChapterRevision & { versionId: string }): boolean {
    return this.chapterSnapshot(write.chapterId)?.revision === write.revision &&
      this.findVersion(write.chapterId, write.versionId) !== undefined
  }

  rollbackChapter(write: ChapterRevision & { versionId: string }): RollbackResult {
    return this.db.transaction((): RollbackResult => {
      const { chapterId, revision } = write
      const current = this.readChapter(chapterId)
      if (current.revision !== revision) return { kind: 'conflict' }
      const target = this.findVersion(chapterId, write.versionId)
      if (!target) throw new Error('所选版本不属于当前章节。')
      const { body } = target
      const timestamp = Date.now()
      const kept = this.keepVersion(chapterId, revision, current.body, 'before-rollback', timestamp)
      if (kept.kind === 'manual') this.shareChapterVersion(chapterId, kept.id)
      const updated = this.db.prepare(`
        UPDATE chapters SET body = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
      `).run(body, timestamp, chapterId, revision)
      if (updated.changes !== 1) throw new Error('章节正文未更新。')
      this.characters.chapterRevised(chapterId, current, body, false, true)
      this.planning.chapterRevised(chapterId, current, body, target.localRevision ?? undefined)
      this.world.chapterRevised(chapterId, current, body)
      this.insertVersion(chapterId, revision + 1, body, 'rollback', timestamp)
      const position = clampPosition(body, current.position)
      this.writePosition(chapterId, position)
      return { kind: 'saved', chapter: { ...current, body, revision: revision + 1, position } }
    }).immediate()
  }

  private chapterSnapshot(chapterId: string) {
    return this.db.prepare<[string], Pick<Chapter, 'body' | 'revision'>>(
      'SELECT body, revision FROM active_chapters WHERE id = ?',
    ).get(chapterId)
  }

  storySandbox(workId: string) {
    const work = this.webdav.snapshot(workId)
    if (!work) throw new Error('作品已找不到。')
    return sandboxState(work)
  }

  writeStorySandbox(workId: string, command: SandboxCommand) {
    return this.db.transaction(() => {
      const state = this.storySandbox(workId)
      const draft = captureSandboxAncestor(state, command)
      const ancestor = draft && identifySandboxAncestor(draft, bodyDigest(JSON.stringify(draft)))
      const { records, entries, applied } = sandboxWrite(state, command, ancestor)
      const timestamp = Date.now()
      for (const entry of entries) {
        const { id, field } = sandboxKey(entry.key)
        if (field === 'body') {
          const chapter = this.readChapter(id)
          const body = entry.candidate as string
          this.keepVersion(id, chapter.revision, chapter.body, 'manual', timestamp)
          this.reviseChapter(id, chapter, body, timestamp)
          this.writePosition(id, clampPosition(body, chapter.position))
        } else if (field === 'description') {
          this.db.prepare('UPDATE world_entries SET description = ? WHERE work_id = ? AND id = ?').run(entry.candidate, workId, id)
        } else if (field === 'relationship' || field === 'status') {
          const fact = this.continuity.records(workId).find((item) => item.id === id)!
          this.continuity.apply(workId, [{ ...fact, value: entry.candidate }])
        } else {
          const plot = this.plot.records(workId).find((item) => item.id === id)!
          this.plot.apply(workId, [{ ...plot, [field]: entry.candidate }])
        }
      }
      if (records !== state.records) this.webdav.putSandbox(workId, records)
      return { applied }
    }).immediate()
  }

  willChangeChapter(write: ChapterWrite): boolean {
    const current = this.chapterSnapshot(write.chapterId)
    return current?.revision === write.revision && current.body !== normalizeBody(write.body)
  }

  private reviseChapter(chapterId: string, current: TextChapter, body: string, timestamp: number, synced = false) {
    const result = this.db.prepare(`
      UPDATE chapters SET body = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
    `).run(body, timestamp, chapterId, current.revision)
    if (result.changes !== 1) throw new Error('正文未更新')
    this.characters.chapterRevised(chapterId, current, body, synced)
    this.planning.chapterRevised(chapterId, current, body)
    this.world.chapterRevised(chapterId, current, body)
  }

  saveChapter(write: ChapterWrite, now = new Date()): WriteResult {
    const body = normalizeBody(write.body)
    const readSnapshot = () => this.chapterSnapshot(write.chapterId)
    let base: ReturnType<typeof readSnapshot>
    let updateSucceeded = false
    try {
      return this.db.transaction((): WriteResult => {
        const current = readSnapshot()
        if (!current) throw new Error('章节不存在')
        if (current.body === body) return { kind: 'saved', revision: current.revision }
        if (current.revision !== write.revision) return { kind: 'conflict' }
        base = current
        this.reviseChapter(write.chapterId, current, body, now.getTime())
        const scope = this.db.prepare<[string], string>(`SELECT work_id FROM volumes
          WHERE id = (SELECT volume_id FROM chapters WHERE id = ?)`).pluck().get(write.chapterId)!
        this.webdav.putFlowRecord(scope, replaySave(randomUUID(), write.chapterId, now.getTime(), current.body, body))
        const words = countBodyWords(body) - countBodyWords(current.body)
        if (words > 0) {
          // 写作记录与正文同笔提交；正文回执重试不会走到这里。
          this.db.prepare(`
            INSERT INTO writing_records (id, work_id, writing_date, words)
            SELECT ?, v.work_id, ?, ? FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE c.id = ?
          `).run(randomUUID(), localDate(now), words, write.chapterId)
        }
        updateSucceeded = true
        return { kind: 'saved', revision: current.revision + 1 }
      }).immediate()
    } catch (error) {
      if (this.db.inTransaction) throw error
      if (updateSucceeded) {
        // COMMIT 报错后按实际落库的正文和修订号判断，无法核实时保留原错误。
        let stored: ReturnType<typeof readSnapshot>
        try {
          stored = readSnapshot()
        } catch (readError) {
          console.error('[library:save-chapter] 提交异常后未能核对正文', readError)
          throw error
        }
        if (stored?.body === body) {
          console.warn('[library:save-chapter] 提交异常后已核对正文落库', error)
          return { kind: 'saved', revision: stored.revision }
        }
        if (!stored || !base || stored.revision !== base.revision || stored.body !== base.body) throw error
      }
      console.error('[library:save-chapter] 正文未提交', error)
      return { kind: 'rolled-back', baseConfirmed: base !== undefined }
    }
  }

  savePosition(write: PositionWrite): boolean {
    return this.db.transaction(() => {
      const chapter = this.readChapter(write.chapterId)
      if (chapter.revision !== write.revision) return false
      this.writePosition(chapter.chapterId, clampPosition(chapter.body, write))
      return true
    }).immediate()
  }

  private writePosition(chapterId: string, position: WritingPosition) {
    this.db.prepare(`
      INSERT INTO chapter_positions (chapter_id, selection_start, selection_end, scroll_top)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (chapter_id) DO UPDATE SET selection_start = excluded.selection_start,
        selection_end = excluded.selection_end, scroll_top = excluded.scroll_top
    `).run(chapterId, position.selectionStart, position.selectionEnd, position.scrollTop)
  }

}
