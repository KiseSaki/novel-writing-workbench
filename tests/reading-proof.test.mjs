import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { manuscriptPreview } from '../src/shared/collaboration.ts'
import { locateProofing, orderedNames, proofRecordId, proofTerms, pronunciationWords, readAs,
  readingParagraphs, sameScenePairs, splitSpeech } from '../src/shared/reading-proof.ts'
import { readDeskRecord } from '../src/shared/writing-desk.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'

test('V4.4 净稿保留中文引号、空行和原文偏移，过期的重复原段必须重选', async () => {
  const body = '湾里落雨！“阿娘说：『风要来了。』\n\n“把船拉回来。”他转身。\n🛶灯还在。'
  const chapter = { id: randomUUID(), title: '回潮', volume: '一卷', body, revision: 3 }
  const rows = readingParagraphs(body)
  assert.equal(rows.map(({ text }) => text).join('\n'), manuscriptPreview([chapter], 'manuscript').sections[0].body)
  assert.deepEqual(rows.map(({ parts }) => parts.map(({ text, dialogue }) => [text, dialogue])), [
    [['湾里落雨！', false], ['“阿娘说：『风要来了。』', true]],
    [],
    [['“把船拉回来。”', true], ['他转身。', false]],
    [['🛶灯还在。', false]],
  ])
  const target = { chapter, start: rows[2].start, end: rows[2].end }
  assert.equal(body.slice(target.start, target.end), rows[2].text)
  assert.deepEqual(await locateProofing('旧事。\n' + body, target), { start: target.start + 4, end: target.end + 4 })
  assert.equal(await locateProofing(body + '\n' + rows[2].text, target), undefined)
  assert.deepEqual(await locateProofing(body, target), { start: target.start, end: target.end })
  const long = '话'.repeat(899) + '🛶没写完。'
  assert.ok(splitSpeech(long).every((chunk) => chunk.length <= 900 && chunk.isWellFormed()))
  assert.equal(splitSpeech(long).join(''), long)
})

test('V4.4 同场候选用词典读音，保留原句和已有称谓，异场角色及有意同音排除', async () => {
  const body = '岸边，沈灵举灯。\n“请留一下。”沈凌靠岸。\n\n***\n\n另一处传来沈玲的声音。\n'
  const chapter = { id: randomUUID(), title: '同场', volume: '', body, revision: 3 }
  const people = [
    { id: randomUUID(), name: '沈灵', aliases: ['小灵'], notes: '' },
    { id: randomUUID(), name: '沈凌', aliases: ['老凌'], notes: '' },
    { id: randomUUID(), name: '沈玲', aliases: [], notes: '' },
  ]
  const term = { id: randomUUID(), kind: 'word', group: 'person', text: '沈凌', approved: true, pronunciation: '沈岭' }
  const pairs = sameScenePairs(chapter, [], people, [term])
  assert.deepEqual(pairs.map(({ entries }) => entries.map(({ name }) => name.term)), [['沈灵', '沈凌']])
  const [, second] = pairs[0].entries
  assert.deepEqual(second.name.aliases, ['老凌'])
  assert.equal(second.sentence, '沈凌靠岸。')
  assert.equal(body.slice(second.start, second.end), '沈凌')
  const terms = proofTerms([term.text])
  assert.equal(readAs(second.sentence, pronunciationWords([term]), terms), '沈岭靠岸。')
  assert.equal(sameScenePairs(chapter, [], people, [{ ...term, pronunciation: '段柏' }]).length, 0)
  const [text, other] = orderedNames('沈灵', '沈凌')
  assert.equal(sameScenePairs(chapter, [], people, [term, {
    id: await proofRecordId('pair', [text, other]), kind: 'homophones', text, other,
  }]).length, 0)
  const at = body.indexOf('\n')
  const scene = { title: '单独场', source: { quote: body.slice(0, at), location: { chapterId: chapter.id, revision: 3, start: 0, end: at } } }
  assert.equal(sameScenePairs(chapter, [scene], people, [term]).length, 0)
})

test('V4.4 案头旧库按原结构升级，读音和同音确认进入 v22 且不进入正式稿', async (t) => {
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  t.after(() => library.close())
  const { chapter } = library.createWork({ bookTitle: '回潮', volumeTitle: '上卷', chapterTitle: '潮汐' })
  const otherWork = library.createWork({ bookTitle: '另一本', volumeTitle: '上卷', chapterTitle: '远岸' }).chapter.workId
  db.prepare('UPDATE chapters SET body = ? WHERE id = ?').run('沈灵举灯。沈凌靠岸。', chapter.chapterId)
  const before = { id: randomUUID(), kind: 'word', group: 'person', text: '沈凌', approved: true }
  library.writeDeskRecord(chapter.workId, readDeskRecord(before), null)
  const v20 = library.webdav.snapshot(chapter.workId)
  assert.equal(v20.version, 20)
  db.exec('DROP TABLE reader_feedback; DROP TABLE income_rows; DROP TABLE income_consent; DROP TABLE story_routes; DROP TABLE revision_explanations; DROP TABLE blind_reading_rounds; DROP TABLE testimony_records; DROP TABLE publication_records; DROP VIEW active_chapters; DROP TABLE chapter_flow; PRAGMA user_version = 32')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(db.pragma('user_version', { simple: true }), 40)
  assert.deepEqual(library.webdav.snapshot(chapter.workId), v20)
  const word = readDeskRecord({ ...before, pronunciation: '沈岭' })
  assert.throws(() => readDeskRecord({ ...before, pronunciation: 'shen ling' }), /案头资料无效/u)
  library.writeDeskRecord(chapter.workId, word, before)
  const [text, other] = orderedNames('沈灵', '沈凌')
  const pair = readDeskRecord({ id: await proofRecordId('pair', [text, other]), kind: 'homophones', text, other })
  library.writeDeskRecord(chapter.workId, pair, null)
  const v22 = library.webdav.snapshot(chapter.workId)
  assert.equal(v22.version, 22)
  assert.deepEqual(readSnapshot(JSON.stringify(v22), chapter.workId), v22)
  assert.throws(() => readSnapshot(JSON.stringify({ ...v22, version: 20 }), chapter.workId), /无效数据/u)
  assert.deepEqual(library.webdav.deskRecords(otherWork), [])
  assert.equal(library.reviewManuscript(chapter.workId).chapters[0].body, '沈灵举灯。沈凌靠岸。')
  const remote = structuredClone(v22), local = structuredClone(v22)
  remote.writingDesk.find(({ id }) => id === word.id).pronunciation = '沈零'
  local.writingDesk.find(({ id }) => id === word.id).pronunciation = '沈龄'
  const conflicts = mergeWork(v22, local, remote).conflicts
  assert.ok(conflicts.some((item) => JSON.stringify(item).includes('读作 沈零') && JSON.stringify(item).includes('读作 沈龄')))
})
