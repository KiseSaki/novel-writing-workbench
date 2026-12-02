import { removeChapterFlowSchema, removeV33Schema, removeV34Schema, removeV41Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { parseCatalog } from '../src/main/webdav-client.ts'
import { newPlotRecord } from '../src/shared/plot.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { mergeWork, mergeWorkAfterReceipt, syncVersion } from '../src/shared/webdav-merge.ts'
import { decide, resolved, staged } from '../src/shared/webdav-plan.ts'
import { after as copiedManuscript, before as originalManuscript, quote as copiedQuote, originalStart, copyStart,
  characterAnchorCases, copiedTail, replacement, shortMarkerCopy } from './s4b-anchor-fixture.mjs'
import { projectCharacterSelection } from '../src/shared/character-anchor.ts'
import { bodyDigest } from '../src/main/text-anchor.ts'
import { keyedFields } from '../src/shared/style-profile.ts'
import { sharedVersionDigest } from '../src/shared/series.ts'
import { DavProtocol } from '../src/shared/webdav-protocol.ts'
import { handoffSource, locateHandoff } from '../src/shared/handoff.ts'
import { appendScrap, draftChange, draftDigest, draftSource, locateDraft, readDraftWrite, staleDraft } from '../src/shared/draft-notebook.ts'
import { chineseCorrections, deskPosition, editedDeskText, literalDeskHits, referenceId, staleDeskBatch } from '../src/shared/writing-desk.ts'

function library(t) {
  const db = new Database(':memory:')
  initializeLibrary(db)
  const bookcase = new Library(db)
  t.after(() => bookcase.close())
  return { db, bookcase }
}

test('V4.3 旧库升级后挡住同句副本，弃稿事务保留续写并排除正式取材', async (t) => {
  const { bookcase, db } = library(t)
  const chapter = section('渡口', '🛶潮平。\n待补一句。\n旧桥上的石兽。\n北岸灯还亮。')
  const work = snapshot(volume('回潮', chapter)), other = snapshot(volume('外卷', section('旁章', '待补一句。')))
  const connection = '合成连接'
  for (const entry of [work, other]) assert.ok(bookcase.webdav.apply(connection, undefined, entry, '"原稿"', 1))
  const original = bookcase.webdav.snapshot(work.id)
  bookcase.webdav.preserve('旧分歧', connection, work.id, work.title, JSON.stringify(original), JSON.stringify(original), null)
  removeChapterFlowSchema(db)
  db.exec('DROP TABLE draft_notebook; PRAGMA user_version = 31')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.deepEqual(bookcase.webdav.snapshot(work.id), original)
  assert.equal(bookcase.webdav.copies(work.id)[0].id, '旧分歧')

  const read = () => bookcase.bookSearchChapter(work.id, chapter.id)
  const source = async (quote) => {
    const current = read(), start = current.body.indexOf(quote)
    return draftSource(current, start, start + quote.length)
  }
  const task = { id: randomUUID(), kind: 'task', source: await source('待补一句。'), category: 'dialogue',
    person: '船工', place: '北岸', tag: '逆水', state: 'open', ideaId: null }
  assert.match(task.source.before, /潮平/u)
  assert.match(task.source.after, /旧桥/u)
  const write = (record, expected, change, manual, owner = work.id) =>
    bookcase.writeDraftRecord(owner, readDraftWrite({ record, expected, change, manual }))
  assert.throws(() => write(task, null, undefined, undefined, other.id), { message: staleDraft })
  write(task, null)
  const quoteCopy = task.source.quote + '\n' + read().body
  bookcase.saveChapter({ chapterId: chapter.id, revision: read().revision, body: quoteCopy })
  assert.equal(await locateDraft(task.source, read().body), undefined)
  const fill = { ...task, state: 'filled' }
  const start = quoteCopy.lastIndexOf(task.source.quote), end = start + task.source.quote.length
  const patch = draftChange(read(), start, end, '“水急，靠左！”')
  assert.throws(() => write(fill, task, patch), { message: staleDraft })
  assert.equal(read().body, quoteCopy)
  write(fill, task, patch, { start, end })
  assert.equal(read().body, patch.after)

  const scrap = { id: randomUUID(), kind: 'scrap', source: await source('旧桥上的石兽。'), state: 'archived' }
  const remove = draftChange(read(), scrap.source.start, scrap.source.start + scrap.source.quote.length, '')
  scrap.remainder = await draftDigest(remove.after)
  db.exec("CREATE TEMP TRIGGER reject_draft BEFORE INSERT ON draft_notebook BEGIN SELECT RAISE(ABORT, '夹具拒绝记录'); END")
  const history = bookcase.chapterHistory(chapter.id).versions
  assert.throws(() => write(scrap, null, remove), /夹具拒绝记录/u)
  assert.equal(read().body, remove.before)
  assert.deepEqual(bookcase.chapterHistory(chapter.id).versions, history)
  db.exec('DROP TRIGGER reject_draft')
  write(scrap, null, remove)
  assert.equal(bookcase.bookSearchChapters(work.id, scrap.source.quote).length, 0)
  assert.equal(bookcase.bookSearchChapters(work.id, '北岸灯还亮').length, 1)
  assert.equal(bookcase.webdav.snapshot(work.id, true).draftNotebook, undefined)
  assert.equal(bookcase.reviewManuscript(work.id).chapters[0].body, remove.after)
  const synced = syncVersion(bookcase.webdav.snapshot(work.id))
  assert.equal(synced.work.version, 23)
  assert.equal(readSnapshot(synced.json, work.id).draftNotebook.length, 2)
  const { bookcase: receiver } = library(t)
  assert.ok(receiver.webdav.apply(connection, undefined, synced.work, '"摘稿"', 1))
  assert.deepEqual(receiver.webdav.draftRecords(work.id), bookcase.webdav.draftRecords(work.id))
  assert.deepEqual(receiver.webdav.draftRecords(other.id), [])
  const continued = remove.after + '\n新写的一行。'
  bookcase.saveChapter({ chapterId: chapter.id, revision: read().revision, body: continued })
  write({ ...scrap, state: 'restored' }, scrap, { chapterId: chapter.id, revision: read().revision,
    before: continued, after: appendScrap(continued, scrap.source.quote) })
  assert.equal(read().body, continued + '\n\n' + scrap.source.quote)
  assert.ok(bookcase.webdav.draftRecords(work.id).some(({ id, state }) => id === scrap.id && state === 'restored'))
})

test('V4.2 批量替换与撤回保留逐章历史，修订变动或后续语句失败不会部分写入', (t) => {
  const { bookcase, db } = library(t)
  const one = section('借灯', '🛶旧灯到了。\n“还是旧灯。”')
  const two = section('渡口', '旧灯留在船上。')
  const three = section('归潮', '旧灯还在。')
  const work = snapshot(volume('回潮', one, two, three))
  const side = snapshot(volume('旁卷', section('旁章', '旧灯在这里。')))
  assert.ok(bookcase.webdav.apply('合成连接', undefined, work, '"一"', 1))
  assert.ok(bookcase.webdav.apply('合成连接', undefined, side, '"二"', 1))
  const state = (chapter) => bookcase.readChapter(chapter.id)
  const edits = literalDeskHits(one.body, '旧灯', '新潮灯').slice(0, 1)
  const preview = [one, two].map((chapter) => ({
    chapterId: chapter.id, revision: state(chapter).revision, before: chapter.body,
    after: editedDeskText(chapter.body, chapter === one ? edits : literalDeskHits(chapter.body, '旧灯', '新潮灯')),
  }))
  assert.equal(preview[0].after, '🛶新潮灯到了。\n“还是旧灯。”')
  const caret = { selectionStart: 4, selectionEnd: 7, scrollTop: 14 }
  assert.deepEqual(deskPosition(deskPosition(caret, edits), edits, true), caret)
  assert.throws(() => bookcase.writeDeskBatch(side.id, preview, false), { message: staleDeskBatch })
  const beforeOneHistory = bookcase.chapterHistory(one.id).versions
  db.exec(`CREATE TEMP TRIGGER reject_desk_batch BEFORE UPDATE OF body ON chapters
    WHEN NEW.id = '${two.id}' BEGIN SELECT RAISE(ABORT, '夹具拒绝第二章'); END`)
  assert.throws(() => bookcase.writeDeskBatch(work.id, preview, false), /夹具拒绝第二章/u)
  assert.equal(state(one).body, one.body)
  assert.deepEqual(bookcase.chapterHistory(one.id).versions, beforeOneHistory)
  db.exec('DROP TRIGGER reject_desk_batch')
  bookcase.saveChapter({ chapterId: two.id, revision: state(two).revision, body: two.body + '后续编辑。' })
  assert.throws(() => bookcase.writeDeskBatch(work.id, preview, false), { message: staleDeskBatch })
  assert.equal(state(one).body, one.body)
  preview[1] = { ...preview[1], revision: state(two).revision, before: state(two).body, after: preview[1].after + '后续编辑。' }
  const saved = bookcase.writeDeskBatch(work.id, preview, false)
  const undo = preview.map(({ chapterId, before, after }, i) => ({ chapterId, revision: saved[i].revision, before: after, after: before }))
  assert.equal(bookcase.readChapterVersion(one.id, bookcase.chapterHistory(one.id).versions[0].id), one.body)
  bookcase.writeDeskBatch(work.id, undo, true)
  assert.deepEqual([state(one).body, state(two).body, state(three).body], [one.body, two.body + '后续编辑。', three.body])
  assert.ok(bookcase.chapterHistory(one.id).versions.some(({ id }) => bookcase.readChapterVersion(one.id, id) === preview[0].after))
  assert.throws(() => bookcase.writeDeskBatch(work.id, undo, true), { message: staleDeskBatch })
})

test('V4.2 案头迁移保留旧快照，按作品保存并同步词典、参考与独立分歧', async (t) => {
  const { bookcase, db } = library(t)
  const chapter = section('渡口', '🛶按步就班楼前，他迫不急待地喊话，仿佛好像看见了人。')
  const work = snapshot(volume('回潮', chapter))
  const side = snapshot(volume('旁卷', section('旁章', '按步就班。')))
  assert.ok(bookcase.webdav.apply('合成连接', undefined, work, '"一"', 1))
  assert.ok(bookcase.webdav.apply('合成连接', undefined, side, '"二"', 1))
  const note = { id: randomUUID(), done: false, createdAt: 1, text: '等渡船。',
    source: await handoffSource(chapter.id, chapter.body, { selectionStart: 0, selectionEnd: 0, scrollTop: 0 }) }
  bookcase.webdav.writeNote(work.id, { note, revision: bookcase.readChapter(chapter.id).revision })
  const original = bookcase.webdav.snapshot(work.id)
  bookcase.webdav.preserve('合成分歧', '合成连接', work.id, work.title, JSON.stringify(original), JSON.stringify(original), null)
  removeChapterFlowSchema(db)
  db.exec('DROP TABLE draft_notebook; DROP TABLE writing_desk; PRAGMA user_version = 30')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.deepEqual(bookcase.webdav.snapshot(work.id), original)
  assert.equal(bookcase.webdav.copies(work.id)[0].id, '合成分歧')
  const word = { id: randomUUID(), kind: 'word', text: '按步就班楼', group: 'place', approved: true }
  const ref = { id: referenceId('chapter', chapter.id), kind: 'reference', source: 'chapter', sourceId: chapter.id,
    title: chapter.title, body: '另存的参考草稿。' }
  bookcase.writeDeskRecord(work.id, word, null)
  assert.throws(() => bookcase.writeDeskRecord(side.id, ref, null), /参考来源/u)
  bookcase.writeDeskRecord(work.id, ref, null)
  assert.deepEqual(bookcase.webdav.deskRecords(side.id), [])
  assert.equal(bookcase.readChapter(chapter.id).body, chapter.body)
  assert.deepEqual(chineseCorrections(chapter.body, [word]).map(({ category, text }) => [category, text]),
    [['错字', '迫不及待'], ['病句', '仿佛']])
  assert.equal(chineseCorrections(chapter.body, [], 2, 7)[0].start, 2)
  const synced = syncVersion(bookcase.webdav.snapshot(work.id))
  assert.equal(synced.work.version, 20)
  assert.deepEqual(readSnapshot(synced.json, work.id).handoff, [note])
  assert.throws(() => readSnapshot(JSON.stringify({ ...synced.work, writingDesk: [word, word] }), work.id), /无效数据/u)
  const local = structuredClone(synced.work), remote = structuredClone(synced.work)
  local.writingDesk.find(({ id }) => id === ref.id).body += '电脑改。'
  remote.writingDesk.find(({ id }) => id === ref.id).body += '手机改。'
  const conflict = mergeWork(synced.work, local, remote).conflicts[0]
  assert.equal(conflict.field, '写作案头')
  assert.match(conflict.local, /电脑改/u)
  assert.match(conflict.remote, /手机改/u)
})

test('V4.1 升级保留共同底稿和冲突副本，作品开关及便签按作品保存', async (t) => {
  const { bookcase, db } = library(t)
  const destination = '合成连接'
  const sourceBody = '桥头有一盏灯。\n“别回头，🌙。”\n纸窗又响了。'
  const first = section('第一章', sourceBody)
  const work = snapshot(volume('回潮', first, section('第二章', '次章旧稿。')))
  const side = snapshot(volume('对照', section('旁章', '旁书旧稿。')))
  const applied = (book, etag) => bookcase.webdav.apply(destination, undefined, book, etag, 1)
  assert.ok(applied(work, '"一"') && applied(side, '"二"'))
  bookcase.webdav.preserve('合成冲突', destination, work.id, work.title, JSON.stringify(work), JSON.stringify(work), null)
  removeV41Schema(db)
  db.pragma('user_version = 29')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(inspectLibrary(db).legacy, false)
  assert.deepEqual(bookcase.webdav.snapshot(work.id), work)
  assert.equal(bookcase.webdav.copies(work.id)[0].id, '合成冲突')
  assert.deepEqual(bookcase.webdav.syncState(destination, work.id), { bound: true, enabled: false, status: 'synced' })
  assert.equal(bookcase.webdav.setAutomatic(destination, work.id, true).enabled, true)
  assert.equal(bookcase.webdav.syncState(destination, side.id).enabled, false)

  const start = sourceBody.indexOf('“')
  const source = await handoffSource(first.id, sourceBody, { selectionStart: start, selectionEnd: start, scrollTop: 0 })
  const note = { id: randomUUID(), text: '让来客把灯交给船娘。', createdAt: 1, done: false, source }
  const revision = bookcase.readChapter(first.id).revision
  assert.throws(() => bookcase.webdav.writeNote(side.id, { note, revision }))
  assert.throws(() => bookcase.webdav.writeNote(work.id, { note, revision: revision + 1 }), /正文已更新/u)
  bookcase.webdav.writeNote(work.id, { note, revision })
  assert.equal(bookcase.webdav.syncState(destination, work.id).status, 'local')
  const live = syncVersion(bookcase.webdav.snapshot(work.id))
  assert.equal(live.work.version, 19)
  assert.deepEqual(readSnapshot(live.json, work.id).handoff, [note])
  const done = { ...note, done: true }
  bookcase.webdav.writeNote(work.id, { expected: note, note: done, revision })
  assert.throws(() => bookcase.webdav.writeNote(work.id, { expected: note, note, revision }), /便签或正文已变化/u)
  const local = bookcase.webdav.snapshot(work.id)
  const remote = structuredClone(live.work)
  remote.volumes[0].chapters[1].body = '手机续写次章。'
  const merged = mergeWork(live.work, local, remote)
  assert.deepEqual(merged.conflicts, [])
  assert.deepEqual(merged.work.handoff, [done])
  assert.equal(merged.work.volumes[0].chapters[1].body, '手机续写次章。')
  assert.equal(bookcase.webdav.setAutomatic(destination, work.id, false).enabled, false)
})

test('V4.1 便签定位使用 UTF-16 选区，重复对白改稿后由作者重选', async () => {
  const chapter = randomUUID(), quote = '“船呢？🌊”'
  const body = `潮声停下。\n${quote}\n岸上没人。\n${quote}`
  const at = body.lastIndexOf(quote)
  const evidence = await handoffSource(chapter, body, { selectionStart: at, selectionEnd: at, scrollTop: 0 })
  assert.equal(evidence.unique, false)
  assert.deepEqual(await locateHandoff(body, evidence), { start: at, end: body.length })
  const changed = `船娘来了。\n${body.slice(0, at)}`
  assert.equal(await locateHandoff(changed, evidence), undefined)
  const selected = changed.indexOf(quote)
  const replacement = await handoffSource(chapter, changed, { selectionStart: selected, selectionEnd: selected + quote.length, scrollTop: 0 })
  assert.deepEqual(await locateHandoff(changed, replacement), { start: selected, end: selected + quote.length })
})

test('V3.4 作品同步只传本书固定版，原引用可恢复，同项改正进入取舍', async (t) => {
  const { bookcase, db } = library(t)
  const receiver = library(t).bookcase
  const original = snapshot(volume('第一卷', section('前作', '前作正文与叙事时间')))
  const sequel = snapshot(volume('第一卷', section('续作', '续作正文与叙事时间')))
  const outside = snapshot(volume('第一卷', section('旁书', '旁书稿件绝密标记')))
  const destination = '受控作品同步'; const etag = '"初次"'
  for (const work of [original, sequel, outside]) assert.ok(bookcase.webdav.apply(destination, undefined, work, etag, 1))
  removeV34Schema(db)
  db.pragma('user_version = 28')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.deepEqual(bookcase.webdav.snapshot(original.id), original)

  const info = { id: randomUUID(), title: '江灯系列', revision: 1, editId: randomUUID() }
  bookcase.series.save(original.id, { kind: 'save', info, expected: null })
  bookcase.series.save(sequel.id, { kind: 'join', id: info.id, expected: null })
  const entry = { id: randomUUID(), kind: 'faction', name: '照夜宗', aliases: ['灯宗'], description: '前作固定版' }
  const version = async (number, description) => {
    const content = { id: randomUUID(), seriesId: info.id, number, entry: { ...entry, description } }
    return { ...content, digest: await sharedVersionDigest(content) }
  }
  const v1 = await version(1, entry.description)
  const v2 = await version(2, '续作固定版')
  const independent = await version(2, '另一设备从 V1 独立发布')
  bookcase.series.save(original.id, { kind: 'publish', version: v1, source: null, useHere: true, expected: null })
  bookcase.series.save(sequel.id, { kind: 'publish', version: v2, source: v1.id, useHere: true, expected: null })
  bookcase.series.save(original.id, { kind: 'publish', version: independent, source: v1.id, useHere: false, expected: null })
  const pin = (book, work) => book.series.state(work.id).snapshot?.pins[0]
  bookcase.series.save(original.id, { kind: 'override', entryId: entry.id, description: '前作私有覆盖标记', expected: pin(bookcase, original) })
  bookcase.series.save(sequel.id, { kind: 'override', entryId: entry.id, description: '续作的本书覆盖', expected: pin(bookcase, sequel) })

  const files = new Map(), requests = []
  const digest = (body) => `"${createHash('sha256').update(body).digest('hex')}"`
  const client = new DavProtocol({ destination, url: new URL('https://fixture.invalid/'), authorization: '' }, async (method, url, headers, body) => {
    const name = url.pathname.slice(1)
    const previous = files.get(name)
    requests.push([method, name])
    if (method === 'PUT') {
      if (previous !== undefined && headers['If-Match'] !== digest(previous)) return { status: 412, body: new Uint8Array() }
      files.set(name, body)
      return { status: 201, body: new Uint8Array() }
    }
    return previous === undefined ? { status: 404, body: new Uint8Array() } :
      { status: 200, etag: digest(previous), body: new TextEncoder().encode(previous) }
  }, randomUUID)
  const write = (work) => client.write(work.id, syncVersion(bookcase.webdav.snapshot(work.id)).json, undefined)
  await write(sequel)
  const sequelFile = `${sequel.id}.json`, asset = `shared-${v2.id}.json`
  assert.deepEqual(requests, [['PUT', asset], ['GET', asset], ['PUT', sequelFile]])
  assert.doesNotMatch([...files.values()].join('\n'), /前作正文|前作私有覆盖|旁书稿件|另一设备/u)
  assert.deepEqual(Object.keys(JSON.parse(files.get(sequelFile)).series).sort(), ['info', 'pins'])
  assert.equal(JSON.parse(files.get(sequelFile)).series.pins[0].fixed, undefined)
  const remote = await client.read(sequel.id)
  assert.equal(remote.work.series.pins[0].fixed.entry.description, '续作固定版')
  assert.ok(receiver.webdav.apply(destination, undefined, remote.work, remote.etag, 2))
  assert.equal(pin(receiver, sequel).override, '续作的本书覆盖')
  assert.deepEqual(receiver.series.state(sequel.id).versions.map(({ id }) => id), [v2.id])
  assert.equal(pin(bookcase, original).versionId, v1.id)
  assert.equal(bookcase.series.state(outside.id).snapshot, undefined)

  const dbFile = files.get(asset)
  files.delete(asset)
  const incomplete = await client.read(sequel.id)
  assert.equal(incomplete.work.series.pins[0].fixed, undefined)
  assert.equal(decide('local', syncVersion(bookcase.webdav.snapshot(sequel.id)), incomplete,
    { base: remote.json, etag: remote.etag, syncedAt: 2, pending: null }).direction, 'upload')
  await client.writeSharedVersions(remote.work)
  assert.equal(files.get(asset), dbFile)
  files.set(asset, JSON.stringify({ ...v2, entry: { ...v2.entry, description: '同一 ID 被替换' } }))
  await assert.rejects(client.read(sequel.id), /与引用不兼容/u)
  files.set(asset, dbFile)

  await write(original)
  const initial = await client.read(original.id)
  assert.ok(receiver.webdav.apply(destination, undefined, initial.work, initial.etag, 3))
  bookcase.series.save(original.id, { kind: 'override', entryId: entry.id, description: '桌面新覆盖', expected: pin(bookcase, original) })
  receiver.series.save(original.id, { kind: 'override', entryId: entry.id, description: '手机新覆盖', expected: pin(receiver, original) })
  const merged = mergeWork(initial.work, bookcase.webdav.snapshot(original.id), receiver.webdav.snapshot(original.id))
  assert.equal(merged.conflicts.length, 1)
  assert.match(merged.conflicts[0].local, /桌面新覆盖/u)
  assert.match(merged.conflicts[0].remote, /手机新覆盖/u)
  const approved = mergeWork(initial.work, bookcase.webdav.snapshot(original.id), receiver.webdav.snapshot(original.id),
    { [merged.conflicts[0].id]: { side: 'remote' } })
  assert.equal(approved.work.series.pins[0].override, '手机新覆盖')
  db.prepare('DELETE FROM shared_world_versions WHERE id = ?').run(v1.id)
  assert.equal(pin(bookcase, original).fixed, undefined)
  const restored = await client.sharedVersion(info.id, pin(bookcase, original))
  bookcase.series.recover(original.id, restored)
  assert.equal(pin(bookcase, original).fixed.entry.description, entry.description)
  assert.equal(pin(bookcase, sequel).versionId, v2.id)
})

test('V2.5 同步回执期间清空语气仍生效，快照拒绝夹带样章原文和跨书身份', () => {
  const sample = section('青灯照水', '样章私有彩排原句。')
  const old = snapshot(volume('雨夜', sample))
  const person = { id: randomUUID(), name: '阿禾', aliases: [], notes: '' }
  const base = readSnapshot(JSON.stringify({ ...old, version: 14, characters: { people: [person], occurrences: [] },
    styleProfile: {
      samples: [{ chapterId: sample.id, title: sample.title, revision: 1, bodyHash: bodyDigest(sample.body) }],
      fields: keyedFields((key) => ({ text: key === 'viewpoint' ? '限知' : '', edited: false })),
      voices: { [person.id]: { text: '反问', edited: false } },
    } }), old.id)
  const local = structuredClone(base), target = structuredClone(base)
  local.styleProfile.voices[person.id] = { text: '', edited: true }
  target.styleProfile.fields.viewpoint = { text: '贴近人物', edited: true }
  const result = mergeWorkAfterReceipt(base, local, target)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.work.styleProfile.voices[person.id], { text: '', edited: true })
  assert.equal(result.work.styleProfile.fields.viewpoint.text, '贴近人物')
  assert.deepEqual(readSnapshot(syncVersion(result.work).json, old.id), result.work)
  for (const mutate of [
    (style) => { style.samples[0].body = sample.body },
    (style) => { style.samples[0].chapterId = randomUUID() },
    (style) => { style.voices[randomUUID()] = { text: '串书语气', edited: true } },
  ]) {
    const invalid = structuredClone(base)
    mutate(invalid.styleProfile)
    assert.throws(() => readSnapshot(JSON.stringify(invalid), old.id), /快照不完整/u)
  }
})

