import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BlindReading } from '../src/main/blind-reading.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { blindItems } from '../src/shared/blind-reading.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot, retainsDirectory } from '../src/shared/work-snapshot.ts'

const question = '截至第 27 章，铜钥匙在哪里，谁可能用过它，能确定谁开门吗？'
const earlier = '林舟把铜钥匙塞进北窗的裂缝。'
const edited = '林舟把铜钥匙锁进柜台下的铁匣。'
const cutoff = '北窗的灰被擦出一道新痕。'
const secret = '盲读后文标记'

async function fixture(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'workbench-blind-'))
  const store = new LibraryStore(folder)
  const stores = [store]
  t.after(async () => {
    for (const opened of stores) opened.close()
    await rm(folder, { recursive: true, force: true })
  })
  const additionalStore = (name) => {
    const directory = path.join(folder, name)
    mkdirSync(directory)
    const opened = new LibraryStore(directory)
    stores.push(opened)
    return opened
  }
  const chapters = [
    { id: randomUUID(), title: '第 60 章', body: earlier },
    { id: randomUUID(), title: '雾', body: cutoff },
    { id: randomUUID(), title: '第 1 章', body: secret },
  ]
  const workId = randomUUID()
  const wire = { version: 3, id: workId, title: '钥匙', volumes: [
    { id: randomUUID(), title: '卷一', chapters: chapters.slice(0, 1) },
    { id: randomUUID(), title: '卷二', chapters: chapters.slice(1) },
  ], characters: { people: [{ id: randomUUID(), name: '铜钥匙', aliases: [secret + '别名'], notes: secret + '角色卡' }], occurrences: [] } }
  const library = await store.open()
  assert.equal(library.webdav.apply('合成连接', undefined, wire, '"初稿"', 100), true)
  const scope = { question, cutoffId: chapters[1].id }
  const work = () => readSnapshot(JSON.stringify(library.webdav.snapshot(workId)), workId)
  const revise = () => {
    const saved = library.readChapter(chapters[0].id)
    library.saveChapter({ chapterId: saved.chapterId, revision: saved.revision, body: edited })
  }
  return { folder, store, additionalStore, library, chapters, workId, scope, work, revise }
}

test('盲读采用当前生效章序，预览、取消及正文变化都不外发', async (t) => {
  const { store, chapters, workId, scope, revise } = await fixture(t)
  const connection = { endpoint: 'https://127.0.0.1/model', model: '本地夹具' }
  const qa = new BlindReading(store, { forTask: () => connection, unlock: async () => 'test-only' })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_endpoint, request) => {
    calls.push(JSON.parse(request.body))
    return Response.json({ choices: [{ message: { content: JSON.stringify({ items: [] }) } }] })
  })
  const first = await qa.prepare(workId, scope)
  assert.deepEqual(first.input.chapters.map(({ body }) => body), [earlier, cutoff])
  assert.equal(calls.length, 0)
  qa.cancel(first.token)
  assert.deepEqual(await qa.send(first.token), { status: 'stale' })
  const stale = await qa.prepare(workId, scope)
  revise()
  assert.deepEqual(await qa.send(stale.token), { status: 'stale' })
  assert.equal(calls.length, 0)
  const next = await qa.prepare(workId, scope)
  assert.equal((await qa.send(next.token)).status, 'answered')
  assert.deepEqual(calls, [{ model: next.model, messages: [
    { role: 'system', content: next.prompt }, { role: 'user', content: JSON.stringify(next.input) },
  ] }])
  assert.ok(!JSON.stringify(calls).includes(secret))
  assert.deepEqual(next.input.chapters.map(({ chapterId, body }) => [chapterId, body]), [[chapters[0].id, edited], [chapters[1].id, cutoff]])
  assert.deepEqual(await qa.send(next.token), { status: 'stale' })
})

