import { randomUUID } from 'node:crypto'
import type { Library } from './library'
import type { LibraryStore } from './library-store'
import type { ModelConnection } from './model-settings'
import { AnalysisUserError } from './analysis-error.ts'
import { AnalysisRequestError, requestStyle, requestWriting } from './analysis-provider.ts'
import { isUnicodeText, outlineLevels } from '../shared/library.ts'
import type { OutlineLevel } from '../shared/library'
import { perspectiveKnowledge } from '../shared/secret-knowledge.ts'
import { invalidConstraints, outlineNames, readWritingConstraints, staleWriting, writingFragment, writingTasks } from '../shared/writing-tools.ts'
import type {
  WritingAdoption, WritingApplied, WritingCatalog, WritingInput, WritingMaterial, WritingOption,
  WritingPreview, WritingRequest, WritingScope,
} from '../shared/writing-tools'
import { confirmStyle, readStyleDraft, styleInvalid, styleMaterials, stylePeopleLimit, styleUnavailable, styleVoices } from '../shared/style-profile.ts'
import type { StyleCandidate, StylePreview, StyleProfile } from '../shared/style-profile'
import { styleSources } from './style-profiles.ts'

type Connection = NonNullable<ModelConnection['current']>
type Prepared = { request: WritingRequest; preview: WritingPreview; connection: Connection }
type Session = { library: Library; scope: WritingScope; catalog: WritingCatalog; prepared?: Prepared;
  running?: AbortController; options?: WritingOption[]; applying?: boolean; used?: boolean; style?: StyleSession }
type StyleSession = { previous: StyleProfile | null; candidate?: StyleCandidate; running?: AbortController;
  prepared?: { preview: StylePreview; chapters: string[]; people: string[]; connection: Connection } }

function unavailable(): never { throw new AnalysisUserError(staleWriting) }
function styleStale(): never { throw new AnalysisUserError(styleUnavailable) }

function entries(library: Library, scope: WritingScope, title: string, outlines: WritingCatalog['outlines']) {
  const { workId, chapterId, body, revision } = scope
  const materials: WritingMaterial[] = []
  const add = (id: string, label: string, value: string) => { if (value.trim()) materials.push({ id, label, text: value }) }
  for (const person of library.characters.list(workId)) {
    const details = person.details ?? {}
    add('person:' + person.id, '人物 · ' + person.name,
      [person.name, ...person.aliases, person.notes, ...Object.values(details)].filter(Boolean).join('\n'))
  }
  for (const world of library.world.list(workId)) {
    add('world:' + world.id, '设定 · ' + world.name, [world.name, ...world.aliases, world.description].filter(Boolean).join('\n'))
  }
  for (const summary of library.summaries.list(chapterId, title, { body, revision })) {
    if (!summary.stale) add('summary:' + summary.id, '确认摘要 · ' + title, summary.text)
  }
  for (const level of outlineLevels) add('outline:' + level, outlineNames[level], outlines[level].body)
  return materials
}

export class WritingTools {
  private session?: Session
  private readonly store: LibraryStore
  private readonly settings: ModelConnection

  constructor(store: LibraryStore, settings: ModelConnection) {
    this.store = store
    this.settings = settings
  }

  private owned(id: string) {
    if (!this.session || this.session.catalog.id !== id) unavailable()
    return this.session
  }

  private current(library: Library, scope: WritingScope) {
    if (!library.isCurrentChapter(scope)) unavailable()
    const chapter = library.readChapter(scope.chapterId)
    if (chapter.workId !== scope.workId || chapter.volumeId !== scope.volumeId || chapter.revision !== scope.revision ||
        chapter.body !== scope.body || writingFragment(chapter.body, scope.start, scope.end) === undefined) unavailable()
    return chapter
  }

  private same(library: Library, session: Session) {
    if (this.session !== session || session.library !== library) unavailable()
    return this.current(library, session.scope)
  }

  private outlines(library: Library, scope: WritingScope): WritingCatalog['outlines'] {
    return {
      chapter: library.readOutline({ ...scope, level: 'chapter' }),
      volume: library.readOutline({ ...scope, level: 'volume' }),
      work: library.readOutline({ ...scope, level: 'work' }),
    }
  }

