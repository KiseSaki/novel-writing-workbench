import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { readDraft } from '../src/main/draft-import.ts'
import { maximumDraftBytes, parseDraft } from '../src/shared/draft-import.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'

const original = [
  { title: '雨过渡口', body: '\n  沈砚把青灯放在石阶上。\n\n　雨还没有停。\n\n' },
  { title: '借灯', body: '  阿禾望向檐下。\n\n“灯还温着。”\n' },
]
const source = '\uFEFF' + original.map(({ title, body }, i) => `第${i + 1}章 ${title}\n${body}`).join('').replaceAll('\n', '\r\n')

function sandbox(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'workbench-history-'))
  let now = new Date(2026, 10, 24, 10)
  const store = new LibraryStore(directory, { now: () => now })
  const file = path.join(directory, '南埠夜航.txt')
  writeFileSync(file, source, 'utf8')
  let observer
  t.after(() => {
    observer?.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    store,
    file,
    readDisk() { return observer ??= new Database(store.dbPath, { fileMustExist: true }) },
    nextDay() { now = new Date(2026, 10, 25, 10) },
  }
}

function recordCounts(db) {
  return ['works', 'volumes', 'chapters', 'chapter_versions', 'work_recents', 'library_recent']
    .map((table) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get())
}

function versionRows(db, chapterId) {
  return db.prepare('SELECT id, revision, body, kind FROM chapter_versions WHERE chapter_id = ? ORDER BY revision')
    .all(chapterId)
}

test('A3 UTF-8 分章只消耗独立章题行并保留每段正文的边界字符', async (t) => {
  const { file } = sandbox(t)
  const parse = (text) => parseDraft(Buffer.from(text, 'utf8'))
  assert.deepEqual(await readDraft(file), { fileName: '南埠夜航.txt', bookTitle: '南埠夜航', chapters: original })
  assert.deepEqual(parse('\r\n　渡口旧事。\r\n\r\n第三章：引灯\r\n 对白提到第3章。\r第01章、归岸\r\n第十章'), [
    { title: '前言', body: '\n　渡口旧事。\n\n' },
    { title: '引灯', body: ' 对白提到第3章。\n' },
    { title: '归岸', body: '' },
    { title: '第十章', body: '' },
  ])
  assert.deepEqual(parse('\n\n第1章:甲\n\t独行。\n'), [{ title: '甲', body: '\t独行。\n' }])
  assert.deepEqual(parse('\n　第2章之外\r\n正文中有第3章 借灯。\r'), [
    { title: '正文', body: '\n　第2章之外\n正文中有第3章 借灯。\n' },
  ])
  assert.throws(() => parse('\uFEFF \r\n　'), /没有可导入的内容/u)
  assert.throws(() => parse('雨\0灯'), /包含 NUL/u)
  assert.throws(() => parseDraft(Uint8Array.of(0xc0, 0xaf)), /不是有效的 UTF-8/u)
  await assert.rejects(readDraft(file + '.md'), /\.txt/u)
  await assert.rejects(readDraft(path.join(path.dirname(file), '不存在.txt')), /未能读取/u)
  const atLimit = Buffer.alloc(maximumDraftBytes, 0x61)
  writeFileSync(file, atLimit)
  assert.equal((await readDraft(file)).chapters[0].body.length, maximumDraftBytes)
  writeFileSync(file, Buffer.of(0x61), { flag: 'a' })
  await assert.rejects(readDraft(file), /超过 16 MiB/u)
  t.diagnostic('逐字符断言覆盖 BOM、CRLF、缩进、多余空行、无正文与整份无章题。文件边界为 16 MiB。')
})

