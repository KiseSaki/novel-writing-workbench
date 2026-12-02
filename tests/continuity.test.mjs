import { removeV33Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { ChapterKnowledge } from '../src/main/chapter-knowledge.ts'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { ModelConnection } from '../src/main/model-settings.ts'
import { factsThrough } from '../src/shared/continuity.ts'
import { compareEventRevelation, newPlotRecord } from '../src/shared/plot.ts'
import { chapterOrder, perspectiveKnowledge, readerClues, secretHistory } from '../src/shared/secret-knowledge.ts'
import { readSnapshot, snapshotVersion } from '../src/shared/work-snapshot.ts'
import { mergeWork, mergeWorkAfterReceipt, syncVersion } from '../src/shared/webdav-merge.ts'
import { confirmed, decide, mergeAfterTransfer, resolved, staged } from '../src/shared/webdav-plan.ts'

const dest = '隔离合成 WebDAV'
const handoff = '沈砚把青灯交给阿禾，托她代管。'
const after = '阵法耗尽了最后一盏青灯。'
const book = () => ({
  version: 1, id: randomUUID(), title: '南埠夜航', volumes: [{ id: randomUUID(), title: '回潮', chapters: [
    ['序章', '渡客尚未到。'], ['渡口', '沈砚点亮青灯。'], ['交灯', handoff], ['归帆', after],
  ].map(([title, body]) => ({ id: randomUUID(), title, body })) }],
})
function memory(t) {
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  t.after(() => library.close())
  return { db, library }
}
function seed(library, workId) {
  const person = (name) => library.characters.save({ workId, name, aliases: [], notes: '' })
  const entry = (name, kind) => {
    const id = randomUUID()
    library.world.save({ id, workId, kind, name, aliases: [], description: '' })
    return id
  }
  return { owner: person('沈砚'), keeper: person('阿禾'), namesake: person('沈砚'),
    lamp: entry('青灯', 'item'), secondLamp: entry('青灯', 'item'), place: entry('南埠码头', 'place') }
}
const source = ({ id, body }, revision = 0) => ({ chapterId: id, revision, start: 0, end: body.length })
const fact = (chapter, field, subjectId, value, extra) => ({
  id: randomUUID(), field, subjectId, value, effectiveChapterId: chapter.id, revealChapterId: chapter.id,
  order: 1, relatedId: null, relationType: null, eventId: null, ...extra,
})

test('V2.3 旧书库与旧快照升级、同书稳定关联、历史修正及摘录失位', (t) => {
  const { db, library } = memory(t)
  const work = book(), other = book()
  const [origin, , early, late] = work.volumes[0].chapters
  const { id: workId } = work
  library.webdav.apply(dest, undefined, work, '"0"', 1)
  library.webdav.apply(dest, undefined, other, '"旁书"', 1)
  const people = seed(library, workId), outside = seed(library, other.id)
  const old = syncVersion(library.webdav.snapshot(workId))
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; PRAGMA user_version = 22')
  assert.ok(inspectLibrary(db).legacy)
  upgradeLegacyLibrary(db)
  assert.equal(db.pragma('user_version', { simple: true }), 40)
  assert.deepEqual(library.webdav.snapshot(workId), old.work)
  const secret = { id: randomUUID(), kind: 'secret', chapterId: origin.id, title: '旧徽记', answer: '作者答案' }
  const reveal = { id: randomUUID(), kind: 'reveal', chapterId: late.id, secretId: secret.id, text: '后章揭示的旧事' }
  const partial = { id: randomUUID(), kind: 'knowledge', chapterId: early.id, secretId: secret.id,
    personId: people.owner, status: 'partial', text: '只见一角' }
  const knows = { ...partial, id: randomUUID(), chapterId: late.id, status: 'known', text: '后来看全' }
  const unknown = { ...partial, id: randomUUID(), personId: people.keeper, status: 'unknown', text: '' }
  const write = (record, selection) => library.secrets.save(workId, { record, selection })
  write(secret)
  write(reveal, source(late))
  write(partial, source(early))
  write(unknown)
  write(knows)
  assert.throws(() => write({ ...partial, id: randomUUID(), personId: outside.owner }), /当前作品/u)
  assert.throws(() => write({ ...partial, id: randomUUID(), chapterId: other.volumes[0].chapters[0].id }), /当前作品/u)
  assert.throws(() => write({ ...partial, id: randomUUID(), secretId: randomUUID() }), /当前作品/u)
  assert.throws(() => write({ ...partial, id: randomUUID() }), /当前作品/u)
  assert.throws(() => write(partial, source(late)), /登记章/u)
  assert.throws(() => library.secrets.save(other.id, { record: { ...secret, chapterId: other.volumes[0].chapters[0].id } }), /其他作品/u)
  const order = chapterOrder(library.secrets.state(workId).chapters)
  const records = () => library.secrets.records(workId)
  assert.deepEqual(readerClues(records(), order, early.id), [])
  assert.deepEqual(readerClues(records(), order, late.id).map(({ text }) => text), [reveal.text])
  assert.deepEqual(secretHistory(records(), order, secret.id, people.keeper).map(({ status }) => status), ['unknown'])
  assert.deepEqual(secretHistory(records(), order, secret.id, people.namesake), [])
  const corrected = { ...partial, text: '修正为只识笔画' }
  write(corrected)
  assert.deepEqual(secretHistory(records(), order, secret.id, people.owner).map(({ text }) => text), [corrected.text, knows.text])
  const original = library.secrets.state(workId).sources.find(({ id }) => id === partial.id)
  assert.deepEqual(original.location, source(early))
  library.saveChapter({ chapterId: early.id, revision: 0, body: '原句被删。' })
  const stale = library.secrets.state(workId).sources.find(({ id }) => id === partial.id)
  assert.deepEqual({ quote: stale.quote, location: stale.location }, { quote: handoff, location: null })
  const current = syncVersion(library.webdav.snapshot(workId))
  assert.equal(current.work.version, 23)
  assert.deepEqual(readSnapshot(current.json, workId), current.work)
  assert.equal(library.webdav.snapshot(other.id).secrets, undefined)
  assert.deepEqual(perspectiveKnowledge(records(), library.secrets.state(workId).chapters,
    { chapterId: early.id, personId: people.owner }), [{ label: '部分知道', text: corrected.text }])
})

test('V2.3 旧快照合并保留独立知情，同槽冲突及失去回执的裁决不复活旧记录', () => {
  const old = book()
  const [origin, , early, late] = old.volumes[0].chapters
  const secret = { kind: 'secret', id: randomUUID(), chapterId: origin.id, title: '旧徽记', answer: '作者答案', evidence: null }
  const personId = randomUUID()
  const shared = { ...old, version: 12, characters: { people: [{ id: personId, name: '阿禾', notes: '', aliases: [] }], occurrences: [] },
    secrets: [secret] }
  const localItem = { kind: 'knowledge', id: randomUUID(), chapterId: early.id, secretId: secret.id,
    personId, status: 'partial', text: '本机只见划痕', evidence: null }
  const remoteItem = { ...localItem, id: randomUUID(), status: 'known', text: '远端发现木纹' }
  const independent = { ...localItem, id: randomUUID(), chapterId: late.id, text: '后章有新发现' }
  const local = { ...shared, secrets: [secret, localItem] }
  const remote = { ...shared, secrets: [secret, remoteItem, independent] }
  const different = mergeWork(shared, local, remote)
  assert.equal(different.conflicts.length, 1)
  assert.equal(different.missing.length, 1)
  const [dispute] = different.conflicts
  assert.match(dispute.local, /本机只见划痕/u)
  assert.match(dispute.remote, /远端发现木纹/u)
  const chosen = syncVersion(mergeWork(shared, local, remote, { [dispute.id]: { side: 'remote' } }).work).work
  assert.deepEqual(chosen.secrets.find(({ id }) => id === independent.id), independent)
  assert.deepEqual(chosen.secrets.find(({ id }) => id === remoteItem.id), remoteItem)
  assert.ok(!chosen.secrets.find(({ id }) => id === localItem.id))
  const laterIndependent = { kind: 'reveal', id: randomUUID(), secretId: secret.id, chapterId: late.id, text: '回执断开后写的线索', evidence: null }
  const afterReceipt = mergeWorkAfterReceipt(local, { ...local, secrets: [...local.secrets, laterIndependent] }, chosen)
  assert.equal(afterReceipt.conflicts.length, 0)
  assert.deepEqual(afterReceipt.work.secrets.find(({ id }) => id === laterIndependent.id), laterIndependent)
  assert.ok(!afterReceipt.work.secrets.some(({ id }) => id === localItem.id))
  assert.deepEqual(mergeWork(old, old, chosen).work.secrets, chosen.secrets)
  assert.deepEqual(mergeWork(chosen, chosen, chosen).work.secrets, chosen.secrets)
})

test('V2.2 迁移和 v9 旧文字保留，跨书及错章引用失败，回看同时约束生效与揭示', (t) => {
  const { db, library } = memory(t)
  const work = book(), workId = work.id
  const [empty, first, second, third] = work.volumes[0].chapters
  library.webdav.apply(dest, undefined, work, '"0"', 1)
  const legacy = { ...newPlotRecord('event', '渡口交灯', randomUUID(), second.id),
    place: '老渡口的叫法', participants: '沈砚与阿禾', storyTime: '霜降后的次日' }
  library.plot.save(workId, { record: legacy, selection: source(second) })
  const v9 = syncVersion(library.webdav.snapshot(workId))
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; PRAGMA user_version = 21')
  assert.ok(inspectLibrary(db).legacy)
  upgradeLegacyLibrary(db)
  assert.deepEqual(library.webdav.snapshot(workId), v9.work)
  const people = seed(library, workId)
  const scene = { id: randomUUID(), chapterId: second.id, workId, title: '交灯木阶', place: '南埠码头',
    viewpoint: '', goal: '代管', conflict: '', outcome: '', characterIds: [people.owner, people.keeper] }
  library.planning.saveScene(scene)
  const foreign = book()
  library.webdav.apply(dest, undefined, foreign, '"旁书"', 1)
  const outside = seed(library, foreign.id)
  const event = { ...legacy, links: { revealChapterId: second.id, personIds: [people.owner, people.keeper],
    entryIds: [people.lamp], placeId: people.place, sceneId: scene.id } }
  for (const patch of [{ placeId: outside.place }, { personIds: [outside.owner] }, { entryIds: [outside.lamp] },
    { revealChapterId: foreign.volumes[0].chapters[0].id }, { revealChapterId: third.id }, { placeId: people.lamp }]) {
    assert.throws(() => library.plot.save(workId, { record: { ...event, links: { ...event.links, ...patch } } }), /当前作品/u)
  }
  assert.equal(library.plot.records(workId)[0].links, undefined)
  library.plot.save(workId, { record: event })
  const { lamp, keeper, owner } = people
  const owned = fact(first, 'owner', lamp, owner)
  const held = fact(second, 'holder', lamp, keeper, { eventId: legacy.id })
  const relation = { relatedId: keeper, relationType: '盟友' }
  const changes = [
    [first, owned], [first, fact(first, 'holder', lamp, owner)], [first, fact(first, 'quantity', lamp, 5)],
    [second, held], [second, fact(second, 'relationship', owner, '合作', relation)],
    [second, fact(second, 'relationship', owner, null, { ...relation, order: 3 })],
    [third, fact(third, 'consumption', lamp, 5)], [third, fact(third, 'holder', lamp, null)],
    [third, fact(first, 'rank', owner, '旧日境界', { revealChapterId: third.id })],
    [first, fact(third, 'faction', owner, '未来势力', { revealChapterId: first.id })],
  ]
  for (const [chapter, record] of changes) library.continuity.save(workId, { fact: record, selection: source(chapter) })
  assert.throws(() => library.continuity.save(workId, { fact: fact(second, 'owner', lamp, outside.owner) }), /当前作品/u)
  assert.throws(() => library.continuity.save(workId, { fact: held, selection: source(first) }), /揭示章/u)
  const state = library.continuity.state(workId, second.id)
  const values = (chapter, field, records = state.facts) => factsThrough(state.chapters, chapter.id, records)
    .filter((item) => item.field === field).map(({ value }) => value)
  assert.deepEqual(factsThrough(state.chapters, empty.id, state.facts), [])
  assert.deepEqual(values(first, 'holder'), [owner])
  assert.deepEqual(values(second, 'owner'), [owner])
  assert.deepEqual(values(second, 'holder'), [owner, keeper])
  assert.deepEqual(values(second, 'consumption'), [])
  assert.deepEqual(values(second, 'relationship', [...state.facts].reverse()), ['合作', null])
  assert.deepEqual(values(second, 'rank'), [])
  assert.deepEqual(values(second, 'faction'), [])
  assert.deepEqual(values(third, 'rank'), ['旧日境界'])
  assert.deepEqual(values(third, 'faction'), ['未来势力'])
  assert.deepEqual(values(third, 'consumption'), [5])
  assert.deepEqual(values(third, 'holder'), [owner, keeper, null])
  assert.equal(state.sources.find(({ id }) => id === held.id).quote, handoff)
  const current = syncVersion(library.webdav.snapshot(workId))
  assert.equal(current.work.version, 11)
  assert.deepEqual(readSnapshot(current.json, workId), current.work)
  assert.throws(() => readSnapshot(JSON.stringify({ ...current.work, version: 10 }), workId), /无效数据/u)
  const migratedEvent = current.work.plot[0]
  assert.equal(migratedEvent.place, legacy.place)
  assert.equal(migratedEvent.participants, legacy.participants)
  assert.equal(migratedEvent.storyTime, legacy.storyTime)
  assert.deepEqual(migratedEvent.links.personIds, event.links.personIds.toSorted())
  library.saveChapter({ chapterId: second.id, revision: 0, body: '交灯改写。' })
  const stale = library.continuity.state(workId, second.id).sources.find(({ id }) => id === held.id)
  assert.equal(stale.location, null)
  assert.equal(stale.quote, handoff)
})

test('V2.2 独立维度合并，同一事实及同章并发变化各保留两种观点，裁决后往返稳定', (t) => {
  const { library: left } = memory(t), { library: right } = memory(t)
  const initial = book(), workId = initial.id, [, first, second] = initial.volumes[0].chapters
  left.webdav.apply(dest, undefined, initial, '"0"', 1)
  const { owner, keeper, namesake, lamp } = seed(left, workId)
  const owned = fact(first, 'owner', lamp, owner)
  left.continuity.save(workId, { fact: owned })
  const base = syncVersion(left.webdav.snapshot(workId))
  assert.ok(right.webdav.apply(dest, undefined, base.work, '"1"', 2))
  left.webdav.confirm(dest, workId, base.json, '"1"', 2)
  const held = fact(second, 'holder', lamp, keeper)
  const rank = fact(second, 'rank', keeper, '凝光')
  const otherHeld = fact(second, 'holder', lamp, namesake, { order: rank.order + 1 })
  left.continuity.save(workId, { fact: held, selection: source(second) })
  left.continuity.save(workId, { fact: { ...owned, value: keeper } })
  right.continuity.save(workId, { fact: rank })
  right.continuity.save(workId, { fact: otherHeld, selection: source(second) })
  right.continuity.save(workId, { fact: { ...owned, value: null } })
  const a = left.webdav.snapshot(workId), b = right.webdav.snapshot(workId)
  const review = mergeWork(base.work, a, b)
  assert.equal(review.conflicts.length, 2)
  assert.ok(review.conflicts.some(({ id, local, remote }) => id.startsWith('continuity-slot:') &&
    local.includes(keeper) && remote.includes(namesake)))
  const fixed = syncVersion(mergeWork(base.work, a, b, Object.fromEntries(review.conflicts.map(({ id }) => [id, { side: 'remote' }]))).work)
  assert.deepEqual(fixed.work.continuity.map(({ id }) => id).sort(), [owned.id, otherHeld.id, rank.id].sort())
  assert.ok(left.webdav.apply(dest, JSON.stringify(a), fixed.work, '"2"', 3))
  assert.deepEqual(left.webdav.snapshot(workId), fixed.work)
  assert.deepEqual(mergeWork(fixed.work, left.webdav.snapshot(workId), fixed.work).work, fixed.work)
})

test('V2.2 R2 不同原文出处和明确后续变化可独立合并，同一出处同值去重', (t) => {
  const { library } = memory(t)
  const initial = book(), workId = initial.id
  const [, , second, third] = initial.volumes[0].chapters
  library.webdav.apply(dest, undefined, initial, '"0"', 1)
  const { owner, keeper, lamp } = seed(library, workId)
  const cut = second.body.indexOf('，') + 1
  const earlier = fact(second, 'holder', lamp, owner)
  const later = fact(second, 'holder', lamp, keeper)
  const next = fact(third, 'holder', lamp, owner)
  const unknown = fact(third, 'owner', lamp, owner)
  const explicit = fact(third, 'owner', lamp, keeper, { order: 2 })
  const duplicate = fact(second, 'holder', lamp, owner, { order: 11 })
  const base = library.webdav.snapshot(workId)
  for (const [record, selection] of [[earlier, { ...source(second), end: cut }], [later, { ...source(second), start: cut }],
    [next], [unknown], [explicit], [duplicate, { ...source(second), end: cut }]]) {
    library.continuity.save(workId, { fact: record, selection })
  }
  const state = (ids) => ({ ...base, version: 11,
    continuity: library.continuity.records(workId).filter(({ id }) => ids.includes(id)) })
  const left = state([earlier.id, unknown.id]), right = state([later.id, next.id, explicit.id])
  const merged = mergeWork(base, left, right)
  assert.deepEqual(merged.conflicts, [])
  assert.deepEqual(merged.work.continuity.map(({ id }) => id), [earlier.id, later.id, next.id, unknown.id, explicit.id].sort())
  const retries = mergeWork(base, state([earlier.id]), state([duplicate.id]))
  assert.deepEqual(retries.conflicts, [])
  assert.deepEqual(retries.work.continuity.map(({ id }) => id), [[earlier.id, duplicate.id].sort()[0]])
  const fallback = fact(third, 'owner', lamp, keeper)
  library.continuity.save(workId, { fact: fallback })
  assert.equal(mergeWork(base, state([unknown.id]), state([fallback.id])).conflicts.length, 1)
})

test('V2.2 R2 同章事件用当前可信选区排序，失位或异章证据按稳定 ID 回退', (t) => {
  const { library } = memory(t)
  const initial = book()
  const { id: workId } = initial
  const [, first, second] = initial.volumes[0].chapters
  library.webdav.apply(dest, undefined, initial, '"0"', 1)
  const event = (idPart, name, chapter = second) => newPlotRecord('event', name, idPart + '-0000-4000-8000-000000000001', chapter.id)
  const earlier = event('ffffffff', '先递灯')
  const later = event('00000001', '后嘱托')
  const without = event('00000002', '无出处')
  const stale = event('00000003', '将失位')
  const other = { ...event('00000004', '异章揭示', first),
    links: { revealChapterId: second.id, personIds: [], entryIds: [], placeId: null, sceneId: null } }
  const cut = second.body.indexOf('，') + 1
  library.plot.save(workId, { record: stale, selection: source(second) })
  library.saveChapter({ chapterId: second.id, revision: 0, body: second.body + '旧稿已改。' })
  for (const [record, selection] of [[earlier, { ...source(second, 1), end: cut }], [later, { ...source(second, 1), start: cut }],
    [without], [other, source(first)]]) library.plot.save(workId, { record, selection })
  const records = library.plot.records(workId)
  assert.deepEqual(records.map(({ id }) => id), [later.id, without.id, stale.id, other.id, earlier.id])
  const positions = library.plot.eventPositions(workId, records)
  assert.deepEqual(positions, { [earlier.id]: 0, [later.id]: cut })
  assert.deepEqual(records.sort((a, b) => compareEventRevelation(a, b, () => 0, positions)).map(({ id }) => id),
    [earlier.id, later.id, without.id, stale.id, other.id])
})

function receiptFixture(t) {
  const { library } = memory(t)
  const initial = book()
  const workId = initial.id
  const chapter = initial.volumes[0].chapters[2]
  chapter.body = handoff + '\n\n' + handoff
  library.webdav.apply(dest, undefined, initial, '"0"', 1)
  const { owner, keeper, namesake, lamp } = seed(library, workId)
  const newHolder = (id, value, order) => fact(chapter, 'holder', lamp, value, {
    id: '00000000-0000-4000-8000-' + String(id).padStart(12, '0'), order,
  })
  const ownerDraft = fact(chapter, 'owner', lamp, owner)
  const left = newHolder(2, keeper, 2)
  const right = newHolder(1, owner, 1)
  const duplicate = newHolder(3, owner, 2)
  const later = newHolder(4, keeper, 3)
  library.continuity.save(workId, { fact: ownerDraft })
  const original = library.webdav.snapshot(workId)
  const [knownOwner] = original.continuity
  for (const record of [left, right, duplicate, later]) {
    const start = record === later ? chapter.body.lastIndexOf(handoff) : 0
    library.continuity.save(workId, { fact: record, selection: { chapterId: chapter.id, revision: 0, start, end: start + handoff.length } })
  }
  const saved = library.continuity.records(workId)
  const version = (...facts) => {
    const work = { ...original, continuity: [...facts].sort((a, b) => a.id.localeCompare(b.id)) }
    return syncVersion({ ...work, version: snapshotVersion(work) })
  }
  const [chosen, excluded, sameValue, independent] = [right, left, duplicate, later].map(({ id }) => saved.find((record) => record.id === id))
  const common = version(knownOwner)
  const binding = { base: common.json, etag: '"共同稿"', syncedAt: 1, pending: null }
  return { version, binding, chosen, excluded, sameValue, independent, knownOwner,
    rank: { ...fact(chapter, 'rank', keeper, '凝光境'), evidence: null }, namesake, keeper }
}

test('V2.2 R3 裁决稿精确读回后不恢复排除事实，保留真正的编辑与并发分歧', (t) => {
  const { version, binding, chosen, excluded, independent, knownOwner, rank, namesake, keeper } = receiptFixture(t)
  const local = version(knownOwner, excluded, independent)
  const incomingOwner = { ...knownOwner, value: keeper }
  const remote = { ...version(incomingOwner, chosen), etag: '"远端旧稿"' }
  const review = decide('local', local, remote, binding).review
  assert.equal(review.items.length, 1)
  const target = resolved(review, { [review.items[0].id]: { side: 'remote' } })
  assert.deepEqual(target.work.continuity, version(incomingOwner, chosen, independent).work.continuity)
  const attempt = staged(binding, local, target, remote)
  const receipt = { ...target, etag: '"远端裁决稿"' }
  const recovered = decide('local', local, receipt, attempt)
  assert.equal(recovered.direction, 'download')
  assert.equal(recovered.target.json, receipt.json)
  assert.equal(decide('local', recovered.target, receipt, confirmed(receipt)).direction, 'none')

  const editedLater = { ...independent, value: namesake }
  const current = version(knownOwner, excluded, editedLater, rank)
  const retained = decide('local', current, receipt, attempt)
  assert.equal(retained.direction, 'download')
  assert.equal(retained.target.json, version(incomingOwner, chosen, editedLater, rank).json)
  assert.deepEqual(mergeAfterTransfer(local, current, target, receipt, attempt).work, retained.target.work)
  assert.ok(mergeAfterTransfer(local, current, target, remote, attempt).work.continuity.some(({ id }) => id === excluded.id))

  const editedExcluded = { ...excluded, value: namesake }
  const afterCorrection = decide('local', version(knownOwner, editedExcluded, independent), receipt, attempt)
  assert.equal(afterCorrection.target.json, version(incomingOwner, chosen, editedExcluded, independent).json)

  const editedOwner = { ...knownOwner, value: namesake }
  const overlap = decide('local', version(editedOwner, excluded, independent, rank), receipt, attempt)
  assert.equal(overlap.direction, 'paused')
  assert.deepEqual(overlap.review.items.map(({ id }) => id), [`continuity:${knownOwner.id}`])
  assert.equal(resolved(overlap.review, { [overlap.review.items[0].id]: { side: 'local' } }).json,
    version(editedOwner, chosen, independent, rank).json)

  const changedRemote = { ...version(incomingOwner, chosen, independent, rank), etag: '"远端随后修改"' }
  assert.equal(decide('local', local, changedRemote, attempt).direction, 'paused')
})

test('V2.2 R3 同值去重稿丢回执后保留另一选区，两次恢复结果相同', (t) => {
  const { version, binding, chosen, sameValue, independent, knownOwner, rank } = receiptFixture(t)
  const local = version(knownOwner, sameValue, independent)
  const remote = { ...version(knownOwner, chosen), etag: '"远端旧稿"' }
  const { direction, target } = decide('local', local, remote, binding)
  assert.equal(direction, 'merge')
  assert.equal(target.json, version(knownOwner, chosen, independent).json)
  const attempt = staged(binding, local, target, remote)
  const receipt = { ...target, etag: '"远端去重稿"' }
  const unchanged = decide('local', local, receipt, attempt)
  assert.equal(unchanged.direction, 'download')
  assert.equal(unchanged.target.json, target.json)
  const changed = version(knownOwner, sameValue, independent, rank)
  const recovered = decide('local', changed, receipt, attempt)
  assert.equal(recovered.direction, 'download')
  assert.equal(recovered.target.json, version(knownOwner, chosen, independent, rank).json)
  assert.equal(decide('local', changed, receipt, attempt).target.json, recovered.target.json)
  assert.equal(decide('local', unchanged.target, receipt, confirmed(receipt)).direction, 'none')
})

test('V2.2 完章授权、断网待办、共用同批候选与事务确认重试', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-continuity-'))
  const store = new LibraryStore(dir)
  const library = await store.open()
  const settings = new ModelConnection(path.join(dir, 'model.json'), {
    available: async () => true, encrypt: async () => Buffer.from('合成密文'), decrypt: async () => 'only-synthetic-key',
  })
  const endpoint = 'https://model.test/v1/chat/completions', model = '隔离模型'
  await settings.save({ endpoint, model, key: 'only-synthetic-key' })
  const { workId, chapterId, volumeId } = library.createWork({ bookTitle: '南埠夜航', volumeTitle: '回潮', chapterTitle: '交灯' }).chapter
  library.saveChapter({ chapterId, body: handoff, revision: 0 })
  const owner = { workId, chapterId, revision: 1 }
  const { owner: original, keeper, lamp } = seed(library, workId)
  library.continuity.save(workId, { fact: fact({ id: chapterId }, 'owner', lamp, original) })
  const service = new ChapterKnowledge(path.join(dir, 'knowledge.sqlite'), store, settings)
  t.after(async () => { service.close(); store.close(); await rm(dir, { recursive: true, maxRetries: 3 }) })
  let requests = 0, down = true
  const template = { terms: '渡口', structure: '只核对交接', prompt: '独立的工作流材料' }
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests++
    const input = JSON.parse(JSON.parse(options.body).messages[1].content)
    assert.deepEqual(input, input.template ? { body: handoff, template } : { body: handoff })
    if (down) throw new Error('离线夹具')
    const candidates = [
      { kind: 'event', text: '沈砚赠予阿禾青灯', quote: handoff },
      { kind: 'itemState', text: '青灯的所有权归阿禾', quote: handoff },
      { kind: 'summary', text: '沈砚与阿禾交接青灯', quote: handoff },
      { kind: 'question', text: '后来谁归还青灯？', quote: handoff },
    ]
    return Response.json({ choices: [{ message: { content: JSON.stringify({ candidates }) } }] })
  })
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      const state = await service.state(owner)
      if (!state.running) return state
      await delay(10)
    }
    assert.fail('请求未结束')
  }
  assert.equal((await service.state(owner)).automation.enabled, false)
  await service.markedStatus(owner, 'done')
  assert.equal(requests, 0)
  await assert.rejects(service.setAutomation(owner, { endpoint, model: '另一模型' }), /变化/u)
  await service.setAutomation(owner, { endpoint, model })
  library.changeDirectory({ kind: 'chapter-status', workId, volumeId, chapterId, status: 'done' })
  await service.markedStatus(owner, 'done')
  assert.equal((await settled()).automation.pending[0].revision, 1)
  assert.equal(requests, 1)
  down = false
  await settings.change({ op: 'route', purpose: 'extract', id: (await settings.catalog()).routes.default })
  const workflow = await service.prepare({ ...owner, mode: 'single', workflow: { role: 'extract', template } })
  await service.start(workflow.id)
  const workflowState = await settled()
  assert.equal(workflowState.batches[0].id, workflow.id)
  assert.equal(workflowState.batches[0].status, 'complete')
  assert.equal(workflowState.automation.pending[0].revision, 1)
  await service.retryAutomation(owner, chapterId)
  const state = await settled()
  const batch = state.batches[0]
  assert.equal(batch.status, 'complete')
  assert.notEqual(batch.id, workflow.id)
  assert.equal(state.automation.pending.length, 0)
  assert.equal(library.plot.records(workId).length, 0)
  const preview = await service.prepare({ ...owner, mode: 'single' })
  await service.start(preview.id)
  assert.equal((await settled()).batches[0].id, batch.id)
  assert.equal(requests, 3)
  const reference = (candidateIndex) => ({ ...owner, batchId: batch.id, candidateIndex })
  const decision = (index, kind, text) => ({ ...reference(index), action: 'accept', kind, text, start: 0, end: handoff.length })
  const event = decision(0, 'event', '沈砚请阿禾代管青灯')
  const item = { ...decision(1, 'itemState', '阿禾暂持青灯'), eventIndex: 0,
    fact: fact({ id: chapterId }, 'holder', lamp, keeper) }
  const summary = decision(2, 'summary', '沈砚托阿禾暂管青灯')
  await assert.rejects(service.confirmGroup([event, item, { ...summary, end: 1 }]), /原句/u)
  assert.equal(library.plot.records(workId).length, 0)
  assert.equal(library.continuity.records(workId).length, 1)
  await service.confirmGroup([item, event, summary])
  await service.confirmGroup([item, event, summary])
  assert.equal((await service.decide({ ...reference(3), action: 'ignore' })).disposition, 'ignored')
  const formal = library.webdav.snapshot(workId)
  assert.equal(formal.plot.length, 1)
  assert.equal(formal.summaries.length, 1)
  assert.equal(formal.continuity.find(({ field }) => field === 'owner').value, original)
  assert.equal(formal.continuity.find(({ field }) => field === 'holder').eventId, formal.plot[0].id)
  assert.equal(formal.continuity.find(({ field }) => field === 'holder').evidence.quote, handoff)
  assert.doesNotMatch(JSON.stringify(formal), /赠予|所有权归|谁归还|only-synthetic|automation/u)
  library.saveChapter({ chapterId, revision: 1, body: '沈砚把青灯收回。' })
  await assert.rejects(service.confirmGroup([event, item]), /变化/u)
  await service.setAutomation(owner, null)
  assert.equal((await service.state(owner)).automation.enabled, false)
})
