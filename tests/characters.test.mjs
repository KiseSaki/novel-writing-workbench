import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary } from '../src/main/library-schema.ts'

function createLibrary(t) {
  const library = new Library(':memory:')
  t.after(() => library.close())
  return library
}

function createWork(library, bookTitle, chapterTitle) {
  return library.createWork({ bookTitle, volumeTitle: '回潮', chapterTitle }).chapter
}

function write(library, chapter, body) {
  const result = library.saveChapter({ chapterId: chapter.chapterId, revision: chapter.revision, body })
  assert.equal(result.kind, 'saved')
  return library.readChapter(chapter.chapterId)
}

const profile = { name: '沈砚', aliases: ['沈先生', '沈先生', '沈砚'], notes: '替渡船收灯。' }
const occurrence = (chapter, characterId, start, end, kind = 'mention') => ({
  action: 'register', workId: chapter.workId, characterId, kind,
  selection: { chapterId: chapter.chapterId, revision: chapter.revision, start, end },
})

test('M2.2 主进程约束作品、记录原章、修订与 UTF-16 完整选区', (t) => {
  const library = createLibrary(t)
  const { characters } = library
  const lamp = write(library, createWork(library, '南埠夜航', '借灯'), '甲🛶沈先生乙')
  const foreign = createWork(library, '北岸来信', '新港')
  const { workId, chapterId, volumeId } = lamp
  const person = characters.save({ ...profile, workId })
  const other = characters.save({ ...profile, workId: foreign.workId })
  assert.deepEqual(characters.list(workId), [{ ...profile, id: person, aliases: ['沈先生'] }])
  assert.throws(() => characters.read(workId, other), /人物不属于/u)
  assert.throws(() => characters.save({ ...profile, workId, id: other }), /人物不属于/u)
  const register = occurrence(lamp, person, 1, 3)
  assert.throws(() => characters.change({ ...register, characterId: other }), /人物不属于/u)
  assert.throws(() => characters.change({ ...register, selection: { ...register.selection, chapterId: foreign.chapterId } }), /章节不属于/u)
  assert.throws(() => characters.change({ ...register, selection: { ...register.selection, revision: 0 } }), /正文已更新/u)
  for (const [start, end] of [[1, 2], [2, 3], [0, 0], [-1, 2], [0, 100], [0.5, 4]]) {
    assert.throws(() => characters.change(occurrence(lamp, person, start, end)), /完整且非空/u)
  }
  characters.change(register)
  characters.change(register)
  const [item] = characters.read(workId, person).occurrences
  assert.deepEqual(item, {
    id: item.id, chapterId, chapterTitle: '借灯', kind: 'mention', quote: '🛶', before: '甲', after: '沈先生乙', location: register.selection,
  })
  assert.equal(characters.read(workId, person).occurrences.length, 1)
  assert.deepEqual(characters.read(foreign.workId, other).occurrences, [])
  assert.throws(() => characters.change({ action: 'remove', workId: foreign.workId, id: item.id }), /记录不属于/u)
  assert.throws(() => characters.change({ action: 'correct', workId, id: item.id, characterId: other, kind: 'appearance' }), /人物不属于/u)
  const sameWorkOtherChapter = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '渡口' })
    .volumes[0].chapters[1].id
  assert.throws(() => characters.change({ action: 'reselect', workId, id: item.id,
    selection: { ...register.selection, chapterId: sameWorkOtherChapter } }), /原出处章节/u)
})

