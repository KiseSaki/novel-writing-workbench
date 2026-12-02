import { removeV33Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { captureSandboxAncestor, changeId, identifySandboxAncestor, sandboxRows, sandboxState, sandboxSyncNotice, sandboxWrite } from '../src/shared/story-sandbox.ts'
import { mergeWork, syncVersion } from '../src/shared/webdav-merge.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { clueText, keepName, keepText, laterText, leaveName, leaveText, sandboxFixture } from './v3.1-sandbox-fixture.mjs'

const dest = '合成隔离 WebDAV'
const create = (chapterId, title = keepName) => ({ op: 'create', id: randomUUID(), chapterId, title })
const edit = (branchId, key, value, expected) => ({ op: 'edit', branchId, key, value, expected })
const selection = (key, current, candidate, overwrite = false) => ({ key, current, candidate, overwrite })
const apply = (branchId, ...entries) => ({ op: 'apply', id: randomUUID(), branchId, entries })
function snapshot(book, command) {
  const state = sandboxState(book)
  const capture = captureSandboxAncestor(state, command)
  const ancestor = capture && identifySandboxAncestor(capture, createHash('sha256').update(JSON.stringify(capture)).digest('hex'))
  return syncVersion({ ...book, version: 15, sandbox: sandboxWrite(state, command, ancestor).records }).work
}
const row = (state, branch, key) => sandboxRows(state, branch).rows.find(({ target }) => target.key === key)

async function library(t) {
  const fixture = await sandboxFixture()
  const db = new Database(':memory:')
  initializeLibrary(db)
  const book = new Library(db)
  t.after(() => book.close())
  for (const work of [fixture.work, fixture.other]) assert.equal(book.webdav.apply(dest, undefined, work, '"旧稿"', 1), true)
  return { ...fixture, db, book }
}

test('V3.1 正式检索和审查隔离未确认正文及资料，旧库留原稿，分支回读共用固定祖先', async (t) => {
  const { db, book, work, other, early, late, clue, relation, event, lamp, keys } = await library(t)
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; PRAGMA user_version=25')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(db.pragma('user_version', { simple: true }), 40)
  assert.equal(book.webdav.snapshot(work.id).version, 14)
  const first = create(early.id), second = create(early.id, leaveName)
  book.writeStorySandbox(work.id, first)
  book.writeStorySandbox(work.id, edit(first.id, keys.body, keepText))
  book.writeStorySandbox(work.id, edit(first.id, keys.clue, clueText))
  book.writeStorySandbox(work.id, second)
  book.writeStorySandbox(work.id, edit(second.id, keys.body, leaveText))
  const saved = readSnapshot(syncVersion(book.webdav.snapshot(work.id)).json, work.id)
  assert.equal(saved.version, 15)
  assert.deepEqual(saved.styleProfile, work.styleProfile)
  const state = sandboxState(saved)
  const one = sandboxRows(state, first.id), two = sandboxRows(state, second.id)
  assert.equal(one.ancestor.id, two.ancestor.id)
  const branchBody = row(state, first.id, keys.body)
  assert.equal(branchBody.target.value, early.body)
  assert.equal(branchBody.live.value, early.body)
  assert.equal(branchBody.proposal, keepText)
  assert.equal(row(state, second.id, keys.body).proposal, leaveText)
  const impacts = new Set(branchBody.target.impacts.map(({ id }) => id))
  for (const id of [late.id, clue.id, relation.id, event.id, lamp]) assert.ok(impacts.has(id), id)
  assert.equal(book.readChapter(early.id).body, early.body)
  assert.equal(book.plot.records(work.id).find(({ id }) => id === clue.id).effect, clue.effect)
  assert.equal(book.webdav.snapshot(work.id, true).sandbox, undefined)
  assert.equal(JSON.stringify(book.webdav.snapshot(work.id, true)).includes(keepText), false)
  assert.deepEqual(book.storySandbox(other.id).records, [])
  assert.throws(() => book.writeStorySandbox(other.id, edit(first.id, keys.body, keepText)), /内容已变化/u)
})

test('V3.1 合入事务拒绝预览后正式变更、失效目标和半批失败，成功重试保持单份回执和正文历史', async (t) => {
  const { db, book, work, world, early, late, clue, event, relation, keys } = await library(t)
  const branch = create(early.id)
  book.writeStorySandbox(work.id, branch)
  for (const [key, value] of [[keys.body, keepText], [keys.later, laterText], [keys.clue, clueText],
    [keys.event, '分支内无交接。'], [keys.relation, '暂且隐瞒行踪。'], [keys.world, '分支内可秘密照印。']])
    book.writeStorySandbox(work.id, edit(branch.id, key, value))
  const standard = '沈砚直到天亮才把青灯交出。'
  const current = book.readChapter(early.id)
  book.saveChapter({ chapterId: early.id, revision: current.revision, body: standard })
  const merge = (...items) => book.writeStorySandbox(work.id, apply(branch.id, ...items))
  assert.throws(() => merge(selection(keys.clue, clue.effect, clueText), selection(keys.body, early.body, keepText)), /内容已变化/u)
  assert.throws(() => merge(selection(keys.body, standard, keepText)), /内容已变化/u)
  db.exec(`CREATE TRIGGER reject_sandbox_world BEFORE UPDATE OF description ON world_entries BEGIN SELECT RAISE(ABORT, '验收注入失败'); END;`)
  assert.throws(() => merge(selection(keys.body, standard, keepText, true), selection(keys.world, world.description, '分支内可秘密照印。')), /验收注入失败/u)
  db.exec('DROP TRIGGER reject_sandbox_world')
  assert.equal(book.readChapter(early.id).body, standard)
  assert.equal(book.storySandbox(work.id).records.some(({ kind }) => kind === 'receipt'), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chapter_versions WHERE chapter_id=?').get(early.id).n, 0)
  book.continuity.apply(work.id, [{ ...relation, relationType: '怀疑' }])
  assert.equal(row(book.storySandbox(work.id), branch.id, keys.relation).live, undefined)
  assert.throws(() => merge(selection(keys.relation, relation.value, '暂且隐瞒行踪。')), /内容已变化/u)
  const command = apply(branch.id, selection(keys.body, standard, keepText, true), selection(keys.clue, clue.effect, clueText))
  assert.deepEqual(book.writeStorySandbox(work.id, command).applied, [keys.body, keys.clue])
  assert.deepEqual(book.writeStorySandbox(work.id, command).applied, [keys.body, keys.clue])
  assert.equal(book.readChapter(early.id).revision, current.revision + 2)
  assert.equal(book.readChapter(early.id).body, keepText)
  assert.equal(book.readChapter(late.id).body, late.body)
  assert.equal(book.world.read(work.id, world.id).description, world.description)
  assert.equal(book.plot.records(work.id).find(({ id }) => id === clue.id).effect, clueText)
  assert.equal(book.plot.records(work.id).find(({ id }) => id === event.id).result, event.result)
  assert.deepEqual(db.prepare('SELECT body FROM chapter_versions WHERE chapter_id=?').all(early.id), [{ body: standard }])
  const receipts = book.storySandbox(work.id).records.filter(({ kind }) => kind === 'receipt')
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].entries[0].current, standard)
  assert.throws(() => merge(...command.entries), /内容已变化/u)
})

