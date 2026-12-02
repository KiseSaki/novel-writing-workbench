import { removeV33Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'

const blank = { title: '渡口问灯', place: '', viewpoint: '', goal: '', conflict: '', outcome: '', characterIds: [] }

async function fixture(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'workbench-planning-'))
  const file = path.join(folder, 'library.sqlite')
  const library = new Library(file)
  const db = new Database(file)
  t.after(async () => {
    db.close()
    library.close()
    await rm(folder, { recursive: true })
  })
  const addWork = (bookTitle) => library.createWork({ bookTitle, volumeTitle: '第一卷', chapterTitle: '渡口' }).chapter
  return { library, db, addWork }
}

test('M2.3 灵感稳定归档，拒绝跨作品章与人物，作品策划互相隔离', async (t) => {
  const { library, addWork } = await fixture(t)
  const first = addWork('南埠夜航')
  const other = addWork('北岸别记')
  const idea = { id: randomUUID(), body: '青灯在无人渡口自行亮起', workId: null, chapterId: null, characterId: null }
  const firstPerson = library.characters.save({ workId: first.workId, name: '沈砚', aliases: [], notes: '渡船灯号' })
  const otherPerson = library.characters.save({ workId: other.workId, name: '沈砚', aliases: [], notes: '另一人' })
  const { planning } = library
  planning.saveIdea(idea)
  planning.saveIdea(idea)
  assert.deepEqual(planning.ideas(null), [idea])
  const filed = { ...idea, workId: first.workId, chapterId: first.chapterId, characterId: firstPerson }
  assert.throws(() => planning.saveIdea({ ...filed, workId: null }), /先选择作品/u)
  assert.throws(() => planning.saveIdea({ ...filed, chapterId: other.chapterId }), /章节不属于/u)
  assert.throws(() => planning.saveIdea({ ...filed, characterId: otherPerson }), /人物不属于/u)
  assert.deepEqual(planning.ideas(null), [idea])
  assert.deepEqual(planning.ideaChapters(first.workId).map(({ id }) => id), [first.chapterId])
  planning.saveIdea(filed)
  assert.deepEqual(planning.ideas(first.workId), [filed])
  assert.deepEqual(planning.ideas(null), [])
  assert.deepEqual(planning.ideas(other.workId), [])
  const plan = { pitch: '守灯人夜访', genre: '悬疑', theme: '信任', synopsis: idea.body, sellingPoints: '水乡灯号' }
  planning.savePlan(first.workId, plan)
  assert.deepEqual(planning.readPlan(first.workId), plan)
  assert.deepEqual(Object.values(planning.readPlan(other.workId)), ['', '', '', '', ''])
})

test('M2.3 场景拒绝错属和非法选区，正文和关联随事务提交，歧义保留旧摘录', async (t) => {
  const { library, db, addWork } = await fixture(t)
  const first = addWork('南埠夜航')
  const other = addWork('北岸别记')
  const owner = { workId: first.workId, chapterId: first.chapterId }
  const otherOwner = { workId: other.workId, chapterId: other.chapterId }
  const person = (workId) => library.characters.save({ workId, name: '沈砚', aliases: [], notes: '' })
  const card = { ...owner, ...blank, id: randomUUID(), characterIds: [person(first.workId)], viewpoint: '沈砚' }
  const { planning } = library
  assert.deepEqual(planning.saveScene(card).map(({ id, source }) => ({ id, source })), [{ id: card.id, source: null }])
  assert.throws(() => planning.saveScene({ ...card, ...otherOwner, characterIds: [] }), /场景不属于/u)
  assert.throws(() => planning.saveScene({ ...card, characterIds: [person(other.workId)] }), /人物不属于/u)
  assert.deepEqual(planning.scenes(otherOwner), [])
  const body = '月照渡口🌙，无人应答。'
  const quote = '无人应答。'
  const start = body.indexOf(quote)
  const save = (revision, text) => library.saveChapter({ chapterId: owner.chapterId, revision, body: text })
  assert.equal(save(0, body).kind, 'saved')
  const selection = { chapterId: owner.chapterId, revision: 1, start, end: body.length }
  for (const invalid of [
    { chapterId: other.chapterId }, { revision: 0 }, { start: 5 }, { start: body.length }, { end: body.length + 1 },
  ]) assert.throws(() => planning.saveScene({ ...card, selection: { ...selection, ...invalid } }))
  assert.equal(planning.scenes(owner)[0].source, null)
  const read = () => planning.scenes(owner)[0]
  assert.deepEqual(planning.saveScene({ ...card, selection })[0].source, { quote, location: selection })
  assert.deepEqual(planning.saveScene({ ...card, place: '石阶' })[0].source, { quote, location: selection })
  assert.equal(library.readChapter(owner.chapterId).body, body)
  const newBody = '入夜。' + body
  db.exec(`
    CREATE TRIGGER reject_scene_anchor BEFORE UPDATE ON scene_sources
    BEGIN SELECT RAISE(ABORT, 'reject scene anchor'); END;
  `)
  assert.equal(save(1, newBody).kind, 'rolled-back')
  assert.equal(library.readChapter(owner.chapterId).body, body)
  assert.deepEqual(read().source, { quote, location: selection })
  db.exec('DROP TRIGGER reject_scene_anchor')
  assert.equal(save(1, newBody).kind, 'saved')
  assert.deepEqual(read().source, { quote, location: { ...selection, revision: 2, start: start + 3, end: body.length + 3 } })
  assert.equal(save(2, newBody + '\n' + newBody).kind, 'saved')
  assert.deepEqual(read().source, { quote, location: null })
  assert.deepEqual(read().characterIds, card.characterIds)
})

