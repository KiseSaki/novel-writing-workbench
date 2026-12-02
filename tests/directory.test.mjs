import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { SaveQueue } from '../src/renderer/save-queue.ts'
import { appearanceStats } from '../src/shared/character-card.ts'
import { newPlotRecord } from '../src/shared/plot.ts'

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-directory-'))
  const dbPath = path.join(directory, 'library.sqlite')
  const library = new Library(dbPath)
  const reader = new Database(dbPath)
  t.after(async () => {
    reader.close()
    library.close()
    await rm(directory, { recursive: true, maxRetries: 3 })
  })
  const addWork = (bookTitle) => library.createWork({ bookTitle, volumeTitle: '第一卷', chapterTitle: '同名章' }).chapter
  return { library, reader, addWork }
}

test('真实书库内相邻章节换序，其他卷和作品不受影响，中途拒绝则整体回滚', async (t) => {
  const { library, reader, addWork } = await fixture(t)
  const first = addWork('第一部')
  const other = addWork('第二部')
  const { workId, volumeId } = first
  const change = (fields) => library.changeDirectory({ workId, volumeId, ...fields })
  const { volumes } = change({ kind: 'add-chapter', title: '第二章' })
  const secondId = volumes[0].chapters[1].id
  const nextVolume = change({ kind: 'add-volume', title: '第二卷' }).volumes[1]
  const diskRows = () => reader.prepare('SELECT * FROM chapters ORDER BY volume_id, sort_order').all()
  assert.equal(nextVolume.order, 2)
  assert.equal(change({ kind: 'add-chapter', volumeId: nextVolume.id, title: '独立章' }).volumes[1].chapters[0].order, 1)
  assert.equal(library.readChapter(secondId).body, '')
  library.saveChapter({ chapterId: first.chapterId, revision: 0, body: '  原文\n\n正文。\n' })
  library.saveChapter({ chapterId: secondId, revision: 0, body: '第二章自己的句子。' })
  const originals = new Map(diskRows().map((row) => [row.id, row]))
  assert.throws(() => change({ kind: 'move-chapter', chapterId: other.chapterId, step: -1 }))
  assert.throws(() => change({ kind: 'move-chapter', volumeId: other.volumeId, chapterId: other.chapterId, step: 1 }))
  const move = (step) => change({ kind: 'move-chapter', chapterId: secondId, step })
  const moved = move(-1).volumes[0].chapters
  assert.deepEqual(moved.map(({ id, order }) => [id, order]), [[secondId, 1], [first.chapterId, 2]])
  for (const row of diskRows()) {
    const original = originals.get(row.id)
    const order = row.id === secondId ? 1 : row.id === first.chapterId ? 2 : original.sort_order
    assert.deepEqual(row, { ...original, sort_order: order })
  }
  assert.throws(() => move(-1), /不能向该方向/u)
  const after = diskRows()
  // 只拒绝交换中的第二条 UPDATE，第一条已占用临时序号才会触发。
  reader.exec(`
    CREATE TRIGGER reject_second_update BEFORE UPDATE OF sort_order ON chapters
    WHEN OLD.id = '${first.chapterId}' AND EXISTS (
      SELECT 1 FROM chapters WHERE id = '${secondId}' AND sort_order = 3
    )
    BEGIN SELECT RAISE(ABORT, 'second update rejected'); END;
  `)
  assert.throws(() => move(1), /second update rejected/u)
  assert.deepEqual(diskRows(), after)
  assert.equal(reader.pragma('quick_check', { simple: true }), 'ok')
  t.diagnostic(`拒绝第二条更新后，独立连接读回卷内章序 ${JSON.stringify(moved)}，完整行与成功交换后相同。`)
})

test('作品最近章与正文位置分别保存，错属最近章回退到卷章顺序，TXT 只读指定作品', async (t) => {
  const { library, reader, addWork } = await fixture(t)
  const first = addWork('第一部')
  const { workId, volumeId } = first
  const change = (fields) => library.changeDirectory({ workId, volumeId, ...fields })
  const secondId = change({ kind: 'add-chapter', title: '续章' }).volumes[0].chapters[1].id
  library.openChapter(workId, secondId)
  const body = '  第一部正文。\n\n末段。\n'
  assert.deepEqual(library.saveChapter({ chapterId: secondId, revision: 0, body }), { kind: 'saved', revision: 1 })
  assert.equal(library.savePosition({ chapterId: secondId, revision: 1, selectionStart: 2, selectionEnd: 4, scrollTop: 3 }), true)
  const other = addWork('第二部')
  library.saveChapter({ chapterId: other.chapterId, revision: 0, body: '第二部独有的句子。' })
  assert.equal(library.savePosition({ chapterId: secondId, revision: 1, selectionStart: 3, selectionEnd: 5, scrollTop: 4 }), true)
  assert.equal(library.openRecent().chapter.chapterId, other.chapterId)
  const { chapter: restored } = library.openWork(workId)
  assert.equal(restored.chapterId, secondId)
  assert.deepEqual(restored.position, { selectionStart: 3, selectionEnd: 5, scrollTop: 4 })
  assert.throws(() => library.openChapter(workId, other.chapterId), /不属于/u)
  change({ kind: 'rename-volume', title: '换名卷' })
  change({ kind: 'rename-chapter', chapterId: secondId, title: '新章题' })
  change({ kind: 'move-chapter', chapterId: secondId, step: -1 })
  change({ kind: 'add-volume', title: '空卷' })
  assert.deepEqual(library.workText(workId), {
    title: '第一部', body: `第一部\n\n第1卷 换名卷\n\n第1章 新章题\n\n${body}\n\n第2章 同名章\n\n\n\n第2卷 空卷`,
  })
  reader.prepare('UPDATE work_recents SET chapter_id = ? WHERE work_id = ?').run(other.chapterId, workId)
  assert.equal(library.openRecent().chapter.chapterId, secondId)
  reader.prepare('DELETE FROM work_recents WHERE work_id = ?').run(workId)
  assert.equal(library.openWork(workId).chapter.chapterId, secondId)
})

