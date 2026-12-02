import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'
import { inspectLibrary } from '../src/main/library-schema.ts'
import { manuscriptPreview } from '../src/shared/collaboration.ts'
import { bufferCalendar, captureCleanCopy, copySection, publicationBuffer, publicationDifferences } from '../src/shared/publication.ts'
import { mergeWork, mergeWorkAfterReceipt } from '../src/shared/webdav-merge.ts'
import { readSnapshot, retainsDirectory, snapshotVersion } from '../src/shared/work-snapshot.ts'

const snapshot = (work) => readSnapshot(JSON.stringify(work), work.id)
const connection = '隔离发稿测试'

function example() {
  const [first, second, gap, later] = [41, 42, 43, 44].map((n) => ({ id: randomUUID(), title: `第${n}章`, body: '' }))
  const work = snapshot({ id: randomUUID(), version: 7, title: '候潮',
    volumes: [{ id: randomUUID(), title: '上卷', chapters: [first] }, { id: randomUUID(), title: '下卷', chapters: [second, gap, later] }],
    planning: { plan: null, ideas: [], scenes: [], progress: [first, second, later].map(({ id }) => ({ chapterId: id, status: 'done' })) } })
  const alpha = { id: randomUUID(), kind: 'destination', name: '甲站', startId: first.id }
  const beta = { id: randomUUID(), kind: 'destination', name: '乙站', startId: second.id }
  const rhythm = { id: 'rhythm', kind: 'rhythm', chaptersPerDay: 2 }
  const old = '守夜人看见旧灯。海风渐起。钟声落下。废桥沉没。'
  const last = '守夜人看见新灯。海风渐起。潮汐来了。钟声落下。'
  const formatted = (body) => manuscriptPreview([{ ...first, body }, second], 'submission', true, first.id)
  const copy1 = captureCleanCopy(formatted(old), randomUUID(), 10)
  const copy2 = captureCleanCopy(formatted('第二次。'), randomUUID(), 20)
  const mark = { id: randomUUID(), kind: 'sent', chapterId: first.id, copyId: copy1.id, destinationId: beta.id, at: 30 }
  return { work, first, second, gap, later, alpha, beta, rhythm, old, last, copy1, copy2, mark }
}

test('实际预览范围、章序、标点与空行可原样取回，逐句对照跨越长段插入', () => {
  const { first, second, old, last } = example()
  const chapters = [{ ...first, body: '  东岸!\n\n\n下一段?  \n' }, { ...second, body: '西岸。' }]
  const preview = manuscriptPreview(chapters, 'submission', true)
  const full = captureCleanCopy(preview, randomUUID(), 11)
  assert.equal(full.text, '第1章 第41章\n\n东岸！\n\n下一段？\n\n第2章 第42章\n\n西岸。')
  const currentChapter = manuscriptPreview(chapters, 'submission', true, second.id)
  assert.equal(copySection(full, second.id).text, currentChapter.text)
  assert.deepEqual(publicationDifferences(old, last).map(({ kind }) => kind), ['change', 'same', 'add', 'same', 'remove'])
  const extra = Array.from({ length: 31 }, (_, index) => `插入第${index}句。`).join('')
  assert.deepEqual(publicationDifferences('第一句。锚点句。', `第一句。${extra}锚点句。`).map(({ kind }) => kind),
    ['same', ...Array(31).fill('add'), 'same'])
})

test('首部与中段插入和后文同句时，保留有连续上下文的原句', () => {
  const original = '潮声渐起。船灯亮了。远帆靠岸。'
  const addition = '船灯亮了。锣声响了。'
  assert.deepEqual(publicationDifferences(original, addition + original), [
    { kind: 'add', after: '船灯亮了。' }, { kind: 'add', after: '锣声响了。' },
    ...['潮声渐起。', '船灯亮了。', '远帆靠岸。'].map((text) => ({ kind: 'same', before: text, after: text })),
  ])
  assert.deepEqual(publicationDifferences('序幕开始。' + original + '旧章收尾。',
    '序幕开始。' + addition + original + '新章收尾。').map(({ kind }) => kind),
  ['same', 'add', 'add', 'same', 'same', 'same', 'change'])
  assert.deepEqual(publicationDifferences(addition + original, original).map(({ kind }) => kind),
    ['remove', 'remove', 'same', 'same', 'same'])
})

