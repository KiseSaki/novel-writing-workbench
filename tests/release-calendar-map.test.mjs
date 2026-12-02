import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'
import { inspectLibrary } from '../src/main/library-schema.ts'
import { copySection } from '../src/shared/publication.ts'
import { adoptedVersion, literalCitations, releasePath } from '../src/shared/release-path.ts'
import { emptyStoryRoute, journeyTime, mapDistance, readStoryRoute, routeBasis, storyDates, storyEvents } from '../src/shared/story-route.ts'
import { readSnapshot, retainsDirectory, snapshotVersion } from '../src/shared/work-snapshot.ts'
import { mergeWork, mergeWorkAfterReceipt, syncVersion } from '../src/shared/webdav-merge.ts'
import { arrival, chapters, detailId, east, firstMark, manuscript, meeting, missingWork, north, oldWork, original, otherWork,
  payoff, phrase, revisionMark, route, setup, south, start, unknownMark, unresolved, west } from './release-calendar-map-fixture.mjs'

const canonical = (work) => readSnapshot(JSON.stringify(work), work.id)
const [w20, w21, w22, w35] = [19, 20, 21, 34].map((i) => chapters[i])
const twoDayJourney = { ...route.journeys[0], mode: 'days', amount: 2 }
const otherJourney = { ...twoDayJourney, id: 'a4110012-0000-4000-8000-000000000307', amount: 4 }
const opposedJourneys = { ...route, journeys: [twoDayJourney, otherJourney] }

test('追更、补档和本地假设逐条回读本路径留版，目标站点及节点限定版本', () => {
  const path = releasePath(missingWork, north, w35.id)
  const select = (chapter, side, id) => adoptedVersion(chapter, path.byChapter.get(chapter.id) ?? [], side, id)
  const follow = select(w20, 'follow'), catchup = select(w20, 'catchUp')
  assert.equal(follow.mark.id, firstMark.id)
  assert.equal(follow.body, original)
  assert.equal(catchup.mark.id, revisionMark.id)
  assert.equal(copySection(catchup.copy, w20.id).body, catchup.body)
  assert.deepEqual(literalCitations(w20.id, follow.body, phrase), [])
  assert.deepEqual(literalCitations(w20.id, catchup.body, phrase), [{ chapterId: w20.id, start: original.length, quote: setup }])
  assert.equal(literalCitations(w35.id, select(w35, 'follow').body, phrase)[0].quote, payoff)
  assert.equal(select(w21, 'catchUp').kind, 'unknown')
  assert.equal(select(w21, 'catchUp').body, undefined)
  assert.equal(select(w20, 'catchUp', firstMark.id).body, original)
  assert.deepEqual(select(w20, 'follow', 'draft'), { kind: 'draft', body: manuscript })
  assert.equal(releasePath(missingWork, north, w22.id).byChapter.get(w20.id).length, 1)
  assert.equal(releasePath(missingWork, south, w35.id).byChapter.get(w20.id)[0].mark.destinationId, south.id)
  assert.equal(releasePath(missingWork, south, w35.id).byChapter.get(w20.id).length, 1)
  assert.equal(releasePath(missingWork, south, w22.id).node, undefined)
  assert.equal(releasePath(missingWork, north, chapters[0].id).chapters.length, 0)
  const ambiguous = { ...revisionMark, id: crypto.randomUUID(), at: firstMark.at }
  const tied = releasePath({ ...missingWork, publication: [...missingWork.publication, ambiguous] }, north, w35.id)
  assert.equal(adoptedVersion(w20, tied.byChapter.get(w20.id), 'follow').kind, 'unknown')
  assert.equal(adoptedVersion(w20, tied.byChapter.get(w20.id), 'follow', firstMark.id).body, original)
})

