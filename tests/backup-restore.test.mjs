import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore, RecoveryRequired } from '../src/main/library-store.ts'

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'workbench-backup-'))
  const stores = []
  t.after(async () => {
    for (const store of stores) store.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })
  return {
    directory,
    store(options) {
      const store = new LibraryStore(directory, options)
      stores.push(store)
      return store
    },
  }
}

function inspect(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
    return {
      version: db.pragma('user_version', { simple: true }),
      id: db.pragma('application_id', { simple: true }),
      rows: db.prepare(`
        SELECT w.id AS workId, w.title AS book, v.id AS volumeId, v.title AS volume, v.sort_order AS volumeOrder,
          c.id, c.title AS chapter, c.sort_order AS chapterOrder, c.body, c.revision, c.updated_at AS updatedAt,
          p.selection_start AS selectionStart, p.selection_end AS selectionEnd, p.scroll_top AS scrollTop
        FROM chapters c JOIN volumes v ON c.volume_id = v.id JOIN works w ON w.id = v.work_id
        LEFT JOIN chapter_positions p ON p.chapter_id = c.id
        ORDER BY w.rowid, v.sort_order, c.sort_order
      `).all(),
      recent: db.prepare('SELECT work_id, chapter_id FROM work_recents JOIN library_recent USING(work_id)').all(),
    }
  } finally {
    db.close()
  }
}

function hash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

async function createWork(store) {
  const library = await store.open()
  return library.createWork({ bookTitle: '南埠夜航', volumeTitle: '回潮卷', chapterTitle: '借灯' }).chapter
}

function day(date) {
  return new Date(2026, 10, date, 23, 50)
}

test('A2 只在首次实际改稿前快照，跨日轮换，日备份故障仍能写作', async (t) => {
  const fixture = sandbox(t)
  let now = day(1)
  let store = fixture.store({ now: () => now })
  const { chapterId } = await createWork(store)
  assert.deepEqual(await store.save({ chapterId, revision: 0, body: '' }), { kind: 'saved', revision: 0 })
  assert.deepEqual(await store.save({ chapterId, revision: 9, body: '过期稿' }), { kind: 'conflict' })
  await store.using((library) => library.savePosition({ chapterId, revision: 0, selectionStart: 0, selectionEnd: 0, scrollTop: 0 }))
  assert.equal(existsSync(store.dailyDir), false)

  const first = { chapterId, revision: 0, body: '第一份稿。' }
  assert.deepEqual(await store.save(first), { kind: 'saved', revision: 1 })
  const firstBackup = path.join(store.dailyDir, '2026-11-01.sqlite')
  assert.deepEqual(inspect(firstBackup).rows.map(({ body, revision }) => [body, revision]), [['', 0]])
  const firstHash = hash(firstBackup)
  store.close()
  store = fixture.store({ now: () => now })
  await store.open()
  assert.deepEqual(await store.save({ ...first, revision: 1, body: '同日晚稿。' }), { kind: 'saved', revision: 2 })
  assert.equal(hash(firstBackup), firstHash)
  assert.deepEqual(readdirSync(store.dailyDir), ['2026-11-01.sqlite'])

  const manual = await store.manualBackup(path.join(fixture.directory, '手动副本.sqlite'))
  const preview = await store.stageRestore(manual)
  const { backupPath } = await store.restore(preview.id)
  mkdirSync(store.migrationDir, { recursive: true })
  const migration = path.join(store.migrationDir, '旧库保护.sqlite')
  copyFileSync(manual, migration)
  const independent = [manual, migration, backupPath].map((file) => [file, hash(file)])
  const unknown = path.join(store.dailyDir, '独立文件.sqlite')
  writeFileSync(unknown, '轮换应跳过')
  for (let date = 2; date <= 9; date++) {
    now = day(date)
    const before = inspect(store.dbPath).rows[0].body
    const name = `2026-11-0${date}.sqlite`
    assert.deepEqual(await store.save({ chapterId, revision: date, body: `第 ${date} 日改稿。` }),
      { kind: 'saved', revision: date + 1 })
    assert.equal(inspect(path.join(store.dailyDir, name)).rows[0].body, before)
  }
  const retained = Array.from({ length: 7 }, (_, index) => `2026-11-0${index + 3}.sqlite`)
  assert.deepEqual(readdirSync(store.dailyDir).sort(), [...retained, path.basename(unknown)])

  now = day(10)
  const previous = retained.map((name) => hash(path.join(store.dailyDir, name)))
  const blocked = path.join(store.dailyDir, '2026-11-10.sqlite')
  mkdirSync(blocked)
  const saved = await store.save({ chapterId, revision: 10, body: '日备份失败照常写入。' })
  assert.equal(saved.kind, 'saved')
  assert.match(saved.dailyBackupWarning, /日.*书库备份未能正常完成/u)
  assert.equal(inspect(store.dbPath).rows[0].body, '日备份失败照常写入。')
  assert.deepEqual(retained.map((name) => hash(path.join(store.dailyDir, name))), previous)
  for (const [file, checksum] of independent) assert.equal(hash(file), checksum)
  t.diagnostic(JSON.stringify({ firstBackupEmpty: true, survivingDays: retained, saved, independentCopies: independent.map(([file]) => path.basename(file)) }))
})