test('盲读只接纳可唯一定位的原句，证据不足保持未知', async (t) => {
  const { library, chapters, workId, scope } = await fixture(t)
  const { input } = library.captureBlindReading(workId, scope)
  const item = (category, quote, index, reason) => ({ category, text: '候选结论', reason,
    citations: [{ chapterId: chapters[index].id, quote }] })
  const response = { items: [
    item('revealed', earlier, 0), item('inferred', cutoff, 1, '由窗灰推测'),
    item('revealed', secret, 2), item('inferred', cutoff, 1), item('unknown', secret, 2),
  ] }
  const result = blindItems(JSON.stringify(response), input)
  assert.deepEqual(result.map(({ category }) => category), ['revealed', 'inferred', 'unknown'])
  assert.deepEqual(result[2], { category: 'unknown', text: '现有正文无法确定。', evidence: [] })
  assert.equal(result[1].reason, '由窗灰推测')
  assert.deepEqual(result[0].evidence, [{ chapterId: chapters[0].id, start: 0, quote: earlier }])
  const repeated = { ...input, chapters: [{ ...input.chapters[0], body: earlier + earlier }] }
  assert.deepEqual(blindItems(JSON.stringify({ items: [response.items[0]] }), repeated), [])
})

test('固定问题追加、独立合并和备份恢复都保留两轮证据，缺历史时可回读原句', async (t) => {
  const { folder, store, additionalStore, library, chapters, workId, scope, work, revise } = await fixture(t)
  const side = additionalStore('旁端')
  const sideLib = await side.open()
  const evidence = (quote) => [{ chapterId: chapters[0].id, start: 0, quote }]
  const save = (db, quote, judgment, fixedId) => db.saveBlindRound(workId, scope, db.captureBlindReading(workId, scope).chapters,
    { fixedId, category: 'revealed', judgment, evidence: evidence(quote) })
  const first = save(library, earlier, '钥匙最初藏在窗缝。')
  const base = work()
  assert.equal(base.version, 26)
  assert.ok(sideLib.webdav.apply('合成连接', undefined, base, '"甲"', 100))
  revise()
  const next = save(library, edited, '钥匙已移到铁匣。', first.id)
  const parallel = save(sideLib, earlier, '窗口仍是读者所知的去向。', first.id)
  const remote = sideLib.webdav.snapshot(workId)
  assert.deepEqual(library.blindSource(workId, first.id, 0).status, 'historical')
  assert.deepEqual(library.blindSource(workId, next.id, 0).status, 'current')
  const merged = mergeWork(base, work(), remote).work
  assert.equal(merged.version, 26)
  assert.deepEqual(new Set(merged.blindReading.map(({ id }) => id)), new Set([first.id, next.id, parallel.id]))
  assert.ok(sideLib.webdav.apply('合成连接', JSON.stringify(remote), readSnapshot(JSON.stringify(merged), workId), '"乙"', 101))
  assert.equal(sideLib.blindSource(workId, first.id, 0).chapter.body, earlier)
  assert.equal(sideLib.blindSource(workId, next.id, 0).chapter.body, edited)
  assert.deepEqual(sideLib.webdav.blindRounds(randomUUID()), [])
  const without = { ...merged, blindReading: merged.blindReading.filter(({ id }) => id !== next.id) }
  assert.equal(retainsDirectory(merged, without), false)
  const missing = { ...merged, history: merged.history.filter(({ id }) => id !== first.evidence[0].versionId) }
  const missingLib = additionalStore('缺历史')
  const other = await missingLib.open()
  assert.ok(other.webdav.apply('合成连接', undefined, readSnapshot(JSON.stringify(missing), workId), '"缺"', 100))
  assert.deepEqual(other.blindSource(workId, first.id, 0), { status: 'missing' })
  assert.equal(other.webdav.blindRound(workId, first.id).evidence[0].quote, earlier)

  const backup = path.join(folder, '固定题.sqlite')
  await store.manualBackup(backup)
  store.close()
  const reopened = await store.open()
  assert.equal(reopened.blindSource(workId, first.id, 0).status, 'historical')
  const restored = additionalStore('备份恢复')
  await restored.open()
  const preview = await restored.stageRestore(backup)
  await restored.restore(preview.id)
  assert.deepEqual(await restored.using((db) => db.webdav.blindRounds(workId)), reopened.webdav.blindRounds(workId))
})