test('V2.1 迁移旧书库、旧快照双向兼容和剧情分歧保留', (t) => {
  const { bookcase: left, db } = library(t)
  const { bookcase: right } = library(t)
  const handoff = section('渡口', '沈砚把青灯递给阿禾，叫她替自己收好。')
  const old = snapshot(volume('回潮', handoff, section('往事', '阿禾第一次见到青灯。')))
  const workId = old.id, dest = '合成 WebDAV'
  assert.ok(left.webdav.apply(dest, undefined, old, '"旧版"', 1))
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; PRAGMA user_version = 19')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.deepEqual(left.webdav.snapshot(workId), old)
  assert.ok(right.webdav.apply(dest, undefined, old, '"旧版"', 1))
  const ids = Array.from({ length: 4 }, () => randomUUID())
  const [thread, event, clue, question] = ids
  left.plot.save(workId, { record: { ...newPlotRecord('thread', '托灯约定', thread), role: 'side' } })
  left.plot.save(workId, { record: { ...newPlotRecord('event', '阿禾代管青灯', event, handoff.id), threadIds: [thread],
    storyTime: '入冬后第三日', storyOrder: 20 }, selection: { chapterId: handoff.id, revision: 0, start: 0, end: handoff.body.length } })
  left.plot.save(workId, { record: { ...newPlotRecord('clue', '灯罩上的旧徽记', clue), eventIds: [event], threadIds: [thread] } })
  left.plot.save(workId, { record: newPlotRecord('question', '青灯原本属于谁', question) })
  const current = syncVersion(left.webdav.snapshot(workId))
  assert.equal(current.work.version, 9)
  assert.equal(JSON.stringify(readSnapshot(current.json, workId)), current.json)
  assert.deepEqual(mergeWork(old, current.work, old).work, current.work)
  assert.ok(right.webdav.apply(dest, JSON.stringify(old), current.work, '"剧情扩展"', 2))
  assert.deepEqual(right.webdav.snapshot(workId), current.work)
  assert.equal(right.plot.sources(workId, event)[0].quote, handoff.body)
  const saved = current.work.plot.find(({ id }) => id === event)
  for (const [book, name] of [[left, '左端修订'], [right, '右端修订']]) book.plot.save(workId, { record: { ...saved, name } })
  const local = syncVersion(left.webdav.snapshot(workId)), remote = { ...syncVersion(right.webdav.snapshot(workId)), etag: '"右端"' }
  const decision = decide('local', local, remote, { base: current.json, etag: '"剧情扩展"', pending: null, syncedAt: 2 })
  assert.equal(decision.direction, 'paused')
  const [conflict] = decision.review.items
  assert.equal(conflict.id, `plot:${event}`)
  assert.match(conflict.local, /左端修订/u)
  assert.match(conflict.remote, /右端修订/u)
  const resolution = resolved(decision.review, { [conflict.id]: { side: 'remote' } })
  assert.equal(resolution.work.plot.find(({ id }) => id === event).name, '右端修订')
  const foreign = snapshot(volume('他卷', section('他章', '他书')))
  assert.ok(left.webdav.apply(dest, undefined, foreign, '"他书"', 3))
  assert.throws(() => left.plot.save(foreign.id, { record: newPlotRecord('thread', '冲突 ID', thread) }), /其他作品/u)
  assert.throws(() => left.plot.save(foreign.id, { record: { ...newPlotRecord('event', '跨作品事件', randomUUID()), threadIds: [thread] } }), /当前作品/u)
  assert.throws(() => readSnapshot(JSON.stringify({ ...current.work, plot: current.work.plot.filter(({ id }) => id !== thread) }), workId), /无效数据/u)
  assert.deepEqual(left.webdav.snapshot(foreign.id), foreign)
})