test('V3.1 WebDAV 裁决使用稳定明细 ID，独立变化和未正式采纳的正文草案共同保留', async () => {
  const { work, early, keys } = await sandboxFixture()
  const branch = create(early.id)
  const base = snapshot(snapshot(work, branch), edit(branch.id, keys.clue, clueText))
  const desk = snapshot(snapshot(base, edit(branch.id, keys.clue, '桌面候选', clueText)), edit(branch.id, keys.event, '桌面独立事件'))
  const phone = snapshot(snapshot(base, edit(branch.id, keys.clue, '手机候选', clueText)), edit(branch.id, keys.later, laterText))
  const conflict = `sandbox:${changeId(branch.id, keys.clue)}`
  const unresolved = mergeWork(base, phone, desk)
  assert.deepEqual(unresolved.missing, [conflict])
  assert.match(unresolved.conflicts[0].title, /灯影里的旧印/u)
  const resolved = mergeWork(base, phone, desk, { [conflict]: { side: 'local' } })
  assert.deepEqual(resolved.missing, [])
  const state = sandboxState(readSnapshot(syncVersion(resolved.work).json, work.id))
  assert.equal(row(state, branch.id, keys.clue).proposal, '手机候选')
  assert.equal(row(state, branch.id, keys.event).proposal, '桌面独立事件')
  assert.equal(row(state, branch.id, keys.later).proposal, laterText)
  assert.notEqual(row(state, branch.id, keys.later).live.value, laterText)
  assert.equal(mergeWork(base, desk, work).work.version, 15)
  const broken = structuredClone(resolved.work)
  broken.sandbox.find(({ kind }) => kind === 'ancestor').id = randomUUID()
  assert.throws(() => readSnapshot(JSON.stringify(broken), work.id), /快照不完整/u)
})

