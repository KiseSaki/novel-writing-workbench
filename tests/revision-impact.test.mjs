import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { copySection } from '../src/shared/publication.ts'
import { findRescues, inspectRevision, paragraphKey, publishedBoundary, readExplanation, rescueParagraphs, sameImpact, staleImpact } from '../src/shared/revision-impact.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot, retainsDirectory } from '../src/shared/work-snapshot.ts'
import { note, payoff, repair, revisedFact, revisionFixture, setup } from './revision-impact-fixture.mjs'

const canonical = (work) => readSnapshot(JSON.stringify(work), work.id)

test('试删场景与更正世界事实保留各自的依赖理由和原句，人物所信所说单列', async () => {
  const { work, change, source, target, fact, copy, third } = revisionFixture()
  canonical(work)
  const before = JSON.stringify(work)
  const impacts = await inspectRevision(work, change)
  assert.equal(impacts.length, 1)
  const [scene] = impacts
  assert.equal(scene.after.chapterId, target.id)
  assert.equal(scene.after.quote, payoff)
  assert.equal(scene.before.quote, setup)
  assert.equal(scene.copyId, copy.id)
  assert.match(scene.reason, /唯一.*铜钥匙.*北窗/u)
  assert.equal(copySection(copy, source.id).body, source.body)
  const [edit] = await inspectRevision(work, { kind: 'fact', fact, next: revisedFact, nextChapterId: source.id })
  assert.deepEqual(edit.after, scene.after)
  assert.match(edit.reason, /北窗.*柜台下的铁匣.*取物动作/u)
  assert.deepEqual(edit.related.map(({ kind }) => kind), ['belief', 'speech'])
  assert.equal(JSON.stringify(work), before)
  const moved = structuredClone(work)
  const chapter = moved.volumes[0].chapters.find(({ id }) => id === third.id)
  chapter.body += '\n林舟把铜匙放在北窗裂缝。'
  assert.deepEqual(await inspectRevision(moved, change), [])
  chapter.body = '“林舟把铜匙放在北窗裂缝。”'
  assert.equal((await inspectRevision(moved, change)).length, 1)
  moved.volumes[0].chapters[1].body = ''
  await assert.rejects(inspectRevision(moved, change), { message: staleImpact })
})

test('只有独立肯定交代才抵消试删影响或确认改后事实沿用旧位置', async () => {
  const { work, change, source, fact, third } = revisionFixture()
  const scenes = work.volumes[0].chapters
  const index = scenes.findIndex(({ id }) => id === third.id)
  const checkScenario = async (sentence, expected) => {
    scenes[index] = { ...third, body: sentence }
    assert.deepEqual((await inspectRevision(work, change)).map(({ after }) => after.quote), expected, sentence)
  }
  for (const sentence of ['', '沈砚怀疑铜钥匙在北窗的裂缝。', '铜钥匙并不在北窗的裂缝。',
    '沈砚怀疑林舟把铜钥匙放在北窗的裂缝。', '“别急。铜钥匙藏在北窗的裂缝。”', '铜钥匙在北窗的裂缝吗？',
    '如果林舟把铜钥匙放进北窗的裂缝。', '就算伙计把铜钥匙放进北窗的裂缝。',
    '伙计差点把铜钥匙放进北窗的裂缝。', '伙计没有把铜钥匙放进北窗的裂缝。']) {
    await checkScenario(sentence, [payoff])
  }
  for (const sentence of ['铜钥匙藏在北窗的裂缝。', '林舟把铜匙放在北窗裂缝。', '铜钥匙藏在北窗的裂缝里。',
    '伙计把铜钥匙放进北窗的裂缝。', '林舟随后把铜钥匙放进北窗的裂缝。']) await checkScenario(sentence, [])
  for (const [next, expected] of [['铜钥匙确实还在北窗的裂缝。', []],
    ['铜钥匙仍藏在北窗的裂缝里。', []], ['伙计随后把铜钥匙放进了北窗的裂缝里。', []],
    ['铜钥匙并不在北窗的裂缝，而在柜台下的铁匣。', [payoff]], ['沈砚怀疑铜钥匙在北窗的裂缝。', [payoff]],
    ['铜钥匙在北窗的裂缝或柜台下的铁匣。', [payoff]], ['要是把铜钥匙放进北窗的裂缝。', [payoff]], [revisedFact, [payoff]]]) {
    const impacts = await inspectRevision(work, { kind: 'fact', fact, next, nextChapterId: source.id })
    assert.deepEqual(impacts.map(({ after }) => after.quote), expected, next)
  }
})

test('补救段落同时核对已发边界、具体段落、最晚揭晓与人物在场记录', async () => {
  const { work, change, lin, shen, third, fourth, fifth, sixth } = revisionFixture()
  const [impact] = await inspectRevision(work, change)
  const rows = await rescueParagraphs(work)
  const scope = { boundary: 0, latest: 5, allowed: new Set(rows.filter(({ chapterId }) =>
    [third.id, fourth.id, fifth.id, sixth.id].includes(chapterId)).map(paragraphKey)), required: [lin.id], forbidden: [shen.id] }
  assert.equal(publishedBoundary(work), 2)
  const result = findRescues(work, impact, rows, scope)
  assert.deepEqual(result.candidates.map(({ chapterId, quote, number, chaptersEarly }) => ({ chapterId, quote, number, chaptersEarly })),
    [{ chapterId: fourth.id, quote: repair, number: 2, chaptersEarly: 3 }])
  assert.equal(result.candidates[0].before, '檐下风声渐停。')
  assert.equal(result.candidates[0].after, '灯火移向中庭。')
  scope.allowed = new Set(rows.filter(({ chapterId }) => [third.id, fifth.id].includes(chapterId)).map(paragraphKey))
  const narrowed = findRescues(work, impact, rows, scope)
  assert.deepEqual(narrowed.candidates, [])
  for (const reason of ['published', 'scope', 'late', 'required', 'forbidden']) assert.ok(narrowed.excluded.get(reason))
  scope.forbidden.push(lin.id)
  assert.deepEqual(findRescues(work, impact, rows, scope).conflicts, [lin.id])
})

test('改稿解释与原影响项一起往返，合并保全两端记录并拒绝改写同一标识', async () => {
  const { work, change } = revisionFixture()
  const [{ related, ...impact }] = await inspectRevision(work, change)
  const record = readExplanation({ ...impact, id: randomUUID(), explanation: note })
  const windows = canonical({ ...work, version: 27, revisionExplanations: [record] })
  const alternate = { ...record, id: randomUUID(), explanation: '第二端另有作者判断。' }
  const android = canonical({ ...work, version: 27, revisionExplanations: [alternate] })
  const merged = canonical(mergeWork(canonical(work), windows, android).work)
  assert.ok(merged.revisionExplanations.every((row) => sameImpact(row, impact)))
  assert.deepEqual(new Set(merged.revisionExplanations.map(({ id }) => id)), new Set([record.id, alternate.id]))
  assert.equal(retainsDirectory(merged, windows), false)
  assert.equal(retainsDirectory(windows, merged), true)
  assert.ok(mergeWork(canonical(work), windows, { ...android, revisionExplanations: [{ ...alternate, id: record.id }] }).paused)
  assert.throws(() => canonical({ ...windows, revisionExplanations: [record, record] }), /无效数据/u)
})