test('V2.1 回收和埋设独立校验、回跳，并从 v9 书库往返 v10', (t) => {
  const { bookcase: left, db } = library(t)
  const { bookcase: right } = library(t)
  const setup = section('渡口', '灯罩内侧的旧徽记在火光里一闪。')
  const payoff = section('认出徽记', '她终于认出徽记属于失踪的前任掌灯人。')
  const old = snapshot(volume('回潮', setup, payoff))
  const { id: workId } = old
  const dest = '回收出处回归'
  assert.ok(left.webdav.apply(dest, undefined, old, '"旧版"', 1))
  const pick = (chapter, start = 0, end = chapter.body.length) => ({ chapterId: chapter.id, revision: 0, start, end })
  const record = newPlotRecord('clue', '青灯徽记', randomUUID(), setup.id)
  left.plot.save(workId, { record, selection: pick(setup) })
  const legacy = syncVersion(left.webdav.snapshot(workId))
  assert.equal(legacy.work.version, 9)
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; PRAGMA user_version = 20')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(db.pragma('user_version', { simple: true }), 40)
  assert.deepEqual(left.webdav.snapshot(workId), legacy.work)
  assert.ok(right.webdav.apply(dest, undefined, readSnapshot(legacy.json, workId), '"剧情旧版"', 2))

  const receipt = { ...record, payoffChapterId: payoff.id }
  const payoffSelection = pick(payoff, 4)
  assert.throws(() => left.plot.save(workId, { record: receipt, payoffSelection: pick(setup) }), /章节/u)
  assert.throws(() => left.plot.save(workId, { record: receipt, payoffSelection: { ...payoffSelection, revision: 1 } }), /更新/u)
  assert.deepEqual(left.webdav.snapshot(workId), legacy.work)
  left.plot.save(workId, { record: receipt, payoffSelection })
  const current = syncVersion(left.webdav.snapshot(workId))
  assert.equal(current.work.version, 10)
  assert.deepEqual(current.work.plot[0].evidence, legacy.work.plot[0].evidence)
  assert.equal(current.work.plot[0].payoffEvidence.quote, payoff.body.slice(4))
  assert.equal(JSON.stringify(readSnapshot(current.json, workId)), current.json)
  assert.throws(() => readSnapshot(JSON.stringify({ ...current.work, version: 9 }), workId), /无效数据/u)
  const wrongChapter = { ...current.work.plot[0], payoffChapterId: setup.id }
  assert.throws(() => readSnapshot(JSON.stringify({ ...current.work, plot: [wrongChapter] }), workId), /无效数据/u)

  const merged = mergeWork(legacy.work, legacy.work, current.work)
  assert.deepEqual(merged.work, current.work)
  assert.ok(right.webdav.apply(dest, legacy.json, merged.work, '"已收"', 3))
  assert.deepEqual(right.plot.sources(workId, record.id).map(({ role, quote, location }) => [role, quote, location]), [
    ['setup', setup.body, pick(setup)], ['payoff', payoff.body.slice(4), payoffSelection],
  ])
  right.plot.save(workId, { record: receipt, selection: pick(setup, 0, 4) })
  const corrected = right.webdav.snapshot(workId).plot[0]
  assert.equal(corrected.evidence.quote, setup.body.slice(0, 4))
  assert.deepEqual(corrected.payoffEvidence, current.work.plot[0].payoffEvidence)
  right.plot.save(workId, { record: { ...receipt, payoffChapterId: null } })
  assert.equal(right.webdav.snapshot(workId).version, 9)
  assert.deepEqual(right.plot.sources(workId, record.id).map(({ role, quote }) => [role, quote]), [['setup', setup.body.slice(0, 4)]])
})

test('M2.5 写作记录按原 ID 合并，目标分字段且清空由作者裁决', (t) => {
  const { bookcase: desktop, db } = library(t)
  const { bookcase: phone } = library(t)
  const chapter = section('渡口', '青灯')
  const legacy = snapshot(volume('回潮', chapter))
  const workId = legacy.id, destination = '隔离写作目录'
  const base = syncVersion(legacy)
  for (const book of [desktop, phone]) {
    assert.ok(book.webdav.apply(destination, undefined, legacy, '"旧版"', 1))
    assert.equal(book.readWorkOverview(workId, '2026-12-01').words, 2)
    assert.deepEqual(book.readWorkOverview(workId, '2026-12-01').days, [])
  }
  desktop.saveWritingGoals(workId, { dailyWords: 20, finishWords: null })
  phone.saveWritingGoals(workId, { dailyWords: null, finishWords: 100 })
  const initial = mergeWork(legacy, desktop.webdav.snapshot(workId), phone.webdav.snapshot(workId))
  assert.deepEqual(initial.conflicts, [])
  assert.deepEqual(initial.work.writing.goals, { dailyWords: 20, finishWords: 100 })
  const common = syncVersion(initial.work)
  for (const book of [desktop, phone]) {
    assert.ok(book.webdav.apply(destination, JSON.stringify(book.webdav.snapshot(workId)), common.work, '"共同"', 2))
  }
  desktop.saveWritingGoals(workId, { dailyWords: 30, finishWords: 100 })
  phone.saveWritingGoals(workId, { dailyWords: null, finishWords: 120 })
  phone.changeDirectory({ kind: 'chapter-status', workId, volumeId: legacy.volumes[0].id, chapterId: chapter.id, status: 'done' })
  phone.saveChapter({ chapterId: chapter.id, revision: 0, body: '青灯照𠮷舟' }, new Date(2026, 10, 30, 23, 59))
  const local = syncVersion(desktop.webdav.snapshot(workId))
  const remote = { ...syncVersion(phone.webdav.snapshot(workId)), etag: '"手机"' }
  const binding = { base: common.json, etag: '"共同"', pending: null, syncedAt: 2 }
  const decision = decide('local', local, remote, binding)
  assert.equal(decision.direction, 'paused')
  assert.deepEqual(decision.review.items.map(({ id, local, remote }) => [id, local, remote]), [['writing:dailyWords', '30 字', '未设置']])
  const result = resolved(decision.review, { 'writing:dailyWords': { side: 'remote' } })
  assert.equal(result.work.version, 23)
  assert.equal(JSON.stringify(readSnapshot(result.json, workId)), result.json)
  assert.deepEqual(result.work.writing.goals, { dailyWords: null, finishWords: 120 })
  const [record] = remote.work.writing.records
  assert.deepEqual(record, { id: record.id, date: '2026-11-30', words: 3 })
  assert.deepEqual(result.work.writing.records, [record])
  for (const [book, start] of [[desktop, local], [phone, remote]]) {
    assert.ok(book.webdav.apply(destination, start.json, result.work, '"所选"', 3))
    assert.ok(book.webdav.apply(destination, result.json, result.work, '"再次"', 4))
    assert.equal(JSON.stringify(book.webdav.snapshot(workId)), result.json)
    const overview = book.readWorkOverview(workId, '2026-12-01')
    assert.deepEqual(overview.days, [{ date: record.date, words: record.words }])
    assert.equal(overview.status.done, 1)
    assert.equal(overview.words, 5)
  }
  const retry = decide('local', local, { ...result, etag: '"已提交"' }, staged(binding, local, result, remote))
  assert.equal(retry.direction, 'download')
  assert.equal(retry.target.json, result.json)
  assert.equal(mergeWork(common.work, result.work, legacy).work.writing.goals.dailyWords, null)
  assert.equal(mergeWork(base.work, legacy, { ...legacy, version: 8, writing: { records: [record] } }).work.version, 8)
  const foreign = snapshot(volume('异卷', section('异章', '旧正文')))
  const aliased = { ...foreign, version: 8, writing: { records: [record] } }
  assert.throws(() => desktop.webdav.apply(destination, undefined, aliased, '"重复ID"', 5), /同一写作记录 ID/u)
  assert.equal(desktop.webdav.snapshot(foreign.id), undefined)
  assert.equal(db.prepare('SELECT COUNT(*) FROM writing_records').pluck().get(), 1)
  const invalid = { ...result.work, writing: { records: [{ ...record, date: '2026-02-29' }] } }
  assert.throws(() => readSnapshot(JSON.stringify(invalid), workId), /无效数据/u)
  invalid.writing.records[0] = { ...record, words: record.words + 1 }
  assert.match(mergeWork(common.work, result.work, invalid).paused, /同一写作记录 ID/u)
  invalid.writing.records.push(record)
  assert.throws(() => readSnapshot(JSON.stringify(invalid), workId), /无效数据/u)
})

