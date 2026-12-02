import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type {
  ChapterRevision, ChapterWrite, ImportedDraft, ImportPreview, OutlineWrite, RestorePreview, RollbackResult, WriteResult,
} from '../shared/library'
import { localDate } from '../shared/writing-calendar.ts'
import { readDraft } from './draft-import.ts'
import { hasSqliteSidecars, independentTarget, pathKey } from './file-target.ts'
import { Library } from './library.ts'
import { inspectLibrary, inspectLibraryFile, upgradeLegacyLibrary } from './library-schema.ts'

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const dailyPattern = /^\d{4}-\d{2}-\d{2}\.sqlite$/u
const digestPattern = /^[0-9a-f]{64}$/u

interface RestoreMarker {
  id: string
  original: string
  confirmed: string
  protection: string
  copy?: RecoveryCopy
}

interface RecoveryCopy {
  id: string
  digest: string
}

type RecoveryMarker = RestoreMarker | { copy: RecoveryCopy }

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function discard(file: string) {
  try {
    unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[书库文件清理失败]', file, error)
  }
}

function syncFile(file: string) {
  const fd = openSync(file, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function hasWalHeader(file: string) {
  // SQLite 文件头的第 18、19 字节分别记录写入与读取格式，值 2 表示 WAL。
  const mode = Buffer.alloc(2)
  const fd = openSync(file, 'r')
  try {
    return readSync(fd, mode, 0, mode.length, 18) === mode.length && mode[0] === 2 && mode[1] === 2
  } finally {
    closeSync(fd)
  }
}

async function checkedBackup(backup: (file: string) => Promise<unknown>, staging: string) {
  await backup(staging)
  const inspection = inspectLibraryFile(staging)
  syncFile(staging)
  return inspection
}

function snapshotDigest(file: string) {
  if (!lstatSync(file).isFile() || hasSqliteSidecars(file)) throw new Error('快照不再是独立的单文件。')
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(256 * 1024)
    let read: number
    while ((read = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, read))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function assertConfirmedSnapshot(file: string, expected: string) {
  try {
    if (snapshotDigest(file) !== expected) throw new Error('快照内容与预览不一致。')
  } catch (error) {
    throw new Error('已预览的书库副本发生变化，请重新选择备份。', { cause: error })
  }
}

function inspectDailyBackup(file: string) {
  if (!lstatSync(file).isFile() || hasSqliteSidecars(file) || hasWalHeader(file)) {
    throw new Error('日备份不是独立的单文件快照。')
  }
  inspectLibraryFile(file)
}

async function publishBackup(
  backup: (file: string) => Promise<unknown>, target: string, stillAllowed: () => boolean,
) {
  const staging = path.join(path.dirname(target), `.backup-${randomUUID()}.tmp`)
  try {
    await checkedBackup(backup, staging)
    if (!stillAllowed() || hasSqliteSidecars(target)) throw new Error('备份目标已变化或有 SQLite 辅助文件。')
    renameSync(staging, target)
  } finally {
    discard(staging)
  }
}

export class RecoveryRequired extends Error {
  readonly activePath: string
  readonly backupPath: string | undefined
  readonly confirmCopy: (() => void) | undefined

  constructor(activePath: string, backup: { file: string; confirm: () => void } | undefined, cause: unknown) {
    super(backup
      ? `请先点击「确认使用此保护副本」。应用退出后，移开原库及其辅助文件并留存，再将下方保护副本复制为活动书库，重新启动。\n\n保护副本：${backup.file}\n活动书库：${activePath}\n\n${message(cause)}`
      : `活动书库无法打开，未找到可验证的保护副本。请保留当前书库文件。\n\n活动书库：${activePath}\n\n${message(cause)}`,
    { cause })
    this.activePath = activePath
    this.backupPath = backup?.file
    this.confirmCopy = backup?.confirm
  }
}

export class LibraryStore {
  readonly dbPath: string
  readonly dailyDir: string
  readonly migrationDir: string
  readonly recoveryDir: string
  readonly markerPath: string
  private current: Library | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private restoring = false
  private dailyAttempt: { date: string; warning?: string } | undefined
  private staged: { id: string; digest: string } | undefined
  private stagedImport: ImportPreview | undefined
  private readonly now: () => Date
  private readonly replace: typeof renameSync

  constructor(dataDir: string, options: { now?: () => Date; replace?: typeof renameSync } = {}) {
    const directory = realpathSync.native(dataDir)
    this.dbPath = path.join(directory, 'library.sqlite')
    this.dailyDir = path.join(directory, 'backups', 'daily')
    this.migrationDir = path.join(directory, 'backups', 'before-migration')
    this.recoveryDir = path.join(directory, 'backups', 'before-restore')
    this.markerPath = path.join(directory, 'restore-in-progress')
    this.now = options.now ?? (() => new Date())
    this.replace = options.replace ?? renameSync
  }

  async open() {
    const interrupted = Boolean(lstatSync(this.markerPath, { throwIfNoEntry: false }))
    const marker = interrupted ? this.readMarker() : undefined
    try {
      if (lstatSync(this.dbPath, { throwIfNoEntry: false }) || interrupted || hasSqliteSidecars(this.dbPath)) {
        const db = new Database(this.dbPath, { fileMustExist: true })
        try {
          const inspection = inspectLibrary(db)
          if (interrupted) {
            if (!marker) throw new Error('恢复记录无法验证。')
            const actual = snapshotDigest(this.dbPath)
            const automatic = 'id' in marker ? [marker.original, marker.confirmed, marker.protection] : []
            if (actual !== marker.copy?.digest && !automatic.includes(actual)) {
              throw new Error('中断后活动书库与恢复记录不符。')
            }
          }
          if (inspection.legacy) {
            const backupPath = this.protectionPath(this.migrationDir)
            await publishBackup(db.backup.bind(db), backupPath, () => !lstatSync(backupPath, { throwIfNoEntry: false }))
            db.pragma('synchronous = FULL')
            upgradeLegacyLibrary(db)
          }
          this.current = new Library(db)
          if (marker) {
            this.clearMarker()
            if ('id' in marker) discard(this.stagingPath(marker.id))
          }
        } catch (error) {
          if (db.open) db.close()
          this.current = undefined
          throw error
        }
      } else {
        this.current = new Library(this.dbPath)
      }
    } catch (error) {
      if (interrupted) throw this.recoveryRequired(error)
      throw new Error(`无法安全打开书库。\n${this.dbPath}\n${message(error)}`, { cause: error })
    }
    return this.current
  }

  close() {
    this.cancelRestore()
    this.stagedImport = undefined
    this.current?.close()
    this.current = undefined
  }

  private enqueue<T>(action: () => T | Promise<T>): Promise<T> {
    const pending = this.queue.then(action)
    this.queue = pending.catch(() => {})
    return pending
  }

  using<T>(action: (library: Library) => T | Promise<T>): Promise<T> {
    if (this.restoring) return Promise.reject(new Error('正在恢复书库，请稍候。'))
    return this.enqueue(() => {
      if (!this.current) throw this.recoveryRequired(new Error('书库连接尚未打开。'))
      return action(this.current)
    })
  }

  save(write: ChapterWrite): Promise<WriteResult> {
    return this.using(async (library) => {
      await this.protectDailyWrite(library, () => library.willChangeChapter(write))
      const result = library.saveChapter(write, this.now())
      const dailyBackupWarning = this.dailyAttempt?.warning
      return dailyBackupWarning ? { ...result, dailyBackupWarning } : result
    })
  }

  readWorkOverview(workId: string) {
    return this.using((library) => library.readWorkOverview(workId, localDate(this.now())))
  }

  saveOutline(write: OutlineWrite): Promise<WriteResult> {
    return this.using(async (library) => {
      await this.protectDailyWrite(library, () => library.willChangeOutline(write))
      const result = library.saveOutline(write)
      const dailyBackupWarning = this.dailyAttempt?.warning
      return dailyBackupWarning ? { ...result, dailyBackupWarning } : result
    })
  }

  writeCharacters<T>(write: (characters: Library['characters']) => T) {
    return this.writeProtected((library) => write(library.characters))
  }

  writeProtected<T>(write: (library: Library) => T) {
    return this.using(async (library) => {
      await this.protectDailyWrite(library)
      const value = write(library)
      return { value, dailyBackupWarning: this.dailyAttempt?.warning }
    })
  }

  stageImport(file: string): Promise<ImportPreview> {
    return this.using(async () => {
      this.stagedImport = undefined
      const draft = await readDraft(file)
      const preview = { ...draft, id: randomUUID() }
      this.stagedImport = preview
      return preview
    })
  }

  cancelImport(id: string): Promise<void> {
    return this.using(() => {
      if (this.stagedImport?.id === id) this.stagedImport = undefined
    })
  }

  confirmImport(id: string, bookTitle: string): Promise<ImportedDraft> {
    return this.using(async (library) => {
      const preview = this.stagedImport
      if (!preview || preview.id !== id) throw new Error('该旧稿预览已失效，请重新选择文件。')
      await this.protectDailyWrite(library)
      const desk = library.importWork(id, bookTitle, preview.chapters)
      this.stagedImport = undefined
      return { desk, dailyBackupWarning: this.dailyAttempt?.warning }
    })
  }

  rollbackChapter(write: ChapterRevision & { versionId: string }): Promise<RollbackResult> {
    return this.using(async (library) => {
      await this.protectDailyWrite(library, () => library.willRollback(write))
      const result = library.rollbackChapter(write)
      const warning = this.dailyAttempt?.warning
      return result.kind === 'saved' && warning ? { ...result, dailyBackupWarning: warning } : result
    })
  }

  private async protectDailyWrite(library: Library, willWrite?: () => boolean) {
    const today = localDate(this.now())
    if (this.dailyAttempt?.date === today || (willWrite && !willWrite())) return
    this.dailyAttempt = { date: today }
    try {
      await this.dailyBackup(library, today)
    } catch (error) {
      this.dailyAttempt.warning = '今日的书库备份未能正常完成，可尝试手动备份。'
      console.warn('[日备份失败]', error)
    }
  }

  private async dailyBackup(library: Library, today: string) {
    mkdirSync(this.dailyDir, { recursive: true })
    const todayName = `${today}.sqlite`
    const target = path.join(this.dailyDir, todayName)
    if (lstatSync(target, { throwIfNoEntry: false })) {
      inspectDailyBackup(target)
    } else {
      await publishBackup(library.backup.bind(library), target, () => !lstatSync(target, { throwIfNoEntry: false }))
    }
    const names = readdirSync(this.dailyDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && dailyPattern.test(entry.name)).map((entry) => entry.name).sort().reverse()
    if (names.length <= 7) return

    let successful = 0
    for (const name of names) {
      const file = path.join(this.dailyDir, name)
      if (name !== todayName) {
        try {
          inspectDailyBackup(file)
        } catch (error) {
          console.warn('[日备份轮换跳过不可用快照]', file, error)
          continue
        }
      }
      // 只有可读、完整的快照计入保留名额。保留不可用的文件供排查。
      if (++successful > 7) unlinkSync(file)
    }
  }

  manualBackup(selectedPath: string) {
    return this.using(async (library) => {
      const destination = independentTarget(this.dbPath, selectedPath)
      if (!destination || path.extname(destination.target).toLowerCase() !== '.sqlite' ||
          pathKey(destination.target).startsWith(pathKey(path.join(path.dirname(this.dbPath), 'backups') + path.sep))) {
        throw new Error('请选择独立的 .sqlite 文件，应用备份目录由书库管理。')
      }
      await publishBackup(library.backup.bind(library), destination.target, destination.unchanged)
      return destination.target
    })
  }

  async stageRestore(selectedPath: string): Promise<RestorePreview> {
    this.cancelRestore()
    const source = independentTarget(this.dbPath, selectedPath)
    if (!source || hasSqliteSidecars(source.target)) throw new Error('请选择独立的单文件书库快照。')
    const original = statSync(source.target)
    const id = randomUUID()
    const staging = this.stagingPath(id)
    try {
      if (hasWalHeader(source.target)) throw new Error('请选择使用回滚日志格式的单文件书库快照。')
      const db = new Database(source.target, { readonly: true, fileMustExist: true })
      let legacy: boolean
      try {
        inspectLibrary(db)
        legacy = (await checkedBackup(db.backup.bind(db), staging)).legacy
      } finally {
        db.close()
      }
      const latest = statSync(source.target)
      if (!source.unchanged() || latest.mtimeMs !== original.mtimeMs || latest.size !== original.size ||
          hasSqliteSidecars(source.target)) throw new Error('备份文件在预览时发生变化，请重新选择。')
      const stagedCopy = new Database(staging, { fileMustExist: true })
      try {
        stagedCopy.pragma('synchronous = FULL')
        if (legacy) upgradeLegacyLibrary(stagedCopy)
        stagedCopy.pragma('foreign_keys = ON')
        stagedCopy.pragma('secure_delete = ON')
        // 书稿与账本恢复后，当前连接的同步授权由作者重新确认。
        stagedCopy.exec('DELETE FROM auto_review_queue; UPDATE webdav_work_preferences SET automatic = 0; DELETE FROM income_consent')
      } finally {
        stagedCopy.close()
      }
      syncFile(staging)
      // 预览数据和指纹取自同一份字节，迁移后的副本才是用户要确认的书库。
      const bytes = readFileSync(staging)
      const snapshot = new Database(bytes, { readonly: true })
      try {
        const preview = inspectLibrary(snapshot)
        if (preview.legacy) throw new Error('暂存书库仍是旧版本。')
        this.staged = { id, digest: createHash('sha256').update(bytes).digest('hex') }
        return {
          id, name: path.basename(source.target), modifiedAt: original.mtimeMs,
          works: preview.works, chapters: preview.chapters,
        }
      } finally {
        snapshot.close()
      }
    } catch (error) {
      discard(staging)
      throw new Error(`无法使用这份备份：${message(error)}`, { cause: error })
    }
  }

  cancelRestore(id?: string) {
    if (!this.staged || (id && this.staged.id !== id)) return
    discard(this.stagingPath(this.staged.id))
    this.staged = undefined
  }

  async restore(id: string) {
    const staged = this.staged
    if (this.restoring || id !== staged?.id) throw new Error('请重新选择要恢复的书库备份。')
    this.restoring = true
    this.staged = undefined
    try {
      return await this.enqueue(async () => {
        if (!this.current) throw this.recoveryRequired(new Error('书库连接尚未打开。'))
        return await this.replaceLibrary(this.current, id, staged.digest)
      })
    } finally {
      this.restoring = false
      discard(this.stagingPath(id))
    }
  }

  private async replaceLibrary(library: Library, id: string, digest: string) {
    const staging = this.stagingPath(id)
    assertConfirmedSnapshot(staging, digest)
    const backupPath = this.protectionPath(this.recoveryDir, id)
    await publishBackup((file) => library.backup(file, true), backupPath, () => !lstatSync(backupPath, { throwIfNoEntry: false }))
    assertConfirmedSnapshot(staging, digest)
    const marker = { id, original: snapshotDigest(this.dbPath), confirmed: digest, protection: snapshotDigest(backupPath) }
    this.writeMarker(marker)
    let replaced = false
    try {
      library.close()
      this.current = undefined
      if (hasSqliteSidecars(this.dbPath)) throw new Error('活动书库仍有 SQLite 辅助文件。')
      this.replace(staging, this.dbPath)
      replaced = true
      // 校验实际换入的文件。即使暂存路径在更名边界发生变化，也会走原库回退。
      assertConfirmedSnapshot(this.dbPath, digest)
      this.current = this.reopen()
      // 读出书桌后先清除恢复记录，再允许应用修改最近位置或正文。
      const desk = this.current.openRecent({ remember: false })
      this.clearMarker()
      this.stagedImport = undefined
      return { desk, backupPath }
    } catch (error) {
      if (replaced) {
        this.current?.close()
        this.current = undefined
      }
      try {
        if (!this.current && !replaced) this.current = this.reopen()
        if (!this.current) {
          discard(staging)
          // 逐字节找回已验证的保护副本，使中断后也能核对刚换回的内容。
          copyFileSync(backupPath, staging)
          if (snapshotDigest(staging) !== marker.protection) throw new Error('恢复前副本发生变化。')
          syncFile(staging)
          if (hasSqliteSidecars(this.dbPath)) throw new Error('无法安全替换带有 SQLite 辅助文件的活动库。')
          this.replace(staging, this.dbPath)
          if (snapshotDigest(this.dbPath) !== marker.protection) throw new Error('换回的保护副本发生变化。')
          this.current = this.reopen()
        }
        this.clearMarker()
      } catch (recoveryError) {
        this.current?.close()
        this.current = undefined
        throw this.recoveryRequired(recoveryError)
      }
      throw new Error(`恢复未完成，原书库已保留。\n${message(error)}`, { cause: error })
    }
  }

  private reopen() {
    const db = new Database(this.dbPath, { fileMustExist: true })
    try {
      inspectLibrary(db)
      return new Library(db)
    } catch (error) {
      if (db.open) db.close()
      throw error
    }
  }

  private protectionPath(directory: string, id: string = randomUUID()) {
    mkdirSync(directory, { recursive: true })
    return path.join(directory, `${id}.sqlite`)
  }

  private stagingPath(id: string) {
    return path.join(path.dirname(this.dbPath), `.restore-${id}.sqlite`)
  }

  private writeMarker(marker: RecoveryMarker) {
    const temporary = `${this.markerPath}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(marker), { encoding: 'utf8', flag: 'wx' })
      syncFile(temporary)
      renameSync(temporary, this.markerPath)
    } finally {
      discard(temporary)
    }
  }

  private clearMarker() {
    try {
      unlinkSync(this.markerPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  private readMarker(): RecoveryMarker | undefined {
    try {
      const marker = JSON.parse(readFileSync(this.markerPath, 'utf8')) as Partial<RestoreMarker> | null
      if (!marker || typeof marker !== 'object') return
      const copy = marker.copy
      const validCopy = copy && typeof copy.id === 'string' && idPattern.test(copy.id) &&
        typeof copy.digest === 'string' && digestPattern.test(copy.digest) ? { id: copy.id, digest: copy.digest } : undefined
      if (typeof marker.id === 'string' && idPattern.test(marker.id) &&
          typeof marker.original === 'string' && digestPattern.test(marker.original) &&
          typeof marker.confirmed === 'string' && digestPattern.test(marker.confirmed) &&
          typeof marker.protection === 'string' && digestPattern.test(marker.protection)) {
        return { id: marker.id, original: marker.original, confirmed: marker.confirmed, protection: marker.protection, copy: validCopy }
      }
      if (!('id' in marker) && validCopy) return { copy: validCopy }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[无法读取恢复标记]', error)
    }
  }

  private recoveryRequired(cause: unknown) {
    const marker = this.readMarker()
    const attempt = marker && 'id' in marker ? marker : undefined
    const preferred = new Set([attempt?.id, marker?.copy?.id].filter((id) => id !== undefined))
    try {
      const older = readdirSync(this.recoveryDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite'))
        .map(({ name }) => ({ id: path.basename(name, '.sqlite'), time: lstatSync(path.join(this.recoveryDir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
        .filter(({ id }) => idPattern.test(id))
        .sort((a, b) => b.time - a.time)
      for (const { id } of older) preferred.add(id)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[无法读取恢复前副本目录]', error)
    }
    for (const id of preferred) {
      const file = path.join(this.recoveryDir, `${id}.sqlite`)
      try {
        const digest = snapshotDigest(file)
        inspectLibraryFile(file)
        if (snapshotDigest(file) !== digest || (id === attempt?.id && digest !== attempt.protection) ||
            (id === marker?.copy?.id && digest !== marker.copy.digest)) {
          throw new Error('恢复前副本与中断记录不符。')
        }
        // 只在作者确认具体副本后登记摘要。再次启动仍验证活动文件的实际内容。
        const confirm = () => {
          if (snapshotDigest(file) !== digest || JSON.stringify(this.readMarker()) !== JSON.stringify(marker)) {
            throw new Error('保护副本或恢复记录已变化，请重新启动并选择。')
          }
          if (id === attempt?.id || id === marker?.copy?.id) return
          this.writeMarker({ ...attempt, copy: { id, digest } })
        }
        return new RecoveryRequired(this.dbPath, { file, confirm }, cause)
      } catch (error) {
        console.warn('[恢复前副本无法验证]', error)
      }
    }
    return new RecoveryRequired(this.dbPath, undefined, cause)
  }
}