test('长稿的局部改写和重复句插入保留其余句，长段重写保留两稿共同的有序原句', () => {
  const repeated = '守灯人低语。潮水又涨。'.repeat(2500)
  const mixed = publicationDifferences('旧灯。' + repeated + '缆绳绷紧。远船来了。',
    '新灯。守灯人低语。插入一声响。' + repeated + '远船来了。')
  assert.equal(mixed.filter(({ kind }) => kind === 'same').length, 5001)
  assert.deepEqual(mixed.filter(({ kind }) => kind !== 'same').map(({ kind }) => kind), ['change', 'add', 'add', 'remove'])
  const paragraph = (word) => Array.from({ length: 300 }, (_, index) => `${word}第${index}句。`).join('')
  const anchor = '同一处码头仍在。'
  const rewritten = publicationDifferences(paragraph('旧前段') + anchor + paragraph('旧后段'),
    paragraph('新前段') + anchor + paragraph('新后段'))
  assert.deepEqual(rewritten.filter(({ kind }) => kind === 'same'), [{ kind: 'same', before: anchor, after: anchor }])
  assert.equal(rewritten.filter(({ kind }) => kind === 'change').length, 600)
})

test('259 句大段改写保留两条逐字相同的重复原句', () => {
  const duplicate = '保留的灯一直亮着。'
  const numbered = (prefix) => Array.from({ length: 256 }, (_, index) => `${prefix}第${index + 1}句。`)
  const before = ['旧首句。', duplicate, duplicate, ...numbered('旧稿')]
  const after = ['新首句。', duplicate, duplicate, ...numbered('新稿')]
  assert.deepEqual(publicationDifferences(before.join(''), after.join('')), before.map((sentence, index) => ({
    kind: sentence === after[index] ? 'same' : 'change', before: sentence, after: after[index],
  })))
})

test('两个目的地从各自的下一待发章计算跨卷的连续已完成章、完整天数和第一缺口', () => {
  const { work, first, second, gap, alpha, beta, rhythm, mark } = example()
  const state = { ...work, publication: [alpha, beta, rhythm, mark] }
  const a = publicationBuffer(state, alpha, 2), b = publicationBuffer(state, beta, 2)
  assert.deepEqual([a.next.id, a.ready.map(({ id }) => id), a.days, a.gap.id], [first.id, [first.id, second.id], 1, gap.id])
  assert.deepEqual([b.next.id, b.ready.map(({ id }) => id), b.days, b.gap.id], [second.id, [second.id], 0, gap.id])
  assert.deepEqual(bufferCalendar([...a.ready, b.next], 2, new Date(2026, 10, 30)), [
    { date: '2026-11-30', chapters: a.ready, full: true }, { date: '2026-12-01', chapters: [b.next], full: false },
  ])
  const advanced = publicationBuffer({ ...state, publication: [...state.publication, { ...mark, destinationId: alpha.id }] }, alpha, 2)
  assert.equal(advanced.next.id, second.id)
})