test('M1.4 预览拒绝超长和无效章名，保留 UTF-16 边界章名及整段正文', async (t) => {
  const { file, store, readDisk } = sandbox(t)
  const library = await store.open()
  const db = readDisk()
  const boundary = '潮'.repeat(158) + '🌊'
  const decomposed = 'e\u0301与雨\u007f'
  const rejected = [
    ['潮'.repeat(161), /第 3 行.*超过 160.*修改 TXT 副本/u],
    ['潮'.repeat(159) + '🌊', /第 3 行.*超过 160.*表情/u],
    ['潮\t雨', /第 3 行.*控制字符.*修改 TXT 副本/u],
    ['潮\u001f雨', /第 3 行.*控制字符/u],
  ]
  for (const [title, error] of rejected) {
    writeFileSync(file, `第1章 回潮\r\n首章。\r\n第2章：${title}\r\n　第二章正文。\r\n`, 'utf8')
    await assert.rejects(store.stageImport(file), error)
  }
  assert.deepEqual(recordCounts(db), [0, 0, 0, 0, 0, 0])
  assert.equal(existsSync(store.dailyDir), false)
  assert.throws(() => parseDraft(Buffer.from(`第${'1'.repeat(159)}章\n正文`, 'utf8')), /第 1 行.*超过 160/u)
  assert.throws(() => parseDraft(Buffer.from([0xed, 0xa0, 0x80])), /不是有效的 UTF-8/u)

  const chapters = [{ title: boundary, body: '\n  沈砚守灯。\n\n' }, { title: decomposed, body: '　雨🌊仍在。\n' }]
  writeFileSync(file, chapters.map(({ title, body }, i) => `第${i + 1}章：　${title}  \n${body}`).join(''), 'utf8')
  const preview = await store.stageImport(file)
  assert.equal(preview.chapters[0].title.length, 160)
  assert.deepEqual(preview.chapters, chapters)
  const result = await store.confirmImport(preview.id, preview.bookTitle)
  const { workId, volumeId, chapterId } = result.desk.chapter
  const valid = library.webdav.snapshot(workId)
  assert.deepEqual(readSnapshot(JSON.stringify(valid), workId), valid)

  // 模拟首轮候选已经提交的超长章名，使用现有改名操作恢复快照。
  db.prepare('UPDATE chapters SET title = ? WHERE id = ?').run('潮'.repeat(161), chapterId)
  store.close()
  const reopened = await store.open()
  assert.equal(reopened.readChapter(chapterId).body, chapters[0].body)
  assert.throws(() => readSnapshot(JSON.stringify(reopened.webdav.snapshot(workId)), workId), /无效数据/u)
  reopened.changeDirectory({ kind: 'rename-chapter', workId, volumeId, chapterId, title: boundary })
  assert.deepEqual(reopened.webdav.snapshot(workId), valid)
})

test('A3 导入预览可撤销，读取一次，重复确认只成功一次，第二章写入失败不留残件', async (t) => {
  const { store, file, readDisk } = sandbox(t)
  const library = await store.open()
  const db = readDisk()
  const canceled = await store.stageImport(file)
  assert.deepEqual(recordCounts(db), [0, 0, 0, 0, 0, 0])
  await store.cancelImport(canceled.id)
  await assert.rejects(store.confirmImport(canceled.id, canceled.bookTitle), /已失效/u)
  assert.deepEqual(recordCounts(db), [0, 0, 0, 0, 0, 0])
  assert.equal(existsSync(store.dailyDir), false)

  const preview = await store.stageImport(file)
  writeFileSync(file, '源文件已改写。', 'utf8')
  const outcomes = await Promise.allSettled([
    store.confirmImport(preview.id, '南埠夜航校订'),
    store.confirmImport(preview.id, '重复请求'),
  ])
  const [success, duplicate] = outcomes
  assert.equal(success.status, 'fulfilled')
  assert.equal(duplicate.status, 'rejected')
  assert.match(duplicate.reason.message, /已失效/u)
  const { chapter, directory } = success.value.desk
  const chapters = directory.volumes[0].chapters
  assert.deepEqual(chapters.map(({ title, order }) => [title, order]), [['雨过渡口', 1], ['借灯', 2]])
  assert.equal(chapter.chapterId, chapters[0].id)
  assert.equal(chapter.bookTitle, '南埠夜航校订')
  assert.deepEqual(chapters.map(({ id }) => library.readChapter(id).body), original.map(({ body }) => body))
  assert.deepEqual(chapters.map(({ id }) => versionRows(db, id).map(({ kind, body }) => [kind, body])),
    original.map(({ body }) => [['import', body]]))
  assert.deepEqual(recordCounts(db), [1, 1, 2, 2, 1, 1])
  const [backupFile] = readdirSync(store.dailyDir)
  const backup = new Database(path.join(store.dailyDir, backupFile), { readonly: true })
  try { assert.deepEqual(recordCounts(backup), [0, 0, 0, 0, 0, 0]) } finally { backup.close() }

  writeFileSync(file, source, 'utf8')
  const retriable = await store.stageImport(file)
  // 第二章已插入、第一章已有初始历史，才让下一笔历史写入失败。
  db.exec(`
    CREATE TRIGGER interrupt_import BEFORE INSERT ON chapter_versions
    WHEN NEW.kind = 'import' AND EXISTS (
      SELECT 1 FROM chapters WHERE id = NEW.chapter_id AND sort_order = 2
    ) BEGIN SELECT RAISE(ABORT, '第二章历史写入失败'); END;
  `)
  await assert.rejects(store.confirmImport(retriable.id, chapter.bookTitle), /第二章历史写入失败/u)
  assert.deepEqual(recordCounts(db), [1, 1, 2, 2, 1, 1])
  assert.equal(library.openRecent({ remember: false }).chapter.workId, preview.id)
  db.exec('DROP TRIGGER interrupt_import')
  const retry = await store.confirmImport(retriable.id, chapter.bookTitle)
  assert.notEqual(retry.desk.chapter.workId, chapter.workId)
  assert.deepEqual(retry.desk.directory.works.map(({ title }) => title), [chapter.bookTitle, chapter.bookTitle])
  assert.deepEqual(recordCounts(db), [2, 2, 4, 4, 2, 1])
  t.diagnostic(JSON.stringify({ importedWorkId: chapter.workId, retriedWorkId: retry.desk.chapter.workId,
    counts: recordCounts(db), fileChangedAfterPreview: true, dailyBeforeImport: backupFile }))
})

