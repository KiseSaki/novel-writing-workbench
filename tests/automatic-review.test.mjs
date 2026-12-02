import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { planReview } from '../src/shared/review-dependencies.ts'
import { inspectReviewTargets, inspectWork, ReviewManuscript, reviewDigest } from '../src/shared/review-rules.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { removeV33Schema } from './legacy-review-schema.mjs'
import { deposit, returned, use } from './v2.4-review-fixture.mjs'
import { automaticReviewFixture as fixture } from './v3.3-review-fixture.mjs'

const apply = (library, work) => library.webdav.apply('synthetic', undefined, work, '"fixture"', Date.now())
const findings = (report) => report.targets.flatMap((target) => target.findings)
const readIds = (work) => new Set(work.volumes.flatMap(({ chapters }) => chapters.map(({ id }) => id)))
const at = 1_800_000_000_000

async function complete(queue, status, capture, checkpoint, cursor) {
  const { work, at } = capture
  for await (const [chapterId, results] of inspectReviewTargets(work,
    new Set(checkpoint.impacts.slice(checkpoint.done.length).map(({ chapterId }) => chapterId)))) {
    checkpoint.done.push({ ...checkpoint.impacts.find((row) => row.chapterId === chapterId), findings: results })
  }
  const report = { id: await reviewDigest(JSON.stringify(checkpoint.changes)), at, changes: checkpoint.changes, targets: checkpoint.done }
  assert.equal(queue.advance({ workId: work.id, token: status.token, cursor, checkpoint, report }, () => readIds(work)), true)
  return report
}

test('A1/A2 正式保存删除旧线索，影响跨批后文，旧任务和重复保存不能污染新结果', async () => {
  const { work, other, late, source, linked, aside } = await fixture()
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  try {
    assert.ok(apply(library, work) && apply(library, other))
    const queue = library.webdav.automatic
    assert.equal(queue.status(), null, '下载旧快照不自动生成本地活动')
    function save(body) {
      const chapter = library.readChapter(source.id)
      assert.equal(library.saveChapter({ chapterId: chapter.chapterId, revision: chapter.revision, body }, new Date(at)).kind, 'saved')
    }
    const without = source.body.replace('\n' + returned, '')
    save(without)
    const first = queue.status(work.id)
    const capture = queue.capture(work.id, first.token, () => library.webdav.snapshot(work.id, true))
    const checkpoint = await planReview(capture, '固定输入一')
    const impactIds = new Set(checkpoint.impacts.map(({ chapterId }) => chapterId))
    assert.ok(linked.every(({ id }) => impactIds.has(id)) && impactIds.has(late.id))
    assert.ok(!impactIds.has(aside.id) && checkpoint.impacts.length > 8)
    assert.equal(checkpoint.changes.find(({ kind }) => kind === 'chapter').before, await reviewDigest(source.body))
    assert.equal(checkpoint.changes.find(({ kind }) => kind === 'chapter').after, await reviewDigest(without))
    const iterator = inspectReviewTargets(capture.work, impactIds)
    for (let i = 0; i < 4; i++) {
      const { value: [chapterId, findings] } = await iterator.next()
      checkpoint.done.push({ ...checkpoint.impacts[i], chapterId, findings })
    }
    await iterator.return()
    assert.equal(queue.advance({ workId: work.id, token: first.token, cursor: 0, checkpoint }, () => readIds(work)), true)
    queue.pause(work.id, true)
    assert.equal(queue.status(), null)
    assert.equal(queue.status(work.id).checkpoint.done.length, 4)
    assert.equal(library.webdav.snapshot(work.id).autoReview, undefined)
    queue.pause(work.id, false)
    save(without + '\n月色照在堤岸。')
    save(without + '\n月色照在石阶。')
    const second = queue.status(work.id)
    assert.notEqual(second.token, first.token)
    assert.equal(second.checkpoint, null)
    assert.equal(queue.advance({ workId: work.id, token: first.token, cursor: 4, checkpoint }, () => readIds(work)), false)
    const next = queue.capture(work.id, second.token, () => library.webdav.snapshot(work.id, true))
    const report = await complete(queue, second, next, await planReview(next, '固定输入二'), 0)
    const holder = findings(report).find(({ targetId, category }) => targetId === late.id && category === 'holder')
    assert.deepEqual(holder.sources.map(({ quote }) => quote), [deposit, use])
    assert.equal(library.webdav.snapshot(work.id).version, 23)
    assert.equal(library.webdav.snapshot(other.id).autoReview, undefined)
    assert.equal(queue.status(), null)
    const readback = readSnapshot(JSON.stringify(library.webdav.snapshot(work.id)), work.id)
    assert.ok(findings(readback.autoReview[0]).some(({ id }) => id === holder.id))
  } finally { library.close() }
})