test('v24 校验引用和原文，合并独立新增与更正，并对同条冲突保留两端选择', () => {
  const { work, copy1, copy2, alpha, beta, rhythm, mark, second } = example()
  const base = snapshot({ ...work, version: 24, publication: [copy1, copy2, alpha, beta, rhythm, mark] })
  const patch = (entry) => snapshot({ ...base, publication: [...base.publication.filter(({ id }) => id !== entry.id), entry] })
  const correction = { ...mark, destinationId: alpha.id }
  const duplicate = { ...mark, id: randomUUID(), copyId: copy2.id }
  const local = patch(correction)
  const remote = patch(duplicate)
  const merged = mergeWork(base, local, remote)
  assert.equal(merged.conflicts.length, 0)
  assert.deepEqual(snapshot(merged.work).publication.filter(({ kind }) => kind === 'sent').map(({ id }) => id).sort(), [mark.id, duplicate.id].sort())
  const conflict = mergeWork(base, local, patch({ ...mark, copyId: copy2.id }))
  assert.deepEqual(conflict.conflicts.map(({ id }) => id), [`publication:${mark.id}`])
  const chosen = mergeWork(base, local, patch({ ...mark, copyId: copy2.id }), { [`publication:${mark.id}`]: { side: 'remote' } })
  assert.equal(chosen.work.publication.find(({ id }) => id === mark.id).copyId, copy2.id)
  const receipt = mergeWorkAfterReceipt(base, patch({ ...rhythm, chaptersPerDay: 3 }), remote)
  assert.equal(receipt.work.publication.find(({ id }) => id === 'rhythm').chaptersPerDay, 3)
  assert.throws(() => patch({ ...mark, chapterId: second.id }), /无效数据/u)
  const rewrittenCopy = patch({ ...copy1, text: copy1.text.replace('旧', '新') })
  assert.equal(retainsDirectory(base, rewrittenCopy), false)
  assert.equal(retainsDirectory(base, work), false)
  assert.equal(snapshotVersion(work), 7)
  assert.throws(() => snapshot({ ...base, version: 23 }), /无效数据/u)
})

test('Windows 34→36 迁移保护、落盘纠错和手动备份恢复保留同书原文且隔离其他书', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'publication-'))
  const store = new LibraryStore(root)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const { work, first, alpha, beta, copy1, copy2, mark, rhythm } = example()
  const other = example().work
  let library = await store.open()
  assert.ok(library.webdav.apply(connection, undefined, work, '"旧版"', 100))
  assert.ok(library.webdav.apply(connection, undefined, other, '"另一本"', 100))
  store.close()
  const old = new Database(store.dbPath)
  old.exec('DROP TABLE reader_feedback; DROP TABLE income_rows; DROP TABLE income_consent; DROP TABLE story_routes; DROP TABLE revision_explanations; DROP TABLE blind_reading_rounds; DROP TABLE testimony_records; DROP TABLE publication_records; PRAGMA user_version=34')
  assert.equal(inspectLibrary(old).legacy, true)
  old.close()
  library = await store.open()
  assert.equal(library.describe().schema, 40)
  assert.equal(readdirSync(store.migrationDir).length, 1)
  const before = library.readChapter(first.id)
  const write = async (record, expected = null) => store.writeProtected((db) => db.webdav.writePublication(work.id, record, expected))
  for (const entry of [alpha, beta, copy1, copy2, mark, rhythm]) await write(entry)
  await write(copy1)
  await assert.rejects(write({ ...copy1, at: 99 }, copy1), /已变化/u)
  const corrected = { ...mark, copyId: copy2.id, destinationId: alpha.id }
  await write(corrected, mark)
  await assert.rejects(write({ ...corrected, copyId: copy1.id }, mark), /已变化/u)
  assert.deepEqual(library.readChapter(first.id), before)
  assert.equal(library.webdav.snapshot(other.id).publication, undefined)
  const saved = snapshot(library.webdav.snapshot(work.id))
  const backup = path.join(root, '同书发稿.sqlite')
  await store.manualBackup(backup)
  await write({ ...rhythm, chaptersPerDay: 4 }, rhythm)
  const preview = await store.stageRestore(backup)
  await store.restore(preview.id)
  assert.deepEqual(await store.using((db) => snapshot(db.webdav.snapshot(work.id))), saved)
  assert.equal(await store.using((db) => db.webdav.snapshot(other.id).publication), undefined)
})