test('M2.2 正文修订与回滚共同更新有证据的位置，歧义与缺失保留上一摘录', (t) => {
  const library = createLibrary(t)
  const { characters } = library
  const quote = '沈砚推开舱门。'
  const before = '前'.repeat(40)
  const after = '后'.repeat(40)
  const body = `${before}${quote}${after}`
  let chapter = write(library, createWork(library, '南埠夜航', '渡口'), body)
  const { workId, chapterId } = chapter
  const person = characters.save({ ...profile, workId })
  const at = () => characters.read(workId, person).occurrences[0]
  characters.change(occurrence(chapter, person, before.length, before.length + quote.length, 'appearance'))
  const version = library.retainVersion(chapter).version.id
  chapter = write(library, chapter, `${quote}远处${body}`)
  const found = at()
  assert.deepEqual(found.location, { chapterId, revision: chapter.revision, start: quote.length + 2 + before.length,
    end: quote.length * 2 + 2 + before.length })
  chapter = write(library, chapter, body + '\n' + body)
  assert.deepEqual(at(), { ...found, location: null })
  chapter = write(library, chapter, `${before}灯灭了。${after}`)
  assert.deepEqual(at(), { ...found, location: null })
  chapter = library.rollbackChapter({ chapterId, revision: chapter.revision, versionId: version }).chapter
  assert.deepEqual(at(), { ...found, location: { chapterId, revision: chapter.revision, start: before.length, end: before.length + quote.length } })
})

for (const atStart of [true, false]) {
  test(`M2.2 ${atStart ? '章首' : '章尾'}引文保留可确认的连续位置，出现同文歧义后由作者重选`, (t) => {
    const library = createLibrary(t)
    const { characters } = library
    const quote = '沈砚沿着石阶走下去。'
    const context = '潮水沿着木桩往上爬，渡船轻轻摇晃。远处雾里还有风声，灯光把绳结映得清清楚楚。'
    const original = atStart ? `${quote}${context}原段。` : `原段。${context}${quote}`
    const same = atStart ? `${quote}${context}新段。\n` : `\n新段。${context}${quote}`
    const different = atStart ? `${quote}江上风起，雾沿着船舷散去。\n` : `\n江上风起，雾沿着船舷散去。${quote}`
    const extension = '远处又燃起了一盏灯。\n'
    const extended = atStart ? original + '\n' + extension : extension + original
    const join = (added) => atStart ? added + extended : extended + added
    let chapter = write(library, createWork(library, '南埠夜航', '渡口'), original)
    const { workId, chapterId } = chapter
    const person = characters.save({ ...profile, workId })
    const start = original.indexOf(quote)
    characters.change(occurrence(chapter, person, start, start + quote.length, 'appearance'))
    const read = () => characters.read(workId, person).occurrences[0]
    const id = read().id
    chapter = write(library, chapter, extended)
    const moved = start + (atStart ? 0 : extension.length)
    const confirmed = read()
    assert.equal(confirmed.id, id)
    assert.deepEqual(confirmed.location, { chapterId, revision: chapter.revision, start: moved, end: moved + quote.length })
    assert.equal(atStart ? confirmed.before : confirmed.after, '')

    chapter = write(library, chapter, join(same))
    assert.deepEqual(read(), { ...confirmed, location: null })

    chapter = write(library, chapter, join(different))
    assert.deepEqual(read(), { ...confirmed, location: null })
    const recovered = moved + (atStart ? different.length : 0)
    const selection = { chapterId, revision: chapter.revision, start: recovered, end: recovered + quote.length }
    characters.change({ action: 'reselect', workId, id, selection })
    assert.equal(read().id, id)
    assert.deepEqual(read().location, selection)
  })
}

test('M2.2 人物出处更新失败与正文共同回滚', (t) => {
  const db = new Database(':memory:')
  // 先用正常初始化路径创建结构，再接入用于触发写入失败的连接。
  initializeLibrary(db)
  const library = new Library(db)
  t.after(() => library.close())
  const chapter = write(library, createWork(library, '南埠夜航', '借灯'), '船家说，沈先生就来了。')
  const person = library.characters.save({ ...profile, workId: chapter.workId })
  library.characters.change(occurrence(chapter, person, 4, 7))
  const old = library.characters.read(chapter.workId, person)
  db.exec(`CREATE TEMP TRIGGER test_abort_anchor BEFORE UPDATE ON character_occurrences
    BEGIN SELECT RAISE(ABORT, '模拟出处写入失败'); END;`)
  const result = library.saveChapter({ ...chapter, body: '夜里。' + chapter.body })
  assert.deepEqual(result, { kind: 'rolled-back', baseConfirmed: true })
  assert.deepEqual(library.readChapter(chapter.chapterId), chapter)
  assert.deepEqual(library.characters.read(chapter.workId, person), old)
})