test('M2.3 策划快照只携带已归属记录，归属分歧显式选择后收敛，旧快照保留策划', (t) => {
  const { db, bookcase: left } = library(t)
  const { bookcase: right } = library(t)
  const first = section('渡口', '沈砚解缆。青灯在无人渡口自行亮起。远岸无声。')
  const second = section('借灯', '灯影移过舷窗。')
  const third = section('夜航', '')
  const old = snapshot(volume('回潮', first, second, third))
  const workId = old.id, directory = '合成 WebDAV'
  assert.ok(left.webdav.apply(directory, undefined, old, '"旧"', 1))
  const [shen, lin] = ['沈砚', '林舟'].map((name) => left.characters.save({ workId, name, aliases: [], notes: '' }))
  const idea = { id: randomUUID(), body: '青灯在无人渡口自行亮起', workId: null, chapterId: null, characterId: null }
  left.planning.saveIdea(idea)
  assert.equal(left.webdav.snapshot(workId).planning, undefined)
  const filed = { ...idea, workId, chapterId: first.id, characterId: shen }
  left.planning.saveIdea(filed)
  const plan = { pitch: '守灯人夜访', genre: '悬疑', theme: '信任', synopsis: idea.body, sellingPoints: '水乡灯号' }
  left.planning.savePlan(workId, plan)
  const baseCard = { workId, chapterId: first.id, title: '守灯', characterIds: [shen], place: '南埠', viewpoint: '沈砚',
    goal: '寻渡', conflict: '无人应答', outcome: '灯亮' }
  const quote = `${idea.body}。`, start = first.body.indexOf(quote)
  left.planning.saveScene({ ...baseCard, id: randomUUID() })
  const cardId = randomUUID()
  left.planning.saveScene({ ...baseCard, id: cardId, title: '所选原段',
    selection: { chapterId: first.id, revision: 0, start, end: start + quote.length } })
  left.changeDirectory({ kind: 'chapter-status', workId, volumeId: old.volumes[0].id, chapterId: first.id, status: 'done' })

  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; PRAGMA user_version = 18')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  const common = left.webdav.snapshot(workId)
  assert.equal(common.version, 7)
  const base = syncVersion(common)
  assert.equal(JSON.stringify(readSnapshot(base.json, workId)), base.json)
  assert.ok(right.webdav.apply(directory, undefined, common, '"共同"', 2))
  assert.deepEqual(right.webdav.snapshot(workId), common)
  assert.deepEqual(right.planning.scenes(baseCard)[1].source, { quote,
    location: { chapterId: first.id, revision: 0, start, end: start + quote.length } })

  left.planning.saveIdea({ ...filed, chapterId: second.id })
  right.planning.saveIdea({ ...filed, chapterId: third.id, characterId: lin })
  assert.equal(right.saveChapter({ chapterId: first.id, body: `${first.body}\n${first.body}`, revision: 0 }).kind, 'saved')
  const local = syncVersion(left.webdav.snapshot(workId)), remote = { ...syncVersion(right.webdav.snapshot(workId)), etag: '"远端"' }
  const decision = decide('local', local, remote, { base: base.json, etag: '"共同"', pending: null, syncedAt: 2 })
  assert.equal(decision.direction, 'paused')
  assert.equal(decision.review.items.length, 1)
  const [conflict] = decision.review.items
  assert.equal(conflict.id, `idea:${idea.id}:owner`)
  assert.match(conflict.local, /借灯[\s\S]*沈砚/u)
  assert.match(conflict.remote, /夜航[\s\S]*林舟/u)
  const result = resolved(decision.review, { [conflict.id]: { side: 'remote' } })
  for (const book of [left, right]) {
    const expected = JSON.stringify(book.webdav.snapshot(workId))
    for (const [json, tag] of [[expected, '"合并"'], [result.json, '"重试"']])
      assert.ok(book.webdav.apply(directory, json, result.work, tag, 3, result.json, common))
    assert.equal(JSON.stringify(book.webdav.snapshot(workId)), result.json)
    assert.deepEqual(book.planning.ideas(workId), [{ ...filed, chapterId: third.id, characterId: lin }])
    assert.equal(book.planning.scenes(baseCard).length, 2)
    assert.deepEqual(book.planning.scenes(baseCard)[1].source, { quote, location: null })
  }
  const older = structuredClone(old)
  older.volumes[0].chapters[1].body = '旧格式补写借灯。'
  const merged = mergeWork(common, result.work, older).work
  assert.deepEqual(merged.planning, result.work.planning)
  assert.equal(merged.volumes[0].chapters[1].body, '旧格式补写借灯。')
  const foreign = structuredClone(result.work)
  foreign.planning.ideas[0].chapterId = randomUUID()
  assert.throws(() => readSnapshot(JSON.stringify(foreign), workId), /无效数据/u)
  foreign.planning.ideas[0].chapterId = third.id
  foreign.planning.scenes[1].evidence.chapterId = second.id
  assert.throws(() => readSnapshot(JSON.stringify(foreign), workId), /无效数据/u)
  foreign.version = 30
  assert.throws(() => readSnapshot(JSON.stringify(foreign), workId), /无法同步的格式/u)

  const other = left.createWork({ bookTitle: '北岸别记', volumeTitle: '北岸', chapterTitle: '靠岸' }).chapter
  left.planning.saveIdea({ ...filed, workId: other.workId, chapterId: other.chapterId, characterId: null })
  assert.deepEqual(left.webdav.snapshot(workId).planning.ideas, [{ id: idea.id, deleted: true }])
  const before = JSON.stringify(left.webdav.snapshot(workId))
  assert.throws(() => left.webdav.apply(directory, before, result.work, '"冲突"', 4), /另一部作品/u)
  assert.equal(JSON.stringify(left.webdav.snapshot(workId)), before)
  assert.equal(left.planning.ideas(other.workId)[0].id, idea.id)
})

test('M1.4 不可变历史跨端并集、稳定 ID 去重与同修订异稿隔离', (t) => {
  const left = library(t), right = library(t)
  const chapter = section('渡口', '原稿。')
  const common = snapshot(volume('正文', chapter, section('借灯', '次章。')))
  const { id: workId } = common
  const chapterId = chapter.id
  const destination = '受控目录'
  const commonJson = JSON.stringify(common)
  for (const { bookcase } of [left, right]) assert.ok(bookcase.webdav.apply(destination, undefined, common, '"旧"', 1))
  function saveAndKeep({ bookcase }, body) {
    const write = bookcase.saveChapter({ chapterId, body, revision: 0 })
    assert.equal(write.kind, 'saved')
    return bookcase.retainVersion({ chapterId, revision: write.revision }).version
  }
  const first = saveAndKeep(left, '手机改稿。'), second = saveAndKeep(right, '桌面改稿。')
  const local = left.bookcase.webdav.snapshot(workId), remote = right.bookcase.webdav.snapshot(workId)
  const review = mergeWork(common, local, remote)
  assert.equal(review.conflicts.length, 1)
  const merged = mergeWork(common, local, remote, { [review.conflicts[0].id]: { side: 'remote' } }).work
  const target = syncVersion(merged)
  assert.deepEqual(readSnapshot(target.json, workId), merged)
  assert.equal(merged.version, 23)
  assert.deepEqual(merged.history.map(({ id }) => id), [first.id, second.id].sort())
  for (const { bookcase, db } of [left, right]) {
    const existing = JSON.stringify(bookcase.webdav.snapshot(workId))
    assert.ok(bookcase.webdav.apply(destination, existing, merged, '"合并"', 2))
    assert.ok(bookcase.webdav.apply(destination, target.json, merged, '"复读"', 3))
    assert.equal(db.prepare('SELECT COUNT(*) FROM synced_chapter_versions').pluck().get(), 1)
    assert.deepEqual(bookcase.webdav.snapshot(workId), merged)
  }
  assert.equal(left.bookcase.readChapterVersion(chapterId, first.id), '手机改稿。')
  assert.equal(left.bookcase.readChapterVersion(chapterId, second.id), '桌面改稿。')
  const rollback = left.bookcase.rollbackChapter({ chapterId, revision: 2, versionId: first.id })
  assert.equal(rollback.chapter.body, '手机改稿。')
  const updated = left.bookcase.webdav.snapshot(workId)
  const before = updated.history.find((item) => item.kind === 'before-rollback')
  assert.equal(before.body, '桌面改稿。')
  assert.equal(before.revision, 2)
  assert.ok(updated.history.some((item) => item.kind === 'rollback' && item.body === '手机改稿。' && item.revision === 3))

  // 可识别的旧快照回写只参与正式稿合并，不能清除共同稿、两端或待确认稿的留存版本。
  const old = structuredClone(common)
  old.volumes[0].chapters[1].body = '旧快照补写次章。'
  const recovered = mergeWork(merged, updated, old, undefined, merged).work
  assert.deepEqual(recovered.history, updated.history)
  assert.equal(recovered.volumes[0].chapters[1].body, '旧快照补写次章。')
  const tampered = structuredClone(merged)
  tampered.history[0].body = '伪造的同 ID 正文。'
  assert.match(mergeWork(merged, local, tampered).paused, /同一历史版本 ID/u)
  assert.throws(() => right.bookcase.webdav.apply(destination, target.json, tampered, '"异稿"', 4), /历史版本 ID/u)
  assert.deepEqual(right.bookcase.webdav.snapshot(workId), merged)
  tampered.history[0].chapterId = randomUUID()
  assert.throws(() => readSnapshot(JSON.stringify(tampered), workId), /无效数据/u)
  assert.ok(!mergeWork(undefined, common, common).work.history)
  assert.equal(readSnapshot(commonJson, workId).version, 1)
})

test('M2.4 设定稳定身份、双向引用、同名、旧版保留和删除分歧在同步中收敛', (t) => {
  const desktop = library(t).bookcase, other = library(t).bookcase
  const chapter = section('借灯', '沈砚在寒沙渡提着青灯。'), later = section('渡口', '沈砚把青灯留在石阶上。')
  const base = { ...snapshot(volume('回潮', chapter, later)), version: 2, outline: '总纲。' }
  base.volumes[0].outline = '卷纲。'
  chapter.outline = '章纲。'
  const workId = base.id, directory = '受控目录'
  desktop.webdav.apply(directory, undefined, base, '"旧"', 1)
  const people = ['沈砚', '沈听'].map((name) => desktop.characters.save({ workId, name, aliases: ['沈先生'], notes: '' }))
  for (const item of [chapter, later]) desktop.characters.change({ action: 'register', workId, characterId: people[0], kind: 'appearance',
    selection: { chapterId: item.id, revision: 0, start: 0, end: 2 } })
  const [faction, site, lamp, sameName] = [
    { kind: 'faction', name: '长汀宗', aliases: ['长汀'] }, { kind: 'place', name: '寒沙渡', aliases: ['旧渡'] },
    { kind: 'item', name: '青灯', aliases: ['夜灯'] }, { kind: 'item', name: '青灯', aliases: ['另一盏'] },
  ].map((entry) => ({ ...entry, workId, description: '作者设定。', id: randomUUID() }))
  for (const entry of [faction, site, lamp, sameName]) desktop.world.save(entry)
  const member = { id: randomUUID(), fromId: faction.id, to: { kind: 'character', id: people[0] }, label: '成员' }
  const residence = { id: randomUUID(), fromId: faction.id, to: { kind: 'entry', id: site.id }, label: '驻地' }
  for (const reference of [member, residence]) desktop.world.changeReference({ action: 'save', workId, reference })
  const selection = { chapterId: chapter.id, revision: 0, start: 0, end: chapter.body.length }
  desktop.world.changeSource({ action: 'register', workId, entryId: lamp.id, selection })
  const common = desktop.webdav.snapshot(workId)
  const commonJson = syncVersion(common).json
  assert.equal(JSON.stringify(readSnapshot(commonJson, workId)), commonJson)
  const source = common.world.sources[0]
  assert.equal(common.version, 4)
  assert.equal(source.evidence.bodyHash, bodyDigest(chapter.body))
  assert.equal(other.webdav.apply(directory, undefined, common, '"共同"', 2), true)
  assert.deepEqual(other.webdav.snapshot(workId), common)
  assert.deepEqual(other.world.read(workId, lamp.id).sources[0].location, selection)
  assert.equal(other.world.read(workId, sameName.id).sources.length, 0)

  const invalid = structuredClone(common)
  invalid.world.references[0].to = { kind: 'entry', id: randomUUID() }
  assert.throws(() => readSnapshot(JSON.stringify(invalid), workId), /无效数据/u)
  invalid.world.references[0].to = invalid.world.references[1].to
  invalid.world.references[0].id = source.id
  assert.throws(() => readSnapshot(JSON.stringify(invalid), workId), /无效数据/u)
  const foreign = desktop.createWork({ bookTitle: '北岸手记', volumeTitle: '北卷', chapterTitle: '靠岸' }).chapter.workId
  const collision = { ...common, id: foreign }
  assert.throws(() => desktop.webdav.apply(directory, JSON.stringify(desktop.webdav.snapshot(foreign)), collision, '"冲突"', 3), /缺少/u)
  const unrelated = desktop.webdav.snapshot(foreign)
  const ownedId = { ...unrelated, version: 4, world: { entries: [{ ...common.world.entries[0] }], references: [], sources: [] } }
  assert.throws(() => desktop.webdav.apply(directory, JSON.stringify(unrelated), ownedId, '"冲突"', 3), /设定不属于/u)
  assert.deepEqual(desktop.webdav.snapshot(foreign), unrelated)

  desktop.world.save({ ...faction, name: '照潮宗' })
  desktop.world.changeReference({ action: 'remove', workId, id: member.id })
  desktop.world.changeSource({ action: 'remove', workId, entryId: lamp.id, id: source.id })
  const left = desktop.webdav.snapshot(workId)
  other.world.changeReference({ action: 'save', workId, reference: { ...member, to: { kind: 'character', id: people[1] } } })
  other.world.changeSource({ action: 'reselect', workId, entryId: lamp.id, id: source.id, selection: { ...selection, start: 2 } })
  const right = other.webdav.snapshot(workId)
  right.volumes[0].chapters.reverse()
  const old = mergeWork(common, left, base)
  assert.deepEqual(old.conflicts, [])
  assert.deepEqual(old.work.world, left.world)
  assert.deepEqual(old.work.characters, common.characters)
  const review = mergeWork(common, left, right)
  assert.deepEqual(review.conflicts.map(({ field }) => field), ['设定引用', '设定出处'])
  const choices = Object.fromEntries(review.conflicts.map(({ id, field }) => [id, { side: field === '设定引用' ? 'remote' : 'local' }]))
  const target = mergeWork(common, left, right, choices).work
  syncVersion(target)
  assert.equal(desktop.webdav.apply(directory, commonJson, target, '"迟到"', 4), false)
  assert.equal(desktop.webdav.apply(directory, JSON.stringify(left), target, '"裁决"', 5), true)
  assert.deepEqual(desktop.webdav.snapshot(workId), target)
  assert.deepEqual(desktop.world.references(workId, { kind: 'character', id: people[0] }), [])
  const [linked] = desktop.world.references(workId, { kind: 'character', id: people[1] })
  assert.deepEqual([linked.id, linked.otherName, linked.otherAliases, linked.incoming], [member.id, '照潮宗', ['长汀'], true])
  assert.equal(desktop.world.references(workId, { kind: 'entry', id: site.id })[0].id, residence.id)
  assert.deepEqual(desktop.world.read(workId, lamp.id).sources, [])
  assert.deepEqual(desktop.characters.read(workId, people[0]).occurrences.map(({ chapterId }) => chapterId), [later.id, chapter.id])
})