test('M2.3 卷序、卷内拖放、章节状态按稳定条目保存并供 TXT 导出', async (t) => {
  const { library, addWork } = await fixture(t)
  const { workId, volumeId, chapterId } = addWork('南埠夜航')
  const other = addWork('北岸别记')
  const change = (fields) => library.changeDirectory({ workId, volumeId, ...fields })
  const secondId = change({ kind: 'add-chapter', title: '借灯' }).volumes[0].chapters[1].id
  const thirdId = change({ kind: 'add-chapter', title: '归航' }).volumes[0].chapters[2].id
  const secondVolume = change({ kind: 'add-volume', title: '尾潮' }).volumes[1].id
  const final = change({ kind: 'add-chapter', volumeId: secondVolume, title: '岸信' }).volumes[1].chapters[0].id
  assert.throws(() => change({ kind: 'reorder-chapter', chapterId, targetId: final, edge: 'after' }), /当前卷/u)
  assert.throws(() => change({ kind: 'chapter-status', chapterId: other.chapterId, status: 'done' }))
  change({ kind: 'chapter-status', chapterId, status: 'done' })
  change({ kind: 'move-volume', volumeId: secondVolume, step: -1 })
  change({ kind: 'reorder-chapter', chapterId, targetId: thirdId, edge: 'after' })
  const original = library.openChapter(workId, chapterId).chapter
  const desk = library.openWork(workId)
  assert.deepEqual(desk.chapter, original)
  assert.deepEqual(desk.directory.volumes.map(({ id, chapters }) => [id, chapters.map((item) => [item.id, item.status])]), [
    [secondVolume, [[final, 'draft']]], [volumeId, [[secondId, 'draft'], [thirdId, 'draft'], [chapterId, 'done']]],
  ])
  assert.match(library.workText(workId).body, /第1卷 尾潮\n\n第1章 岸信[\s\S]*第2卷 第一卷[\s\S]*第1章 借灯[\s\S]*第2章 归航[\s\S]*第3章 渡口/u)
})

test('M2.3 schema 6 最后建表冲突时事务回滚，清除冲突后可重试', () => {
  const db = new Database(':memory:')
  try {
    initializeLibrary(db)
    const legacyOccurrences = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'character_occurrences'").get().sql
      .replace("source IN ('manual', 'analysis')", "source = 'manual'")
    removeV33Schema(db)
    db.exec(`
      DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
      DROP TABLE world_source_evidence; DROP TABLE world_tombstones;
      DROP TABLE character_webdav_occurrences; DROP TABLE webdav_divergences; DROP TABLE webdav_works;
      DROP TABLE analysis_decisions; DROP TABLE character_occurrences;
      ${legacyOccurrences};
      CREATE INDEX character_occurrences_character ON character_occurrences (character_id);
      CREATE INDEX character_occurrences_chapter ON character_occurrences (chapter_id);
      DROP TABLE writing_records; DROP TABLE writing_goals;
      DROP TABLE world_sources; DROP TABLE world_references; DROP TABLE world_entries;
      DROP TABLE character_details; DROP INDEX characters_work_identity;
      DROP TABLE chapter_progress; DROP TABLE scene_sources; DROP TABLE scene_characters;
      DROP TABLE scenes; DROP TABLE ideas; DROP TABLE work_plans; PRAGMA user_version = 5;
    `)
    assert.equal(inspectLibrary(db).legacy, true)
    db.exec('CREATE TABLE chapter_progress (blocker INTEGER)')
    const schema = () => db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all()
    const before = schema()
    assert.throws(() => upgradeLegacyLibrary(db), /chapter_progress/u)
    assert.equal(db.pragma('user_version', { simple: true }), 5)
    assert.deepEqual(schema(), before)
    db.exec('DROP TABLE chapter_progress')
    upgradeLegacyLibrary(db)
    assert.equal(inspectLibrary(db).legacy, false)
  } finally {
    db.close()
  }
})
