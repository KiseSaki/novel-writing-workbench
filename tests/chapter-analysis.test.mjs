import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { verifyAnalysis } from '../src/main/analysis-provider.ts'
import { reviewPositions } from '../src/main/analysis-positions.ts'
import { ChapterAnalysis } from '../src/main/chapter-analysis.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { ModelConnection } from '../src/main/model-settings.ts'

const key = 'synthetic-unit-key'
const quote = '𠮷灯在岸上。'
const response = (candidates) => JSON.stringify({ candidates })

test('M3.1 逐字校验、重复位置、无可靠候选及凭据回显', () => {
  const body = `“${quote}”\n沈砚提灯。\n${quote}`
  const mention = (quote) => ({ name: '沈先生', kind: 'mention', quote })
  assert.deepEqual(verifyAnalysis(response([
    mention(quote),
    { name: '沈砚', kind: 'appearance', quote: '沈砚提灯。', aliasSuggestion: '沈先生' },
    mention('𠮷灯在岸边。'),
    mention('空泊位。'),
    { ...mention(quote), settingSuggestion: key },
  ]), body, key), {
    candidates: [
      { ...mention(quote), aliasSuggestion: undefined, settingSuggestion: undefined, location: { matches: 2 } },
      { name: '沈砚', kind: 'appearance', quote: '沈砚提灯。', aliasSuggestion: '沈先生',
        settingSuggestion: undefined, location: { start: body.indexOf('沈砚') } },
    ],
    rejected: 3,
  })
  assert.deepEqual(verifyAnalysis(response([]), body, key), { candidates: [], rejected: 0 })
  assert.deepEqual(verifyAnalysis(response([mention('𠮷灯在岸上。 ')]), body, key), { candidates: [], rejected: 1 })
  for (const invalid of ['不是 JSON', '[]', '{"candidates":null}',
    response([{ ...mention(quote), kind: 'unknown' }]), response([mention(' ')])]) {
    assert.throws(() => verifyAnalysis(invalid, body, key), { kind: 'structure' })
  }
})

test('M3.1 过滤仅含标点或符号的逐字命中，保留真正重复的原句', () => {
  const sentence = '沈砚提灯。'
  const body = `${sentence}\n…… 🛶\n${sentence}\n「3。」`
  const candidate = (quote) => ({ name: '沈砚', kind: 'appearance', quote })
  assert.deepEqual(verifyAnalysis(response([candidate('。')]), body, key), { candidates: [], rejected: 1 })
  assert.deepEqual(verifyAnalysis(response([candidate('……'), candidate('🛶'), candidate(sentence), candidate('「3。」')]), body, key), {
    candidates: [
      { ...candidate(sentence), aliasSuggestion: undefined, settingSuggestion: undefined, location: { matches: 2 } },
      { ...candidate('「3。」'), aliasSuggestion: undefined, settingSuggestion: undefined, location: { start: body.indexOf('「3。」') } },
    ],
    rejected: 2,
  })
})

test('M3.1 安全存储不可用时拒绝保存，重开只返回设置和密钥存在状态', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-analysis-'))
  t.after(() => rm(directory, { recursive: true, maxRetries: 3 }))
  const file = path.join(directory, 'settings.json')
  const endpoint = 'https://model.test/v1/chat/completions'
  const model = 'fixture'
  const bytes = Buffer.from('仅代表测试存储的密文')
  let available = false
  const secure = {
    available: async () => available,
    encrypt: async (supplied) => { assert.equal(supplied, key); return bytes },
    decrypt: async (encrypted) => { assert.deepEqual(encrypted, bytes); return key },
  }
  const first = new ModelConnection(file, secure)
  await assert.rejects(first.save({ endpoint, model, key }), /系统安全存储/u)
  await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
  available = true
  for (const invalid of ['http://model.test', 'https://model.test/?key=secret', 'https://user@model.test/']) {
    await assert.rejects(first.save({ endpoint: invalid, model, key }), /HTTPS/u)
  }
  await assert.rejects(first.save({ endpoint, model: key, key }), /密钥栏/u)
  await assert.rejects(first.save({ endpoint: `${endpoint}/${key.replace('-', '%2D')}`, model, key }), /密钥栏/u)
  assert.deepEqual(await first.save({ endpoint, model, key }), { endpoint, model, hasKey: true })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 2, profiles: [{ id: 'default', endpoint, model, encryptedKey: bytes.toString('base64') }], routes: { default: 'default' },
  })
  const reopened = new ModelConnection(file, secure)
  assert.deepEqual(reopened.read(), { endpoint, model, hasKey: true })
  assert.equal(await reopened.unlock(reopened.current), key)
  await assert.rejects(reopened.save({ endpoint: 'https://other.test/', model, key: '' }), /填写密钥/u)
  assert.deepEqual(await reopened.save({ endpoint, model: 'fixture-updated', key: '' }),
    { endpoint, model: 'fixture-updated', hasKey: true })
})