test('M2.4 设定出处在异稿收录和旧库升级时保全摘录，同文副本待定位并可重选', (t) => {
  const previous = originalManuscript, current = copiedManuscript, start = originalStart
  const origin = library(t), target = library(t), fresh = library(t)
  const chapter = section('借灯', previous), base = snapshot(volume('回潮', chapter))
  const workId = base.id, chapterId = chapter.id, dir = '受控目录'
  const entryId = randomUUID()
  const selection = { chapterId, revision: 0, start, end: start + copiedQuote.length }
  for (const { bookcase } of [origin, target]) bookcase.webdav.apply(dir, undefined, base, '"旧"', 1)
  origin.bookcase.world.save({ workId, id: entryId, kind: 'item', name: '青灯', aliases: [], description: '' })
  origin.bookcase.world.changeSource({ action: 'register', workId, entryId, selection })
  const record = origin.bookcase.webdav.snapshot(workId)
  const [created] = origin.bookcase.world.read(workId, entryId).sources
  const evidence = record.world.sources[0].evidence
  assert.equal(current.slice(copyStart - evidence.before.length, copyStart + copiedQuote.length + evidence.after.length),
    evidence.before + copiedQuote + evidence.after)
  target.bookcase.saveChapter({ chapterId, revision: 0, body: current })
  const local = target.bookcase.webdav.snapshot(workId)
  const merged = mergeWork(base, local, record).work
  assert.equal(target.bookcase.webdav.apply(dir, JSON.stringify(local), merged, '"异稿"', 2), true)
  assert.equal(fresh.bookcase.webdav.apply(dir, undefined, merged, '"无原稿"', 3), true)
  for (const { bookcase } of [target, fresh]) {
    assert.deepEqual(bookcase.world.read(workId, entryId).sources, [{ ...created, location: null }])
    assert.equal(bookcase.readChapter(chapterId).body, current)
  }

  removeV33Schema(origin.db)
  origin.db.exec(`DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
    DROP TABLE world_source_evidence; DROP TABLE world_tombstones; PRAGMA user_version = 15`)
  assert.equal(inspectLibrary(origin.db).legacy, true)
  upgradeLegacyLibrary(origin.db)
  assert.equal(inspectLibrary(origin.db).legacy, false)
  assert.deepEqual(origin.bookcase.world.read(workId, entryId).sources, [{ ...created, location: null }])
  assert.equal(origin.bookcase.webdav.snapshot(workId).world.sources[0].evidence.bodyHash, null)
  origin.bookcase.world.changeSource({ action: 'reselect', workId, entryId, id: created.id, selection })
  assert.deepEqual(origin.bookcase.world.read(workId, entryId).sources, [created])
})

const section = (title, body) => ({ id: randomUUID(), title, body })
const volume = (title, ...chapters) => ({ id: randomUUID(), title, chapters })
const snapshot = (...volumes) => ({ version: 1, id: randomUUID(), title: '南埠夜航', volumes })

test('两端合并同章移动与改稿、源卷和目标卷换序，并保留指定的插入章', (t) => {
  const moved = section('渡口', '灯在岸边。')
  const a = section('浅水', ''), b = section('归舟', '')
  const x = section('候潮', ''), y = section('过桥', ''), z = section('灯亮', '')
  const source = volume('前卷', moved, a, b), target = volume('中卷', x, y, z), empty = volume('空卷')
  const base = snapshot(source, target, empty)
  const pc = library(t).bookcase, peer = library(t).bookcase
  const destination = '卷章同步'
  for (const store of [pc, peer]) assert.equal(store.webdav.apply(destination, undefined, base, '"base"', 1), true)
  const move = { kind: 'transfer-chapter', workId: base.id, volumeId: source.id, chapterId: moved.id,
    targetVolumeId: target.id, beforeChapterId: z.id }
  pc.changeDirectory(move)
  pc.changeDirectory({ kind: 'move-chapter', workId: base.id, volumeId: source.id, chapterId: b.id, step: -1 })
  pc.changeDirectory({ kind: 'move-volume', workId: base.id, volumeId: empty.id, step: -1 })
  peer.changeDirectory({ kind: 'move-chapter', workId: base.id, volumeId: target.id, chapterId: z.id, step: -1 })
  const body = '灯仍在岸边。'
  peer.saveChapter({ chapterId: moved.id, revision: 0, body })
  const left = syncVersion(pc.webdav.snapshot(base.id)), right = syncVersion(peer.webdav.snapshot(base.id))
  const binding = { base: syncVersion(base).json, etag: '"base"', syncedAt: 1, pending: null }
  const expected = { ...right.work, volumes: [{ ...source, chapters: [b, a] }, empty,
    { ...target, chapters: [x, { ...moved, body }, z, y] }] }
  for (const [store, local, remote] of [[pc, left, right], [peer, right, left]]) {
    const decision = decide('local', local, { ...remote, etag: '"remote"' }, binding)
    assert.equal(decision.direction, 'merge')
    assert.deepEqual(decision.target.work, expected)
    assert.equal(store.webdav.apply(destination, local.json, decision.target.work, '"merged"', 2), true)
    assert.equal(store.readChapter(moved.id).volumeId, target.id)
    assert.equal(store.readChapter(moved.id).body, body)
  }
})

test('同章移向不同卷、同卷选不同插入位及双端改稿均可通过既有冲突审核选取', () => {
  const moved = section('渡口', '灯在岸边。')
  const x = section('候潮', ''), y = section('过桥', ''), z = section('灯亮', '')
  const source = volume('前卷', moved), target = volume('中卷', x, y, z), last = volume('空卷')
  const base = snapshot(source, target, last)
  const localDraft = { ...moved, body: '灯在船头。' }, remoteDraft = { ...moved, body: '灯在舱门。' }
  const left = { ...base, volumes: [{ ...source, chapters: [] }, { ...target, chapters: [x, localDraft, y, z] }, last] }
  const binding = { base: syncVersion(base).json, etag: '"base"', syncedAt: 1, pending: null }
  const check = (local, remote, choices) => {
    const result = decide('local', syncVersion(local), { ...syncVersion(remote), etag: '"remote"' }, binding)
    assert.equal(result.direction, 'paused')
    assert.deepEqual(result.review.items.map(({ id }) => id), Object.keys(choices))
    return resolved(result.review, choices).work
  }
  const moveConflict = `chapter:${moved.id}:volume`, editConflict = `chapter:${moved.id}:body`
  const remoteMoved = { ...base, volumes: [{ ...source, chapters: [] }, target, { ...last, chapters: [remoteDraft] }] }
  const picked = check(left, remoteMoved, { [moveConflict]: { side: 'remote' }, [editConflict]: { side: 'local' } })
  assert.deepEqual(picked.volumes[2].chapters, [localDraft])
  assert.deepEqual(picked.volumes[1].chapters, target.chapters)

  const remoteReordered = { ...base, volumes: [{ ...source, chapters: [] },
    { ...target, chapters: [z, x, y, remoteDraft] }, last] }
  const orderConflict = `volume:${target.id}:order`
  const choices = (side) => ({ [editConflict]: { side: 'remote' }, [orderConflict]: { side } })
  assert.deepEqual(check(left, remoteReordered, choices('local')).volumes[1].chapters, [x, remoteDraft, y, z])
  assert.deepEqual(check(left, remoteReordered, choices('remote')).volumes[1].chapters, [z, x, y, remoteDraft])
})

test('两端轮流离线续写和跨卷移章后仍能跳回伏笔原句，重复或改过的原句仍待定位', (t) => {
  const quote = '沈砚把灯留在渡口。'
  const chapter = section('渡口', `🛶　${quote}\n\n潮水退了，石阶延伸到旧港拐角。远处的木船摇摇晃晃，船家还没有收起篙。\n`)
  const first = volume('旧港卷', chapter), second = volume('远灯卷')
  const initial = snapshot(first, second)
  const pc = library(t).bookcase, peer = library(t).bookcase
  const destination = '跨卷续写'
  const { id: workId } = initial, chapterId = chapter.id
  const start = chapter.body.indexOf(quote), end = start + quote.length
  const clue = newPlotRecord('clue', '留灯', randomUUID(), chapterId)
  assert.ok(pc.webdav.apply(destination, undefined, initial, '"init"', 1))
  pc.plot.save(workId, { record: clue, selection: { chapterId, revision: pc.readChapter(chapterId).revision, start, end } })
  const base = syncVersion(pc.webdav.snapshot(workId))
  pc.webdav.confirm(destination, workId, base.json, '"base"', 2)
  assert.ok(peer.webdav.apply(destination, undefined, base.work, '"base"', 2))
  const save = (store, body) => {
    const result = store.saveChapter({ chapterId, revision: store.readChapter(chapterId).revision, body })
    assert.equal(result.kind, 'saved')
  }
  const transfer = (store, volumeId, targetVolumeId) => store.changeDirectory({
    kind: 'transfer-chapter', workId, volumeId, chapterId, targetVolumeId, beforeChapterId: null,
  })
  const location = (store) => store.plot.sources(workId, clue.id)[0].location
  function assertLocation(store, volumeId) {
    const current = store.readChapter(chapterId)
    assert.equal(current.volumeId, volumeId)
    assert.deepEqual(location(store), { chapterId, revision: current.revision, start, end })
    assert.equal(current.body.slice(start, end), quote)
  }
  function synchronize(localStore, remoteStore, tag, at) {
    const local = syncVersion(localStore.webdav.snapshot(workId)), remote = syncVersion(remoteStore.webdav.snapshot(workId))
    const result = decide('local', local, { ...remote, etag: tag }, localStore.webdav.binding(destination, workId))
    assert.equal(result.direction, 'merge')
    assert.ok(localStore.webdav.apply(destination, local.json, result.target.work, tag, at))
    assert.ok(remoteStore.webdav.apply(destination, remote.json, result.target.work, tag, at))
  }

  const appended = `${chapter.body}潮声仍在。\n`
  transfer(pc, first.id, second.id)
  save(peer, appended)
  assertLocation(peer, first.id)
  synchronize(peer, pc, '"first-merge"', 3)
  for (const store of [pc, peer]) assertLocation(store, second.id)

  const later = `${appended}天亮后有人来敲门。\n`
  transfer(peer, second.id, first.id)
  save(pc, later)
  synchronize(pc, peer, '"second-merge"', 4)
  for (const store of [pc, peer]) assertLocation(store, first.id)

  save(peer, `${later}第二封信写着：${quote}\n`)
  assert.equal(location(peer), null)
  save(pc, `${later.replace(quote, '沈砚把灯带上船。')}第二封信写着：${quote}\n`)
  assert.equal(location(pc), null)
})

test('S1 目录只采用当前强标签对应的书名，缺失、错误及重复属性仍可按 UUID 选择', () => {
  const directory = new URL('https://127.0.0.1/dav/bookcase/')
  const [named, stale, weak, failed, extra, duplicate, outside] = Array.from({ length: 7 }, () => randomUUID())
  const propstat = (items, status = '200 OK') => `<D:propstat><D:prop>${items}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`
  const response = (href, properties) => `<D:response><D:href>${href}</D:href>${properties}</D:response>`
  const item = (id, etag, title, status, base = directory.pathname) => response(`${base}${id}.json`,
    propstat(`<D:resourcetype/><D:getetag>${etag}</D:getetag>`) +
    propstat(`<W:work-title>${title}</W:work-title>`, status))
  const current = '{"etag":"\\"current\\"","title":"潮水 &amp; 青灯 &lt;手记&gt;"}'
  const xml = `<D:multistatus xmlns:D="DAV:" xmlns:W="urn:novel-writing-workbench:webdav">
    ${response(directory.pathname, propstat('<D:resourcetype><D:collection/></D:resourcetype>'))}
    ${item(named, '"current"', current)}
    ${item(stale, '"new"', current)}
    ${item(weak, 'W/"current"', '{"etag":"W/\\"current\\"","title":"弱标签"}')}
    ${item(failed, '"current"', current, '404 Not Found')}
    ${item(extra, '"current"', '{"etag":"\\"current\\"","title":"标题","body":"额外字段"}')}
    ${item(duplicate, '"current"', current)}
    ${item(duplicate, '"current"', current)}
    ${item(outside, '"current"', current, undefined, '/dav/other/')}
  </D:multistatus>`
  assert.deepEqual(parseCatalog(Buffer.from(xml, 'utf8'), directory), [
    { id: named, title: '潮水 & 青灯 <手记>' }, { id: stale }, { id: weak }, { id: failed }, { id: extra }, { id: duplicate },
  ])
})

test('S1 快照严格检查格式、作品标识、卷章 UUID 唯一性、目录形状和正文', () => {
  const good = snapshot(volume('回潮', section('渡口', '青灯。🌙\n　潮水退了。')), volume('后记'))
  assert.deepEqual(readSnapshot(JSON.stringify(good), good.id), good)
  const [original] = good.volumes
  const [chapter] = original.chapters
  for (const bad of [
    { ...good, version: 2 },
    { ...good, id: randomUUID() },
    { ...good, volumes: [original, original] },
    { ...good, volumes: [{ ...original, id: good.id }] },
    { ...good, volumes: [{ ...original, chapters: [chapter, chapter] }] },
    { ...good, volumes: [{ ...original, chapters: [{ ...chapter, volumeId: randomUUID() }] }] },
    { ...good, volumes: [{ ...original, chapters: [{ ...chapter, body: '\ud800' }] }] },
    { ...good, volumes: [{ ...original, chapters: [{ ...chapter, body: 1 }] }] },
    { ...good, volumes: [{ ...original, chapters: [{ ...chapter, body: '换行\r\n不规范' }] }] },
    { ...good, volumes: [volume('空卷')] },
  ]) assert.throws(() => readSnapshot(JSON.stringify(bad), good.id), /本机稿保持原样/u)
})

