import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import type { KnowledgeAcceptance, KnowledgeAutomation, KnowledgeBatch, KnowledgeDecision, KnowledgeOwner, KnowledgePlan, KnowledgePreview, KnowledgeQueue,
  KnowledgeRef, KnowledgeResult, KnowledgeState } from '../shared/chapter-knowledge'
import { AnalysisUserError } from './analysis-error.ts'
import { reviewPositions } from './analysis-positions.ts'
import { knowledgeMode } from '../shared/chapter-knowledge.ts'
import { requestKnowledge } from './analysis-provider.ts'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import type { ModelPurpose } from '../shared/model-catalog'
import { bodyDigest, selectedAnchor } from './text-anchor.ts'

type Connection = NonNullable<ModelConnection['current']>
type Task = { id: string; title: string; revision: number; digest: string; done: boolean }
type Prepared = { automatic?: boolean; preview: KnowledgePreview; plan: KnowledgePlan; tasks: Task[]; connection: Connection; library: Library }
type QueueRow = { id: string; status: KnowledgeQueue['status']; tasks: string; message: string | null }
type BatchRow = { id: string; revision: number; digest: string; model: string; status: KnowledgeBatch['status']; result: string | null }
const changed = '章节、已保存版本或发送范围有变化，请重新核对。'
const interrupted = '分析已中断。核对余下章节后可继续。'
const workflow = (plan: KnowledgePlan) => plan.mode === 'single' ? plan.workflow : undefined
const purpose = (plan: KnowledgePlan): ModelPurpose => workflow(plan)?.role ?? 'knowledge'

export class ChapterKnowledge {
  private readonly file: string
  private readonly store: LibraryStore
  private readonly settings: ModelConnection
  private db?: Database.Database
  private prepared?: Prepared
  private closed = false
  private readonly active = new Map<string, AbortController>()
  private readonly writeFailures = new Set<string>()

  constructor(file: string, store: LibraryStore, settings: ModelConnection) {
    this.file = file
    this.store = store
    this.settings = settings
  }

