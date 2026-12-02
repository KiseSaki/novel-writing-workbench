import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'
import { reunion } from '../src/shared/character-card.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'

async function fixture(t) {
  const folder = mkdtempSync(path.join(tmpdir(), 'workbench-testimony-'))
  const store = new LibraryStore(folder)
  t.after(async () => { store.close(); await rm(folder, { recursive: true, force: true, maxRetries: 3 }) })
  const bodies = ['城门旧事。', '城门已合。沈砚亲手封了门。', '林舟说：“黄昏北门就开了。”', '林舟心里认定入夜才开门。',
    '议事时旁人又提起沈砚。北门账册证实次日破晓方开门。', '沈砚回来，开口叫住众人。']
  const chapters = bodies.map((body, index) => ({ id: randomUUID(), title: `第${index + 1}章`, body }))
  const people = ['林舟', '沈砚'].map((name) => ({ id: randomUUID(), name, aliases: [], notes: '' }))
  const wire = { version: 3, id: randomUUID(), title: '重逢稿', volumes: [0, 1].map((i) => ({ id: randomUUID(), title: `卷${i + 1}`,
    chapters: chapters.slice(i * 3, (i + 1) * 3) })), characters: { people, occurrences: [] } }
  const library = await store.open()
  assert.ok(library.webdav.apply('合成连接', undefined, wire, '"初稿"', 100))
  const workId = wire.id, [speaker, returnee] = people
  const event = { id: randomUUID(), kind: 'event', title: '北门开门' }
  const records = [
    { id: randomUUID(), kind: 'speech', eventId: event.id, chapterId: chapters[2].id, text: '黄昏开门', personId: returnee.id },
    { id: randomUUID(), kind: 'belief', eventId: event.id, chapterId: chapters[3].id, text: '入夜才开门', personId: speaker.id },
    { id: randomUUID(), kind: 'fact', eventId: event.id, chapterId: chapters[4].id, text: '次日破晓开门' },
  ]
  const at = (index, quote) => {
    const chapter = library.readChapter(chapters[index].id)
    const start = quote ? chapter.body.indexOf(quote) : 0
    return { chapterId: chapters[index].id, revision: chapter.revision, start, end: start + (quote?.length ?? chapter.body.length) }
  }
  const save = (record, selection) => library.secrets.saveTestimony(workId, { record, selection })
  const state = () => library.secrets.testimonyState(workId)
  return { folder, store, library, workId, chapters, speaker, returnee, event, records, at, save, state }
}

test('证词、所信和世界事实各存生效章、归属和原文，旧句改动后仍可核对', async (t) => {
  const { library, workId, chapters, speaker, returnee, event, records, at, save, state } = await fixture(t)
  const [speech, belief, fact] = records
  save(event)
  assert.throws(() => save(speech), /先在正文中选中/u)
  save(speech, at(2))
  assert.deepEqual(state().records.map(({ kind }) => kind).sort(), ['event', 'speech'])
  save({ ...speech, personId: speaker.id })
  save(belief, at(3))
  save(fact, at(4, '北门账册证实次日破晓方开门。'))
  const before = state()
  assert.deepEqual(before.records.find(({ id }) => id === speech.id).personId, speaker.id)
  assert.deepEqual(before.records.filter(({ kind }) => kind !== 'event').map(({ text }) => text).sort(), records.map(({ text }) => text).sort())
  assert.deepEqual(before.sources.map(({ chapterId, quote, location }) => [chapterId, quote, location !== null]).sort(), [
    [chapters[2].id, chapters[2].body, true], [chapters[3].id, chapters[3].body, true], [chapters[4].id, '北门账册证实次日破晓方开门。', true],
  ].sort())
  const unrelated = library.createWork({ bookTitle: '旁书', volumeTitle: '新卷', chapterTitle: '好消息' }).chapter
  assert.deepEqual(library.secrets.testimonyState(unrelated.workId).records, [])
  assert.throws(() => library.secrets.saveTestimony(unrelated.workId, { record: event }), /其他作品/u)
  assert.throws(() => save({ ...speech, personId: unrelated.chapterId }), /不属于当前作品/u)
  assert.throws(() => save({ ...speech, kind: 'belief' }), /事件和类别固定/u)
  const current = library.readChapter(chapters[2].id)
  library.saveChapter({ chapterId: current.chapterId, revision: current.revision, body: '林舟收回了方才那句闲话。' })
  const stale = state().sources.find(({ id }) => id === speech.id)
  assert.deepEqual([stale.location, stale.quote], [null, chapters[2].body])
  save({ ...speech, personId: returnee.id, chapterId: chapters[3].id }, at(2))
  const corrected = state().records.find(({ id }) => id === speech.id)
  assert.deepEqual([corrected.chapterId, corrected.personId, corrected.evidence.chapterId], [chapters[3].id, returnee.id, chapters[2].id])
  assert.equal(readSnapshot(JSON.stringify(library.webdav.snapshot(workId)), workId).version, 25)
})