test('S1 跨库应用以本机旧快照为门禁，目录保留和事务失败均保护已有稿件与基准', (t) => {
  const { db, bookcase } = library(t)
  const other = bookcase.createWork({ bookTitle: '另一部书', volumeTitle: '他书卷', chapterTitle: '他书章' }).chapter
  const work = snapshot(volume('回潮', section('渡口', '旧稿。'), section('借灯', '在北岸。')), volume('后记'))
  const dav = bookcase.webdav
  const directory = '目录甲的绑定'
  const localChapter = work.volumes[0].chapters[0]
  const collision = structuredClone(work)
  collision.volumes[1].chapters.push({ id: other.chapterId, title: '跨作品的重复 ID', body: '远端' })

  assert.throws(() => dav.apply(directory, undefined, collision, '"坏"', 1), /UNIQUE/u)
  assert.equal(dav.snapshot(work.id), undefined)
  assert.equal(dav.binding(directory, work.id), undefined)
  assert.equal(bookcase.readChapter(other.chapterId).body, '')
  assert.equal(dav.apply(directory, undefined, work, '"v1"', 1), true)
  assert.deepEqual(dav.snapshot(work.id), work)
  assert.equal(dav.binding('目录乙的绑定', work.id), undefined)
  dav.confirm('目录乙的绑定', work.id, JSON.stringify(work), '"other"', 1)
  db.prepare('INSERT INTO work_outlines (owner_id, body, revision) VALUES (?, ?, 1)').run(work.id, '本机总纲')
  const outlined = { ...work, version: 2, outline: '本机总纲' }
  bookcase.savePosition({ chapterId: localChapter.id, revision: 0, selectionStart: 2, selectionEnd: 3, scrollTop: 0 })
  const changed = structuredClone(work)
  changed.volumes.reverse()
  changed.volumes[0].chapters.push(changed.volumes[1].chapters.shift())
  changed.volumes[0].chapters[0].body = '从另一端送来的新稿。'
  changed.title = '南埠夜航·回潮'

  const before = dav.binding(directory, work.id)
  assert.equal(dav.apply(directory, '已过时的本机快照', changed, '"v2"', 2), false)
  const expected = JSON.stringify(readSnapshot(JSON.stringify(outlined), work.id))
  assert.throws(() => dav.apply(directory, expected, { ...work, volumes: [work.volumes[0]] }, '"删卷"', 2), /缺少/u)
  assert.throws(() => dav.apply(directory, expected, collision, '"冲突"', 2), /UNIQUE/u)
  assert.deepEqual(dav.snapshot(work.id), outlined)
  assert.deepEqual(dav.binding(directory, work.id), before)

  assert.equal(dav.apply(directory, expected, changed, '"v2"', 2), true)
  assert.deepEqual(dav.snapshot(work.id), { ...changed, version: 2, outline: '本机总纲' })
  assert.equal(dav.binding(directory, work.id).base, JSON.stringify(changed))
  assert.equal(dav.binding('目录乙的绑定', work.id).base, JSON.stringify(work))
  const history = bookcase.chapterHistory(localChapter.id)
  assert.equal(history.current.revision, 1)
  assert.deepEqual(history.current.position, { selectionStart: 2, selectionEnd: 3, scrollTop: 0 })
  assert.equal(bookcase.readChapterVersion(localChapter.id, history.versions[0].id), localChapter.body)
  assert.equal(history.versions[0].localOnly, true)
  bookcase.shareChapterVersion(localChapter.id, history.versions[0].id)
  assert.equal(dav.snapshot(work.id).history[0].id, history.versions[0].id)
  assert.equal(db.prepare('SELECT body FROM work_outlines WHERE owner_id = ?').get(work.id).body, '本机总纲')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM writing_records').get().n, 0)
})

test('S4a 旧快照和在途回执保全大纲，空文本则作为明确清空参与比较', () => {
  const old = snapshot(volume('回潮', section('渡口', '正文')))
  const current = { ...old, version: 2, outline: '北岸归船' }
  const remote = { ...old, title: '改动书名' }
  const newBase = syncVersion(current)
  const binding = { base: newBase.json, etag: '"base"', syncedAt: 1, pending: null }
  const fresh = (work) => ({ ...syncVersion(readSnapshot(JSON.stringify(work), work.id)), etag: '"latest"' })
  const merged = decide('local', fresh(current), fresh(remote), binding)
  assert.equal(merged.direction, 'merge')
  assert.deepEqual(merged.target.work, { ...current, title: '改动书名' })
  const cleared = { ...current, outline: '' }
  assert.equal(decide('local', fresh(current), fresh(cleared), binding).direction, 'download')
  assert.equal(readSnapshot(JSON.stringify(cleared), old.id).outline, '')
  for (const invalid of [{ ...current, version: 1 }, { ...current, outline: null }, { ...current, outline: '\ud800' },
    { ...current, outline: '上段\r\n下段' }, { ...current, outline: '含\0空字节' }]) {
    assert.throws(() => readSnapshot(JSON.stringify(invalid), old.id), /本机稿保持原样/u)
  }
  const oldBinding = { ...binding, base: JSON.stringify(old), pending: JSON.stringify([null, JSON.stringify(old), '"base"']) }
  assert.deepEqual(decide('local', fresh(current), fresh(old), oldBinding), { direction: 'none', dirty: true })
})

test('S4a 按稳定归属合并独立大纲，章纲分歧保留两稿及底稿且不修订正文', (t) => {
  const { bookcase } = library(t)
  const baseline = snapshot(volume('回潮', section('渡口', '潮水打湿了缆绳。'), section('借灯', '灯留在北岸。')), volume('归航'))
  baseline.version = 2
  const [firstVolume] = baseline.volumes, [chapter] = firstVolume.chapters
  chapter.outline = '底稿章纲'
  const versions = (work) => syncVersion(readSnapshot(JSON.stringify(work), work.id))
  const base = versions(baseline)
  assert.equal(bookcase.webdav.apply('目录', undefined, base.work, '"base"', 1), true)
  const before = bookcase.chapterHistory(chapter.id)
  const owner = { workId: baseline.id, volumeId: firstVolume.id, chapterId: chapter.id }
  assert.deepEqual(bookcase.saveOutline({ ...owner, level: 'chapter', body: '本机章纲', revision: 1 }), { kind: 'saved', revision: 2 })
  bookcase.saveOutline({ ...owner, level: 'work', body: '本机总纲', revision: 0 })
  const local = syncVersion(bookcase.webdav.snapshot(baseline.id))
  const alternative = structuredClone(baseline)
  alternative.volumes[0].outline = '远端卷纲'
  alternative.volumes[0].chapters[0].outline = '远端章纲'
  alternative.volumes[0].chapters[1].title = '借青灯'
  const remote = { ...versions(alternative), etag: '"remote"' }
  const decision = decide('local', local, remote, { base: base.json, etag: '"base"', syncedAt: 1, pending: null })
  assert.equal(decision.direction, 'paused')
  const key = `chapter:${chapter.id}:outline`
  assert.deepEqual(decision.review.items, [{ id: key, field: '章纲', title: '渡口', kind: 'outline',
    base: '底稿章纲', local: '本机章纲', remote: '远端章纲', pending: undefined }])
  const final = resolved(decision.review, { [key]: { side: 'manual', body: '合并章纲' } })
  assert.equal(bookcase.webdav.apply('目录', local.json, final.work, remote.etag, 2), true)
  assert.equal(bookcase.readOutline({ ...owner, level: 'work' }).body, '本机总纲')
  assert.equal(bookcase.readOutline({ ...owner, level: 'volume' }).body, '远端卷纲')
  assert.deepEqual(bookcase.readOutline({ ...owner, level: 'chapter' }), { body: '合并章纲', revision: 3 })
  assert.equal(bookcase.readChapter(firstVolume.chapters[1].id).chapterTitle, '借青灯')
  assert.deepEqual(bookcase.chapterHistory(chapter.id), before)
})

test('S3 独立字段、同值与同位置新增保全，互换本机和远端得到同一快照', () => {
  const base = snapshot(volume('回潮', section('借灯', '初稿'), section('渡口', '潮退')))
  const left = structuredClone(base)
  const right = structuredClone(base)
  const [a, b] = [section('西边新章', '桨声'), section('东边新章', '灯影')].sort((x, y) => x.id < y.id ? -1 : 1)
  left.title = right.title = '南埠夜航·落潮'
  left.volumes[0].chapters[0].title = '借青灯'
  left.volumes[0].chapters[1].body = '潮退以后，渡船靠岸。'
  right.volumes[0].chapters[0].body = '青灯落在湿石阶上。'
  left.volumes[0].chapters.splice(1, 0, b)
  right.volumes[0].chapters.splice(1, 0, a)
  const one = mergeWork(base, left, right)
  const two = mergeWork(base, right, left)
  assert.deepEqual(one.conflicts, [])
  assert.deepEqual(two, one)
  assert.deepEqual(one.work.volumes[0].chapters, [
    { ...base.volumes[0].chapters[0], title: '借青灯', body: '青灯落在湿石阶上。' }, a, b,
    { ...base.volumes[0].chapters[1], body: '潮退以后，渡船靠岸。' },
  ])
  assert.equal(one.work.title, left.title)
})

test('S3 并发重排与同章正文须分别裁决，保留两端新增，禁止删除传播', () => {
  const [a, b, c] = [section('借灯', '共同底稿'), section('渡口', '潮退'), section('归航', '系船')]
  const base = snapshot(volume('回潮', a, b, c))
  const left = structuredClone(base), right = structuredClone(base)
  const x = section('新章甲', '左'), y = section('新章乙', '右')
  left.volumes[0].chapters = [b, x, { ...a, body: '本机词句' }, c]
  right.volumes[0].chapters = [{ ...a, body: '远端词句' }, c, y, b]
  const result = mergeWork(base, left, right)
  const [body, order] = result.conflicts
  assert.equal(body.kind, 'body')
  assert.deepEqual([body.base, body.local, body.remote], ['共同底稿', '本机词句', '远端词句'])
  assert.equal(order.kind, 'order')
  assert.match(order.local, /新章甲/u)
  assert.match(order.remote, /新章乙/u)
  const { work } = mergeWork(base, left, right, { [body.id]: { side: 'manual', body: '自己合稿\r\n下一行' }, [order.id]: { side: 'remote' } })
  const merged = work.volumes[0].chapters
  assert.deepEqual(merged.filter(({ id }) => [a.id, b.id, c.id].includes(id)).map(({ id }) => id), [a.id, c.id, b.id])
  assert.deepEqual(new Set(merged.map(({ id }) => id)), new Set([a.id, b.id, c.id, x.id, y.id]))
  assert.equal(merged[0].body, '自己合稿\n下一行')
  left.volumes[0].chapters.pop()
  assert.match(mergeWork(base, left, right).paused, /缺少共同底稿/u)
})

test('S3 正文回执补记能区分继续写入与重叠，拒绝伪造旧标签及缺少共同稿的上传', () => {
  const base = snapshot(volume('回潮', section('借灯', '共同底稿'), section('渡口', '潮退')))
  const left = structuredClone(base), right = structuredClone(base)
  left.volumes[0].chapters[0].body = '先写在本机'
  right.volumes[0].chapters[1].body = '另一端先改这里'
  const current = syncVersion(left)
  const remote = { ...syncVersion(right), etag: '"远端"' }
  const binding = { base: JSON.stringify(base), etag: '"版本一"', syncedAt: 1, pending: null }
  const { target } = decide('local', current, remote, binding)
  const attempt = staged(binding, current, target, remote)
  const receipt = { ...target, etag: '"已上传"' }
  assert.equal(decide('local', current, receipt, attempt).direction, 'download')
  const later = structuredClone(left)
  later.volumes[0].chapters[0].body = '传输时又写一段'
  const continued = decide('local', syncVersion(later), receipt, attempt)
  assert.equal(continued.direction, 'download')
  assert.deepEqual(continued.target.work.volumes[0].chapters.map(({ body }) => body), ['传输时又写一段', '另一端先改这里'])
  later.volumes[0].chapters[1].body = '传输时也改了渡口'
  const overlapping = decide('local', syncVersion(later), receipt, attempt)
  assert.equal(overlapping.review.items[0].title, '渡口')
  assert.throws(() => resolved(overlapping.review), /每处分歧/u)
  assert.throws(() => decide('local', current, { ...receipt, etag: remote.etag }, attempt), /原来的 ETag/u)
  const restored = { base: null, etag: null, syncedAt: null, pending: null }
  assert.equal(decide('local', current, receipt, restored).direction, 'paused')
  assert.equal(decide('local', receipt, receipt, restored).direction, 'none')
  assert.equal(decide('local', current, undefined, restored).direction, 'paused')
  assert.equal(decide('local', current, undefined, staged(undefined, current, current)).direction, 'upload')
})