test('R2 第 7 日快照损坏时，第 8 日仍保留 7 份可恢复备份', async (t) => {
  const fixture = sandbox(t)
  let now = day(1)
  const store = fixture.store({ now: () => now })
  const { chapterId } = await createWork(store)
  const dateFile = (date) => path.join(store.dailyDir, `2026-11-0${date}.sqlite`)
  const write = async (date) => {
    now = day(date)
    const body = `第 ${date} 日改稿。`
    assert.deepEqual(await store.save({ chapterId, revision: date - 1, body }), { kind: 'saved', revision: date })
    assert.equal(inspect(store.dbPath).rows[0].body, body)
  }
  for (let date = 1; date <= 7; date++) await write(date)
  const firstSix = Array.from({ length: 6 }, (_, i) => dateFile(i + 1))
  const stable = firstSix.map(hash)
  assert.equal(inspect(dateFile(7)).rows[0].body, '第 6 日改稿。')
  writeFileSync(dateFile(7), '模拟落盘后的第 7 日快照损坏。')
  const damaged = hash(dateFile(7))
  assert.throws(() => inspect(dateFile(7)), { code: 'SQLITE_NOTADB' })

  await write(8)
  assert.deepEqual(firstSix.map(hash), stable)
  assert.equal(inspect(dateFile(8)).rows[0].body, '第 7 日改稿。')
  assert.equal(hash(dateFile(7)), damaged)
  const verifiedOnDayEight = [...firstSix, dateFile(8)].map((file) => {
    inspect(file)
    return path.basename(file)
  })
  assert.deepEqual(readdirSync(store.dailyDir).sort(), [...verifiedOnDayEight, path.basename(dateFile(7))].sort())

  await write(9)
  assert.equal(existsSync(dateFile(1)), false)
  assert.equal(hash(dateFile(7)), damaged)
  const verifiedOnDayNine = [...firstSix.slice(1), dateFile(8), dateFile(9)].map((file) => {
    inspect(file)
    return path.basename(file)
  })
  assert.deepEqual(readdirSync(store.dailyDir).sort(), [...verifiedOnDayNine, path.basename(dateFile(7))].sort())
  t.diagnostic(JSON.stringify({ damaged: path.basename(dateFile(7)), verifiedOnDayEight, verifiedOnDayNine, writingContinued: true }))
})

