import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'
import { finishEstimate, periodRange, summarizePeriod, writingStreak } from '../src/shared/writing-calendar.ts'

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-writing-'))
  const clock = { now: new Date(2026, 10, 29, 23, 59) }
  const store = new LibraryStore(directory, { now: () => clock.now })
  const library = await store.open()
  const titles = { bookTitle: '南埠夜航', volumeTitle: '回潮卷', chapterTitle: '借灯' }
  const { chapter } = library.createWork(titles)
  const observer = new Database(store.dbPath)
  t.after(async () => {
    if (observer.open) observer.close()
    store.close()
    await rm(directory, { recursive: true, maxRetries: 3 })
  })
  const records = () => observer.prepare('SELECT * FROM writing_records ORDER BY rowid').all()
  return { store, library, chapter, clock, observer, records, directory }
}

test('M2.5 正文和正增量同笔保存，跨日回执重试保留原 ID 和日期', async (t) => {
  const { store, library, chapter: { chapterId, workId }, clock, observer, records } = await fixture(t)
  const first = { chapterId, revision: 0, body: '借𠮷灯 🛶\n' }
  assert.deepEqual(await store.save(first), { kind: 'saved', revision: 1 })
  const original = records()
  assert.deepEqual(original.map(({ work_id, writing_date, words }) => [work_id, writing_date, words]),
    [[workId, '2026-11-29', 4]])
  assert.match(original[0].id, /^[\da-f-]{36}$/u)
  clock.now = new Date(2026, 10, 30, 0, 1)
  assert.deepEqual(await store.save(first), { kind: 'saved', revision: 1 })
  assert.equal(library.savePosition({ chapterId, revision: 1, selectionStart: 1, selectionEnd: 1, scrollTop: 0 }), true)
  assert.deepEqual(await store.save({ chapterId, revision: 1, body: '归𠮷灯🛶' }), { kind: 'saved', revision: 2 })
  assert.deepEqual(await store.save({ chapterId, revision: 2, body: '归灯' }), { kind: 'saved', revision: 3 })
  assert.deepEqual(records(), original)

  const positive = { chapterId, revision: 3, body: '归灯还在岸边' }
  // 两条语句执行后才触发延迟外键错误，验证正文和写作记录均无提交。
  observer.exec(`
    CREATE TABLE writing_commit_fixture (
      work_id TEXT NOT NULL REFERENCES works(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER writing_reject_at_commit AFTER INSERT ON writing_records
    BEGIN INSERT INTO writing_commit_fixture VALUES ('缺失的作品'); END;
  `)
  assert.deepEqual(await store.save(positive), { kind: 'rolled-back', baseConfirmed: true })
  assert.equal(library.readChapter(chapterId).body, '归灯')
  assert.deepEqual(records(), original)
  observer.exec('DROP TRIGGER writing_reject_at_commit; DROP TABLE writing_commit_fixture;')
  assert.deepEqual(await store.save(positive), { kind: 'saved', revision: 4 })
  const saved = records()
  assert.deepEqual(saved.slice(0, 1), original)
  assert.notEqual(saved[1].id, original[0].id)
  assert.deepEqual([saved[1].work_id, saved[1].writing_date, saved[1].words], [workId, '2026-11-30', 4])
  assert.deepEqual(await store.save(positive), { kind: 'saved', revision: 4 })
  assert.deepEqual(await store.save(first), { kind: 'conflict' })
  assert.deepEqual(records(), saved)
  const { words, days, today } = await store.readWorkOverview(workId)
  assert.deepEqual({ words, days, today }, { words: 6, days: [
    { date: '2026-11-29', words: 4 }, { date: '2026-11-30', words: 4 },
  ], today: '2026-11-30' })
})

