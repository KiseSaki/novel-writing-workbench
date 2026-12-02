import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { verifyKnowledge } from '../src/main/analysis-provider.ts'
import { ChapterKnowledge } from '../src/main/chapter-knowledge.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { ModelConnection } from '../src/main/model-settings.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { newPlotRecord } from '../src/shared/plot.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'

const key = 'synthetic-knowledge-key'
const quote = '沈砚带着渡客的名牌，捧起青灯。'
const summary = { kind: 'summary', text: '渡客归岸。', quote }
const person = { kind: 'person', text: '沈砚', quote, alias: '渡客' }
const place = { kind: 'place', text: '石渡', quote: '夜雾漫过石渡。' }
const item = { kind: 'item', text: '青灯', quote }
const chapterBodies = [`东边。\n${quote}\n西边。\n${quote}\n${place.quote}`, '客船离开了北岸。', '天亮时帆影正好消失。']
const content = (...candidates) => JSON.stringify({ candidates })

test('V2.1 受控章节候选确认、忽略和复用伏笔，只同步正式资料', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-plot-knowledge-'))
  const store = new LibraryStore(dir)
  const library = await store.open()
  const settings = new ModelConnection(path.join(dir, 'model.json'), {
    available: async () => true, encrypt: async () => Buffer.from('合成密文'), decrypt: async () => key,
  })
  await settings.save({ endpoint: 'https://model.test/v1/chat/completions', model: '受控模型', key })
  const handoff = '沈砚把青灯递给阿禾，叫她替自己收好。'
  const sealed = '灯罩内侧的旧徽记在火光里一闪。'
  const manuscript = `${handoff}\n\n${sealed}`
  const { workId, chapterId } = library.createWork({ bookTitle: '南埠夜航', volumeTitle: '回潮', chapterTitle: '青灯' }).chapter
  const foreign = library.createWork({ bookTitle: '旁章', volumeTitle: '他卷', chapterTitle: '他章' }).chapter
  library.saveChapter({ chapterId, revision: 0, body: manuscript })
  library.openChapter(workId, chapterId)
  const clueId = randomUUID(), foreignClueId = randomUUID()
  library.plot.save(workId, { record: newPlotRecord('clue', '旧徽记之谜', clueId) })
  library.plot.save(foreign.workId, { record: newPlotRecord('clue', '他书的徽记', foreignClueId) })
  const owner = { workId, chapterId, revision: 1 }
  const service = new ChapterKnowledge(path.join(dir, 'knowledge.sqlite'), store, settings)
  t.after(async () => { service.close(); store.close(); await rm(dir, { recursive: true, maxRetries: 3 }) })
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const payload = JSON.parse(options.body)
    assert.deepEqual(JSON.parse(payload.messages[1].content), { body: manuscript })
    return Response.json({ choices: [{ message: { content: content(
      { kind: 'event', text: '沈砚赠予阿禾青灯', quote: handoff },
      { kind: 'clue', text: '青灯前主的身份', quote: sealed },
      { kind: 'event', text: '待审的剧情信息', quote: sealed },
      { kind: 'clue', text: '会忽略的猜测', quote: handoff },
      { kind: 'event', text: '伪造候选', quote: '正文里没有。' },
    ) } }] })
  })
  const preview = await service.prepare({ ...owner, mode: 'single' })
  await service.start(preview.id)
  let batch
  for (let i = 0; i < 100; i++) {
    batch = (await service.state(owner)).batches[0]
    if (batch?.status === 'complete') break
    await delay(20)
  }
  assert.equal(batch.status, 'complete')
  assert.equal(batch.rejected, 1)
  assert.equal(library.webdav.snapshot(workId).plot.length, 1)
  const ref = (candidateIndex) => ({ ...owner, batchId: batch.id, candidateIndex })
  const handoffAt = (await service.review(ref(0))).positions[0]
  const accept = { ...ref(0), action: 'accept', kind: 'event', text: '沈砚请阿禾代管青灯', start: handoffAt.start, end: handoffAt.end }
  await assert.rejects(service.decide({ ...accept, kind: 'clue' }), /候选类别/u)
  assert.equal((await service.decide(accept)).disposition, 'accepted')
  assert.equal((await service.decide({ ...accept, text: '重复点击' })).disposition, 'accepted')
  const review = await service.review(ref(1))
  assert.deepEqual(review.clues, [{ id: clueId, title: '旧徽记之谜' }])
  const clue = { ...ref(1), action: 'accept', kind: 'clue', text: '旧徽记之谜', ...review.positions[0] }
  await assert.rejects(service.decide({ ...clue, targetId: foreignClueId }), /当前作品/u)
  assert.equal((await service.decide({ ...clue, targetId: clueId })).disposition, 'accepted')
  assert.equal((await service.decide({ ...ref(3), action: 'ignore' })).disposition, 'ignored')
  const synced = library.webdav.snapshot(workId)
  const event = synced.plot.find(({ kind }) => kind === 'event')
  assert.equal(event.name, accept.text)
  assert.equal(event.evidence.quote, handoff)
  assert.deepEqual(library.plot.sources(workId, event.id)[0].location, { chapterId, revision: 1, start: 0, end: handoff.length })
  assert.deepEqual(synced.plot.find(({ id }) => id === clueId).relatedEvidence.map(({ quote }) => quote), [sealed])
  assert.doesNotMatch(JSON.stringify(synced), /赠予|待审的剧情信息|会忽略的猜测|合成密文|他书的徽记/u)
  library.saveChapter({ chapterId, revision: 1, body: manuscript + '改稿。' })
  await assert.rejects(service.review(ref(2)), /变化/u)
  await assert.rejects(service.decide({ ...ref(2), action: 'ignore' }), /变化/u)
  assert.equal(library.plot.sources(workId, event.id)[0].location, null)
})