test('A3 拒绝坏库、无关库和过新库，取消及前置副本失败不替换活动库', async (t) => {
  const fixture = sandbox(t)
  const store = fixture.store()
  const { chapterId } = await createWork(store)
  await store.save({ chapterId, revision: 0, body: '备份稿。' })
  const source = await store.manualBackup(path.join(fixture.directory, '手动.sqlite'))
  const invalid = path.join(fixture.directory, '损坏.sqlite')
  writeFileSync(invalid, '不是 SQLite 文件')
  await assert.rejects(store.stageRestore(invalid), /无法使用这份备份/u)
  const unrelated = path.join(fixture.directory, '不相干.sqlite')
  const other = new Database(unrelated)
  other.exec('CREATE TABLE works (id); PRAGMA user_version = 1')
  other.close()
  await assert.rejects(store.stageRestore(unrelated), /书库结构/u)
  const newer = path.join(fixture.directory, '版本过新.sqlite')
  copyFileSync(source, newer)
  const next = new Database(newer)
  next.pragma('user_version = 99')
  next.close()
  await assert.rejects(store.stageRestore(newer), /版本 99 太新/u)
  assert.equal(readdirSync(fixture.directory).some((name) => name.startsWith('.restore-')), false)

  await store.save({ chapterId, revision: 1, body: '当前改稿。' })
  const original = hash(store.dbPath)
  const originalSource = hash(source)
  await assert.rejects(store.manualBackup(store.dbPath), /独立/u)
  const targetJournal = `${source}-journal`
  writeFileSync(targetJournal, '目标存在待处理的辅助文件')
  await assert.rejects(store.manualBackup(source), /辅助文件/u)
  assert.equal(hash(source), originalSource)
  rmSync(targetJournal)
  const canceled = await store.stageRestore(source)
  store.cancelRestore(canceled.id)
  await assert.rejects(store.restore(canceled.id), /重新选择/u)
  assert.equal(hash(store.dbPath), original)

  const preview = await store.stageRestore(source)
  writeFileSync(store.recoveryDir, '恢复前目录不可用')
  await assert.rejects(store.restore(preview.id), { code: 'EEXIST' })
  assert.equal(hash(store.dbPath), original)
  assert.equal(existsSync(store.markerPath), false)
  assert.equal((await store.using((db) => db.readChapter(chapterId))).body, '当前改稿。')
  t.diagnostic('三个无效源均按原因拒绝。取消、保护目录故障及手动备份目标故障保留原文件。')
})

test('A3 断开连接后的替换及重开故障都保留原稿', async (t) => {
  for (const fault of ['替换拒绝', '重开失败']) {
    const fixture = sandbox(t)
    const store = fixture.store({
      replace(source, target) {
        if (fault === '替换拒绝') throw new Error(fault)
        renameSync(source, target)
      },
    })
    if (fault === '重开失败') {
      const reopen = store.reopen.bind(store)
      store.reopen = () => {
        store.reopen = reopen
        throw new Error(fault)
      }
    }
    const { chapterId } = await createWork(store)
    await store.save({ chapterId, revision: 0, body: '快照稿。' })
    const source = await store.manualBackup(path.join(fixture.directory, '源.sqlite'))
    await store.save({ chapterId, revision: 1, body: '当前改稿。' })
    const original = inspect(store.dbPath)
    const preview = await store.stageRestore(source)
    const restore = store.restore(preview.id)
    await assert.rejects(store.save({ chapterId, revision: 2, body: '替换期间的写入' }), /正在恢复/u)
    await assert.rejects(restore, /原书库已保留/u)
    assert.equal(existsSync(store.markerPath), false)
    assert.deepEqual(inspect(store.dbPath), original)
    assert.deepEqual(inspect(path.join(store.recoveryDir, `${preview.id}.sqlite`)), original)
    assert.equal((await store.using((db) => db.readChapter(chapterId))).body, '当前改稿。')
    t.diagnostic(`${fault}后活动库与恢复前副本逐项相符，写入暂停生效。`)
  }
})