const occurrenceQuote = '沈砚提着𠮷灯走来。'
const fixtureBody = `西岸有人说：“${occurrenceQuote}”\n东岸有人写：“${occurrenceQuote}”`

test('M3.2 同文近邻相同时扩展逐字摘录，章内行列与原始选区可分别核对', () => {
  const quote = '阿禾把空灯搁回木案。'
  const before = '雨珠沿着瓦檐落在空阶。'.repeat(4)
  const after = '船缆轻轻敲着湿冷木桩。'.repeat(4)
  const body = `北窗边。\n${before}${quote}${after}\n\n南门前。\n${before}${quote}${after}`
  const positions = reviewPositions(body, quote)
  assert.deepEqual(positions.map(({ start, end, line, column }) => [start, end, line, column]),
    [[49, 59, 2, 45], [154, 164, 5, 45]])
  assert.equal(positions[0].before.slice(-32), positions[1].before.slice(-32))
  assert.match(positions[0].before, /^北窗边。/u)
  assert.match(positions[1].before, /^南门前。/u)
  assert.deepEqual(positions.map(({ after }) => after), [after.slice(0, 32), after.slice(0, 32)])
  const right = reviewPositions(`${before}${quote}${after}\n北窗边。\n\n${before}${quote}${after}\n南门前。`, quote)
  assert.deepEqual(right.map(({ before }) => before), [before.slice(-32), before.slice(-32)])
  assert.match(right[0].after, /北窗边。$/u)
  assert.match(right[1].after, /南门前。$/u)
  const buffer = '𠮷'.repeat(70)
  const sameLine = `${buffer}${quote}${buffer}${buffer}${quote}${buffer}`
  const same = reviewPositions(sameLine, quote)
  assert.deepEqual(same.map(({ start, line, column }) => [start, line, column]),
    [[140, 1, 71], [430, 1, 221]])
  assert.equal(same[0].before, same[1].before)
  assert.ok(same.every(({ before, after }) => before.isWellFormed() && after.isWellFormed()))
})

