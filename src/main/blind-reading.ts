import { randomUUID } from 'node:crypto'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import { AnalysisUserError } from './analysis-error.ts'
import { requestBlindReading } from './analysis-provider.ts'
import { blindFailure, blindPrompt, blindStale, readBlindScope, readBlindWrite } from '../shared/blind-reading.ts'
import type { BlindInput, BlindPreview, BlindReply } from '../shared/blind-reading'
import type { SavedSearchChapter } from '../shared/book-search'

type Connection = NonNullable<ModelConnection['current']>
type Session = {
  token: string; library: Library; workId: string; connection: Connection
  input: BlindInput; chapters: SavedSearchChapter[]; running?: AbortController; answered?: boolean
}

export class BlindReading {
  private session?: Session
  private readonly store: LibraryStore
  private readonly settings: ModelConnection

  constructor(store: LibraryStore, settings: ModelConnection) {
    this.store = store
    this.settings = settings
  }

  prepare(workId: string, value: unknown): Promise<BlindPreview> {
    return this.store.using((library) => {
      if (this.session) this.cancel(this.session.token)
      try {
        const scope = readBlindScope(value)
        const { input, chapters } = library.captureBlindReading(workId, scope)
        const connection = this.settings.forTask('qa')
        if (!connection) return { status: 'settings' }
        const token = randomUUID()
        this.session = { token, library, workId, connection, input, chapters }
        return { status: 'ready', token, endpoint: connection.endpoint, model: connection.model, prompt: blindPrompt, input }
      } catch (error) { throw new AnalysisUserError(error instanceof Error ? error.message : blindFailure) }
    })
  }

  private unchanged(library: Library, session: Session) {
    if (this.session !== session || library !== session.library || this.settings.forTask('qa') !== session.connection) return false
    try {
      const { chapters } = library.captureBlindReading(session.workId, session.input)
      return JSON.stringify(chapters) === JSON.stringify(session.chapters)
    } catch { return false }
  }

  async send(token: string): Promise<BlindReply> {
    const session = this.session
    if (!session || token !== session.token || session.running || session.answered) return { status: 'stale' }
    const controller = session.running = new AbortController()
    const { connection, input } = session
    try {
      const key = await this.settings.unlock(connection)
      const pending = await this.store.using((library) => this.unchanged(library, session)
        ? { result: requestBlindReading(connection.endpoint, connection.model, key, input, controller.signal) }
        : undefined)
      if (!pending) return { status: 'stale' }
      const content = await pending.result.catch(() => undefined)
      return await this.store.using((library) => {
        if (!this.unchanged(library, session)) return { status: 'stale' }
        if (!content) throw new AnalysisUserError(blindFailure)
        session.answered = true
        return { status: 'answered', content }
      })
    } catch {
      if (this.session !== session) return { status: 'stale' }
      throw new AnalysisUserError(blindFailure)
    } finally {
      session.running = undefined
      if (!session.answered && this.session === session) this.session = undefined
    }
  }

  async save(token: string, value: unknown) {
    const session = this.session
    if (!session?.answered || session.token !== token) throw new AnalysisUserError(blindStale)
    const { value: round } = await this.store.writeProtected((library) => {
      if (!this.unchanged(library, session)) throw new AnalysisUserError(blindStale)
      try {
        return library.saveBlindRound(session.workId, readBlindScope(session.input), session.chapters, readBlindWrite(value))
      } catch (error) { throw new AnalysisUserError(error instanceof Error ? error.message : blindFailure) }
    })
    this.cancel(token)
    return round
  }

  cancel(token: string) {
    if (this.session?.token !== token) return
    this.session.running?.abort()
    this.session = undefined
  }
}