test('M3.3 核对本章逐字引文、条目字面证据，滤除错章、伪造、密钥回显和重复', () => {
  const result = verifyKnowledge(content(summary, person, place, item,
    { ...item, text: '红灯' }, { ...item, quote: '沈砚提起青灯。' },
    { ...person, alias: '捏造称呼' }, { ...summary, text: key },
    { ...place, quote: chapterBodies[1] }, { ...summary, quote: '。' }, item, null), chapterBodies[0], key)
  assert.deepEqual(result.candidates.map(({ kind }) => kind), ['summary', 'person', 'place', 'item'])
  assert.equal(result.rejected, 8)
})

test('M3.3 范围确认、暂停续作与处置保持章归属，快照交换只包含确认结果', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-knowledge-'))
  const store = new LibraryStore(dir)
  const library = await store.open()
  const settings = new ModelConnection(path.join(dir, 'model.json'), {
    available: async () => true, encrypt: async () => Buffer.from('合成密文'), decrypt: async () => key,
  })
  const model = '受控夹具'
  await settings.save({ endpoint: 'https://model.test/v1/chat/completions', model, key })
  const { workId, volumeId, chapterId } = library.createWork({ bookTitle: '合成渡口', volumeTitle: '回潮', chapterTitle: '借灯' }).chapter
  for (const title of ['开船', '归潮']) library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title })
  const ids = library.openWork(workId).directory.volumes[0].chapters.map(({ id }) => id)
  ids.forEach((id, index) => library.saveChapter({ chapterId: id, body: chapterBodies[index], revision: 0 }))
  const target = library.characters.save({ workId, name: '沈砚', aliases: ['南渡守灯人'], notes: '书中南渡的沈砚' })
  const namesake = library.characters.save({ workId, name: '沈砚', aliases: ['北岸客'], notes: '另一人物' })
  const owner = { workId, chapterId }
  const saved = { ...owner, revision: 1 }
  const file = path.join(dir, 'knowledge.sqlite')
  let service = new ChapterKnowledge(file, store, settings)
  t.after(async () => { service.close(); store.close(); await rm(dir, { recursive: true, maxRetries: 3 }) })

  let release
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const payload = JSON.parse(options.body)
    const input = JSON.parse(payload.messages[1].content)
    assert.deepEqual(Object.keys(input), ['body'])
    assert.equal(options.redirect, 'manual')
    calls.push(input.body)
    if (calls.length === 1) await new Promise((resolve) => { release = resolve })
    const candidates = input.body === chapterBodies[0] ? [summary, person, place, item] : []
    return Response.json({ choices: [{ message: { content: content(...candidates) } }] })
  })

  async function until(predicate) {
    for (let attempt = 0; attempt < 90; attempt++) {
      const state = await service.state(owner)
      if (predicate(state)) return state
      await delay(20)
    }
    assert.fail('章节知识状态未到达预期')
  }

  const canceled = await service.prepare({ ...saved, mode: 'single' })
  service.cancel(canceled.id)
  await assert.rejects(service.start(canceled.id), /失效/u)
  assert.deepEqual(calls, [])
  const changed = await service.prepare({ ...saved, mode: 'single' })
  const raw = new Database(store.dbPath)
  try {
    raw.prepare('UPDATE chapters SET body = ? WHERE id = ?').run(chapterBodies[0] + '同修订号的不同正文。', chapterId)
    await assert.rejects(service.start(changed.id), /有变化/u)
    raw.prepare('UPDATE chapters SET body = ? WHERE id = ?').run(chapterBodies[0], chapterId)
  } finally { raw.close() }
  assert.deepEqual(calls, [])
  const preview = await service.prepare({ ...saved, mode: 'range', first: ids[0], last: ids[2] })
  assert.deepEqual(preview.chapters.map(({ id, revision }) => [id, revision]), ids.map((id) => [id, 1]))
  await service.start(preview.id)
  await assert.rejects(service.start(preview.id), /失效/u)
  await until(() => Boolean(release))
  service.pause({ ...owner, queueId: preview.id })
  release()
  const paused = await until(({ running, queue }) => !running && queue?.status === 'paused')
  assert.deepEqual(paused.queue.chapters.map(({ done }) => done), [true, false, false])
  assert.deepEqual(calls, chapterBodies.slice(0, 1))
  assert.equal(library.webdav.snapshot(workId).summaries, undefined)
  assert.equal(library.world.list(workId).length, 0)

  const batchId = paused.batches[0].id
  const ref = (candidateIndex) => ({ ...saved, batchId, candidateIndex })
  const review = await service.review(ref(1))
  assert.deepEqual(review.people.map(({ id }) => id).sort(), [target, namesake].sort())
  assert.equal(review.positions.length, 2)
  const { start, end } = review.positions[1]
  await assert.rejects(service.decide({ ...ref(1), action: 'accept', kind: 'person', text: '沈砚', start: start - 1, end, targetId: target }), /不一致/u)
  assert.equal(library.characters.read(workId, target).occurrences.length, 0)
  const accepted = { ...ref(1), action: 'accept', kind: 'person', text: '沈砚', start, end, targetId: target, alias: '渡客' }
  assert.equal((await service.decide(accepted)).disposition, 'accepted')
  assert.equal((await service.decide(accepted)).disposition, 'accepted')
  assert.equal(library.characters.read(workId, target).occurrences.length, 1)
  assert.equal(library.characters.read(workId, namesake).occurrences.length, 0)
  await service.decide({ ...ref(0), action: 'accept', kind: 'summary', text: '作者确认渡客带灯归岸。', start, end })
  await service.decide({ ...ref(2), action: 'ignore' })
  const confirmed = await service.state(owner)
  assert.equal(confirmed.batches[0].candidates[1].resolution.targetId, target)
  assert.equal(confirmed.batches[0].candidates[2].disposition, 'ignored')

  const remote = library.webdav.snapshot(workId)
  const json = JSON.stringify(remote)
  assert.equal(remote.version, 23)
  assert.deepEqual(readSnapshot(json, workId), remote)
  assert.ok(!json.includes('knowledge_') && !json.includes(key))
  assert.equal(remote.world, undefined)
  assert.equal(remote.summaries[0].evidence.start, start)
  const { summaries: _summaries, writing: _writing, chapterFlow: _chapterFlow, ...previous } = remote
  assert.deepEqual(mergeWork(undefined, { ...previous, version: 3 }, remote).work.summaries, remote.summaries)
  assert.throws(() => readSnapshot(JSON.stringify({ ...remote, version: 3 }), workId), /无效数据/u)
  const wrong = structuredClone(remote)
  wrong.summaries[0].evidence.start++
  wrong.summaries[0].evidence.end++
  library.summaries.put(wrong.summaries[0])
  assert.equal((await service.state(owner)).summaries[0].location, null)
  library.summaries.put(remote.summaries[0])
  assert.equal((await service.state(owner)).summaries[0].location.start, start)

  service.close()
  service = new ChapterKnowledge(file, store, settings)
  library.saveChapter({ chapterId, revision: 1, body: chapterBodies[0] + '\n已经编辑。' })
  assert.equal((await service.state(owner)).batches[0].stale, true)
  await assert.rejects(service.decide({ ...accepted, revision: 2 }), /有变化/u)
  const remainder = await service.prepare({ ...saved, revision: 2, mode: 'resume', queueId: preview.id })
  assert.deepEqual(remainder.chapters.map(({ id }) => id), ids.slice(1))
  assert.deepEqual(calls, chapterBodies.slice(0, 1))
  await service.start(remainder.id)
  await until(({ queue, running }) => queue?.status === 'complete' && !running)
  assert.deepEqual(calls, chapterBodies)
  for (const id of ids) assert.equal((await service.state({ workId, chapterId: id })).batches.length, 1)
})