async function archiveFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-archive-'))
  const store = new LibraryStore(directory)
  const localFile = path.join(directory, 'chapter-analysis.sqlite')
  const analysis = new ChapterAnalysis(localFile, store, new ModelConnection(path.join(directory, 'model.json'), {}), () => {})
  t.after(async () => {
    analysis.close()
    store.close()
    await rm(directory, { recursive: true, maxRetries: 3 })
  })
  const library = await store.open()
  const other = library.createWork({ bookTitle: '北岸别记', volumeTitle: '另一卷', chapterTitle: '远岸' }).chapter
  const outsider = library.characters.save({ workId: other.workId, name: '沈砚', aliases: [], notes: '他书' })
  const { workId, chapterId } = library.createWork({ bookTitle: '南埠夜航·回潮', volumeTitle: '回潮', chapterTitle: '借灯' }).chapter
  const revision = (await store.save({ chapterId, body: fixtureBody, revision: 0 })).revision
  const owner = { workId, chapterId, revision }
  await analysis.list(owner)
  const sql = (file, run) => {
    const db = new Database(file, { fileMustExist: true })
    try { return run(db) } finally { db.close() }
  }
  const beginBatch = (count = 1) => {
    const batchId = randomUUID()
    const digest = createHash('sha256').update(fixtureBody, 'utf8').digest('hex')
    const raw = Array.from({ length: count }, () => ({ name: '沈先生', kind: 'appearance', quote: occurrenceQuote }))
    const verified = verifyAnalysis(response(raw), fixtureBody, key)
    sql(localFile, (db) => db.prepare(`INSERT INTO batches
      (id, work_id, chapter_id, revision, digest, created_at, model, status, result)
      VALUES (?, ?, ?, ?, ?, ?, '隔离模型', 'complete', ?)`)
      .run(batchId, workId, chapterId, revision, digest, Date.now(), JSON.stringify(verified)))
    return { ...owner, batchId, candidateIndex: 0 }
  }
  const first = fixtureBody.indexOf(occurrenceQuote)
  const second = fixtureBody.lastIndexOf(occurrenceQuote)
  const accept = (ref, target, start = first) => ({ ...ref, target, start, end: start + occurrenceQuote.length,
    action: 'accept', kind: 'mention', alias: '沈先生' })
  const librarySql = (run) => sql(store.dbPath, run)
  const state = () => librarySql((db) => ['characters', 'character_details', 'character_occurrences', 'analysis_decisions']
    .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()))
  return { analysis, library, store, owner, outsider, directory, beginBatch, accept, first, second, librarySql, sql, state }
}

test('M3.2 核对归属、候选和原句边界，重复提交复用手工记录且区分同文位置与类别', async (t) => {
  const { analysis, library, owner, outsider, beginBatch, accept, first, second, state } = await archiveFixture(t)
  const { workId } = owner
  const chosen = library.characters.save({ workId, name: '沈砚', aliases: ['门房'], notes: '作者维护', details: { secrets: '作者底稿' } })
  const sameName = library.characters.save({ workId, name: '沈砚', aliases: [], notes: '另一位' })
  library.characters.change({ action: 'register', workId, characterId: chosen, kind: 'mention',
    selection: { ...owner, start: first, end: first + occurrenceQuote.length } })
  const batch = beginBatch(5)
  const target = { id: chosen, name: '沈砚' }
  const baseline = state()
  const details = await analysis.review(batch)
  assert.deepEqual(new Set(details.people.map(({ id }) => id)), new Set([chosen, sameName]))
  assert.deepEqual(details.positions.map(({ start }) => start), [first, second])
  assert.notEqual(details.positions[0].before, details.positions[1].before)
  await assert.rejects(analysis.decide(accept(batch, { id: outsider, name: '沈砚' })), /不属于当前作品/u)
  await assert.rejects(analysis.decide(accept(batch, { id: chosen, name: '其他名字' })), /已更名/u)
  await assert.rejects(analysis.decide(accept({ ...batch, candidateIndex: 99 }, target)), /找不到这条候选/u)
  await assert.rejects(analysis.decide(accept({ ...batch, batchId: randomUUID() }, target)), /找不到本章的已完成分析/u)
  const cut = fixtureBody.indexOf('𠮷') + 1
  await assert.rejects(analysis.decide(accept(batch, target, cut)), /选区无效/u)
  await assert.rejects(analysis.decide({ ...accept(batch, target), start: first - 1 }), /与候选原句不一致/u)
  assert.deepEqual(state(), baseline)

  const payload = accept(batch, target)
  const replies = await Promise.all([analysis.decide(payload), analysis.decide(payload)])
  assert.deepEqual(replies.map(({ value }) => value), ['accepted', 'accepted'])
  await analysis.decide(accept({ ...batch, candidateIndex: 1 }, target))
  await analysis.decide(accept({ ...batch, candidateIndex: 2 }, target, second))
  await analysis.decide({ ...accept({ ...batch, candidateIndex: 3 }, target, second), kind: 'appearance' })
  const untouched = state().slice(0, 3)
  await analysis.decide({ ...batch, candidateIndex: 4, action: 'ignore' })
  assert.deepEqual(state().slice(0, 3), untouched)
  const [, detailRows, occurrences, decisions] = state()
  assert.deepEqual(detailRows, baseline[1])
  assert.equal(occurrences.length, 3)
  assert.deepEqual(occurrences.find(({ source }) => source === 'manual'), baseline[2][0])
  assert.deepEqual(occurrences.filter(({ source }) => source === 'analysis').map(({ kind, selection_start }) =>
    [kind, selection_start]).sort(), [['appearance', second], ['mention', second]])
  assert.equal(decisions.filter(({ occurrence_id }) => occurrence_id === baseline[2][0].id).length, 2)
  assert.deepEqual(library.characters.read(workId, chosen).aliases, ['门房', '沈先生'])
  assert.equal(library.characters.read(workId, chosen).notes, '作者维护')
  assert.deepEqual(library.characters.read(workId, sameName).occurrences, [])
  assert.deepEqual((await analysis.list(owner))[0].candidates.map(({ disposition }) => disposition),
    ['accepted', 'accepted', 'accepted', 'accepted', 'ignored'])
})