test('地图比例尺、作者行程和相对日推算闰日、抵达与会面，缺项和冲突保留可核对依据', () => {
  const events = storyEvents(oldWork), dates = (plan) => storyDates(readStoryRoute(plan, routeBasis(oldWork)), events)
  const map = route.maps.find(({ id }) => id === detailId)
  assert.equal(mapDistance(map, west.id, east.id), 60)
  assert.deepEqual(journeyTime(route, route.journeys[0]), { distance: 60, days: 2, basis: '60 公里 ÷ 30 公里/天，按整天向上取整为 2 天' })
  const initial = dates(route)
  assert.equal(initial.get(start.id).date, '1624-02-28')
  assert.equal(initial.get(arrival.id).date, '1624-03-01')
  assert.equal(initial.get(meeting.id).date, '1624-03-02')
  assert.equal(initial.get(unresolved.id).date, null)
  const delayed = structuredClone(route)
  delayed.dates[0].days = 1
  delayed.orders[0].days = 3
  delayed.journeys[0] = { ...delayed.journeys[0], mode: 'days', amount: 2, mapId: null }
  const updated = dates(delayed)
  assert.equal(updated.get(start.id).date, '1624-02-29')
  assert.equal(updated.get(arrival.id).date, '1624-03-02')
  assert.equal(updated.get(meeting.id).date, '1624-03-05')
  for (const change of [{ amount: null }, { mapId: null }, { fromPlaceId: null }]) {
    const missing = dates({ ...route, journeys: [{ ...route.journeys[0], ...change }] })
    assert.equal(missing.get(arrival.id).date, null)
    assert.equal(missing.get(meeting.id).date, null)
  }
  const cycle = dates({ ...route, orders: [...route.orders, { id: crypto.randomUUID(), fromId: meeting.id, toId: start.id, days: 0 }] })
  assert.equal(cycle.get(meeting.id).conflict, true)
  const fixed = dates({ ...route, dates: [...route.dates, { eventId: arrival.id, anchorId: route.anchors[0].id, days: 1 }] })
  assert.equal(fixed.get(arrival.id).conflict, true)
  assert.throws(() => readStoryRoute({ ...route, maps: route.maps.map((map) => ({ ...map, parentId: map.id })) }), /重新预览/u)
  assert.throws(() => readStoryRoute({ ...route, anchors: [{ ...route.anchors[0], date: '1624-02-30' }, route.anchors[1]] }), /重新预览/u)
  assert.throws(() => readStoryRoute({ ...route, dates: [{ ...route.dates[0], eventId: crypto.randomUUID() }] }, routeBasis(oldWork)), /重新预览/u)
})

test('相斥精确行程阻断抵达与会面，合法最短时距及原两日路线仍能成立', () => {
  const calculate = (plan) => storyDates(plan, storyEvents(oldWork))
  const original = calculate(opposedJourneys)
  assert.equal(original.get(start.id).date, '1624-02-28')
  for (const plan of [opposedJourneys, { ...opposedJourneys, dates: [] }]) {
    const results = calculate(plan)
    const blocked = results.get(arrival.id)
    assert.equal(blocked.date, null)
    assert.equal(blocked.conflict, true)
    assert.match(blocked.basis.find((why) => why.includes('不能同时成立')), /2 天.+4 天|4 天.+2 天/u)
    assert.equal(results.get(meeting.id).date, null)
    assert.equal(results.get(meeting.id).conflict, true)
  }
  const between = { ...route.orders[0], id: 'a4110012-0000-4000-8000-000000000308', fromId: start.id, toId: arrival.id }
  const legal = { ...route, journeys: [twoDayJourney], orders: [...route.orders, between,
    { ...between, id: 'a4110012-0000-4000-8000-000000000309', days: 2 }] }
  const dates = calculate(legal)
  assert.equal(dates.get(arrival.id).date, '1624-03-01')
  assert.equal(dates.get(meeting.id).date, '1624-03-02')
  assert.ok(![...dates.values()].some(({ conflict }) => conflict))
  const incompatible = calculate({ ...legal, orders: [...route.orders, { ...between, days: 3 }] })
  assert.match(incompatible.get(arrival.id).basis.find((why) => why.includes('不能同时成立')), /3 天/u)
  const laterAnchor = calculate({ ...legal, dates: [...route.dates,
    { eventId: arrival.id, anchorId: route.anchors[0].id, days: 4 }] })
  assert.equal(laterAnchor.get(arrival.id).date, null)
  assert.ok(laterAnchor.get(arrival.id).basis.some((why) => why.includes('锚定日期冲突')))
})

test('可延后前序日期时，精确行程与更晚的到达下界仍有共同解', () => {
  const journey = { ...twoDayJourney, fromId: unresolved.id }
  const orders = [
    ...route.orders,
    { id: 'a4110012-0000-4000-8000-000000000310', fromId: start.id, toId: unresolved.id, days: 0 },
    { id: 'a4110012-0000-4000-8000-000000000311', fromId: start.id, toId: arrival.id, days: 4 },
  ]
  const result = storyDates({ ...route, dates: [route.dates[0]], journeys: [journey], orders }, storyEvents(oldWork))
  assert.equal(result.get(unresolved.id).date, '1624-03-01')
  assert.equal(result.get(arrival.id).date, '1624-03-03')
  assert.equal(result.get(meeting.id).date, '1624-03-04')
  assert.ok(![...result.values()].some(({ conflict }) => conflict))
})