test('V3.1 双端从同一已同步底稿并发初建，只产生一个固定祖先并保留两套候选', async () => {
  const { work, early, keys } = await sandboxFixture()
  const phone = create(early.id), desk = create(early.id, leaveName)
  // 两端可按不同数据库顺序读取资料，同一字段和影响依据仍应得到同一标识。
  const reordered = { ...work, plot: [...work.plot].reverse(), continuity: [...work.continuity].reverse(),
    world: { ...work.world, entries: [...work.world.entries].reverse() } }
  const left = snapshot(snapshot(work, phone), edit(phone.id, keys.body, keepText))
  const right = snapshot(snapshot(reordered, desk), edit(desk.id, keys.body, leaveText))
  const merged = mergeWork(work, left, right)
  assert.deepEqual(merged.conflicts, [])
  const state = sandboxState(readSnapshot(syncVersion(merged.work).json, work.id))
  const first = sandboxRows(state, phone.id), second = sandboxRows(state, desk.id)
  assert.equal(state.records.filter(({ kind }) => kind === 'ancestor').length, 1)
  assert.equal(first.ancestor.id, second.ancestor.id)
  assert.deepEqual(first.ancestor.targets.filter(({ key }) => key.endsWith(':body')).map(({ key }) => key),
    work.volumes.flatMap(({ chapters }) => chapters).slice(11).map(({ id }) => `${id}:body`))
  assert.equal(row(state, phone.id, keys.body).target.value, early.body)
  assert.equal(row(state, phone.id, keys.body).proposal, keepText)
  assert.equal(row(state, desk.id, keys.body).proposal, leaveText)
  assert.equal(sandboxSyncNotice(merged.work), undefined)
})

test('V3.1 正式稿分化后的同章并发初建保留原祖先，后续创建须显式选组', async () => {
  const { work, late, keys } = await sandboxFixture()
  const phone = create(late.id), desk = create(late.id, leaveName)
  const revised = '正式补写：青灯留在后岸。'
  const formal = { ...work, volumes: work.volumes.map((volume) => ({ ...volume,
    chapters: volume.chapters.map((chapter) => chapter.id === late.id ? { ...chapter, body: revised } : chapter) })) }
  const left = snapshot(snapshot(work, phone), edit(phone.id, keys.later, keepText))
  const right = snapshot(snapshot(formal, desk), edit(desk.id, keys.later, leaveText))
  const merged = mergeWork(work, left, right)
  assert.deepEqual(merged.conflicts, [])
  assert.match(sandboxSyncNotice(merged.work), /不同的固定祖先/u)
  const state = sandboxState(readSnapshot(syncVersion(merged.work).json, work.id))
  const one = sandboxRows(state, phone.id), two = sandboxRows(state, desk.id)
  assert.notEqual(one.ancestor.id, two.ancestor.id)
  assert.deepEqual(one.ancestor, left.sandbox.find(({ kind }) => kind === 'ancestor'))
  assert.deepEqual(two.ancestor, right.sandbox.find(({ kind }) => kind === 'ancestor'))
  assert.equal(row(state, phone.id, keys.later).diverged, true)
  assert.equal(row(state, desk.id, keys.later).diverged, false)
  assert.equal(row(state, phone.id, keys.later).proposal, keepText)
  assert.equal(row(state, desk.id, keys.later).proposal, leaveText)
  const third = create(late.id, '明确沿用祖先')
  assert.throws(() => snapshot(merged.work, third), /要沿用的固定祖先/u)
  const chosen = snapshot(merged.work, { ...third, fromAncestorId: one.ancestor.id })
  assert.equal(sandboxRows(sandboxState(chosen), third.id).ancestor.id, one.ancestor.id)
  assert.throws(() => snapshot(merged.work, { ...third, fromAncestorId: randomUUID() }), /要沿用的固定祖先/u)
})