test('M3.2 事务末步故障回滚新档、关联别名和出处，改稿与同修订异文恢复会使候选失效', async (t) => {
  const { analysis, library, store, owner, directory, beginBatch, accept, second, librarySql, sql, state } = await archiveFixture(t)
  const { workId, chapterId, revision } = owner
  const fork = path.join(directory, 'alternative.sqlite')
  const backup = path.join(directory, 'confirmed.sqlite')
  const existing = library.characters.save({ workId, name: '阿禾', aliases: ['禾仔'], notes: '旧资料' })
  const later = beginBatch(2)
  const newPayload = accept(later, { name: '沈砚' }, second)
  const baseline = state()
  await library.backup(fork)
  sql(fork, (db) => db.prepare('UPDATE chapters SET body = ? WHERE id = ?').run(`异稿。${fixtureBody}`, chapterId))
  librarySql((db) => db.exec(`CREATE TRIGGER reject_decision BEFORE INSERT ON analysis_decisions
    BEGIN SELECT RAISE(ABORT, '故障注入'); END`))
  await assert.rejects(analysis.decide(newPayload), /故障注入/u)
  await assert.rejects(analysis.decide(accept(later, { id: existing, name: '阿禾' })), /故障注入/u)
  assert.deepEqual(state(), baseline)
  librarySql((db) => db.exec('DROP TRIGGER reject_decision'))
  await analysis.decide(newPayload)
  await analysis.decide(newPayload)
  const accepted = state()
  const created = accepted[0].filter(({ name, work_id }) => name === '沈砚' && work_id === workId)
  assert.equal(created.length, 1)
  assert.deepEqual(JSON.parse(created[0].aliases), ['沈先生'])
  assert.equal(accepted[2].length, 1)
  assert.equal(accepted[2][0].character_id, created[0].id)
  assert.equal(accepted[2][0].selection_start, second)
  assert.equal(accepted[3].length, 1)
  await library.backup(backup)
  const pending = { ...newPayload, candidateIndex: 1 }
  await store.save({ chapterId, body: `${fixtureBody}\n续稿。`, revision })
  assert.equal((await analysis.list(owner))[0].stale, true)
  await assert.rejects(analysis.decide(pending), /已保存版本发生变化/u)
  const restoreFork = await store.stageRestore(fork)
  const { desk } = await store.restore(restoreFork.id)
  assert.equal(desk.chapter.revision, revision)
  const [stale] = await analysis.list(owner)
  assert.equal(stale.stale, true)
  assert.equal(stale.candidates[0].quote, occurrenceQuote)
  await assert.rejects(analysis.review(later), /已保存版本发生变化/u)
  await assert.rejects(analysis.decide(newPayload), /已保存版本发生变化/u)
  assert.deepEqual(state(), baseline)
  const restoreConfirmed = await store.stageRestore(backup)
  await store.restore(restoreConfirmed.id)
  assert.deepEqual(state(), accepted)
  const [restored] = await analysis.list(owner)
  assert.equal(restored.stale, false)
  assert.equal(restored.candidates[0].disposition, 'accepted')
  const character = await store.using((current) => current.characters.read(workId, accepted[2][0].character_id))
  assert.deepEqual(character.occurrences.map(({ quote, location }) => [quote, location.start]), [[occurrenceQuote, second]])
})