test('M2.5 各书的目标、正文和日增量独立，导入与增字回滚不入账', async (t) => {
  const { store, library, chapter: { workId, chapterId, volumeId }, records, directory, observer } = await fixture(t)
  library.changeDirectory({ kind: 'chapter-status', workId, volumeId, chapterId, status: 'revising' })
  library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '潮讯' })
  library.changeDirectory({ kind: 'add-volume', workId, title: '远航卷' })
  library.characters.save({ workId, name: '沈砚', aliases: [], notes: '' })
  const goals = { dailyWords: 20, finishWords: 50 }
  await store.writeProtected((db) => db.saveWritingGoals(workId, goals))
  await store.save({ chapterId, revision: 0, body: '灯回旧岸' })
  const initial = records()

  const oldDraft = path.join(directory, '旧稿.txt')
  await writeFile(oldDraft, '存量正文', 'utf8')
  const preview = await store.stageImport(oldDraft)
  const { desk: { chapter: legacy } } = await store.confirmImport(preview.id, '远岸潮记')
  assert.equal((await store.readWorkOverview(legacy.workId)).words, 4)
  assert.deepEqual(records(), initial)
  const saved = await store.save({ chapterId: legacy.chapterId, revision: 0, body: '存量正文续稿' })
  const version = library.retainVersion({ chapterId: legacy.chapterId, revision: saved.revision }).version
  await store.save({ chapterId: legacy.chapterId, revision: 1, body: '短' })
  const written = records()
  await store.rollbackChapter({ chapterId: legacy.chapterId, revision: 2, versionId: version.id })
  assert.deepEqual(records(), written)
  assert.equal(written[1].work_id, legacy.workId)
  assert.equal((await store.readWorkOverview(legacy.workId)).words, 6)
  assert.deepEqual((await store.readWorkOverview(legacy.workId)).goals, { dailyWords: null, finishWords: null })

  const main = await store.readWorkOverview(workId)
  assert.deepEqual({ words: main.words, goals: main.goals, status: main.status, people: main.characterCount },
    { words: 4, goals, status: { done: 0, revising: 1, draft: 1 }, people: 1 })
  assert.deepEqual(main.volumes.map(({ words, chapters }) => [words, chapters.map((chapter) => chapter.words)]),
    [[4, [4, 0]], [0, []]])
  assert.deepEqual(main.days.map(({ words }) => words), [4])
  const snapshot = await store.manualBackup(path.join(directory, '写作管理快照.sqlite'))
  for (const adjusted of [{ ...goals, dailyWords: null }, { ...goals, finishWords: null }]) {
    await store.writeProtected((db) => db.saveWritingGoals(workId, adjusted))
    assert.deepEqual((await store.readWorkOverview(workId)).goals, adjusted)
  }
  await store.writeProtected((db) => db.saveWritingGoals(workId, { dailyWords: null, finishWords: null }))
  assert.deepEqual((await store.readWorkOverview(workId)).goals, { dailyWords: null, finishWords: null })
  await store.save({ chapterId, revision: 1, body: '灯回旧岸又一日' })
  observer.close()
  const restore = await store.stageRestore(snapshot)
  await store.restore(restore.id)
  // 恢复通过替换文件完成，必须用新连接读回原行与原 ID。
  const restored = new Database(store.dbPath, { readonly: true })
  try {
    assert.deepEqual(restored.prepare('SELECT * FROM writing_records ORDER BY rowid').all(), written)
  } finally { restored.close() }
  assert.deepEqual(await store.readWorkOverview(workId), main)
})

test('M2.5 日历按本地日期键统计，周从周一跨月，估算以近七个自然日为分母', () => {
  const days = new Map([
    ['2026-11-25', 7], ['2026-11-28', 4], ['2026-11-29', 6],
    ['2026-11-30', 10], ['2026-12-01', 3], ['2026-12-03', 8],
  ])
  const summarize = (date, period) => summarizePeriod(days, periodRange(date, period))
  assert.deepEqual(periodRange('2026-12-01', 'week'), { start: '2026-11-30', end: '2026-12-06' })
  assert.deepEqual(periodRange('2026-12-31', 'month'), { start: '2026-12-01', end: '2026-12-31' })
  assert.deepEqual(periodRange('2028-02-29', 'month'), { start: '2028-02-01', end: '2028-02-29' })
  assert.deepEqual(summarize('2026-11-30', 'day'), { words: 10, activeDays: 1, speed: 10 })
  assert.deepEqual(summarize('2026-12-02', 'day'), { words: 0, activeDays: 0, speed: null })
  assert.deepEqual(summarize('2026-12-01', 'week'), { words: 21, activeDays: 3, speed: 7 })
  assert.deepEqual(summarize('2026-12-31', 'month'), { words: 11, activeDays: 2, speed: 5.5 })
  assert.equal(writingStreak(days, '2026-12-01'), 4)
  assert.equal(writingStreak(days, '2026-12-02'), 4)
  assert.equal(writingStreak(days, '2026-12-04'), 1)
  assert.equal(writingStreak(days, '2026-12-05'), 0)
  assert.deepEqual(finishEstimate(days, '2026-12-02', 10, 21), {
    range: { start: '2026-11-26', end: '2026-12-02' }, recentWords: 23, average: 23 / 7, remaining: 11, duration: 4,
  })
  assert.equal(finishEstimate(new Map(), '2026-12-02', 0, 10).duration, null)
  assert.equal(finishEstimate(new Map(), '2026-12-02', 10, 10).duration, 0)
  assert.equal(finishEstimate(days, '2026-12-02', 10, null).remaining, null)
})

const baseline = process.env.WORKBENCH_V7_FIXTURE
test('M2.5 基线书库的迁移保护失败时保留原文件', { skip: !baseline }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-writing-migration-'))
  const store = new LibraryStore(directory)
  t.after(async () => {
    store.close()
    await rm(directory, { recursive: true, maxRetries: 3 })
  })
  const original = await readFile(baseline)
  await copyFile(baseline, store.dbPath)
  await writeFile(path.join(directory, 'backups'), '阻止备份创建', 'utf8')
  await assert.rejects(store.open(), /无法安全打开书库/u)
  assert.deepEqual(await readFile(store.dbPath), original)
  t.diagnostic('schema 7 活动库与迁移前原文件逐字节相同。')
})
