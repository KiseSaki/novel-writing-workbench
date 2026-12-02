import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { SaveQueue } from '../src/renderer/save-queue.ts'

test('COMMIT 阶段回滚后用原修订号保存可写的新草稿', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-commit-'))
  const dbPath = path.join(directory, 'library.sqlite')
  const library = new Library(dbPath)
  const observer = new Database(dbPath)
  t.after(async () => {
    observer.close()
    library.close()
    await rm(directory, { recursive: true })
  })

  const { chapter: { chapterId } } = library.createWork({
    bookTitle: '验收作品', volumeTitle: '验收卷', chapterTitle: '验收章',
  })
  const original = { body: '原有正文。', revision: 1 }
  assert.deepEqual(library.saveChapter({ chapterId, body: original.body, revision: 0 }), {
    kind: 'saved', revision: 1,
  })

  // 只让旧草稿产生延迟外键错误。UPDATE 能执行，约束在 COMMIT 时才检查。
  observer.exec(`
    CREATE TABLE commit_fixture (
      work_id TEXT NOT NULL REFERENCES works(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER reject_at_commit AFTER UPDATE OF body ON chapters
    WHEN NEW.body = '旧草稿。'
    BEGIN
      INSERT INTO commit_fixture VALUES ('缺失的作品');
    END;
  `)
  const readDisk = () => observer.prepare('SELECT body, revision FROM chapters WHERE id = ?').get(chapterId)
  const requests = []
  const results = []
  const queue = new SaveQueue(chapterId, original, async (write) => {
    requests.push(write)
    try {
      const result = library.saveChapter(write)
      results.push(result)
      return result
    } catch (error) {
      t.diagnostic(error.stack)
      throw error
    }
  }, () => {})

  queue.edit('旧草稿。')
  assert.equal(await queue.flush(), false)
  assert.equal(queue.status, 'failed')
  assert.deepEqual(readDisk(), original)
  assert.equal(observer.prepare('SELECT COUNT(*) FROM commit_fixture').pluck().get(), 0)
  t.diagnostic(`COMMIT 失败后独立连接读回：${JSON.stringify(readDisk())}`)

  queue.edit('最新改稿。')
  const retried = await queue.flush(true)
  assert.deepEqual(requests, [
    { chapterId, body: '旧草稿。', revision: 1 },
    { chapterId, body: '最新改稿。', revision: 1 },
  ])
  assert.equal(retried, true)
  assert.equal(queue.status, 'saved')
  assert.equal(queue.savedRevision, 2)
  assert.deepEqual(results, [
    { kind: 'rolled-back', baseConfirmed: true },
    { kind: 'saved', revision: 2 },
  ])
  assert.deepEqual(readDisk(), { body: '最新改稿。', revision: 2 })
  assert.equal(observer.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name = 'reject_at_commit'").pluck().get(), 1)
  assert.equal(observer.pragma('quick_check', { simple: true }), 'ok')
  t.diagnostic(`原触发器仍在，重试请求和回执：${JSON.stringify({ requests, results, committed: readDisk() })}`)
})