test('跨卷移动与撤销保留原章、待存正文、人物首现及伏笔原句', async (t) => {
  const { library, reader, addWork } = await fixture(t)
  const { workId, volumeId, chapterId } = addWork('南埠夜航')
  const change = (fields) => library.changeDirectory({ workId, volumeId, ...fields })
  const nextId = change({ kind: 'add-chapter', title: '同卷次章' }).volumes[0].chapters[1].id
  const targetVolumeId = change({ kind: 'add-volume', title: '岸边' }).volumes[1].id
  const emptyId = change({ kind: 'add-volume', title: '空卷' }).volumes[2].id
  const [targetFirst, targetLast] = ['潮落', '灯亮'].map((title, index) => change({ kind: 'add-chapter', volumeId: targetVolumeId, title })
    .volumes[1].chapters[index].id)
  const foreign = addWork('另一部书')

  const body = '沈砚把灯留在渡口。'
  assert.deepEqual(library.saveChapter({ chapterId, revision: 0, body }), { kind: 'saved', revision: 1 })
  library.saveChapter({ chapterId: nextId, revision: 0, body: '沈砚返回。' })
  const position = { selectionStart: 0, selectionEnd: 2, scrollTop: 0 }
  library.savePosition({ chapterId, revision: 1, ...position })
  const person = library.characters.save({ workId, name: '沈砚', aliases: [], notes: '' })
  for (const id of [chapterId, nextId]) {
    library.characters.change({ action: 'register', workId, characterId: person, kind: 'appearance',
      selection: { chapterId: id, revision: 1, start: 0, end: 2 } })
  }
  const clue = newPlotRecord('clue', '留灯', randomUUID(), chapterId)
  library.plot.save(workId, { record: clue, selection: { chapterId, revision: 1, start: 2, end: body.length } })
  const firstAppearance = () => appearanceStats(library.characters.read(workId, person).occurrences)
    .firsts.find(({ kind }) => kind === 'appearance').first
  const source = firstAppearance()
  const [setup] = library.plot.sources(workId, clue.id)
  const draft = `${body}\n潮水涨了。`
  const queue = new SaveQueue(chapterId, { body, revision: 1 }, async (write) => library.saveChapter(write), () => {})
  t.after(() => queue.stopTimer())
  queue.edit(draft)
  queue.stopTimer()
  const transfer = (fields) => change({ kind: 'transfer-chapter', chapterId, targetVolumeId, beforeChapterId: targetLast, ...fields })
  const rows = () => reader.prepare('SELECT * FROM chapters ORDER BY id').all()
  const original = rows()
  assert.throws(() => transfer({ targetVolumeId: foreign.volumeId, beforeChapterId: null }), /另一卷/u)
  assert.throws(() => transfer({ beforeChapterId: nextId }), /目标章节/u)
  assert.deepEqual(rows(), original)

  const moved = transfer()
  assert.deepEqual(moved.volumes.map(({ chapters }) => chapters.map(({ id }) => id)), [[nextId], [targetFirst, chapterId, targetLast], []])
  assert.deepEqual(library.readChapter(chapterId), {
    ...library.readChapter(chapterId), chapterId, volumeId: targetVolumeId, chapterOrder: 2, body, revision: 1, position,
  })
  assert.equal(queue.status, 'pending')
  assert.equal(firstAppearance().chapterId, nextId)
  assert.deepEqual(library.characters.read(workId, person).occurrences.find(({ chapterId: id }) => id === chapterId), source)
  assert.deepEqual(library.plot.sources(workId, clue.id), [setup])
  assert.equal(library.openWork(workId).chapter.chapterId, chapterId)

  const revoked = transfer(moved.chapterMove.undo)
  assert.deepEqual(revoked.volumes.map(({ chapters }) => chapters.map(({ id }) => id)), [[chapterId, nextId], [targetFirst, targetLast], []])
  assert.deepEqual(firstAppearance(), source)
  const empty = transfer({ targetVolumeId: emptyId, beforeChapterId: null })
  assert.deepEqual(empty.volumes[2].chapters.map(({ id }) => id), [chapterId])
  assert.equal(await queue.flush(), true)
  assert.equal(library.readChapter(chapterId).body, draft)
  const changed = change({ kind: 'add-chapter', volumeId: emptyId, title: '新增尾章' })
  const restored = transfer(empty.chapterMove.undo)
  assert.deepEqual(restored.volumes.map(({ chapters }) => chapters.map(({ id }) => id)),
    [[chapterId, nextId], [targetFirst, targetLast], [changed.volumes[2].chapters[1].id]])
  assert.throws(() => transfer(empty.chapterMove.undo), /所在卷已变化/u)
})