  private open() {
    if (this.closed) throw new AnalysisUserError('章节知识已关闭，请重新打开工作台。')
    if (this.db) return this.db
    const db = new Database(this.file)
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_batches (
          id TEXT PRIMARY KEY, work_id TEXT NOT NULL, chapter_id TEXT NOT NULL, revision INTEGER NOT NULL,
          digest TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, result TEXT
        );
        CREATE INDEX IF NOT EXISTS knowledge_batches_chapter ON knowledge_batches (work_id, chapter_id);
        CREATE TABLE IF NOT EXISTS knowledge_queues (
          work_id TEXT PRIMARY KEY, id TEXT NOT NULL, status TEXT NOT NULL, tasks TEXT NOT NULL, message TEXT
        );
        CREATE TABLE IF NOT EXISTS knowledge_auto_consent (
          work_id TEXT PRIMARY KEY NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS knowledge_auto_pending (
          work_id TEXT NOT NULL, chapter_id TEXT NOT NULL, task TEXT NOT NULL, PRIMARY KEY (work_id, chapter_id)
        );
        UPDATE knowledge_batches SET status = 'interrupted' WHERE status = 'running';
      `)
      db.prepare("UPDATE knowledge_queues SET status = 'paused', message = ? WHERE status = 'running'").run(interrupted)
      return this.db = db
    } catch (error) {
      db.close()
      throw error
    }
  }

  close() {
    this.closed = true
    this.prepared = undefined
    for (const request of this.active.values()) request.abort()
    this.db?.close()
  }

  private chapter(library: Library, owner: KnowledgeOwner, currentRevision?: number) {
    const chapter = library.readChapter(owner.chapterId)
    if (chapter.workId !== owner.workId || (currentRevision !== undefined &&
      (!library.isCurrentChapter(owner) || chapter.revision !== currentRevision))) throw new AnalysisUserError(changed)
    return chapter
  }

  private task(library: Library, workId: string, id: string): Task {
    const chapter = this.chapter(library, { workId, chapterId: id })
    if (!chapter.body.trim()) throw new AnalysisUserError(`「${chapter.chapterTitle}」没有已保存正文，请调整范围。`)
    return { id, title: chapter.chapterTitle, revision: chapter.revision, digest: bodyDigest(chapter.body), done: false }
  }

  private queue(workId: string) {
    return this.open().prepare<[string], QueueRow>('SELECT id, status, tasks, message FROM knowledge_queues WHERE work_id = ?').get(workId)
  }

  private tasks(queue: QueueRow): Task[] { return JSON.parse(queue.tasks) }

  private consent(workId: string) {
    return this.open().prepare<[string], { endpoint: string; model: string }>(
      'SELECT endpoint, model FROM knowledge_auto_consent WHERE work_id = ?').get(workId)
  }

  private allowed(workId: string, connection: KnowledgeAutomation['connection']) {
    const saved = this.consent(workId)
    return !!connection && !!saved && connection.endpoint === saved.endpoint && connection.model === saved.model
  }

  private automation(workId: string): KnowledgeAutomation {
    const current = this.settings.forTask('knowledge')
    const connection = current && { endpoint: current.endpoint, model: current.model }
    const pending = this.open().prepare<[string], { task: string }>('SELECT task FROM knowledge_auto_pending WHERE work_id = ? ORDER BY rowid')
      .all(workId).map(({ task }) => JSON.parse(task) as Task).map(({ id, title, revision }) => ({ id, title, revision }))
    return { enabled: this.allowed(workId, connection), connection, pending }
  }

  setAutomation(owner: KnowledgeOwner, consent: KnowledgeAutomation['connection'] | null) {
    return this.store.using((library) => {
      this.chapter(library, owner)
      const db = this.open()
      if (!consent) {
        db.transaction(() => {
          db.prepare('DELETE FROM knowledge_auto_consent WHERE work_id = ?').run(owner.workId)
          db.prepare('DELETE FROM knowledge_auto_pending WHERE work_id = ?').run(owner.workId)
        }).immediate()
        return
      }
      const connection = this.settings.forTask('knowledge')
      if (!connection || connection.endpoint !== consent.endpoint || connection.model !== consent.model) throw new AnalysisUserError(changed)
      db.prepare('INSERT OR REPLACE INTO knowledge_auto_consent VALUES (?, ?, ?)').run(owner.workId, consent.endpoint, consent.model)
    })
  }

  private pendingTask(workId: string, chapterId: string) {
    const row = this.open().prepare<[string, string], { task: string }>(
      'SELECT task FROM knowledge_auto_pending WHERE work_id = ? AND chapter_id = ?').get(workId, chapterId)
    return row && JSON.parse(row.task) as Task
  }

  async markedStatus(owner: KnowledgeOwner, status: string) {
    if (status !== 'done') {
      this.open().prepare('DELETE FROM knowledge_auto_pending WHERE work_id = ? AND chapter_id = ?').run(owner.workId, owner.chapterId)
      return
    }
    const queued = await this.store.using((library) => {
      if (!this.allowed(owner.workId, this.settings.forTask('knowledge'))) return false
      const chapter = this.chapter(library, owner)
      if (!chapter.body.trim()) return false
      const task = this.task(library, owner.workId, owner.chapterId)
      this.open().prepare('INSERT OR REPLACE INTO knowledge_auto_pending VALUES (?, ?, ?)')
        .run(owner.workId, owner.chapterId, JSON.stringify(task))
      return true
    })
    if (queued) await this.retryAutomation(owner, owner.chapterId)
  }

  async retryAutomation(owner: KnowledgeOwner, chapterId: string) {
    const connection = this.settings.forTask('knowledge')
    const prepared = await this.store.using((library) => {
      this.chapter(library, owner)
      const task = this.pendingTask(owner.workId, chapterId)
      if (!task || !connection || !this.allowed(owner.workId, connection)) return
      if (this.active.has(owner.workId)) throw new AnalysisUserError('本作正在分析，请等待当前请求结束。')
      const plan = { mode: 'single' as const, workId: owner.workId, chapterId, revision: task.revision }
      const bookTitle = this.chapter(library, plan).bookTitle
      const preview = { id: randomUUID(), bookTitle, endpoint: connection.endpoint, model: connection.model, chapters: [task] }
      return { plan, preview, tasks: [task], library, connection, automatic: true }
    })
    if (!prepared || !connection) return
    const key = await this.settings.unlock(connection)
    await this.store.using((library) => {
      if (library !== prepared.library || connection !== this.settings.forTask('knowledge') || !this.allowed(owner.workId, connection) || this.active.has(owner.workId)) return
      const task = this.pendingTask(owner.workId, chapterId)
      if (JSON.stringify(task) !== JSON.stringify(prepared.tasks[0]) ||
        JSON.stringify(task) !== JSON.stringify(this.task(library, owner.workId, chapterId))) {
        throw new AnalysisUserError('待处理版本已变化。请重新标记完章或从本章手动分析。')
      }
      if (!library.knowledgeChapters(owner.workId).some(({ id, eligible }) => id === chapterId && eligible)) {
        throw new AnalysisUserError('请先保存本章草稿。')
      }
      const controller = new AbortController()
      this.active.set(owner.workId, controller)
      void this.run(prepared, key, controller)
    })
  }

  private completed(workId: string, task: Task, model: string) {
    return this.open().prepare<[string, string, number, string, string]>(`
      SELECT 1 FROM knowledge_batches WHERE work_id = ? AND chapter_id = ? AND revision = ? AND digest = ? AND model = ?
      AND status = 'complete' AND COALESCE(json_extract(result, '$.workflow'), 0) = 0
    `).get(workId, task.id, task.revision, task.digest, model)
  }

  state(owner: KnowledgeOwner): Promise<KnowledgeState> {
    return this.store.using((library) => {
      const chapter = this.chapter(library, owner)
      const digest = bodyDigest(chapter.body)
      const queue = this.queue(owner.workId)
      const queueView = queue && { id: queue.id, status: this.writeFailures.has(queue.id) ? 'paused' as const : queue.status,
        ...(this.writeFailures.has(queue.id) ? { message: '无法写入本机进度，请重开后核对余下章节。' } : queue.message ? { message: queue.message } : {}),
        chapters: this.tasks(queue).map(({ id, title, done }) => ({ id, title, done })) }
      const batches = this.open().prepare<[string, string], BatchRow>(`
        SELECT id, revision, digest, model, status, result FROM knowledge_batches WHERE work_id = ? AND chapter_id = ? ORDER BY rowid DESC
      `).all(owner.workId, owner.chapterId).map((row): KnowledgeBatch => {
        const status = this.writeFailures.has(row.id) ? 'failed' : row.status
        const batch = { id: row.id, revision: row.revision, model: row.model, status, stale: row.revision !== chapter.revision || row.digest !== digest }
        if (status !== 'complete') return batch
        const { candidates, rejected } = JSON.parse(row.result!) as KnowledgeResult
        const decisions = library.knowledgeDecisions(row.id, owner.chapterId)
        return { ...batch, rejected, candidates: candidates.map((item, index) => ({ ...item, ...decisions.get(index) })) }
      })
      return { automation: this.automation(owner.workId), queue: queueView, chapters: library.knowledgeChapters(owner.workId), batches, running: this.active.has(owner.workId),
        summaries: library.summaries.list(owner.chapterId, chapter.chapterTitle, chapter) }
    })
  }

  prepare(plan: KnowledgePlan): Promise<KnowledgePreview | null> {
    this.prepared = undefined
    return this.store.using(async (library) => {
      const chapter = this.chapter(library, plan, plan.revision)
      const connection = this.settings.forTask(purpose(plan))
      if (connection && workflow(plan)) await this.settings.unlock(connection)
      if (!connection) return null
      const queue = this.queue(plan.workId)
      if (this.active.has(plan.workId) || queue?.status === 'running') throw new AnalysisUserError('本作正在分析，请等待当前请求结束。')
      let tasks
      if (plan.mode === 'resume') {
        if (!queue || queue.id !== plan.queueId || queue.status !== 'paused') throw new AnalysisUserError('这次批次已变化，请重新读取进度。')
        tasks = this.tasks(queue).filter((item) => !item.done).map(({ id }) => this.task(library, plan.workId, id))
      } else if (plan.mode === 'range') {
        if (queue?.status === 'paused') throw new AnalysisUserError('本作还有未完成的批次，请先继续该批次。')
        const directory = library.knowledgeChapters(plan.workId)
        const start = directory.findIndex(({ id }) => id === plan.first)
        const end = directory.findIndex(({ id }) => id === plan.last)
        if (start < 0 || end < start) throw new AnalysisUserError('请选择有效的起止章节。')
        if (end - start >= 50) throw new AnalysisUserError('每批最多 50 章，请缩小范围。')
        tasks = directory.slice(start, end + 1).map(({ id }) => this.task(library, plan.workId, id))
      } else {
        if (queue?.status === 'paused' && this.tasks(queue).some((item) => item.id === plan.chapterId)) {
          throw new AnalysisUserError('本章属于未完成批次，请从批次入口继续。')
        }
        tasks = [this.task(library, plan.workId, plan.chapterId)]
      }
      if (!tasks.length) throw new AnalysisUserError('该批次没有余下章节。')
      const preview = { id: randomUUID(), bookTitle: chapter.bookTitle, endpoint: connection.endpoint, model: connection.model,
        chapters: tasks.map(({ id, title, revision }) => ({ id, title, revision })) }
      this.prepared = { preview, plan, tasks, connection, library }
      return preview
    })
  }

  cancel(id: string) {
    if (this.prepared?.preview.id === id) this.prepared = undefined
  }

  async start(id: string) {
    const prepared = this.prepared
    if (!prepared || prepared.preview.id !== id) throw new AnalysisUserError('这次发送确认已失效。')
    this.prepared = undefined
    const { preview, plan, connection, tasks } = prepared
    const key = await this.settings.unlock(connection)
    await this.store.using((library) => {
      if (this.active.has(plan.workId) || library !== prepared.library || connection !== this.settings.forTask(purpose(plan)) ||
        this.chapter(library, plan, plan.revision).bookTitle !== preview.bookTitle) throw new AnalysisUserError(changed)
      for (const task of tasks) {
        if (JSON.stringify(task) !== JSON.stringify(this.task(library, plan.workId, task.id))) throw new AnalysisUserError(changed)
      }
      if (plan.mode === 'range') {
        const order = library.knowledgeChapters(plan.workId).map(({ id: chapterId }) => chapterId)
        if (JSON.stringify(order.slice(order.indexOf(plan.first), order.indexOf(plan.last) + 1)) !==
          JSON.stringify(tasks.map((task) => task.id))) throw new AnalysisUserError(changed)
      }
      const db = this.open()
      const queue = plan.mode === 'single' ? undefined : this.queue(plan.workId)
      let queueId: string | undefined
      if (plan.mode === 'range') {
        if (queue && queue.status !== 'complete') throw new AnalysisUserError(changed)
        queueId = id
        db.prepare(`INSERT INTO knowledge_queues VALUES (?, ?, 'running', ?, NULL)
          ON CONFLICT (work_id) DO UPDATE SET id = excluded.id, status = 'running', tasks = excluded.tasks, message = NULL`)
          .run(plan.workId, id, JSON.stringify(tasks))
      } else if (plan.mode === 'resume') {
        if (!queue || queue.id !== plan.queueId || queue.status !== 'paused') throw new AnalysisUserError(changed)
        const replacements = new Map(tasks.map((task) => [task.id, task]))
        const updated = this.tasks(queue).map((task) => task.done ? task : replacements.get(task.id)!)
        if (updated.some((task) => !task)) throw new AnalysisUserError(changed)
        queueId = queue.id
        db.prepare("UPDATE knowledge_queues SET status = 'running', tasks = ?, message = NULL WHERE id = ?")
          .run(JSON.stringify(updated), queueId)
      }
      const controller = new AbortController()
      this.active.set(plan.workId, controller)
      void this.run(prepared, key, controller, queueId)
    })
  }

  pause({ workId, queueId }: KnowledgeOwner & { queueId: string }) {
    this.pauseQueue(workId, queueId, '已暂停。正在处理的一章结束后可核对进度。')
  }

  private pauseQueue(workId: string, id: string, message: string) {
    this.open().prepare("UPDATE knowledge_queues SET status = 'paused', message = ? WHERE work_id = ? AND id = ? AND status = 'running'")
      .run(message, workId, id)
  }

  private async run({ plan, preview, tasks, connection, library, automatic }: Prepared, key: string, controller: AbortController, queueId?: string) {
    const { workId } = plan
    const context = workflow(plan)
    let batchId: string | undefined
    try {
      for (const task of tasks) {
        if (this.closed) return
        batchId = context ? preview.id : randomUUID()
        const id = batchId
        const pending = await this.store.using((current) => {
          if (this.closed || (queueId && this.queue(workId)?.status !== 'running')) return
          const chapter = this.chapter(current, { workId, chapterId: task.id })
          const pendingTask = automatic ? this.pendingTask(workId, task.id) : undefined
          if (current !== library || connection !== this.settings.forTask(purpose(plan)) || chapter.bookTitle !== preview.bookTitle ||
            chapter.chapterTitle !== task.title || chapter.revision !== task.revision || bodyDigest(chapter.body) !== task.digest ||
            (automatic ? !this.allowed(workId, connection) || JSON.stringify(pendingTask) !== JSON.stringify(task)
              : plan.mode === 'single' && !current.isCurrentChapter(plan))) throw new AnalysisUserError(changed)
          if (!context && this.completed(workId, task, connection.model)) return { reused: true } as const
          this.open().prepare("INSERT INTO knowledge_batches VALUES (?, ?, ?, ?, ?, ?, 'running', NULL)")
            .run(id, workId, task.id, task.revision, task.digest, connection.model)
          return { result: requestKnowledge(connection.endpoint, connection.model, key, chapter.body, controller.signal, context?.template).catch(() => undefined) }
        })
        if (!pending) return
        const result = pending.reused ? undefined : await pending.result
        if (this.closed) return
        const db = this.open()
        db.transaction(() => {
          if (!pending.reused) db.prepare("UPDATE knowledge_batches SET status = ?, result = ? WHERE id = ? AND status = 'running'")
            .run(result ? 'complete' : 'failed', result ? JSON.stringify(context ? { ...result, workflow: true } : result) : null, id)
          if (!context && (result || pending.reused)) db.prepare('DELETE FROM knowledge_auto_pending WHERE work_id = ? AND chapter_id = ? AND task = ?')
            .run(workId, task.id, JSON.stringify(task))
          if (!queueId) return
          if (!result && !pending.reused) {
            this.pauseQueue(workId, queueId, '当前章分析失败，核对余下章节后可重试。')
            return
          }
          const queue = this.queue(workId)!
          if (queue.id !== queueId) return
          const updated = this.tasks(queue).map((item) => item.id === task.id ? { ...item, done: true } : item)
          const complete = updated.every(({ done }) => done)
          db.prepare('UPDATE knowledge_queues SET tasks = ?, status = ?, message = ? WHERE id = ?')
            .run(JSON.stringify(updated), complete ? 'complete' : queue.status, complete ? null : queue.message, queueId)
        }).immediate()
        batchId = undefined
        if (!result && !pending.reused) return
      }
    } catch (error) {
      if (this.closed) return
      if (batchId) this.writeFailures.add(batchId)
      if (queueId) {
        try { this.pauseQueue(workId, queueId, error instanceof AnalysisUserError ? error.message : '无法处理当前章，请核对本机书库。') }
        catch { this.writeFailures.add(queueId) }
      }
    } finally {
      this.active.delete(workId)
    }
  }

  private candidate(library: Library, ref: KnowledgeRef) {
    const chapter = this.chapter(library, ref, ref.revision)
    const row = this.open().prepare<[string, string, string], BatchRow>(`
      SELECT revision, digest, result FROM knowledge_batches WHERE id = ? AND work_id = ? AND chapter_id = ? AND status = 'complete'
    `).get(ref.batchId, ref.workId, ref.chapterId)
    if (!row?.result || row.revision !== chapter.revision || row.digest !== bodyDigest(chapter.body)) throw new AnalysisUserError(changed)
    const item = (JSON.parse(row.result) as KnowledgeResult).candidates[ref.candidateIndex]
    if (!item) throw new AnalysisUserError('找不到这条候选。')
    return { chapter, item }
  }

  review(ref: KnowledgeRef) {
    return this.store.using((library) => {
      const { chapter, item } = this.candidate(library, ref)
      return { positions: reviewPositions(chapter.body, item.quote), people: library.characters.list(ref.workId), entries: library.world.list(ref.workId),
        clues: library.plot.records(ref.workId).filter(({ kind }) => kind === 'clue').map(({ id, name }) => ({ id, title: name })) }
    })
  }

  private validation(library: Library, decision: KnowledgeDecision) {
    const { chapter, item } = this.candidate(library, decision)
    if (decision.action === 'ignore') return { chapter }
    if (knowledgeMode(item.kind) !== knowledgeMode(decision.kind)) throw new AnalysisUserError('请按候选类别确认。')
    const anchor = selectedAnchor(chapter, decision)
    if (anchor.quote !== item.quote) throw new AnalysisUserError('所选文字与候选原句不一致，请重新选择出处。')
    return { chapter, anchor }
  }

  async confirmGroup(decisions: KnowledgeAcceptance[]) {
    const result = await this.store.writeProtected((library) => library.decideKnowledgeGroup(decisions, (item) => this.validation(library, item)))
    return { warning: result.dailyBackupWarning }
  }

  async decide(decision: KnowledgeDecision) {
    const { value, dailyBackupWarning } = await this.store.writeProtected((library) => library.decideKnowledge(decision, () => this.validation(library, decision)))
    return { disposition: value, warning: dailyBackupWarning }
  }
}