test('R1 同范围异正文的有效库无法替换已预览快照', async (t) => {
  for (const fault of ['预览后更名替换', '异步保护期间原地改写', '实际替换边界改写']) {
    const fixture = sandbox(t)
    let unrelated
    let confirmedBytes
    let interruptedMarker
    const store = fixture.store({
      replace(source, target) {
        if (fault === '实际替换边界改写' && !interruptedMarker) {
          confirmedBytes = readFileSync(source)
          interruptedMarker = readFileSync(store.markerPath, 'utf8')
          writeFileSync(source, readFileSync(unrelated))
        }
        renameSync(source, target)
      },
    })
    const { chapterId } = await createWork(store)
    await store.save({ chapterId, revision: 0, body: '已预览的正文。' })
    const source = await store.manualBackup(path.join(fixture.directory, '选中的快照.sqlite'))
    const sourceDigest = hash(source)
    await store.save({ chapterId, revision: 1, body: '相同作品与章节的另一份正文。' })
    unrelated = await store.manualBackup(path.join(fixture.directory, '另一份快照.sqlite'))
    await store.save({ chapterId, revision: 2, body: '活动原稿应保留。' })
    const active = inspect(store.dbPath)
    const activeDigest = hash(store.dbPath)
    const preview = await store.stageRestore(source)
    const staging = path.join(fixture.directory, `.restore-${preview.id}.sqlite`)
    const beforeRestore = path.join(store.recoveryDir, `${preview.id}.sqlite`)
    const [confirmedRow] = inspect(source).rows
    const [alternateRow] = inspect(unrelated).rows
    assert.deepEqual([preview.works, preview.chapters, inspect(unrelated).rows.length], [1, 1, 1])
    assert.deepEqual([alternateRow.workId, alternateRow.id], [confirmedRow.workId, confirmedRow.id])
    assert.notEqual(alternateRow.body, confirmedRow.body)

    let restore
    if (fault === '预览后更名替换') {
      const replacement = path.join(fixture.directory, '换入暂存.sqlite')
      copyFileSync(unrelated, replacement)
      renameSync(replacement, staging)
      restore = store.restore(preview.id)
    } else if (fault === '异步保护期间原地改写') {
      const library = await store.using((db) => db)
      const backup = library.backup.bind(library)
      const started = Promise.withResolvers()
      const resume = Promise.withResolvers()
      library.backup = async (file) => {
        const pending = backup(file)
        started.resolve()
        const [result] = await Promise.all([pending, resume.promise])
        return result
      }
      restore = store.restore(preview.id)
      await started.promise
      try {
        assert.equal(existsSync(beforeRestore), false)
        writeFileSync(staging, readFileSync(unrelated))
      } finally {
        resume.resolve()
      }
    } else {
      restore = store.restore(preview.id)
    }

    await assert.rejects(restore, /已预览的书库副本发生变化/u)
    assert.deepEqual(inspect(store.dbPath), active)
    assert.equal(hash(source), sourceDigest)
    assert.equal(existsSync(staging), false)
    assert.equal(existsSync(store.markerPath), false)
    if (fault === '预览后更名替换') assert.equal(existsSync(beforeRestore), false)
    else assert.deepEqual(inspect(beforeRestore), active)
    if (fault !== '实际替换边界改写') assert.equal(hash(store.dbPath), activeDigest)
    t.diagnostic(JSON.stringify({ fault, works: preview.works, chapters: preview.chapters, selected: confirmedRow.body, alternate: alternateRow.body, active: active.rows[0].body }))

    if (interruptedMarker) {
      store.close()
      copyFileSync(unrelated, store.dbPath)
      writeFileSync(store.markerPath, interruptedMarker, 'utf8')
      await assert.rejects(fixture.store().open(), (error) => error instanceof RecoveryRequired
        && error.backupPath === beforeRestore && /与恢复记录不符/u.test(error.message))
      assert.equal(hash(store.dbPath), hash(unrelated))
      assert.equal(existsSync(store.markerPath), true)
      writeFileSync(store.dbPath, confirmedBytes)
      assert.equal((await fixture.store().open()).readChapter(chapterId).body, confirmedRow.body)
      assert.equal(existsSync(store.markerPath), false)
      t.diagnostic('实际替换后立即中断的等价磁盘状态拒绝未确认内容，正确换入的预览内容仍可正常打开。')
    }
  }
})

