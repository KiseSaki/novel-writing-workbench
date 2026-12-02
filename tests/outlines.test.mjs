import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'

const empty = { body: '', revision: 0 }
const defaultLayout = { directory: true, resources: false, focused: false }

function owner({ workId, volumeId, chapterId }, level) {
  return { workId, volumeId, chapterId, level }
}

test('M2.1 按三级稳定 ID 保存、校验归属并独立于正文历史，快照和重开可读回', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'workbench-outlines-'))
  const store = new LibraryStore(directory, { now: () => new Date(2026, 10, 26) })
  t.after(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const library = await store.open()
  const ferry = library.createWork({ bookTitle: '南埠夜航', volumeTitle: '回潮', chapterTitle: '渡口' }).chapter
  const { workId, volumeId, chapterId } = ferry
  const tree = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '借灯' })
  const lamp = library.readChapter(tree.volumes[0].chapters[1].id)
  const otherVolume = library.changeDirectory({ kind: 'add-volume', workId, title: '潮尽' }).volumes[1].id
  const next = library.readChapter(library.changeDirectory({
    kind: 'add-chapter', workId, volumeId: otherVolume, title: '问潮',
  }).volumes[1].chapters[0].id)
  const secondWork = library.createWork({ bookTitle: '北岸来信', volumeTitle: '远帆', chapterTitle: '启程' }).chapter
  const chapters = [ferry, lamp, next, secondWork]
  library.saveChapter({ chapterId, revision: 0, body: '  沈砚把一盏青灯放在石阶上。\n\n原句还有下文。' })
  library.retainVersion({ chapterId, revision: 1 })
  library.savePosition({ chapterId, revision: 1, selectionStart: 2, selectionEnd: 6, scrollTop: 40 })
  const original = chapters.map((chapter) => library.chapterHistory(chapter.chapterId))
  assert.deepEqual(library.openChapter(workId, chapterId).outlines, { chapter: empty, volume: empty, work: empty })
  assert.deepEqual(await store.saveOutline({ ...owner(ferry, 'chapter'), ...empty }), { kind: 'saved', revision: 0 })

  const edits = [
    [ferry, 'chapter', '  渡口：青灯。\r\n\r\n再等潮。\r'],
    [ferry, 'volume', '回潮：守灯。'],
    [ferry, 'work', '南埠：沿江夜航。'],
    [lamp, 'chapter', '借灯：阿禾应门。'],
    [next, 'volume', '潮尽：船归。'],
    [secondWork, 'work', '北岸：寄出一封信。'],
  ]
  for (const [chapter, level, body] of edits) {
    const write = { ...owner(chapter, level), body, revision: 0 }
    assert.deepEqual(await store.saveOutline(write), { kind: 'saved', revision: 1 })
    assert.deepEqual(await store.saveOutline(write), { kind: 'saved', revision: 1 })
  }
  const stale = { ...owner(ferry, 'chapter'), body: '旧修订', revision: 0 }
  assert.deepEqual(await store.saveOutline(stale), { kind: 'conflict' })
  for (const level of ['chapter', 'volume', 'work']) {
    await assert.rejects(store.saveOutline({ ...stale, level, workId: secondWork.workId }), /不匹配/u)
    assert.throws(() => library.readOutline({ ...stale, level, volumeId: otherVolume }), /不匹配/u)
  }
  const daily = new Database(path.join(store.dailyDir, '2026-11-26.sqlite'), { readonly: true, fileMustExist: true })
  try {
    assert.equal(daily.prepare('SELECT COUNT(*) AS n FROM chapter_outlines').get().n, 0)
    assert.equal(daily.prepare('SELECT COUNT(*) AS n FROM chapter_versions').get().n, 1)
  } finally {
    daily.close()
  }
  assert.deepEqual(chapters.map((chapter) => library.chapterHistory(chapter.chapterId)), original)

  const bodies = (desk) => Object.values(desk.outlines).map(({ body }) => body)
  assert.deepEqual(bodies(library.openChapter(workId, lamp.chapterId)), [edits[3][2], edits[1][2], edits[2][2]])
  assert.deepEqual(bodies(library.openChapter(workId, next.chapterId)), ['', edits[4][2], edits[2][2]])
  assert.deepEqual(bodies(library.openWork(secondWork.workId)), ['', '', edits[5][2]])
  assert.deepEqual(library.openWork(secondWork.workId).layout, defaultLayout)
  const layout = { directory: true, resources: true, focused: true }
  library.saveWritingLayout(workId, layout)
  library.changeDirectory({ kind: 'rename-chapter', ...owner(ferry, 'chapter'), title: '雨过渡口' })
  library.changeDirectory({ kind: 'move-chapter', ...owner(ferry, 'chapter'), step: 1 })
  const desk = library.openChapter(workId, chapterId)
  assert.deepEqual(desk.outlines.chapter, { body: '  渡口：青灯。\n\n再等潮。\n', revision: 1 })
  assert.deepEqual(desk.layout, layout)

  const backup = await store.manualBackup(path.join(directory, '写作书库.sqlite'))
  const cleared = { ...owner(ferry, 'chapter'), body: '', revision: 1 }
  assert.deepEqual(await store.saveOutline(cleared), { kind: 'saved', revision: 2 })
  assert.deepEqual(library.readOutline(cleared), { body: '', revision: 2 })
  await store.save({ chapterId, revision: 1, body: '备份后的正文。' })
  const preview = await store.stageRestore(backup)
  const restored = await store.restore(preview.id)
  assert.deepEqual(restored.desk, desk)
  const protectedDb = new Database(restored.backupPath, { readonly: true, fileMustExist: true })
  try {
    assert.equal(protectedDb.prepare('SELECT body FROM chapters WHERE id = ?').get(chapterId).body, '备份后的正文。')
    assert.equal(protectedDb.prepare('SELECT body FROM chapter_outlines WHERE owner_id = ?').get(chapterId).body, '')
  } finally {
    protectedDb.close()
  }
  store.close()
  const reopened = await store.open()
  assert.deepEqual(reopened.openRecent(), desk)
  assert.deepEqual(reopened.chapterHistory(chapterId).versions, original[0].versions)
  assert.deepEqual(bodies(reopened.openWork(secondWork.workId)), ['', '', edits[5][2]])
  t.diagnostic(JSON.stringify({ owners: chapters.map((chapter) => owner(chapter, 'chapter')),
    dailyBeforeOutline: true, historyUnchanged: true, restoredOutlines: desk.outlines, restoredLayout: layout }))
})