  open(scope: WritingScope): Promise<WritingCatalog> {
    return this.store.using((library) => {
      const chapter = this.current(library, scope)
      this.session?.running?.abort()
      this.session?.style?.running?.abort()
      const { chapterTitle } = chapter
      const outlines = this.outlines(library, scope)
      const service = this.settings.read('writing')
      const catalog = { id: randomUUID(), chapterTitle, original: scope.body.slice(scope.start, scope.end),
        materials: entries(library, scope, chapterTitle, outlines), outlines,
        service: service.hasKey ? { endpoint: service.endpoint, model: service.model } : null,
        roleplayReady: this.settings.read('roleplay').hasKey, styleReady: this.settings.read('style').hasKey,
        perspectiveOptions: library.secrets.catalog(scope.workId), styleVoices: styleVoices(library.webdav.styles.read(scope.workId)) }
      this.session = { library, scope, catalog }
      return catalog
    })
  }

  private input(library: Library, session: Session, request: WritingRequest): WritingInput {
    const { chapterTitle } = this.same(library, session)
    const { instruction, task } = request
    if (!Object.hasOwn(writingTasks, task) || instruction.length > 2000 || !isUnicodeText(instruction) || instruction.includes('\0') ||
        request.materials.length > 32 || new Set(request.materials).size !== request.materials.length || request.sources.length > 12) {
      throw new AnalysisUserError('请缩小资料范围，或将创作要求控制在 2000 字以内。')
    }
    const { catalog, scope } = session
    let constraints: WritingInput['constraints']
    if (task === 'unblock') {
      try { constraints = readWritingConstraints(request.constraints) }
      catch { throw new AnalysisUserError(invalidConstraints) }
    } else if (request.constraints !== undefined) unavailable()
    if (request.stylePeople !== undefined && task !== 'continue' && task !== 'polish') unavailable()
    if (task === 'dialogue' || task === 'roleplay') {
      const { perspective } = request
      const { chapters, people } = library.secrets.catalog(scope.workId)
      const chapter = chapters.find(({ id }) => id === perspective?.chapterId)
      const person = people.find(({ id }) => id === perspective?.personId)
      if (!perspective || !chapter || !person || request.materials.length || request.sources.length) {
        throw new AnalysisUserError('请为对话辅助选择本书的目标章和视角人物。')
      }
      const materials = perspectiveKnowledge(library.secrets.records(scope.workId), chapters, perspective)
      const input = { task, instruction, original: '', sources: [], materials,
        perspective: { chapter: chapter.title, person: person.title } }
      if (JSON.stringify(input).length > 30_000) throw new AnalysisUserError('已确认的知情内容超出发送上限，请缩短知情记录。')
      return input
    }
    if (request.perspective) unavailable()
    const fresh = entries(library, scope, chapterTitle, this.outlines(library, scope))
    const materials = request.materials.map((id) => {
      const old = catalog.materials.find((item) => item.id === id)
      const current = fresh.find((item) => item.id === id)
      if (!old || !current || current.text !== old.text || current.label !== old.label) unavailable()
      return { label: old.label, text: old.text }
    })
    const sources = request.sources.map((source) => {
      const found = library.bookSearchChapter(scope.workId, source.chapterId)
      if (!found || found.revision !== source.revision || !source.quote.trim() ||
          writingFragment(found.body, source.start, source.end) !== source.quote) unavailable()
      return { label: found.chapterTitle, text: source.quote }
    })
    const original = catalog.original
    if (!original.trim() && !sources.length &&
        (task === 'reverse' || task === 'expand' || task === 'polish' || task === 'continue')) {
      throw new AnalysisUserError('这项任务需要正文选段。请从正文选择一段，或通过全书检索加入原句。')
    }
    if (task === 'outline' && !instruction.trim() && !materials.length) {
      throw new AnalysisUserError('请选择用于生纲的设定资料，或填写创作要求。')
    }
    if (!constraints && !original.trim() && !instruction.trim() && !materials.length && !sources.length) {
      throw new AnalysisUserError('请选择原文或资料，也可以填写创作要求。')
    }
    const profile = request.stylePeople === undefined ? null : library.webdav.styles.read(scope.workId)
    let style: WritingInput['style']
    if (request.stylePeople !== undefined) {
      const ids = request.stylePeople
      if (!profile || ids.length > stylePeopleLimit || new Set(ids).size !== ids.length) styleStale()
      try { style = styleMaterials(profile, library.secrets.catalog(scope.workId).people, ids) } catch { styleStale() }
      if (!style.length) styleStale()
    }
    const input = { task, instruction, original, materials, sources, ...(style ? { style } : {}), ...(constraints ? { constraints } : {}) }
    if (JSON.stringify(input).length > 30_000) throw new AnalysisUserError('发送范围超过上限，请缩短选段或减少资料。')
    return input
  }