test('格式 28 保留缺留版发稿与确认计划，并在同步合并中保全非冲突改稿及冲突版本', () => {
  assert.deepEqual(canonical(oldWork), oldWork)
  assert.equal(snapshotVersion(missingWork), 28)
  assert.equal(canonical(missingWork).publication.find(({ id }) => id === unknownMark.id).copyId, null)
  assert.throws(() => canonical({ ...missingWork, version: 24 }), /无效数据/u)
  const local = canonical({ ...missingWork, storyRoute: route })
  assert.deepEqual(JSON.parse(syncVersion(local).json), local)
  assert.equal(retainsDirectory(local, missingWork), false)
  const remote = structuredClone(oldWork)
  remote.volumes[0].chapters[20].body += '另端独立补句。'
  const merged = mergeWork(oldWork, local, remote)
  assert.equal(merged.conflicts.length, 0)
  assert.deepEqual(canonical(merged.work).storyRoute, route)
  assert.deepEqual(merged.work.publication, missingWork.publication)
  assert.equal(merged.work.volumes[0].chapters[20].body, remote.volumes[0].chapters[20].body)
  const phone = { ...local, storyRoute: { ...route, orders: [{ ...route.orders[0], days: 4 }] } }
  const conflict = mergeWork(oldWork, local, phone)
  assert.deepEqual(conflict.conflicts.map(({ id }) => id), ['work:story-route'])
  const picked = mergeWork(oldWork, local, phone, { 'work:story-route': { side: 'remote' } })
  assert.deepEqual(picked.work.storyRoute, phone.storyRoute)
  assert.deepEqual(mergeWorkAfterReceipt(local, local, phone).work.storyRoute, phone.storyRoute)
})

test('Windows 从 38 升级后只保存确认计划，手动备份和恢复保留两项新旧资料', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'release-calendar-'))
  const store = new LibraryStore(root)
  const destination = '隔离 V4.11-V4.12'
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const library = await store.open()
  assert.ok(library.webdav.apply(destination, undefined, oldWork, '"旧稿"', 1))
  assert.ok(library.webdav.apply(destination, undefined, otherWork, '"其他作品"', 2))
  store.close()
  const prior = new Database(store.dbPath)
  prior.exec('DROP TABLE reader_feedback; DROP TABLE income_rows; DROP TABLE income_consent; DROP TABLE story_routes; PRAGMA user_version=38')
  assert.equal(inspectLibrary(prior).legacy, true)
  prior.close()
  const oldBackup = path.join(root, '先前的备份.sqlite')
  const { copyFileSync } = await import('node:fs')
  copyFileSync(store.dbPath, oldBackup)
  assert.equal((await store.open()).describe().schema, 40)
  assert.equal(readdirSync(store.migrationDir).length, 1)
  const snapshot = () => store.using((db) => canonical(db.webdav.snapshot(oldWork.id)))
  const save = (next, previous) => store.writeProtected((db) => db.webdav.saveStoryRoute(oldWork.id, next, previous))
  assert.deepEqual(await snapshot(), oldWork)
  assert.deepEqual(await store.using((db) => db.webdav.snapshot(otherWork.id)), otherWork)
  await store.writeProtected((db) => db.webdav.writePublication(oldWork.id, unknownMark, null))
  await save(route, null)
  await save(route, null)
  await assert.rejects(save(opposedJourneys, route), /时间约束存在冲突/u)
  await assert.rejects(save(emptyStoryRoute(), null), /重新预览/u)
  await assert.rejects(store.writeProtected((db) => db.webdav.saveStoryRoute(otherWork.id, route, null)), /重新预览/u)
  const fresh = path.join(root, '新备份.sqlite')
  const expected = canonical({ ...missingWork, storyRoute: route })
  assert.deepEqual(await snapshot(), expected)
  await store.manualBackup(fresh)
  await save(emptyStoryRoute(), route)
  await store.restore((await store.stageRestore(oldBackup)).id)
  assert.deepEqual(await snapshot(), oldWork)
  await store.restore((await store.stageRestore(fresh)).id)
  assert.deepEqual(await snapshot(), expected)
  assert.deepEqual(await store.using((db) => db.webdav.snapshot(otherWork.id)), otherWork)
})