test('按全书活动章序计算重逢，目标章自己的出场与两次提及分开', async (t) => {
  const { library, workId, chapters, returnee, at, state } = await fixture(t)
  for (const [index, kind] of [[1, 'appearance'], [2, 'mention'], [4, 'mention'], [5, 'appearance']]) {
    library.characters.change({ action: 'register', workId, characterId: returnee.id, kind, selection: at(index) })
  }
  const result = reunion(library.characters.read(workId, returnee.id).occurrences, state().activeChapterIds, chapters[5].id)
  assert.equal(result.gap, 3)
  assert.equal(result.last.quote, chapters[1].body)
  assert.deepEqual(result.mentions.map(({ chapterId }) => chapterId), [chapters[2].id, chapters[4].id])
})

test('同章早片段失效后按共同原稿确认末次，无共同定位依据时保留候选', async (t) => {
  const { library, workId, chapters, returnee, at, state } = await fixture(t)
  const early = '沈砚推门入内。', late = '沈砚收好钥匙，独自离开。'
  const retained = `灯影微动。\n${late}`
  const chapterId = chapters[1].id
  const revise = (body) => library.saveChapter({ chapterId, revision: library.readChapter(chapterId).revision, body })
  revise(`${early}\n${retained}`)
  for (const quote of [early, late]) {
    library.characters.change({ action: 'register', workId, characterId: returnee.id, kind: 'appearance', selection: at(1, quote) })
  }
  revise(retained)
  const occurrences = library.characters.read(workId, returnee.id).occurrences
  const earlier = occurrences.find(({ quote }) => quote === early)
  const later = occurrences.find(({ quote }) => quote === late)
  assert.equal(earlier.location, null)
  assert.equal(later.location.start, retained.indexOf(late))
  assert.equal(earlier.originalOrder.bodyHash, later.originalOrder.bodyHash)
  const hint = (rows) => reunion(rows, state().activeChapterIds, chapters[5].id)
  assert.equal(hint([later, earlier]).last.quote, late)
  const ambiguous = hint([later, { ...earlier, originalOrder: undefined }])
  assert.equal(ambiguous.last, undefined)
  assert.equal(ambiguous.gap, 3)
  assert.deepEqual(ambiguous.candidates.map(({ quote }) => quote), [late, early])
  assert.equal(hint([{ ...later, location: null }, earlier]).last.quote, late)
})

test('书库升级后保留旧正文，双端快照合并独立记录并保护同条归属冲突和备份', async (t) => {
  const { folder, store, library, workId, event, records, at } = await fixture(t)
  const [speech, belief, fact] = records
  const baseline = library.webdav.snapshot(workId)
  const selections = [at(2), at(3), at(4)]
  const prior = path.join(folder, '旧格式.sqlite')
  await store.manualBackup(prior)
  const old = new Database(prior)
  old.exec('DROP TABLE reader_feedback; DROP TABLE income_rows; DROP TABLE income_consent; DROP TABLE story_routes; DROP TABLE revision_explanations; DROP TABLE blind_reading_rounds; DROP TABLE testimony_records; PRAGMA user_version=35')
  old.close()
  store.close()
  copyFileSync(prior, store.dbPath)
  const upgraded = await store.open()
  assert.deepEqual(upgraded.webdav.snapshot(workId), baseline)
  upgraded.secrets.saveTestimony(workId, { record: event })
  upgraded.secrets.saveTestimony(workId, { record: speech, selection: selections[0] })
  const common = upgraded.webdav.snapshot(workId)
  const independent = (record, selection) => {
    upgraded.secrets.saveTestimony(workId, { record, selection })
    const snapshot = upgraded.webdav.snapshot(workId)
    return { ...snapshot, testimonies: snapshot.testimonies.filter(({ id }) => [event.id, speech.id, record.id].includes(id)) }
  }
  const local = independent(belief, selections[1]), remote = independent(fact, selections[2])
  const merged = mergeWork(common, local, remote)
  assert.deepEqual(merged.conflicts, [])
  assert.deepEqual(new Set(merged.work.testimonies.map(({ kind }) => kind)), new Set(['event', 'speech', 'belief', 'fact']))
  const withText = (snapshot, text) => ({ ...snapshot, testimonies: snapshot.testimonies.map((record) =>
    record.id === speech.id ? { ...record, text } : record) })
  const conflict = mergeWork(common, withText(local, '日落前开门'), withText(remote, '日落后开门'))
  assert.deepEqual(conflict.conflicts.map(({ id }) => id), [`testimony:${speech.id}`])
  assert.throws(() => readSnapshot(JSON.stringify({ ...common, version: 24 }), workId), /无效数据/u)
  const updated = upgraded.webdav.snapshot(workId)
  const backup = await store.manualBackup(path.join(folder, '合成备份.sqlite'))
  upgraded.secrets.saveTestimony(workId, { record: { ...speech, text: '候补记载' } })
  await store.restore((await store.stageRestore(backup)).id)
  const restored = await store.using((book) => book.webdav.snapshot(workId))
  assert.deepEqual(restored, updated)
})