  prepare(request: WritingRequest): Promise<WritingPreview> {
    const session = this.owned(request.id)
    return this.store.using((library) => {
      if (session.running || session.applying || session.used) unavailable()
      session.prepared = undefined
      const input = this.input(library, session, request)
      const connection = this.settings.forTask(request.task === 'roleplay' ? 'roleplay' : 'writing')
      if (!connection) throw new AnalysisUserError('请先在模型设置中填写 HTTPS 服务和本机密钥。')
      const { endpoint, model } = connection
      const preview = { ...input, endpoint, model, token: randomUUID() }
      session.options = undefined
      session.prepared = { request, preview, connection }
      return preview
    })
  }

  async generate(id: string, token: string) {
    const session = this.owned(id)
    const { prepared } = session
    if (session.running || !prepared || token !== prepared.preview.token) unavailable()
    const { connection, request, preview } = prepared
    session.prepared = undefined
    const controller = new AbortController()
    session.running = controller
    try {
      const key = await this.settings.unlock(connection)
      const response = await this.store.using((library) => {
        const input = this.input(library, session, request)
        if (controller.signal.aborted || connection !== this.settings.forTask(request.task === 'roleplay' ? 'roleplay' : 'writing') ||
            JSON.stringify({ ...input, endpoint: connection.endpoint, model: connection.model, token }) !== JSON.stringify(preview)) unavailable()
        // 同步发起请求，再把等待网络的 Promise 交给书库队列之外的调用者。
        return { result: requestWriting(connection.endpoint, connection.model, key, input, controller.signal) }
      })
      const options = await response.result
      if (this.session !== session || controller.signal.aborted) unavailable()
      session.options = options
      return options
    } catch (error) {
      if (error instanceof AnalysisRequestError) {
        const message = error.kind === 'structure' ? '模型没有返回可读的候选。可以重新预览发送。' :
          '未能收到模型回复。可以继续写作，稍后重新预览发送。'
        throw new AnalysisUserError(message)
      }
      throw error
    } finally {
      session.running = undefined
    }
  }

  cancel(id: string) {
    const session = this.session
    if (session?.catalog.id !== id) return
    this.session = undefined
    session.running?.abort()
    session.style?.running?.abort()
  }

  styleState(id: string) {
    const session = this.owned(id)
    return this.store.using((library) => {
      this.same(library, session)
      const state = library.webdav.styles.state(session.scope.workId)
      session.style?.running?.abort()
      session.style = { previous: state.profile }
      return state
    })
  }

  stylePrepare(id: string, chapters: string[], people: string[]) {
    const session = this.owned(id)
    return this.store.using((library) => {
      this.same(library, session)
      const style = session.style
      if (!style || style.running) styleStale()
      style.prepared = style.candidate = undefined
      const { workId } = session.scope
      const input = library.webdav.styles.input(workId, chapters, people, library.secrets.catalog(workId).people)
      const connection = this.settings.forTask('style')
      if (!connection) throw new AnalysisUserError('请先在模型设置中填写 HTTPS 服务和本机密钥。')
      const { endpoint, model } = connection
      const preview = { ...input, endpoint, model, token: randomUUID() }
      style.prepared = { preview, chapters, people, connection }
      return preview
    })
  }

