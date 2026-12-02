import { AnalysisUserError } from './analysis-error.ts'
import { createHash, randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import type {
  AnalysisBatch, AnalysisCandidateRef, AnalysisDecision, AnalysisFailure, AnalysisOwner, AnalysisPreview,
} from '../shared/chapter-analysis'
import type { Chapter, ChapterOwner } from '../shared/library'
import { AnalysisRequestError, requestAnalysis } from './analysis-provider.ts'
import type { AnalysisInput, AnalysisResult } from './analysis-provider.ts'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import { reviewPositions } from './analysis-positions.ts'
import { selectedAnchor } from './text-anchor.ts'

type Connection = NonNullable<ModelConnection['current']>
type Prepared = {
  preview: AnalysisPreview
  owner: AnalysisOwner
  digest: string
  connection: Connection
  input: AnalysisInput
}
type BatchRow = {
  id: string
  revision: number
  createdAt: number
  model: string
  digest: string
  status: AnalysisBatch['status']
  failure: AnalysisFailure | null
  result: string | null
}

const digestOf = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex')
const changedDraft = '当前章或已保存版本发生变化，请重新分析。'

function readChapter(library: Library, owner: ChapterOwner): Chapter {
  const chapter = library.readChapter(owner.chapterId)
  if (chapter.workId !== owner.workId) throw new AnalysisUserError(changedDraft)
  return chapter
}

function confirmedChapter(library: Library, owner: AnalysisOwner) {
  const chapter = readChapter(library, owner)
  if (!library.isCurrentChapter(owner) || chapter.revision !== owner.revision) throw new AnalysisUserError(changedDraft)
  return chapter
}

export class ChapterAnalysis {
  private readonly file: string
  private readonly library: LibraryStore
  private readonly settings: ModelConnection
  private readonly changed: (owner: ChapterOwner) => void
  private db: Database.Database | undefined
  private prepared: Prepared | undefined
  private readonly requests = new Set<AbortController>()
  private readonly failedWrites = new Set<string>()
  private closed = false

  constructor(file: string, library: LibraryStore, settings: ModelConnection, changed: (owner: ChapterOwner) => void) {
    this.file = file
    this.library = library
    this.settings = settings
    this.changed = changed
  }

  prepare(owner: AnalysisOwner): Promise<AnalysisPreview | null> {
    this.prepared = undefined
    return this.library.using((library) => {
      const chapter = confirmedChapter(library, owner)
      if (!chapter.body.trim()) throw new AnalysisUserError('请先写下本章正文。')
      const connection = this.settings.current
      if (!connection) return null
      const characters = library.characters.list(owner.workId)
        .filter(({ name, aliases }) => [name, ...aliases].some((term) => term && chapter.body.includes(term)))
        .map(({ name, aliases }) => ({ name, aliases }))
      const preview = {
        id: randomUUID(), bookTitle: chapter.bookTitle, chapterTitle: chapter.chapterTitle, revision: chapter.revision,
        endpoint: connection.endpoint, model: connection.model, characterCount: characters.length,
      }
      this.prepared = { preview, owner, connection, digest: digestOf(chapter.body), input: { body: chapter.body, characters } }
      return preview
    })
  }

  cancel(id: string) {
    if (this.prepared?.preview.id === id) this.prepared = undefined
  }

  async start(id: string) {
    const prepared = this.prepared
    if (!prepared || prepared.preview.id !== id) throw new AnalysisUserError('这次发送确认已失效，请重新分析。')
    this.prepared = undefined
    const { owner, connection, digest, preview, input } = prepared
    if (connection !== this.settings.current) throw new AnalysisUserError('模型设置已变化，请重新确认发送范围。')
    const key = await this.settings.unlock(connection)
    return this.library.using((library) => {
      if (connection !== this.settings.current) throw new AnalysisUserError('模型设置已变化，请重新确认发送范围。')
      const chapter = confirmedChapter(library, owner)
      if (digestOf(chapter.body) !== digest || chapter.bookTitle !== preview.bookTitle ||
        chapter.chapterTitle !== preview.chapterTitle) throw new AnalysisUserError(changedDraft)
      const db = this.open()
      const running = db.prepare<[string, string, number, string], { id: string }>(`
        SELECT id FROM batches WHERE work_id = ? AND chapter_id = ? AND revision = ? AND digest = ? AND status = 'running'
      `).all(owner.workId, owner.chapterId, owner.revision, digest)
      if (running.some(({ id }) => !this.failedWrites.has(id))) {
        throw new AnalysisUserError('这一版正文正在分析，可在分析结果查看进度。')
      }
      try {
        db.prepare(`INSERT INTO batches (id, work_id, chapter_id, revision, digest, created_at, model, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'running')`)
          .run(id, owner.workId, owner.chapterId, owner.revision, digest, Date.now(), connection.model)
      } catch {
        throw new AnalysisUserError('分析批次无法保存在本机，请检查本机存储后重试。')
      }
      const controller = new AbortController()
      this.requests.add(controller)
      void this.run(db, id, owner, connection, key, input, controller)
      this.notify(owner)
    })
  }

  list(owner: ChapterOwner): Promise<AnalysisBatch[]> {
    return this.library.using((library) => {
      const { revision, body } = readChapter(library, owner)
      const digest = digestOf(body)
      return this.open().prepare<[string, string], BatchRow>(`
        SELECT id, revision, digest, created_at AS createdAt, model, status, failure, result
        FROM batches WHERE work_id = ? AND chapter_id = ? ORDER BY rowid DESC
      `).all(owner.workId, owner.chapterId).map((row) => {
        const batch = {
          id: row.id, revision: row.revision, model: row.model, createdAt: row.createdAt,
          stale: row.revision !== revision || row.digest !== digest,
        }
        if (this.failedWrites.has(row.id)) return { ...batch, status: 'failed', failure: 'local' }
        if (row.status === 'complete') {
          const { candidates, rejected } = JSON.parse(row.result!) as AnalysisResult
          const decisions = library.analysisDecisions(row.id)
          return { ...batch, status: row.status, rejected, candidates: candidates.map((candidate, index) => ({
            ...candidate, disposition: decisions.get(index),
          })) }
        }
        if (row.status === 'failed') return { ...batch, status: row.status, failure: row.failure! }
        return { ...batch, status: row.status }
      })
    })
  }

  private currentCandidate(library: Library, ref: AnalysisCandidateRef) {
    const chapter = confirmedChapter(library, ref)
    const batch = this.open().prepare<[string, string, string], Pick<BatchRow, 'digest' | 'revision' | 'result'>>(`
      SELECT digest, revision, result FROM batches WHERE id = ? AND work_id = ? AND chapter_id = ? AND status = 'complete'
    `).get(ref.batchId, ref.workId, ref.chapterId)
    if (!batch?.result || this.failedWrites.has(ref.batchId)) throw new AnalysisUserError('找不到本章的已完成分析。')
    if (batch.revision !== chapter.revision || batch.digest !== digestOf(chapter.body)) throw new AnalysisUserError(changedDraft)
    const candidate = (JSON.parse(batch.result) as AnalysisResult).candidates[ref.candidateIndex]
    if (!candidate) throw new AnalysisUserError('找不到这条候选。')
    return { chapter, candidate }
  }

  review(ref: AnalysisCandidateRef) {
    return this.library.using((library) => {
      const { chapter, candidate } = this.currentCandidate(library, ref)
      return { people: library.characters.list(ref.workId), positions: reviewPositions(chapter.body, candidate.quote) }
    })
  }

  decide(decision: AnalysisDecision) {
    return this.library.writeProtected((library) => library.decideAnalysis(decision, (previous) => {
      const { chapter, candidate } = this.currentCandidate(library, decision)
      if (decision.action === 'ignore') return null
      let anchor
      try {
        anchor = selectedAnchor(chapter, decision)
      } catch {
        throw new AnalysisUserError('原句选区无效，请重新选择出处。')
      }
      if (anchor.quote !== candidate.quote) throw new AnalysisUserError('所选文字与候选原句不一致，请重新选择出处。')
      return previous ? null : library.characters.acceptAnalysis(decision, anchor)
    }))
  }

  close() {
    this.closed = true
    this.prepared = undefined
    for (const request of this.requests) request.abort()
    this.db?.close()
  }

  private open() {
    if (this.closed) throw new AnalysisUserError('分析记录已关闭，请重新打开工作台。')
    if (this.db) return this.db
    let db: Database.Database | undefined
    try {
      db = new Database(this.file)
      db.exec(`
        CREATE TABLE IF NOT EXISTS batches (
          id TEXT PRIMARY KEY, work_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
          revision INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL, model TEXT NOT NULL,
          status TEXT NOT NULL, failure TEXT, result TEXT
        );
        CREATE INDEX IF NOT EXISTS batches_by_chapter ON batches (work_id, chapter_id);
        UPDATE batches SET status = 'interrupted' WHERE status = 'running';
      `)
      return this.db = db
    } catch {
      db?.close()
      throw new AnalysisUserError('无法打开本机分析记录，请检查本机存储后重试。')
    }
  }

  private async run(
    db: Database.Database, id: string, owner: ChapterOwner, connection: Connection,
    key: string, input: AnalysisInput, controller: AbortController,
  ) {
    let result: AnalysisResult | undefined
    let failure: AnalysisFailure | undefined
    try {
      result = await requestAnalysis(connection.endpoint, connection.model, key, input, controller.signal)
    } catch (error) {
      failure = error instanceof AnalysisRequestError ? error.kind : 'network'
    } finally {
      this.requests.delete(controller)
    }
    if (this.closed) return
    try {
      db.prepare('UPDATE batches SET status = ?, result = ?, failure = ? WHERE id = ?')
        .run(result ? 'complete' : 'failed', result ? JSON.stringify(result) : null, failure ?? null, id)
    } catch {
      this.failedWrites.add(id)
    }
    this.notify(owner)
  }

  private notify({ workId, chapterId }: ChapterOwner) {
    this.changed({ workId, chapterId })
  }
}