test('S3 丢回执后远端主动改回旧句时停在正文裁决，独立改动继续合并', () => {
  const base = snapshot(volume('回潮', section('借灯', '把青灯留在北岸。'), section('渡口', '潮退。')))
  const old = { ...syncVersion(base), etag: '"旧内容"' }
  const binding = { base: old.json, etag: old.etag, syncedAt: 1, pending: null }
  const [borrowed, ferry] = base.volumes[0].chapters
  const sent = structuredClone(base)
  sent.volumes[0].chapters[0].body = '把青灯带上船。'
  const sentVersion = syncVersion(sent)
  const attempt = staged(binding, sentVersion, sentVersion, old)
  const local = structuredClone(sent)
  local.volumes[0].chapters[0].body += '船娘说再等一会。'
  local.volumes[0].chapters[1].title = '南渡口'
  const server = structuredClone(sent)
  server.volumes[0].chapters[0].body = borrowed.body
  server.volumes[0].chapters[1].body = '潮退，报出船名。'
  const current = syncVersion(local)
  const remote = { ...syncVersion(server), etag: '"主动改回后"' }

  for (const latest of [remote, old]) {
    const decision = decide('local', current, latest, attempt)
    assert.equal(decision.direction, 'paused')
    assert.equal(decision.pending.json, sentVersion.json)
    assert.equal(decision.review.items.length, 1)
    const [item] = decision.review.items
    assert.equal(item.id, `chapter:${borrowed.id}:body`)
    assert.deepEqual([item.base, item.local, item.remote, item.pending],
      [borrowed.body, local.volumes[0].chapters[0].body, borrowed.body, sent.volumes[0].chapters[0].body])
    const result = resolved(decision.review, { [item.id]: { side: 'remote' } })
    assert.deepEqual(result.work.volumes[0].chapters, [borrowed, { ...ferry, title: '南渡口', body: latest.work.volumes[0].chapters[1].body }])
  }

  // 明确收到 412 时退回旧绑定，独立的本机正文和远端正文照常合并。
  assert.equal(decide('local', current, remote, binding).direction, 'merge')
  // 远端保留了待确认的正文，后来仅修改其他字段，预览直接合并新字段。
  server.volumes[0].chapters[0].body = sent.volumes[0].chapters[0].body
  const unrelatedLocal = structuredClone(local)
  unrelatedLocal.volumes[0].chapters[0].body = sent.volumes[0].chapters[0].body
  const updated = { ...syncVersion(server), etag: '"新字段"' }
  const independent = decide('local', syncVersion(unrelatedLocal), updated, attempt)
  assert.equal(independent.direction, 'merge')
  assert.equal(independent.target.work.volumes[0].chapters[1].title, '南渡口')
  assert.equal(independent.target.work.volumes[0].chapters[1].body, '潮退，报出船名。')
  // 旧版只保存上传正文时，仍保留待确认稿并可裁决。
  assert.equal(decide('local', current, remote, { ...binding, pending: sentVersion.json }).review.items[0].pending,
    sent.volumes[0].chapters[0].body)
})

test('S3 悬而未决的首次上传和目录回调可以裁决，保留各端独立新增', () => {
  const base = snapshot(volume('回潮', section('借灯', '初稿'), section('渡口', '潮退'), section('还灯', '系船')))
  const original = { ...syncVersion(base), etag: '"原顺序"' }
  const [a, b, c] = base.volumes[0].chapters
  const extra = section('新章', '船夫问路。')
  const sent = structuredClone(base)
  sent.volumes[0].chapters = [b, a, c]
  const local = syncVersion(sent)
  const currentRemote = structuredClone(base)
  currentRemote.volumes[0].chapters.push(extra)
  const remote = { ...syncVersion(currentRemote), etag: '"新顺序"' }
  const bound = staged({ base: original.json, etag: original.etag, syncedAt: 1, pending: null }, local, local, original)
  const review = decide('local', local, remote, bound).review
  assert.equal(review.items[0].field, '章节顺序')
  assert.match(review.items[0].pending, /^1\. 渡口\n2\. 借灯/u)
  assert.deepEqual(resolved(review, { [review.items[0].id]: { side: 'remote' } }).work.volumes[0].chapters, [a, b, c, extra])

  currentRemote.volumes[0].chapters[0] = { ...a, body: '远端过渡稿。' }
  const first = decide('local', syncVersion(base), { ...syncVersion(currentRemote), etag: '"首次"' },
    staged(undefined, original, original))
  assert.equal(first.direction, 'paused')
  assert.equal(first.review.base, undefined)
  const [body] = first.review.items
  const selected = resolved(first.review, { [body.id]: { side: 'remote' } })
  assert.deepEqual(selected.work, currentRemote)
})

test('S3 schema 10 保留共同稿，分歧只存一份，本机正文与新基准一起落库或回滚', (t) => {
  const { db, bookcase } = library(t)
  const base = snapshot(volume('回潮', section('借灯', '共同底稿')))
  const original = syncVersion(base)
  const dav = bookcase.webdav
  const directory = '受控目录'
  dav.apply(directory, undefined, base, '"初稿"', 1)
  removeV33Schema(db)
  db.exec(`DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
    DROP TABLE world_source_evidence; DROP TABLE world_tombstones;
    DROP TABLE character_webdav_occurrences; DROP TABLE webdav_divergences; PRAGMA user_version = 10`)
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(inspectLibrary(db).legacy, false)
  assert.equal(dav.binding(directory, base.id).base, original.json)
  const left = structuredClone(base), right = structuredClone(base)
  left.volumes[0].chapters[0].body = '本机改稿'
  right.volumes[0].chapters[0].body = '远端改稿'
  const [leftJson, rightJson] = [JSON.stringify(left), JSON.stringify(right)]
  for (let i = 0; i < 2; i++) dav.preserve('同一分歧', directory, base.id, base.title, leftJson, rightJson, original.json)
  assert.equal(dav.copies(base.id).length, 1)
  assert.deepEqual(dav.copy('同一分歧'), { base: original.json, local: leftJson, remote: rightJson })
  const before = dav.binding(directory, base.id)
  dav.startUpload(directory, base.id, '待确认上传')
  db.exec(`CREATE TRIGGER break_sync BEFORE UPDATE OF base ON webdav_works BEGIN SELECT RAISE(ABORT, '暂不落基准'); END`)
  assert.throws(() => dav.apply(directory, original.json, left, '"远端"', 2, rightJson), /暂不落基准/u)
  assert.deepEqual(dav.snapshot(base.id), base)
  assert.deepEqual(dav.binding(directory, base.id), { ...before, pending: '待确认上传' })
  db.exec('DROP TRIGGER break_sync')
  assert.equal(dav.apply(directory, original.json, left, '"远端"', 2, rightJson), true)
  assert.deepEqual(dav.snapshot(base.id), left)
  assert.deepEqual(dav.binding(directory, base.id), { base: rightJson, etag: '"远端"', pending: null, syncedAt: 2 })
})

test('S4b 沿作品、人物和记录 ID 落库，异稿定位保守，应用失误回滚并保全旧库', (t) => {
  const source = library(t)
  const target = library(t)
  const mention = '等沈先生回来，这盏灯才有人收。'
  const appearance = '沈砚推开舱门，将一盏青灯放在石阶上。'
  const first = section('借灯', `岸上静着。🌙\n${mention}\n船家守在灯旁。`)
  const second = section('渡口', `潮水退了。\n${appearance}\n客船沿着水面向南。`)
  const base = snapshot(volume('回潮', first, second))
  const workId = base.id
  const src = source.bookcase, dst = target.bookcase
  const sourceDav = src.webdav, targetDav = dst.webdav
  sourceDav.apply('写作目录', undefined, base, '"旧底稿"', 1)
  targetDav.apply('写作目录', undefined, base, '"旧底稿"', 1)
  const person = src.characters.save({ workId, name: '沈砚', aliases: ['沈先生'], notes: '守灯', details: { occupation: '船客' } })
  const sameName = src.characters.save({ workId, name: '沈砚', aliases: ['沈先生'], notes: '北岸掌柜' })
  for (const [chapter, kind, quote] of [[first, 'mention', mention], [second, 'appearance', appearance]]) {
    const start = chapter.body.indexOf(quote)
    const selection = { chapterId: chapter.id, revision: 0, start, end: start + quote.length }
    for (let repeat = 0; repeat < 2; repeat++) src.characters.change({ workId, action: 'register', characterId: person, kind, selection })
  }
  const originalCard = src.characters.read(workId, person)
  removeV33Schema(source.db)
  source.db.exec(`DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
    DROP TABLE world_source_evidence; DROP TABLE world_tombstones;
    DROP TABLE character_webdav_occurrences; PRAGMA user_version = 11`)
  assert.equal(inspectLibrary(source.db).legacy, true)
  upgradeLegacyLibrary(source.db)
  assert.deepEqual(src.characters.read(workId, person), originalCard)
  assert.equal(sourceDav.binding('写作目录', workId).base, JSON.stringify(base))
  const v3 = sourceDav.snapshot(workId)
  assert.equal(v3.version, 3)
  assert.deepEqual(readSnapshot(JSON.stringify(v3), workId), v3)
  assert.ok(v3.characters.occurrences.every(({ evidence }) => /^[0-9a-f]{64}$/u.test(evidence.bodyHash)))
  assert.equal(v3.characters.occurrences.length, 2)
  for (const mutant of [
    (copy) => { copy.version = 2 },
    (copy) => { copy.characters.occurrences[0].evidence.chapterId = randomUUID() },
    (copy) => { copy.characters.occurrences[0].evidence.revision = 7 },
    (copy) => { copy.characters.occurrences[0].characterId = randomUUID() },
    (copy) => { copy.characters.occurrences[0].id = person },
  ]) {
    const copy = structuredClone(v3)
    mutant(copy)
    assert.throws(() => readSnapshot(JSON.stringify(copy), workId), /快照/u)
  }

  // 改稿端已有自己的修订号、前移偏移和歧义引文。
  const shifted = `更早的手记。\n${first.body}`
  const ambiguous = `${second.body}\n${second.body}`
  for (const [chapter, body] of [[first, shifted], [second, ambiguous]]) {
    dst.saveChapter({ chapterId: chapter.id, revision: 0, body })
  }
  const targetLocal = targetDav.snapshot(workId)
  const targetJson = JSON.stringify(targetLocal)
  const merged = mergeWork(base, targetLocal, v3)
  assert.deepEqual(merged.conflicts, [])
  const previous = targetDav.binding('写作目录', workId)
  target.db.exec("CREATE TRIGGER stop_character_commit BEFORE UPDATE OF base ON webdav_works BEGIN SELECT RAISE(ABORT, '暂缓提交'); END")
  assert.throws(() => targetDav.apply('写作目录', targetJson, merged.work, '"新底稿"', 2), /暂缓提交/u)
  assert.deepEqual(targetDav.snapshot(workId), targetLocal)
  assert.deepEqual(targetDav.binding('写作目录', workId), previous)
  target.db.exec('DROP TRIGGER stop_character_commit')
  assert.equal(targetDav.apply('写作目录', targetJson, merged.work, '"新底稿"', 2), true)
  assert.deepEqual(targetDav.snapshot(workId), merged.work)
  assert.deepEqual(dst.characters.list(workId).map(({ id }) => id).sort(), [person, sameName].sort())
  assert.throws(() => dst.characters.read(dst.listWorks()[0].id === workId ? randomUUID() : dst.listWorks()[0].id, person), /不属于/u)
  const [located, pending] = dst.characters.read(workId, person).occurrences
  assert.deepEqual(located.location, { chapterId: first.id, start: shifted.indexOf(mention), end: shifted.indexOf(mention) + mention.length, revision: 1 })
  assert.equal(pending.location, null)
  assert.equal(pending.quote, appearance)
  const reselected = ambiguous.lastIndexOf(appearance)
  dst.characters.change({ action: 'reselect', workId, id: pending.id,
    selection: { chapterId: second.id, start: reselected, end: reselected + appearance.length, revision: 1 } })
  dst.characters.change({ action: 'correct', workId, id: pending.id, characterId: sameName, kind: 'mention' })
  assert.equal(dst.characters.read(workId, sameName).occurrences[0].location.start, reselected)
  assert.notEqual(targetDav.snapshot(workId).characters.occurrences.find(({ id }) => id === pending.id).evidence.bodyHash,
    v3.characters.occurrences.find(({ id }) => id === pending.id).evidence.bodyHash)
  dst.characters.change({ action: 'remove', workId, id: pending.id })
  assert.deepEqual(targetDav.snapshot(workId).characters.occurrences.find(({ id }) => id === pending.id), { id: pending.id, deleted: true })
  assert.equal(dst.readChapter(second.id).body, ambiguous)
})