test('A3 重启时验证活动库，缺失或不可用时提供保护路径且不建空库', async (t) => {
  const fixture = sandbox(t)
  const store = fixture.store()
  const { chapterId } = await createWork(store)
  await store.save({ chapterId, revision: 0, body: '保护稿。' })
  const backupSource = await store.manualBackup(path.join(fixture.directory, '保护稿快照.sqlite'))
  const id = randomUUID()
  const backup = path.join(store.recoveryDir, `${id}.sqlite`)
  mkdirSync(store.recoveryDir, { recursive: true })
  copyFileSync(backupSource, backup)
  await store.save({ chapterId, revision: 1, body: '有效活动稿。' })
  const current = inspect(store.dbPath)
  store.close()

  const marker = JSON.stringify({ id, original: hash(store.dbPath), confirmed: hash(backupSource), protection: hash(backup) })
  writeFileSync(store.markerPath, marker, 'utf8')
  const reopened = fixture.store()
  assert.equal((await reopened.open()).readChapter(chapterId).body, '有效活动稿。')
  assert.equal(existsSync(store.markerPath), false)
  reopened.close()
  assert.deepEqual(inspect(store.dbPath), current)
  rmSync(store.dbPath)
  writeFileSync(store.markerPath, marker, 'utf8')
  const checkRecovery = (error) => error instanceof RecoveryRequired && error.backupPath === backup && error.activePath === store.dbPath
  await assert.rejects(fixture.store().open(), checkRecovery)
  assert.equal(existsSync(store.dbPath), false)
  writeFileSync(store.dbPath, '模拟损坏文件')
  const corrupt = hash(store.dbPath)
  await assert.rejects(fixture.store().open(), checkRecovery)
  assert.equal(hash(store.dbPath), corrupt)
  assert.equal(existsSync(store.markerPath), true)
  assert.equal(inspect(backup).rows[0].body, '保护稿。')
  t.diagnostic(JSON.stringify({ validActivePrioritized: true, missingActiveNotRecreated: true, invalidActiveUnchanged: true, backup }))
})

test('R3 确认启动提示中的较早副本后可复制找回，未确认的库仍被拒绝', async (t) => {
  const fixture = sandbox(t)
  let marker
  const store = fixture.store({
    replace(source, target) {
      marker = readFileSync(store.markerPath, 'utf8')
      renameSync(source, target)
    },
  })
  const { chapterId } = await createWork(store)
  await store.save({ chapterId, revision: 0, body: '两次恢复所用的旧稿。' })
  const source = await store.manualBackup(path.join(fixture.directory, '所选快照.sqlite'))
  const earlierBody = '第一次恢复前可找回的正文。'
  await store.save({ chapterId, revision: 1, body: earlierBody })
  const first = await store.restore((await store.stageRestore(source)).id)
  await store.save({ chapterId, revision: 1, body: '正文不同的未确认快照。' })
  const unexpected = await store.manualBackup(path.join(fixture.directory, '未确认快照.sqlite'))
  await store.save({ chapterId, revision: 2, body: '第二次恢复前的正文。' })
  const second = await store.restore((await store.stageRestore(source)).id)
  store.close()

  const paused = JSON.parse(marker)
  const earlierDigest = hash(first.backupPath)
  assert.ok(![paused.original, paused.confirmed, paused.protection].includes(earlierDigest))
  assert.equal(paused.protection, hash(second.backupPath))
  const preserved = path.join(fixture.directory, '失效文件留存')
  mkdirSync(preserved)
  renameSync(store.dbPath, path.join(preserved, '原活动库.sqlite'))
  renameSync(second.backupPath, path.join(preserved, '本次保护.sqlite'))
  const archivedEarlier = path.join(preserved, '较早保护.sqlite')
  renameSync(first.backupPath, archivedEarlier)
  writeFileSync(store.markerPath, marker, 'utf8')

  async function startupHint() {
    let hint
    await assert.rejects(fixture.store().open(), (error) => {
      hint = error
      return error instanceof RecoveryRequired
    })
    return hint
  }

  const unavailable = await startupHint()
  assert.equal(unavailable.backupPath, undefined)
  assert.equal(existsSync(store.dbPath), false)
  assert.equal(readFileSync(store.markerPath, 'utf8'), marker)

  renameSync(archivedEarlier, first.backupPath)
  const offered = await startupHint()
  assert.equal(offered.backupPath, first.backupPath)
  assert.match(offered.message, /确认使用此保护副本/u)
  assert.ok(offered.message.includes(store.dbPath) && offered.message.includes(first.backupPath))
  assert.equal(readFileSync(store.markerPath, 'utf8'), marker)

  // 即使内容来自较早的受保护副本，仅展示提示或者直接复制都不改变授权。
  copyFileSync(offered.backupPath, offered.activePath)
  const unconfirmed = await startupHint()
  assert.equal(unconfirmed.backupPath, offered.backupPath)
  assert.match(unconfirmed.message, /与恢复记录不符/u)
  assert.equal(readFileSync(store.markerPath, 'utf8'), marker)
  renameSync(unconfirmed.activePath, path.join(preserved, '未确认的复制.sqlite'))

  unconfirmed.confirmCopy()
  const registered = JSON.parse(readFileSync(store.markerPath, 'utf8'))
  assert.deepEqual(registered, { ...paused, copy: { id: path.basename(first.backupPath, '.sqlite'), digest: earlierDigest } })
  assert.equal(existsSync(store.dbPath), false)
  copyFileSync(unexpected, unconfirmed.activePath)
  const wrong = await startupHint()
  assert.equal(wrong.backupPath, offered.backupPath)
  assert.match(wrong.message, /与恢复记录不符/u)
  assert.equal(hash(store.dbPath), hash(unexpected))
  renameSync(wrong.activePath, path.join(preserved, '另一份未确认库.sqlite'))

  copyFileSync(wrong.backupPath, wrong.activePath)
  assert.equal(hash(store.dbPath), earlierDigest)
  const recovered = fixture.store()
  assert.equal((await recovered.open()).readChapter(chapterId).body, earlierBody)
  assert.equal(existsSync(store.markerPath), false)
  assert.equal(hash(first.backupPath), earlierDigest)
  t.diagnostic(JSON.stringify({ preferredMissing: true, noBackupDidNotCreateDatabase: true,
    offered: path.basename(offered.backupPath), rejectedBeforeConfirmation: true, rejectedOtherAfterConfirmation: true,
    copiedHash: earlierDigest, recoveredBody: earlierBody }))
})