test('A3 留存复用修订，回滚拒绝跨章和旧修订，COMMIT 失败保住现稿与历史', async (t) => {
  const { store, file, readDisk, nextDay } = sandbox(t)
  const library = await store.open()
  const db = readDisk()
  const preview = await store.stageImport(file)
  const { desk } = await store.confirmImport(preview.id, preview.bookTitle)
  const { chapterId } = desk.chapter
  const secondId = desk.directory.volumes[0].chapters[1].id
  const [originalVersion] = versionRows(db, chapterId)
  const [secondVersion] = versionRows(db, secondId)
  const write = (revision, body) => store.save({ chapterId, revision, body })
  const rollback = (revision, versionId = originalVersion.id) => store.rollbackChapter({ chapterId, revision, versionId })
  const manual = '　最初改写。\n\n另起一段。\n'
  const concurrent = '  新的手稿。\n\n雨夜无声。\n'
  assert.deepEqual(await write(0, manual), { kind: 'saved', revision: 1 })
  const kept = library.retainVersion({ chapterId, revision: 1 })
  assert.equal(kept.kind, 'saved')
  assert.deepEqual(library.retainVersion({ chapterId, revision: 1 }), kept)
  const [saved, stale] = await Promise.all([write(1, concurrent), rollback(1)])
  assert.deepEqual(saved, { kind: 'saved', revision: 2 })
  assert.deepEqual(stale, { kind: 'conflict' })
  assert.deepEqual(library.retainVersion({ chapterId, revision: 1 }), { kind: 'conflict' })
  await assert.rejects(rollback(2, secondVersion.id), /不属于当前章节/u)
  assert.throws(() => library.readChapterVersion(chapterId, secondVersion.id), /不属于当前章节/u)
  const readCurrent = () => db.prepare('SELECT body, revision FROM chapters WHERE id = ?').get(chapterId)
  const historyBefore = versionRows(db, chapterId)
  assert.deepEqual(historyBefore.map(({ kind, body }) => [kind, body]), [['import', original[0].body], ['manual', manual]])

  // 在前稿、正文和新版本都写入后，让延迟外键在提交时失败。
  db.exec(`
    CREATE TABLE rollback_fixture (
      work_id TEXT NOT NULL REFERENCES works(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER interrupt_rollback AFTER INSERT ON chapter_versions WHEN NEW.kind = 'rollback'
    BEGIN INSERT INTO rollback_fixture VALUES ('不存在的作品'); END;
  `)
  await assert.rejects(rollback(2), /FOREIGN KEY/u)
  assert.deepEqual(readCurrent(), { body: concurrent, revision: 2 })
  assert.deepEqual(versionRows(db, chapterId), historyBefore)
  assert.equal(db.prepare('SELECT COUNT(*) FROM rollback_fixture').pluck().get(), 0)
  db.exec('DROP TRIGGER interrupt_rollback; DROP TABLE rollback_fixture')

  nextDay()
  const rolledBack = await rollback(2)
  assert.equal(rolledBack.kind, 'saved')
  assert.deepEqual([rolledBack.chapter.body, rolledBack.chapter.revision], [original[0].body, 3])
  const rows = versionRows(db, chapterId)
  assert.deepEqual(rows.slice(0, 2), historyBefore)
  assert.deepEqual(rows.slice(2).map(({ kind, body, revision }) => [kind, body, revision]), [
    ['before-rollback', concurrent, 2], ['rollback', original[0].body, 3],
  ])
  assert.equal(new Set(rows.map(({ id }) => id)).size, 4)
  const beforeRollback = new Database(path.join(store.dailyDir, '2026-11-25.sqlite'), { readonly: true })
  try {
    assert.deepEqual(beforeRollback.prepare('SELECT body, revision FROM chapters WHERE id = ?').get(chapterId),
      { body: concurrent, revision: 2 })
    assert.deepEqual(versionRows(beforeRollback, chapterId), historyBefore)
  } finally {
    beforeRollback.close()
  }
  assert.deepEqual(readCurrent(), { body: original[0].body, revision: 3 })
  assert.equal(library.chapterHistory(chapterId).versions[0].id, rows[3].id)
  t.diagnostic(JSON.stringify({ conflictProtected: true, commitFailureProtected: true,
    dailyBeforeRollback: '2026-11-25.sqlite', chapterId, rows }))
})