test('S4b 旧共同稿保全资料，设定与出处分歧和解除归属可逐项裁决', (t) => {
  const { bookcase } = library(t)
  const old = snapshot(volume('回潮', section('借灯', '近岸借灯。沈先生就站在窗边。远处又响起潮声。')))
  const chapter = old.volumes[0].chapters[0]
  const workId = old.id
  bookcase.webdav.apply('写作目录', undefined, old, '"旧"', 1)
  const characterId = bookcase.characters.save({ workId, name: '沈砚', aliases: [], notes: '旧设定', details: { habits: '守夜', gender: '男' } })
  const register = (start, end) => bookcase.characters.change({ workId, action: 'register', characterId, kind: 'mention',
    selection: { chapterId: chapter.id, revision: 0, start, end } })
  register(0, 5)
  register(5, 12)
  const base = bookcase.webdav.snapshot(workId)
  const initial = syncVersion(base)
  const oldBinding = { base: JSON.stringify(old), etag: '"旧"', syncedAt: 1, pending: null }
  const renamed = { ...old, title: '回潮手记' }
  const legacyResult = decide('local', initial, { ...syncVersion(renamed), etag: '"远端改名"' }, oldBinding)
  assert.equal(legacyResult.direction, 'merge')
  assert.deepEqual(legacyResult.target.work.characters, base.characters)
  const missingResult = mergeWork(base, renamed, old)
  assert.deepEqual(missingResult.work.characters, base.characters)

  const left = structuredClone(base), right = structuredClone(base)
  const [removed, reselected] = base.characters.occurrences
  left.characters.people[0].details.habits = '本机守灯'
  right.characters.people[0].details.habits = '远端观潮'
  left.characters.people[0].details.occupation = '船客'
  right.characters.people[0].notes = '作者补充'
  left.characters.occurrences[0] = { id: removed.id, deleted: true }
  right.characters.occurrences[0].kind = 'appearance'
  left.characters.occurrences[1].evidence = removed.evidence
  right.characters.occurrences[1].evidence = { ...reselected.evidence, quote: '夜'.repeat(reselected.evidence.quote.length) }
  const versions = (work) => syncVersion(readSnapshot(JSON.stringify(work), work.id))
  const binding = { base: initial.json, etag: '"共同"', syncedAt: 1, pending: null }
  const paused = decide('local', versions(left), { ...versions(right), etag: '"更新"' }, binding)
  assert.equal(paused.direction, 'paused')
  const ids = [`character:${characterId}:habits`, `occurrence:${removed.id}`, `occurrence:${reselected.id}:evidence`]
  assert.deepEqual(paused.review.items.map(({ id }) => id), ids)
  assert.equal(paused.review.items[1].local, '已解除归属')
  assert.match(paused.review.items[1].remote, /出场/u)
  const selected = resolved(paused.review, Object.fromEntries(ids.map((id) => [id, { side: 'local' }])))
  assert.deepEqual(selected.work.characters.people[0].details, { gender: '男', habits: '本机守灯', occupation: '船客' })
  assert.equal(selected.work.characters.people[0].notes, '作者补充')
  assert.deepEqual(selected.work.characters.occurrences, left.characters.occurrences)
  assert.deepEqual(mergeWork(selected.work, selected.work, selected.work).work, selected.work)
})

test('S4b 异稿选区对齐表覆盖首尾镜像、重复支持和编辑边界', () => {
  for (const { name, previous, current, start, end, expected } of characterAnchorCases) {
    assert.equal(projectCharacterSelection(previous, current, start, end) ?? -1, expected, name)
  }
})

test('S4b Windows 本机已有记录只沿完整章边或可核对的原版恢复', (t) => {
  const { bookcase } = library(t)
  for (const row of characterAnchorCases.filter(({ name }) => /照抄|镜像|远处支持|只重复|章内前插/u.test(name))) {
    const chapter = section('借灯', row.previous)
    const work = snapshot(volume('回潮', chapter))
    assert.equal(bookcase.webdav.apply('受控目录', undefined, work, '"原稿"', 1), true)
    const id = bookcase.characters.save({ workId: work.id, name: '沈砚', aliases: [], notes: '' })
    bookcase.characters.change({ workId: work.id, action: 'register', characterId: id, kind: 'mention',
      selection: { chapterId: chapter.id, revision: 0, start: row.start, end: row.end } })
    const versionId = bookcase.retainVersion({ chapterId: chapter.id, revision: 0 }).version.id
    assert.equal(bookcase.saveChapter({ chapterId: chapter.id, revision: 0, body: row.current }).kind, 'saved')
    const [pending] = bookcase.characters.read(work.id, id).occurrences
    assert.equal(pending.location, null, row.name)
    assert.equal(pending.quote, row.previous.slice(row.start, row.end))
    assert.equal(bookcase.rollbackChapter({ chapterId: chapter.id, revision: 1, versionId }).kind, 'saved')
    const [restored] = bookcase.characters.read(work.id, id).occurrences
    assert.equal(restored.id, pending.id)
    assert.deepEqual(restored.location, { chapterId: chapter.id, revision: 2, start: row.start, end: row.end }, row.name)
  }
})

test('S4b 三轮短标记异稿合并、旧错位撤销和原版恢复保留原记录', (t) => {
  for (const marker of ['', '节', '【北】', '【转入北仓】', '旧仓分节记号在此，原封照录后清点第二遍']) {
    const { previous, current, start, copyStart } = shortMarkerCopy(marker)
    const origin = library(t), target = library(t)
    const chapter = section('借灯', previous)
    const base = snapshot(volume('回潮', chapter))
    const baseJson = JSON.stringify(base)
    const destination = '受控目录'
    for (const { bookcase } of [origin, target]) bookcase.webdav.apply(destination, undefined, base, '"原稿"', 1)
    const characterId = origin.bookcase.characters.save({ workId: base.id, name: '沈砚', aliases: [], notes: '' })
    origin.bookcase.characters.change({ workId: base.id, action: 'register', characterId, kind: 'mention',
      selection: { chapterId: chapter.id, revision: 0, start, end: start + copiedQuote.length } })
    const recorded = origin.bookcase.webdav.snapshot(base.id)
    const { id } = recorded.characters.occurrences[0]
    const { bookcase, db } = target
    const versionId = bookcase.retainVersion({ chapterId: chapter.id, revision: 0 }).version.id
    assert.equal(bookcase.saveChapter({ chapterId: chapter.id, revision: 0, body: current }).kind, 'saved')
    const local = bookcase.webdav.snapshot(base.id)
    const merged = mergeWork(base, local, recorded)
    assert.deepEqual(merged.conflicts, [])
    assert.equal(bookcase.webdav.apply(destination, JSON.stringify(local), merged.work, '"合并"', 2, baseJson), true)
    const read = () => bookcase.characters.read(base.id, characterId).occurrences[0]
    assert.equal(read().location, null, marker)
    assert.equal(read().quote, copiedQuote)
    assert.equal(read().id, id)
    if (marker === '【转入北仓】') {
      db.prepare('UPDATE character_occurrences SET selection_start=?,selection_end=? WHERE id=?')
        .run(copyStart, copyStart + copiedQuote.length, id)
      db.prepare('UPDATE character_webdav_occurrences SET located=1 WHERE id=?').run(id)
      assert.equal(read().location.start, copyStart)
      removeV33Schema(db)
      db.exec(`DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
        DROP TABLE world_source_evidence; DROP TABLE world_tombstones; PRAGMA user_version = 14`)
      assert.equal(inspectLibrary(db).legacy, true)
      upgradeLegacyLibrary(db)
      assert.equal(read().location, null)
      assert.equal(read().quote, copiedQuote)
      assert.equal(bookcase.readChapter(chapter.id).body, current)
    }
    assert.equal(bookcase.rollbackChapter({ chapterId: chapter.id, revision: 1, versionId }).kind, 'saved')
    assert.deepEqual(read().location, { chapterId: chapter.id, revision: 2, start, end: start + copiedQuote.length }, marker)
    assert.equal(read().id, id)
  }
})

test('S4b 异稿合并拒绝两轮章末照抄，升级复核两轮旧错位并保留真正前插', (t) => {
  const origin = library(t), copy = library(t), sameTail = library(t), shifted = library(t), fresh = library(t), already = library(t)
  const originalChapter = section('借灯', originalManuscript)
  const base = snapshot(volume('回潮', originalChapter))
  const workId = base.id, chapterId = originalChapter.id, directory = '受控目录'
  const baseJson = JSON.stringify(base)
  for (const { bookcase } of [origin, copy, sameTail, shifted, already]) bookcase.webdav.apply(directory, undefined, base, '"旧"', 1)
  const source = origin.bookcase
  const characterId = source.characters.save({ workId, name: '沈砚', aliases: ['沈先生'], notes: '' })
  source.characters.change({ workId, action: 'register', characterId, kind: 'mention',
    selection: { chapterId, revision: 0, start: originalStart, end: originalStart + copiedQuote.length } })
  const recorded = source.webdav.snapshot(workId)
  const { id, evidence } = recorded.characters.occurrences[0]
  assert.equal(copyStart, 940)
  assert.equal(copiedManuscript.slice(copyStart - evidence.before.length, copyStart + copiedQuote.length + evidence.after.length),
    evidence.before + copiedQuote + evidence.after)
  const beforePrefix = '潮记。\n'
  const newStart = originalStart + beforePrefix.length
  for (const [{ bookcase }, body, location] of [
    [copy, copiedManuscript, null],
    [sameTail, copiedTail, null],
    [shifted, beforePrefix + originalManuscript, { chapterId, revision: 1, start: newStart, end: newStart + copiedQuote.length }],
  ]) {
    bookcase.saveChapter({ chapterId, body, revision: 0 })
    const local = bookcase.webdav.snapshot(workId)
    const merged = mergeWork(base, local, recorded)
    assert.deepEqual(merged.conflicts, [])
    assert.equal(bookcase.webdav.apply(directory, JSON.stringify(local), merged.work, '"新"', 2, baseJson), true)
    const [item] = bookcase.characters.read(workId, characterId).occurrences
    assert.equal(item.id, id)
    assert.equal(item.quote, copiedQuote)
    assert.deepEqual(item.location, location)
    assert.equal(bookcase.readChapter(chapterId).body, body)
  }

  const received = copy.bookcase.webdav.snapshot(workId)
  assert.equal(fresh.bookcase.webdav.apply(directory, undefined, received, '"无原版"', 1), true)
  assert.equal(fresh.bookcase.characters.read(workId, characterId).occurrences[0].location, null)

  const alreadyDav = already.bookcase.webdav
  assert.equal(alreadyDav.apply(directory, baseJson, recorded, '"收录"', 2), true)
  assert.equal(already.bookcase.characters.read(workId, characterId).occurrences[0].location.start, originalStart)
  assert.equal(alreadyDav.apply(directory, JSON.stringify(recorded), sameTail.bookcase.webdav.snapshot(workId), '"改稿"', 3), true)
  assert.equal(already.bookcase.characters.read(workId, characterId).occurrences[0].location, null)

  // 重建两轮已保存的错位。保留可按原版复证的移位。
  for (const entry of [copy, sameTail]) {
    entry.db.prepare('UPDATE character_occurrences SET selection_start = ?, selection_end = ?, context_after = ? WHERE id = ?')
      .run(copyStart, copyStart + copiedQuote.length, '旧候选本机上下文', id)
    entry.db.prepare('UPDATE character_webdav_occurrences SET located = 1 WHERE id = ?').run(id)
    assert.equal(entry.bookcase.characters.read(workId, characterId).occurrences[0].location.start, copyStart)
  }
  for (const [entry, version] of [[copy, 12], [sameTail, 13], [shifted, 13]]) {
    removeV33Schema(entry.db)
    entry.db.exec(`DROP TABLE ai_workflows; DROP TABLE story_sandboxes; DROP TABLE style_profiles; DROP TABLE review_decisions; DROP TABLE secret_records; DROP TABLE continuity_facts; DROP TABLE plot_records; DROP TABLE scene_sync_evidence; DROP TABLE idea_departures; DROP TABLE chapter_version_shares; DROP TABLE synced_chapter_versions; DROP TABLE knowledge_decisions; DROP TABLE chapter_summaries;
      DROP TABLE world_source_evidence; DROP TABLE world_tombstones`)
    entry.db.pragma(`user_version = ${version}`)
    assert.equal(inspectLibrary(entry.db).legacy, true)
    upgradeLegacyLibrary(entry.db)
    assert.equal(inspectLibrary(entry.db).legacy, false)
    assert.equal(entry.bookcase.webdav.binding(directory, workId).base, baseJson)
  }
  for (const entry of [copy, sameTail]) {
    const [pending] = entry.bookcase.characters.read(workId, characterId).occurrences
    assert.equal(pending.location, null)
    assert.deepEqual({ quote: pending.quote, before: pending.before, after: pending.after },
      { quote: evidence.quote, before: evidence.before, after: evidence.after })
  }
  assert.equal(shifted.bookcase.characters.read(workId, characterId).occurrences[0].location.start, newStart)
  assert.equal(shifted.bookcase.saveChapter({ chapterId, body: originalManuscript, revision: 1 }).kind, 'saved')
  assert.equal(shifted.bookcase.characters.read(workId, characterId).occurrences[0].location.start, originalStart)
  const { chapterFlow: _chapterFlow, ...legacyReceived } = received
  assert.deepEqual(copy.bookcase.webdav.snapshot(workId), { ...legacyReceived, version: 8 })
  copy.bookcase.characters.change({ workId, action: 'reselect', id,
    selection: { chapterId, revision: 1, start: originalStart, end: originalStart + replacement.length } })
  const [confirmed] = copy.bookcase.characters.read(workId, characterId).occurrences
  assert.equal(confirmed.id, id)
  assert.equal(confirmed.quote, replacement)
  assert.equal(confirmed.location.start, originalStart)
})
