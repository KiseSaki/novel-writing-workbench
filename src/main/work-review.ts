import { randomUUID } from 'node:crypto'
import { readReviewFocus, readReviewScope, reviewRange } from '../shared/work-review.ts'
import type { ReviewInput, ReviewOwner, ReviewPreview, ReviewResponse, ReviewWrite } from '../shared/work-review'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import { AnalysisUserError } from './analysis-error.ts'
import { requestReview } from './analysis-provider.ts'
import type { ReviewAdvance } from '../shared/auto-review'
import type { WorkflowAudit } from '../shared/ai-workflows'

type Session = {
  token: string; library: Library; owner: ReviewOwner; input: ReviewInput
  connection: NonNullable<ModelConnection['current']>; running?: AbortController
}

const failure = 'AI 审稿未能完成。请检查模型连接，或缩小范围后重试。'

export class WorkReview {
  private session?: Session

  constructor(private readonly store: LibraryStore, private readonly settings: ModelConnection) {}

  private snapshot(library: Library, workId: string) {
    const snapshot = library.webdav.snapshot(workId, true)
    if (!snapshot) throw new AnalysisUserError('这部作品已找不到，请返回书架。')
    return snapshot
  }

  state(workId: string) {
    return this.store.using((library) => this.snapshot(library, workId))
  }

  automatic(workId?: string) {
    return this.store.using((library) => library.webdav.automatic.status(workId))
  }

  capture(workId: string, token: string) {
    return this.store.using((library) => library.webdav.automatic.capture(workId, token, () => this.snapshot(library, workId)))
  }

  advance(batch: ReviewAdvance) {
    return this.store.using((library) => library.webdav.automatic.advance(batch, () =>
      new Set(library.webdav.reviewInput(batch.workId, { kind: 'work' }).chapters.map(({ id }) => id))))
  }

  pause(workId: string, paused: boolean) {
    return this.store.using((library) => library.webdav.automatic.pause(workId, paused))
  }

  async save(workId: string, write: ReviewWrite) {
    const { dailyBackupWarning } = await this.store.writeProtected((library) => library.webdav.saveReview(workId, write))
    return { warning: dailyBackupWarning }
  }

  private captured(library: Library, { workId, scope, workflow, focus }: ReviewOwner): ReviewInput {
    const input = library.webdav.reviewInput(workId, scope.kind === 'range' ? { kind: 'work' } : scope)
    if (scope.kind === 'range') {
      return { chapters: reviewRange(input.chapters, scope), focus }
    }
    if (workflow) {
      if (scope.kind !== 'chapter') throw new AnalysisUserError('请选择工作流预览中的章节。')
      const chapter = library.readChapter(scope.id)
      const owner = { workId, chapterId: scope.id }
      if (!library.isCurrentChapter(owner) || chapter.revision !== workflow.revision ||
        workflow.accepted.some(({ quote }) => !quote || !chapter.body.includes(quote))) {
        throw new AnalysisUserError('已保存正文有变化，请重新预览工作流。')
      }
    }
    return input
  }

  prepare(workId: string, rawScope: unknown, workflow?: WorkflowAudit, rawFocus?: unknown): Promise<ReviewPreview> {
    const scope = readReviewScope(rawScope)
    if ((scope.kind === 'range') !== (rawFocus !== undefined) || workflow && rawFocus !== undefined) {
      throw new AnalysisUserError('审查范围失效，请重新打开作品审查。')
    }
    const owner = { workId, scope, workflow, focus: rawFocus === undefined ? undefined : readReviewFocus(rawFocus) }
    return this.store.using(async (library) => {
      if (this.session) this.cancel(this.session.token)
      const input = this.captured(library, owner)
      if (!input.chapters.some(({ body }) => body.trim())) return { status: 'empty' }
      const connection = this.settings.forTask(workflow?.role ?? 'review')
      if (!connection || workflow && !await this.settings.unlock(connection).then(() => true, () => false)) return { status: 'settings' }
      const token = randomUUID()
      this.session = { token, library, owner, input, connection }
      return { status: 'ready', token, endpoint: connection.endpoint, model: connection.model, input }
    })
  }

  private current(session: Session, library: Library) {
    const { owner, input, connection } = session
    return this.session === session && session.library === library && connection === this.settings.forTask(owner.workflow?.role ?? 'review') &&
      JSON.stringify(input) === JSON.stringify(this.captured(library, owner))
  }

  async send(token: string): Promise<ReviewResponse> {
    const session = this.session
    if (session?.token !== token || session.running) return { status: 'stale' }
    const controller = new AbortController()
    session.running = controller
    try {
      const { connection, input } = session
      const key = await this.settings.unlock(connection)
      const pending = await this.store.using((library) => this.current(session, library) ?
        { result: requestReview(connection.endpoint, connection.model, key, input, controller.signal, session.owner.workflow) } : undefined)
      if (!pending) return { status: 'stale' }
      const answer = await pending.result
      return await this.store.using((library) => this.current(session, library) ? answer : { status: 'stale' })
    } catch {
      if (this.session !== session) return { status: 'stale' }
      throw new AnalysisUserError(failure)
    } finally {
      if (this.session === session) this.session = undefined
    }
  }

  cancel(token: string) {
    if (this.session?.token !== token) return
    this.session.running?.abort()
    this.session = undefined
  }
}
