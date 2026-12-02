import { removeV33Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { inspectWork, inspectEditorial, ReviewManuscript } from '../src/shared/review-rules.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { reviewDecisionVersion, reviewInput, reviewPresentation } from '../src/shared/work-review.ts'
import { mergeWork, mergeWorkAfterReceipt, syncVersion } from '../src/shared/webdav-merge.ts'
import { inspectLibrary, initializeLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { LibraryWebDav } from '../src/main/library-webdav.ts'
import { asideMarker, deposit, otherMarker, priorMarker, returned, reviewFixture, use } from './v2.4-review-fixture.mjs'

test('A1 正常作品审查按目标章筛选，复用范围外原句及同一发现身份', async () => {
  const { work, other, early, late, middleVolume, targetVolume } = await reviewFixture()
  const chapter = await inspectWork(work, { kind: 'chapter', id: late.id })
  const volume = await inspectWork(work, { kind: 'volume', id: targetVolume })
  const book = await inspectWork(work, { kind: 'work' })
  assert.deepEqual(chapter, volume)
  assert.deepEqual(chapter, book)
  assert.deepEqual(new Set(chapter.map(({ category }) => category)), new Set([
    'holder', 'quantity', 'life', 'place', 'state', 'time', 'rule', 'knowledge',
  ]))
  const holder = chapter.find(({ category }) => category === 'holder')
  assert.deepEqual(holder.sources.map(({ chapterId, quote }) => [chapterId, quote]), [[early.id, deposit], [late.id, use]])
  assert.ok(chapter.every(({ targetId }) => targetId === late.id))
  assert.deepEqual(await inspectWork(work, { kind: 'volume', id: middleVolume }), [])
  assert.deepEqual(await inspectWork(other, { kind: 'work' }), [])
  assert.throws(() => reviewInput(work, { kind: 'chapter', id: other.volumes[0].chapters[0].id }))
  const changed = structuredClone(work)
  changed.volumes[2].chapters.at(-1).body = returned + '\n' + late.body
  const afterReturn = await inspectWork(changed, { kind: 'work' })
  assert.ok(!afterReturn.some(({ category }) => category === 'holder'))
  assert.ok(afterReturn.some(({ category }) => category === 'rule'))
})

test('A1 原句改写保留摘录。依据失效后规则不会把原疑点当作新发现', async () => {
  const { work, early } = await reviewFixture()
  const holder = (await inspectWork(work, { kind: 'work' })).find(({ category }) => category === 'holder')
  work.volumes[0].chapters.at(-1).body = early.body.replace(deposit, '沈砚已收回青灯。')
  const source = await new ReviewManuscript(work).resolve(holder.sources[0])
  assert.equal(source.position, null)
  assert.equal(source.quote, deposit)
  assert.ok(!(await inspectWork(work, { kind: 'work' })).some(({ id }) => id === holder.id))
})

test('A1 交还所建立的持有状态适用于两人，重跑复用标识并引用交还原句', async () => {
  const { work, late, targetVolume, custodian } = await reviewFixture()
  work.continuity = work.continuity.filter(({ field }) => field === 'holder')
  const formal = work.continuity[0]
  const before = work.volumes[1].chapters.at(-1)
  const target = work.volumes[2].chapters.at(-1)
  before.body = returned
  const originalHolderUse = '陆青使用了青灯。'
  target.body = originalHolderUse
  const chapter = { kind: 'chapter', id: late.id }
  const run = async (scope = chapter) => (await inspectWork(work, scope)).filter(({ category }) => category === 'holder')
  const [finding] = await run()
  assert.ok(finding)
  assert.deepEqual(finding.sources.map(({ chapterId, quote }) => [chapterId, quote]),
    [[before.id, returned], [late.id, originalHolderUse]])
  assert.deepEqual(await run({ kind: 'volume', id: targetVolume }), [finding])
  assert.deepEqual(await run({ kind: 'work' }), [finding])

  target.body = use
  assert.deepEqual(await run(), [])
  target.body = originalHolderUse
  work.continuity = []
  assert.deepEqual(await run(), [])

  // 已确认以后续章节生效的登记可以改变交还后的持有状态，即使原句出现在较早章节。
  work.continuity = [formal, { ...formal, id: '11111111-1111-1111-1111-111111111111', value: custodian,
    effectiveChapterId: work.volumes[2].chapters.at(-2).id }]
  assert.deepEqual(await run(), [])
})

test('A2 送审仅含选区稿件，清理模型的范围外结果、未知引文及无效结构', async () => {
  const { work, other, early, late } = await reviewFixture()
  const input = reviewInput(work, { kind: 'chapter', id: late.id })
  for (const marker of [priorMarker, asideMarker, otherMarker, '禁入_私人谜底']) assert.ok(!JSON.stringify(input).includes(marker))
  const valid = { category: 'pacing', chapterId: late.id, text: '可以把动作前移。', sources: [{ chapterId: late.id, quote: use }] }
  const content = JSON.stringify({ suggestions: [valid, { ...valid, text: '可先写动作。' },
    { category: 'motivation', chapterId: late.id, text: '说明角色的行动代价。', sources: [], gap: '章内缺少动机交代。' },
    { ...valid, chapterId: early.id }, { ...valid, sources: [{ chapterId: early.id, quote: deposit }] },
    { ...valid, chapterId: other.volumes[0].chapters[0].id }, { ...valid, sources: [{ chapterId: late.id, quote: '模型虚构' }] },
    { ...valid, sources: [] }, { ...valid, category: 'unknown' }],
  })
  const result = await inspectEditorial(work, content, input)
  assert.equal(result.findings.length, 2)
  assert.equal(result.rejected, 6)
  assert.equal(result.findings[0].sources[0].quote, use)
  assert.match(result.findings[1].gap, /缺少/u)
  assert.deepEqual(await inspectEditorial(work, '{损坏', input), { findings: [], rejected: 0, invalid: true })
  assert.deepEqual(await inspectEditorial(work, '{"suggestions":[]}', input), { findings: [], rejected: 0, invalid: false })
})

test('V4.7 定向点评限制连续章、单一维度和逐字原句，保存后沿用已有同步表示', async () => {
  const { work } = await reviewFixture()
  const chapters = work.volumes.flatMap((volume) => volume.chapters)
  const [outside, first, target, last, beyond] = chapters.slice(9, 14)
  const quote = '“凭据在我手里。”'
  outside.body = '范围外首。' + quote
  target.body = '范围内。\n' + quote
  beyond.body = '范围外尾。'
  const focus = { tone: 'encouraging', dimension: 'dialogue', instruction: '找一处值得保留的对白。' }
  const scope = { kind: 'range', from: first.id, to: last.id }
  const input = reviewInput(work, scope, focus)
  assert.deepEqual(input, { chapters: [first, target, last], focus })
  assert.deepEqual(reviewInput(work, { ...scope, to: outside.id }).chapters, [])
  const valid = { category: 'dialogue', chapterId: target.id, text: '这句短对白值得保留。', sources: [{ chapterId: target.id, quote }] }
  const suggestions = [valid, { ...valid, chapterId: outside.id }, { ...valid, sources: [{ chapterId: outside.id, quote }] },
    { ...valid, sources: [{ chapterId: first.id, quote }] }, { ...valid, sources: [], gap: '无出处' }, { ...valid, category: 'pacing' }]
  const manuscript = new ReviewManuscript(work)
  const result = await inspectEditorial(work, JSON.stringify({ suggestions }), input, manuscript)
  assert.equal(result.rejected, 5)
  assert.equal(result.findings.length, 1)
  const [finding] = result.findings
  assert.deepEqual(reviewPresentation(finding), { heading: '定向点评 · 对白', reason: valid.text })
  const anchor = await manuscript.resolve(finding.sources[0])
  assert.deepEqual([anchor.chapterId, anchor.position, anchor.quote], [target.id, target.body.indexOf(quote), quote])
  const stored = syncVersion({ ...work, version: 13, reviews: [{ ...finding, action: 'explanation', note: '保留' }] }).work
  const readBack = readSnapshot(JSON.stringify(stored), work.id).reviews[0]
  assert.deepEqual(reviewPresentation(readBack), reviewPresentation(finding))
  assert.equal(readBack.sources[0].chapterId, target.id)
})

test('A3 本机处置比较前值，往返保留独立处置并裁决同项两端不同备注', async () => {
  const { work, other } = await reviewFixture()
  const findings = await inspectWork(work, { kind: 'work' })
  const holder = findings.find(({ category }) => category === 'holder')
  const independent = findings.find(({ category }) => category === 'life')
  const baseDecision = { ...holder, action: 'explanation', note: '共同备注' }
  const mobile = { ...baseDecision, action: 'foreshadowing', note: '手机处置' }
  const desktop = { ...baseDecision, action: 'manuscript', note: '桌面处置' }
  const savedIndependently = { ...independent, action: 'reference', note: '独立资料修正' }
  const withReviews = (reviews) => syncVersion({ ...work, version: 13, reviews }).work
  const base = withReviews([baseDecision]), local = withReviews([mobile, savedIndependently]), remote = withReviews([desktop])
  const merged = mergeWork(base, local, remote)
  assert.deepEqual(merged.conflicts.map(({ id }) => id), ['review:' + holder.id])
  assert.match(merged.conflicts[0].remote, /桌面处置/u)
  const choices = { ['review:' + holder.id]: { side: 'remote' } }
  const selected = mergeWork(base, local, remote, choices).work
  assert.deepEqual(new Map(selected.reviews.map(({ id, note }) => [id, note])),
    new Map([[holder.id, '桌面处置'], [independent.id, '独立资料修正']]))
  assert.equal(mergeWorkAfterReceipt(local, local, selected).work.reviews.find(({ id }) => id === holder.id).note, desktop.note)
  assert.equal(mergeWork(undefined, work, remote).work.reviews[0].id, holder.id)
  const crossed = structuredClone(local)
  crossed.reviews[0].sources[0].chapterId = other.volumes[0].chapters[0].id
  assert.throws(() => readSnapshot(JSON.stringify(crossed), work.id))
  assert.throws(() => readSnapshot(JSON.stringify({ ...local, version: 12 }), work.id))

  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    initializeLibrary(db)
    const adapter = new LibraryWebDav(db, () => assert.fail('处置无需修改正文'))
    db.prepare('INSERT INTO works (id,title) VALUES (?,?)').run(work.id, work.title)
    for (const [i, volume] of work.volumes.entries()) {
      db.prepare('INSERT INTO volumes (id,title,work_id,sort_order) VALUES (?,?,?,?)').run(volume.id, volume.title, work.id, i + 1)
      for (const [j, chapter] of volume.chapters.entries()) {
        db.prepare('INSERT INTO chapters (id,title,volume_id,sort_order,body,updated_at) VALUES (?,?,?,?,?,1)')
          .run(chapter.id, chapter.title, volume.id, j + 1, chapter.body)
      }
    }
    adapter.saveReview(work.id, { decision: baseDecision, expected: null })
    adapter.saveReview(work.id, { decision: mobile, expected: reviewDecisionVersion(baseDecision) })
    assert.throws(() => adapter.saveReview(work.id, { decision: desktop, expected: reviewDecisionVersion(baseDecision) }), /已变化/u)
    assert.throws(() => adapter.saveReview(other.id, { decision: desktop, expected: null }))
    assert.deepEqual(adapter.snapshot(work.id).reviews, [mobile])
  } finally { db.close() }
})

test('A3 支持旧库先验原结构，前进迁移添加独立处置表', () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'review-schema-'))
  const db = new Database(path.join(folder, 'library.sqlite'))
  try {
    initializeLibrary(db)
    removeV33Schema(db)
    db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; PRAGMA user_version = 23;')
    assert.equal(inspectLibrary(db).legacy, true)
    upgradeLegacyLibrary(db)
    assert.equal(inspectLibrary(db).legacy, false)
    assert.equal(db.pragma('user_version', { simple: true }), 40)
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
