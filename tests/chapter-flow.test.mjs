import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { bodyDigest, chapterSources, receivedAnchor } from '../src/main/text-anchor.ts'
import { activeChapters, cutPreview, joinChapters, replaySave, replaySentences, restoreReplaySentence, splitAt, suggestedCuts } from '../src/shared/chapter-flow.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { removeChapterFlowSchema } from './legacy-review-schema.mjs'

const leftText = '上游吹来了风。\n\n潮水又涨。\n\n'
const rightText = '北岸木梁下藏着旧铜钥匙。\n\n潮水又涨。\n\n灯已经亮了。'
const uniqueQuote = '北岸木梁下藏着旧铜钥匙。'
const sameQuote = '潮水又涨。'
const connection = '合成连接'

function fixture(t) {
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  t.after(() => library.close())
  return { db, library }
}

function example() {
  const chapter = { id: randomUUID(), title: '渡口', body: leftText + rightText }
  const evidence = (quote, from = 0) => {
    const start = chapter.body.indexOf(quote, from)
    const end = start + quote.length
    return { chapterId: chapter.id, start, end, quote, before: chapter.body.slice(Math.max(0, start - 32), start),
      after: chapter.body.slice(end, end + 32), bodyHash: bodyDigest(chapter.body), unique: chapter.body.indexOf(quote, start + 1) < 0 }
  }
  const entry = { id: randomUUID(), kind: 'item', name: '旧铜钥匙', aliases: [], description: '第一回出现。' }
  const unique = { id: randomUUID(), entryId: entry.id, evidence: evidence(uniqueQuote) }
  const repeated = { id: randomUUID(), entryId: entry.id, evidence: evidence(sameQuote, leftText.length) }
  const scene = { id: randomUUID(), chapterId: chapter.id, title: '发现铜钥匙', place: '', viewpoint: '', goal: '', conflict: '',
    outcome: '', characterIds: [], evidence: evidence(uniqueQuote) }
  const work = { version: 7, id: randomUUID(), title: '潮灯', volumes: [{ id: randomUUID(), title: '回潮卷', chapters: [chapter] }],
    world: { entries: [entry], references: [], sources: [unique, repeated] },
    planning: { plan: null, ideas: [], scenes: [scene], progress: [] } }
  return { work: readSnapshot(JSON.stringify(work), work.id), chapter, entry, unique, repeated, scene }
}

function apply(book, snapshot, tag) {
  const current = book.webdav.snapshot(snapshot.id)
  assert.ok(book.webdav.apply(connection, current && JSON.stringify(current), snapshot, tag, 100))
  return book.webdav.snapshot(snapshot.id)
}