function versionsIn(file, version) {
  if (version < 3) return []
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return db.prepare('SELECT * FROM chapter_versions ORDER BY chapter_id, revision').all()
  } finally {
    db.close()
  }
}

function writingIn(file, version) {
  if (version < 4) return [[], [], [], []]
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return ['chapter_outlines', 'volume_outlines', 'work_outlines', 'writing_layouts']
      .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all())
  } finally {
    db.close()
  }
}

function charactersIn(file, version) {
  if (version < 5) return [[], []]
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return ['characters', 'character_occurrences'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
  } finally {
    db.close()
  }
}

for (const [version, legacyFixture] of [
  [1, process.env.WORKBENCH_LEGACY_FIXTURE],
  [2, process.env.WORKBENCH_V2_FIXTURE],
  [3, process.env.WORKBENCH_V3_FIXTURE],
  [4, process.env.WORKBENCH_V4_FIXTURE],
  [5, process.env.WORKBENCH_V5_FIXTURE],
  [8, process.env.WORKBENCH_V8_FIXTURE],
  [9, process.env.WORKBENCH_V9_FIXTURE],
]) {
  test(`A3 真实 schema ${version} 书库仅在保护成功后升级，旧备份可恢复`, { skip: !legacyFixture }, async (t) => {
    const old = inspect(legacyFixture)
    assert.deepEqual([old.version, old.id], [version, version === 1 ? 0 : 0x4e575742])
    assert.ok(old.recent.length)
    const oldHistory = versionsIn(legacyFixture, version)
    const oldWriting = writingIn(legacyFixture, version)
    const oldCharacters = charactersIn(legacyFixture, version)
    const recent = old.rows.find(({ id }) => id === old.recent[0].chapter_id)
    assert.ok(recent?.body)
    if (version >= 3 && version < 9) assert.ok(oldHistory.length)
    if (version >= 4 && version < 9) {
      assert.ok(recent.selectionEnd > 0 || recent.scrollTop > 0)
      assert.ok(oldWriting.slice(0, 3).every((rows) => rows.some(({ body }) => body.trim())))
    }
    if (version === 5 || version === 8) assert.ok(oldCharacters.every((rows) => rows.length))
    const decisions = (file) => {
      const db = new Database(file, { readonly: true, fileMustExist: true })
      try { return db.prepare('SELECT * FROM analysis_decisions ORDER BY batch_id, candidate_index').all() }
      finally { db.close() }
    }
    const oldDecisions = version === 9 ? decisions(legacyFixture) : undefined
    const oldHash = hash(legacyFixture)
    const fixture = sandbox(t)
    const store = fixture.store()
    copyFileSync(legacyFixture, store.dbPath)
    writeFileSync(path.join(fixture.directory, 'backups'), '阻止迁移前保护')
    await assert.rejects(store.open(), /无法安全打开书库/u)
    assert.equal(hash(store.dbPath), oldHash)
    rmSync(path.join(fixture.directory, 'backups'))
    const library = await store.open()
    const migrated = inspect(store.dbPath)
    assert.deepEqual(migrated, { ...old, version: 40, id: 0x4e575742 })
    assert.deepEqual(versionsIn(store.dbPath, migrated.version), oldHistory)
    assert.deepEqual(writingIn(store.dbPath, migrated.version), oldWriting)
    assert.deepEqual(charactersIn(store.dbPath, migrated.version), oldCharacters)
    if (oldDecisions) assert.deepEqual(decisions(store.dbPath), oldDecisions)
    const deskAfterUpgrade = library.openRecent()
    assert.deepEqual(deskAfterUpgrade.chapter.position, {
      selectionStart: recent.selectionStart, selectionEnd: recent.selectionEnd, scrollTop: recent.scrollTop,
    })
    const outlineFor = (rows, id) => {
      const found = rows.find(({ owner_id }) => owner_id === id)
      return found ? { body: found.body, revision: found.revision } : { body: '', revision: 0 }
    }
    assert.deepEqual(deskAfterUpgrade.outlines, {
      chapter: outlineFor(oldWriting[0], recent.id), volume: outlineFor(oldWriting[1], recent.volumeId),
      work: outlineFor(oldWriting[2], recent.workId),
    })
    const savedLayout = oldWriting[3].find(({ work_id }) => work_id === recent.workId)
    assert.deepEqual(deskAfterUpgrade.layout, savedLayout
      ? { directory: Boolean(savedLayout.directory), resources: Boolean(savedLayout.resources), focused: Boolean(savedLayout.focused) }
      : { directory: true, resources: false, focused: false })
    const copies = readdirSync(store.migrationDir)
    assert.equal(copies.length, 1)
    const protection = path.join(store.migrationDir, copies[0])
    assert.deepEqual(inspect(protection), old)
    assert.deepEqual(versionsIn(protection, version), oldHistory)
    assert.deepEqual(writingIn(protection, version), oldWriting)
    assert.deepEqual(charactersIn(protection, version), oldCharacters)
    const { id: chapterId, revision, body } = recent
    const kept = library.retainVersion({ chapterId, revision })
    assert.equal(kept.kind, 'saved')
    assert.equal(library.readChapterVersion(chapterId, kept.version.id), body)
    await store.save({ chapterId, revision, body: '旧库升级后的改稿。' })
    const preview = await store.stageRestore(legacyFixture)
    assert.deepEqual([preview.works, preview.chapters], [new Set(old.rows.map(({ workId }) => workId)).size, old.rows.length])
    const { desk, backupPath } = await store.restore(preview.id)
    assert.equal(desk.chapter.body, body)
    assert.deepEqual(desk.outlines, deskAfterUpgrade.outlines)
    assert.deepEqual(inspect(store.dbPath), migrated)
    assert.equal(inspect(backupPath).rows.find(({ id }) => id === chapterId).body, '旧库升级后的改稿。')
    assert.deepEqual(versionsIn(store.dbPath, migrated.version), oldHistory)
    assert.deepEqual(writingIn(store.dbPath, migrated.version), oldWriting)
    assert.deepEqual(charactersIn(store.dbPath, migrated.version), oldCharacters)
    assert.equal(hash(legacyFixture), oldHash)
    t.diagnostic(JSON.stringify({ oldHash, original: old, migrationCopy: copies[0], currentVersion: migrated.version,
      applicationId: migrated.id, restoredOldSource: true, originalHistoryCount: oldHistory.length,
      originalWritingCounts: oldWriting.map((rows) => rows.length),
      originalCharacterCounts: oldCharacters.map((rows) => rows.length), retainedVersion: kept.version }))
  })
}
