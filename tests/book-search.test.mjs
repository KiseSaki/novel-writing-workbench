import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Library } from '../src/main/library.ts'
import { bookSearchQuery, findBookHits, isCurrentBookHit } from '../src/shared/book-search.ts'

test('旧 WebView 缺少 isWellFormed 时仍支持合法查询并拒绝 NUL 和孤立代理', () => {
  const descriptor = Object.getOwnPropertyDescriptor(String.prototype, 'isWellFormed')
  Reflect.deleteProperty(String.prototype, 'isWellFormed')
  try {
    assert.equal(typeof String.prototype.isWellFormed, 'undefined')
    assert.equal(bookSearchQuery('　青灯  '), '青灯')
    assert.equal(bookSearchQuery('青灯𠮷'), '青灯𠮷')
    assert.equal(bookSearchQuery('　 '), '')
    assert.equal(bookSearchQuery('青\0灯'), '')
    assert.equal(bookSearchQuery('\uD800'), '')
    assert.equal(bookSearchQuery('\uDC00'), '')
  } finally {
    if (descriptor) Object.defineProperty(String.prototype, 'isWellFormed', descriptor)
  }
})

test('字面搜索返回逐字片段，区分同句与重叠命中并保留有效 Unicode', () => {
  const chapter = { workId: '本书', chapterId: '渡口', revision: 2,
    body: `𠮷${'远'.repeat(35)}𠮷青灯青灯青灯${'近'.repeat(39)}𠮷\n青灯。` }
  const hits = findBookHits('本书', '青灯', [chapter, { ...chapter, workId: '另一部' }])
  assert.deepEqual(hits.map(({ line, column, match }) => [line, column, match]), [
    [1, 40, '青灯'], [1, 42, '青灯'], [1, 44, '青灯'], [2, 1, '青灯'],
  ])
  assert.ok(hits.every((hit) => hit.before.isWellFormed() && hit.after.isWellFormed()))
  assert.equal(hits[2].after, `${'近'.repeat(39)}𠮷`)
  assert.deepEqual(findBookHits('本书', '灯青灯', [chapter]).map(({ start }) => start), [40, 42])
  assert.deepEqual(findBookHits('本书', '', [chapter]), [])
})

test('打开前重验修订、整章正文及身份，拒绝同偏移同文副本与重用的旧修订号', () => {
  const body = '原句青灯。\n原句青灯。'
  const chapter = { workId: '本书', chapterId: '渡口', revision: 2, body }
  const [, hit] = findBookHits('本书', '青灯', [chapter])
  assert.equal(isCurrentBookHit(hit, { ...chapter, chapterTitle: '新章名' }), true)
  assert.equal(isCurrentBookHit(hit, { ...chapter, revision: 3 }), false)
  assert.equal(isCurrentBookHit(hit, { ...chapter, workId: '同名书' }), false)
  assert.equal(isCurrentBookHit(hit, { ...chapter, chapterId: '同名章' }), false)
  const replaced = { ...chapter, body: '副本青灯。\n原句青灯。' }
  assert.equal(replaced.body.slice(hit.start, hit.end), hit.match)
  assert.equal(isCurrentBookHit(hit, replaced), false)
  assert.equal(isCurrentBookHit(hit, null), false)
})

test('真实 SQLite 只返回指定作品已保存正文，使用当前卷序和章序', (t) => {
  const library = new Library(':memory:')
  t.after(() => library.close())
  const add = () => library.createWork({ bookTitle: '南埠夜航', volumeTitle: '青灯卷', chapterTitle: '渡口' }).chapter
  const main = add()
  const other = add()
  const { workId, volumeId } = main
  const move = (change) => library.changeDirectory({ workId, volumeId, ...change })
  const second = move({ kind: 'add-chapter', title: '借灯' }).volumes[0].chapters[1].id
  const extra = move({ kind: 'add-volume', title: '后卷' }).volumes[1].id
  const third = move({ kind: 'add-chapter', volumeId: extra, title: '归航' }).volumes[1].chapters[0].id
  move({ kind: 'add-chapter', title: '青灯' })
  for (const [chapterId, body] of [[main.chapterId, '青灯青灯'], [second, '旧青灯。'], [third, '新青灯。'], [other.chapterId, '别书青灯。']]) {
    assert.equal(library.saveChapter({ chapterId, revision: 0, body }).kind, 'saved')
  }
  const ids = () => library.bookSearchChapters(workId, '青灯').map(({ chapterId }) => chapterId)
  assert.deepEqual(ids(), [main.chapterId, second, third])
  move({ kind: 'move-chapter', chapterId: second, step: -1 })
  move({ kind: 'move-volume', volumeId: extra, step: -1 })
  assert.deepEqual(ids(), [third, second, main.chapterId])
  assert.deepEqual(library.bookSearchChapters(other.workId, '青灯').map(({ body }) => body), ['别书青灯。'])
  assert.equal(library.bookSearchChapter(workId, other.chapterId), null)
  assert.equal(library.bookSearchChapter(other.workId, main.chapterId), null)
  assert.equal(library.bookSearchChapter(workId, main.chapterId).body, '青灯青灯')
  assert.equal(library.openRecent({ remember: false }).chapter.chapterId, other.chapterId)
})