test('两个可听读断点、拆并留版和出处移动在两份独立书库交接', (t) => {
  const { work, chapter, entry, unique, repeated, scene } = example()
  const { library: windows } = fixture(t), { library: phone } = fixture(t)
  const base = apply(windows, work, '"共同"')
  apply(phone, base, '"共同"')
  assert.deepEqual(splitAt(chapter.body, leftText.length), [leftText, rightText])
  const [first, second] = suggestedCuts(chapter.body, leftText.length)
  assert.equal(first, leftText.length)
  assert.notEqual(first, second)
  assert.equal(cutPreview(...splitAt(chapter.body, first)).after, uniqueQuote)
  assert.deepEqual(windows.webdav.snapshot(work.id), base)
  const rightId = randomUUID()
  const split = { id: randomUUID(), kind: 'split', chapterId: chapter.id, revision: windows.readChapter(chapter.id).revision,
    body: chapter.body, title: chapter.title, offset: first, rightId, rightTitle: '渡口续章' }
  assert.throws(() => windows.cutChapter(work.id, { ...split, body: chapter.body + '过期试切稿。' }), /正文或目录已经变化/u)
  assert.deepEqual(windows.webdav.snapshot(work.id), base)
  assert.equal(windows.cutChapter(work.id, split), chapter.id)
  assert.equal(windows.cutChapter(work.id, split), chapter.id)
  const splitWork = windows.webdav.snapshot(work.id)
  assert.deepEqual(activeChapters(splitWork).map(({ id, title, body }) => [id, title, body]),
    [[chapter.id, chapter.title, leftText], [rightId, split.rightTitle, rightText]])
  assert.equal(splitWork.history.find(({ chapterId }) => chapterId === chapter.id).body, chapter.body)
  const firstHandoff = mergeWork(base, splitWork, phone.webdav.snapshot(work.id))
  assert.equal(firstHandoff.paused, undefined)
  assert.deepEqual(firstHandoff.conflicts, [])
  const phoneSplit = apply(phone, firstHandoff.work, '"拆章"')
  const read = (library, id) => library.world.read(work.id, entry.id).sources.find((source) => source.id === id)
  const moved = read(phone, unique.id)
  assert.equal(moved.chapterId, rightId)
  assert.equal(phone.readChapter(rightId).body.slice(moved.location.start, moved.location.end), uniqueQuote)
  assert.equal(read(phone, repeated.id).location, null)
  assert.equal(phoneSplit.planning.scenes.find(({ id }) => id === scene.id).chapterId, rightId)
  const merge = { id: randomUUID(), kind: 'merge', chapterId: rightId, revision: phone.readChapter(rightId).revision,
    body: rightText, title: split.rightTitle, neighborId: chapter.id, neighborTitle: chapter.title, neighborBody: leftText }
  assert.equal(phone.cutChapter(work.id, merge), chapter.id)
  assert.equal(phone.cutChapter(work.id, merge), chapter.id)
  const merged = phone.webdav.snapshot(work.id)
  assert.equal(merged.version, 23)
  assert.equal(readSnapshot(JSON.stringify(merged), work.id).version, 23)
  const secondHandoff = mergeWork(phoneSplit, windows.webdav.snapshot(work.id), merged)
  assert.equal(secondHandoff.paused, undefined)
  assert.deepEqual(secondHandoff.conflicts, [])
  const received = apply(windows, secondHandoff.work, '"合章"')
  assert.deepEqual(activeChapters(received).map(({ id, body }) => [id, body]), [[chapter.id, joinChapters(leftText, rightText).body]])
  assert.throws(() => windows.readChapter(rightId), /章节不存在/u)
  assert.equal(windows.reviewManuscript(work.id).chapters.length, 1)
  assert.equal(read(windows, unique.id).location.chapterId, chapter.id)
  assert.equal(read(windows, repeated.id).location, null)
  const kept = received.chapterFlow.find(({ id }) => id === merge.id)
  assert.deepEqual(kept.versions.map((id) => received.history.find((version) => version.id === id).body), [leftText, rightText])
  assert.ok(received.chapterFlow.find(({ id }) => id === split.id).pending.some(({ recordId }) => recordId === repeated.id))
  const fork = structuredClone(phoneSplit)
  fork.volumes[0].chapters[1].body += '远端另改一稿。'
  assert.match(mergeWork(phoneSplit, fork, merged).paused, /独立改稿/u)
})