  async styleGenerate(id: string, token: string) {
    const session = this.owned(id)
    const style = session.style
    const prepared = style?.prepared
    if (!style || style.running || prepared?.preview.token !== token) styleStale()
    style.prepared = undefined
    const controller = new AbortController()
    style.running = controller
    const { connection, preview, chapters, people } = prepared
    try {
      const key = await this.settings.unlock(connection)
      const { result, samples } = await this.store.using((library) => {
        this.same(library, session)
        const { workId } = session.scope
        const { endpoint, model } = connection
        const input = library.webdav.styles.input(workId, chapters, people, library.secrets.catalog(workId).people)
        if (session.style !== style || controller.signal.aborted || connection !== this.settings.forTask('style') ||
          JSON.stringify({ ...input, endpoint, model, token }) !== JSON.stringify(preview)) styleStale()
        return { samples: styleSources(input), result: requestStyle(endpoint, model, key, input, controller.signal) }
      })
      const draft = await result
      if (this.session !== session || session.style !== style || controller.signal.aborted) styleStale()
      return style.candidate = { token, draft, samples }
    } catch (error) {
      if (error instanceof AnalysisRequestError) throw new AnalysisUserError(error.kind === 'structure'
        ? '模型没有返回有效的文风候选。可以重新预览发送。' : '未能收到模型回复。可以稍后重新预览发送。')
      throw error
    } finally { style.running = undefined }
  }

  styleSave(id: string, draft: unknown, token?: string) {
    const session = this.owned(id)
    return this.store.writeProtected((library) => {
      this.same(library, session)
      const style = session.style
      const { workId } = session.scope
      const profiles = library.webdav.styles
      const state = profiles.state(workId)
      if (!style || style.running || JSON.stringify(style.previous) !== JSON.stringify(state.profile)) styleStale()
      const candidate = token === undefined ? undefined : style.candidate
      if (token === undefined ? !state.profile : candidate?.token !== token) styleStale()
      const people = new Set(library.secrets.catalog(workId).people.map(({ id }) => id))
      let profile: StyleProfile
      try { profile = confirmStyle(readStyleDraft(draft, people), state.profile, candidate) }
      catch { throw new AnalysisUserError(styleInvalid) }
      const next = profiles.state(workId, profile)
      profiles.put(workId, profile)
      session.style = { previous: profile }
      return next
    })
  }

  async apply({ id, choice, destination }: WritingAdoption) {
    const session = this.owned(id)
    if (session.running || session.applying || session.used) unavailable()
    session.applying = true
    try {
      const result = await this.store.writeProtected((library): WritingApplied => {
        this.same(library, session)
        const { catalog, scope } = session
        let content: string | undefined
        if ('option' in choice) content = session.options?.[choice.option]?.text
        else {
          const level = choice.level
          const previous = catalog.outlines[level]
          const current = library.readOutline({ ...scope, level })
          if (current.revision !== previous.revision || current.body !== previous.body) unavailable()
          content = previous.body
        }
        const fragment = content === undefined ? undefined : writingFragment(content, choice.start, choice.end)
        if (!fragment?.trim()) throw new AnalysisUserError('请先选择要采用的候选片段。')
        if (destination === 'insert' || destination === 'replace') {
          const { end } = scope
          const start = destination === 'insert' ? end : scope.start
          if (destination === 'replace' && start === end) throw new AnalysisUserError('请先从正文选择要替换的选区。')
          if (scope.body.slice(start, end) === fragment) throw new AnalysisUserError('拟采用文字与原选区相同。')
          const source = 'level' in choice ? { level: choice.level, outline: catalog.outlines[choice.level] } : undefined
          const changed = library.adoptWriting(scope, destination, fragment, source)
          if (!changed) unavailable()
          return { type: 'chapter', ...changed }
        }
        if (!('option' in choice)) unavailable()
        const outline = library.adoptWritingOutline({ ...scope, level: destination }, catalog.outlines[destination], fragment)
        if (!outline) unavailable()
        return { type: 'outline', level: destination as OutlineLevel, outline }
      })
      session.used = true
      return result
    } finally {
      session.applying = false
    }
  }
}
