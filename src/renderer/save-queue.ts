import type { ChapterWrite, WriteResult } from '../shared/library'

export type SaveStatus = 'saved' | 'pending' | 'saving' | 'failed' | 'conflict'

export class SaveQueue {
  private readonly chapterId: string
  private readonly submit: (write: ChapterWrite) => Promise<WriteResult>
  private readonly changed: (status: SaveStatus) => void
  private draft: string
  private saved: string
  private revision: number
  private issue: 'failed' | 'conflict' | undefined
  private ambiguousWrite: ChapterWrite | undefined
  private composing = false
  private running: Promise<boolean> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private firstEdit: number | undefined
  private lastEdit = 0

  constructor(
    chapterId: string,
    initial: { body: string; revision: number },
    submit: (write: ChapterWrite) => Promise<WriteResult>,
    changed: (status: SaveStatus) => void,
  ) {
    this.chapterId = chapterId
    this.submit = submit
    this.changed = changed
    this.draft = this.saved = initial.body
    this.revision = initial.revision
  }

  get status(): SaveStatus {
    if (this.issue) return this.issue
    if (this.running) return 'saving'
    return this.draft === this.saved ? 'saved' : 'pending'
  }

  get savedRevision(): number {
    return this.revision
  }

  edit(body: string) {
    if (body === this.draft) return
    this.draft = body
    this.lastEdit = Date.now()
    this.firstEdit ??= this.lastEdit
    this.schedule()
    this.changed(this.status)
  }

  setComposing(composing: boolean) {
    this.composing = composing
    this.schedule()
  }

  flush(retry = false): Promise<boolean> {
    return this.startFlush(retry, false)
  }

  flushCompleted(): Promise<boolean> {
    // 调用方必须把组词候选留在输入框，队列中只保留已经上屏的文字。
    return this.startFlush(false, true)
  }

  private startFlush(retry: boolean, completedOnly: boolean): Promise<boolean> {
    if (this.running) return this.running
    if ((!completedOnly && this.composing) || this.issue === 'conflict' || (this.issue === 'failed' && !retry)) {
      return Promise.resolve(false)
    }
    if (this.status === 'saved') return Promise.resolve(true)

    this.issue = undefined
    this.stopTimer()
    this.running = Promise.resolve().then(() => this.drain(completedOnly)).finally(() => {
      this.running = undefined
      this.schedule()
      this.changed(this.status)
    })
    this.changed(this.status)
    return this.running
  }

  stopTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule() {
    this.stopTimer()
    if (this.status === 'saved') this.firstEdit = undefined
    if (this.composing || this.status !== 'pending' || this.firstEdit === undefined) return
    const due = Math.min(this.lastEdit + 500, this.firstEdit + 3000)
    this.timer = setTimeout(() => void this.flush(), Math.max(0, due - Date.now()))
  }

  private async drain(completedOnly: boolean): Promise<boolean> {
    while ((!this.composing || completedOnly) && (this.ambiguousWrite || this.draft !== this.saved)) {
      // 回执丢失时先确认原快照，再用确认后的修订号提交更新的草稿。
      const write = this.ambiguousWrite ?? {
        chapterId: this.chapterId, revision: this.revision, body: this.draft,
      }
      try {
        const result = await this.submit(write)
        if (result.kind === 'rolled-back') {
          // 若本次还没核对到旧修订，不能据此否定先前未收到回执的写入。
          if (result.baseConfirmed) this.ambiguousWrite = undefined
          this.issue = 'failed'
          return false
        }
        this.ambiguousWrite = undefined
        if (result.kind === 'conflict') {
          this.issue = 'conflict'
          return false
        }
        this.revision = result.revision
        this.saved = write.body
      } catch {
        this.ambiguousWrite = write
        this.issue = 'failed'
        return false
      }
    }
    return (!this.composing || completedOnly) && this.draft === this.saved
  }
}