test('同章不同时段的保存回放跨库提交，按上下文仅取回选中句', (t) => {
  const { work, chapter } = example()
  const { library: left } = fixture(t), { library: right } = fixture(t)
  const start = '锚点照着旧船。删掉甲句。删掉乙句。后侧仍有位置。'
  const current = '锚点照着旧船。后侧仍有位置。'
  work.volumes[0].chapters[0].body = start
  delete work.world
  delete work.planning
  work.version = 1
  const base = apply(left, work, '"初稿"')
  apply(right, base, '"初稿"')
  const save = (body, time) => left.saveChapter({ chapterId: chapter.id, body, revision: left.readChapter(chapter.id).revision }, new Date(time))
  assert.equal(save(current, '2026-11-30T09:00:00+08:00').kind, 'saved')
  assert.equal(save(current + '\n独立保留下午补写。', '2026-11-30T14:00:00+08:00').kind, 'saved')
  const exchanged = mergeWork(base, left.webdav.snapshot(work.id), right.webdav.snapshot(work.id))
  assert.deepEqual(exchanged.conflicts, [])
  const received = apply(right, exchanged.work, '"回放"')
  const [morning, afternoon] = received.chapterFlow.sort((a, b) => a.at - b.at)
  assert.ok(morning.at < afternoon.at)
  assert.deepEqual(replaySentences(morning).map(({ text }) => text), ['删掉甲句。', '删掉乙句。'])
  assert.match(afternoon.after, /独立保留下午补写/u)
  assert.equal(restoreReplaySentence(current + '\n' + current, morning, 1), undefined)
  const command = { chapterId: chapter.id, revision: right.readChapter(chapter.id).revision, saveId: morning.id, sentence: 1 }
  const restored = right.recoverSentence(work.id, command)
  assert.equal(restored.body.slice(restored.start, restored.end), '删掉乙句。')
  assert.equal(right.readChapter(chapter.id).body, '锚点照着旧船。删掉乙句。后侧仍有位置。\n独立保留下午补写。')
  assert.throws(() => right.recoverSentence(work.id, command), /无法唯一确认/u)
  assert.equal(right.readChapter(chapter.id).body, restored.body)
})

test('同次接收合章和两次保存时，从拆并留版核验唯一出处，保留重文及跨界待核', (t) => {
  const { work, chapter, entry, unique, repeated } = example()
  const { library: author } = fixture(t), { library: reader } = fixture(t)
  const { evidence } = unique
  const crossing = { id: randomUUID(), entryId: entry.id, evidence: { ...evidence, start: evidence.start - 2,
    quote: chapter.body.slice(evidence.start - 2, evidence.end), before: chapter.body.slice(0, evidence.start - 2) } }
  work.world.sources.push(crossing)
  apply(author, work, '"共同"')
  const rightId = randomUUID(), rightTitle = '渡口续章'
  author.cutChapter(work.id, { id: randomUUID(), kind: 'split', chapterId: chapter.id,
    revision: author.readChapter(chapter.id).revision, body: chapter.body, title: chapter.title,
    offset: leftText.length, rightId, rightTitle })
  const split = apply(reader, author.webdav.snapshot(work.id), '"拆章"')
  const mergeId = randomUUID()
  author.cutChapter(work.id, { id: mergeId, kind: 'merge', chapterId: chapter.id,
    revision: author.readChapter(chapter.id).revision, body: leftText, title: chapter.title,
    neighborId: rightId, neighborBody: rightText, neighborTitle: rightTitle })
  const joined = author.readChapter(chapter.id).body
  const changed = joined.replace('潮水又涨。\n\n灯已经亮了。', '村口更鼓已响。\n\n灯已经亮了。')
  const finished = changed + '\n\n后来补上渡口的夜色。'
  const at = author.webdav.snapshot(work.id).chapterFlow.find(({ id }) => id === mergeId).at
  for (const [body, milliseconds] of [[changed, 1000], [finished, 2000]]) {
    const last = author.readChapter(chapter.id)
    assert.equal(author.saveChapter({ chapterId: chapter.id, revision: last.revision, body }, new Date(at + milliseconds)).kind, 'saved')
  }
  const incoming = author.webdav.snapshot(work.id)
  const source = incoming.world.sources.find(({ id }) => id === unique.id).evidence
  assert.equal(source.bodyHash, bodyDigest(joined))
  assert.notEqual(source.bodyHash, bodyDigest(finished))
  const merged = mergeWork(split, reader.webdav.snapshot(work.id), incoming)
  assert.deepEqual(merged.conflicts, [])
  assert.equal(merged.paused, undefined)
  apply(reader, merged.work, '"一次收件"')
  const sources = reader.world.read(work.id, entry.id).sources
  const location = sources.find(({ id }) => id === unique.id).location
  assert.equal(location.chapterId, chapter.id)
  assert.equal(finished.slice(location.start, location.end), uniqueQuote)
  assert.equal(sources.find(({ id }) => id === repeated.id).location, null)
  assert.equal(sources.find(({ id }) => id === crossing.id).location, null)

  const unlinked = { ...incoming, chapterFlow: incoming.chapterFlow.filter(({ kind }) => kind === 'save') }
  const received = { body: finished, revision: 7 }
  assert.equal(receivedAnchor(received, source, bodyDigest(finished), chapterSources(unlinked)), undefined)
  const extra = finished + uniqueQuote
  const duplicated = { ...incoming, chapterFlow: [...incoming.chapterFlow, replaySave(randomUUID(), chapter.id, at + 3000, finished, extra)] }
  assert.equal(receivedAnchor({ ...received, body: extra }, source, bodyDigest(extra), chapterSources(duplicated)), undefined)
})