test('A3 基线库迁移和旧快照保留，正式发现重跑去重，同项处置裁决和独立处置一起合并', async () => {
  const { work, source, late } = await fixture()
  const db = new Database(':memory:')
  initializeLibrary(db)
  removeV33Schema(db)
  db.pragma('user_version = 27')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(inspectLibrary(db).legacy, false)
  const library = new Library(db)
  try {
    assert.ok(apply(library, work))
    const queue = library.webdav.automatic
    const start = library.readChapter(source.id)
    const shortened = source.body.replace(returned, '')
    library.saveChapter({ chapterId: source.id, revision: start.revision, body: shortened }, new Date(at))
    const status = queue.status(work.id)
    const capture = queue.capture(work.id, status.token, () => library.webdav.snapshot(work.id, true))
    const formal = await complete(queue, status, capture, await planReview(capture, '规则输入'), 0)
    const base = library.webdav.snapshot(work.id)
    const [first, independent] = findings(formal).filter(({ targetId }) => targetId === late.id)
    assert.ok(first && independent)
    const left = { ...base, reviews: [{ ...first, action: 'explanation', note: '桌面解释' }] }
    const right = { ...base, autoReview: [{ ...formal, at: formal.at + 1 }],
      reviews: [{ ...first, action: 'foreshadowing', note: '移动伏笔' },
        { ...independent, action: 'reference', note: '独立资料' }] }
    assert.ok(mergeWork(base, left, right).conflicts.some(({ id }) => id === 'review:' + first.id))
    const selected = mergeWork(base, left, right, { ['review:' + first.id]: { side: 'remote' } }).work
    assert.deepEqual(new Set(selected.reviews.map(({ note }) => note)), new Set(['移动伏笔', '独立资料']))
    const ids = selected.autoReview.flatMap(findings).map(({ id }) => id)
    assert.equal(new Set(ids).size, ids.length)
    const invalid = structuredClone(selected)
    invalid.autoReview[0].targets[0].chapterId = randomUUID()
    assert.throws(() => readSnapshot(JSON.stringify(invalid), work.id))
    assert.throws(() => readSnapshot(JSON.stringify({ ...selected, version: 16 }), work.id))
  } finally { library.close() }
})

test('A1 正式重选重复世界规则原句时，同一偏移也会按新的正文版本检查后文', async () => {
  const { work, early, late, aside } = await fixture()
  const rule = work.world.sources[0]
  const { quote, start, end } = rule.evidence
  const earlyChapter = work.volumes[0].chapters.find(({ id }) => id === early.id)
  const duplicate = { ...earlyChapter, body: earlyChapter.body + '\n' + quote }
  rule.evidence = await new ReviewManuscript(work).capture(duplicate, { quote, start, end })
  earlyChapter.body = duplicate.body + '\n远处犬吠三声。'
  assert.equal(rule.evidence.unique, false)
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  try {
    assert.ok(apply(library, work))
    const queue = library.webdav.automatic
    const state = () => library.webdav.snapshot(work.id, true)
    const scope = { kind: 'chapter', id: late.id }
    assert.equal((await inspectWork(state(), scope)).some(({ category }) => category === 'rule'), false)
    const reselect = { action: 'reselect', workId: work.id, entryId: rule.entryId, id: rule.id,
      selection: { chapterId: early.id, revision: library.readChapter(early.id).revision, start, end } }
    library.world.changeSource(reselect)
    const status = queue.status(work.id)
    assert.ok(status)
    const changed = queue.capture(work.id, status.token, state)
    assert.deepEqual(changed.changes, [{ kind: 'source', id: rule.id, previous: JSON.stringify(rule.evidence), reference: rule.entryId }])
    const picked = changed.work.world.sources[0].evidence
    assert.equal(picked.start, rule.evidence.start)
    assert.equal(picked.quote, rule.evidence.quote)
    assert.notEqual(picked.bodyHash, rule.evidence.bodyHash)
    const checkpoint = await planReview(changed, '重选出处')
    assert.ok(checkpoint.impacts.some(({ chapterId }) => chapterId === late.id))
    assert.ok(!checkpoint.impacts.some(({ chapterId }) => chapterId === aside.id))
    const batch = await complete(queue, status, changed, checkpoint, 0)
    const restored = findings(batch).find(({ category, targetId }) => category === 'rule' && targetId === late.id)
    assert.deepEqual(restored.sources.map(({ chapterId, quote }) => [chapterId, quote]), [[early.id, rule.evidence.quote], [late.id, use]])
    library.world.changeSource(reselect)
    assert.equal(queue.status(work.id), null)
  } finally { library.close() }
})