test('回放按旧句附近的保留原文定位，保留替换与后续续写，并拒绝重复位置', (t) => {
  const { library: author } = fixture(t), { library: reader } = fixture(t)
  const prefix = '书吏又抄了一遍。', original = '行人停在石桥边。', replacement = '灯影移向窄巷！'
  const divider = '雨从檐角落下来！', suffix = '\n更鼓声传过来。', later = '\n后来添写了墙边的苔。'
  const cases = [
    ['整句替换', original + divider, replacement + divider, original + replacement + divider],
    ['先补再删', divider + original, replacement + divider, replacement + divider + original],
    ['先删再补', original + divider, divider + replacement, original + divider + replacement],
  ]
  for (const [label, before, after, recovered] of cases) {
    const { chapter } = author.createWork({ bookTitle: label, volumeTitle: '雨夜', chapterTitle: '石桥' })
    const initial = prefix + before + suffix, modified = prefix + after + suffix
    for (const [body, at] of [[initial, '08:00'], [modified, '09:00'], [modified + later, '14:00']]) {
      const current = author.readChapter(chapter.chapterId)
      assert.equal(author.saveChapter({ chapterId: current.chapterId, revision: current.revision, body },
        new Date(`2026-11-30T${at}:00+08:00`)).kind, 'saved')
    }
    const incoming = apply(reader, author.webdav.snapshot(chapter.workId), '"改写"')
    const save = incoming.chapterFlow.find((entry) => entry.kind === 'save' && entry.at === Date.parse('2026-11-30T09:00:00+08:00'))
    assert.ok(save, label)
    assert.deepEqual(replaySentences(save).map(({ text }) => text), [original], label)
    assert.equal(restoreReplaySentence(modified + '\n' + modified, save, 0), undefined, label)
    assert.equal(restoreReplaySentence(modified + '\n' + original, save, 0), undefined, label)
    const command = { chapterId: chapter.chapterId, revision: reader.readChapter(chapter.chapterId).revision, saveId: save.id, sentence: 0 }
    const result = reader.recoverSentence(chapter.workId, command)
    const expected = prefix + recovered + suffix + later
    assert.equal(result.start, expected.indexOf(original), label)
    assert.equal(result.body.slice(result.start, result.end), original, label)
    assert.equal(reader.readChapter(chapter.chapterId).body, expected, label)
    assert.throws(() => reader.recoverSentence(chapter.workId, { ...command, revision: command.revision + 1 }), /无法唯一确认/u)
    assert.equal(reader.readChapter(chapter.chapterId).body, expected, label)
  }
})

test('Windows V4.4 书库升级保留旧稿、正式出处和既有分歧', (t) => {
  const { db, library } = fixture(t)
  const { work } = example()
  const base = apply(library, work, '"共同"')
  const original = JSON.stringify(base)
  const changed = structuredClone(base)
  changed.volumes[0].chapters[0].body += '旧的另一稿。'
  const divergent = JSON.stringify(changed)
  library.webdav.preserve(randomUUID(), connection, work.id, work.title, original, divergent, original)
  removeChapterFlowSchema(db)
  db.pragma('user_version = 33')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(library.describe().schema, 40)
  assert.deepEqual(library.webdav.snapshot(work.id), base)
  assert.deepEqual(library.webdav.copy(library.webdav.copies(work.id)[0].id), { local: original, remote: divergent, base: original })
})
