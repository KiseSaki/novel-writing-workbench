import assert from 'node:assert/strict'
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createDraftExporter } from '../src/main/draft-export.ts'
import { unzipSync, strFromU8 } from 'fflate'
import { readableBookZip } from '../src/shared/readable-book.ts'

test('拒绝书库与辅助文件的真实路径和 TXT 硬链接，正常 TXT 可覆盖并逐字读回', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-draft-'))
  t.after(() => rm(directory, { recursive: true, maxRetries: 3 }))
  const db = path.join(directory, 'library.sqlite')
  const libraryFiles = ['', '-journal', '-wal', '-shm'].map((suffix) => db + suffix)
  for (const [index, file] of libraryFiles.entries()) await writeFile(file, `夹具 ${index}`, 'utf8')
  const exportDraft = createDraftExporter(db)
  const draft = '  中文正文。\n\n下一段𠮷字。\n'

  for (const [index, file] of libraryFiles.entries()) {
    const alias = path.join(directory, `别名 ${index}.txt`)
    await link(file, alias)
    assert.equal(await exportDraft(file, draft), false)
    assert.equal(await exportDraft(alias, draft), false)
    assert.equal(await readFile(file, 'utf8'), `夹具 ${index}`)
    assert.equal(await readFile(alias, 'utf8'), `夹具 ${index}`)
  }
  if (process.platform === 'win32') assert.equal(await exportDraft(db + ':草稿.txt', draft), false)

  const target = path.join(directory, '草稿.TXT')
  await writeFile(target, '原有 TXT', 'utf8')
  assert.equal(await exportDraft(target, draft), true)
  assert.equal(await readFile(target, 'utf8'), draft)
})

test('可读作品 ZIP 保留空章与原稿换行，同名卷章和路径符号可安全解压', () => {
  const body = '　未央𠮷\n\n尾声。\n'
  const book = {
    title: '江上', outline: '书纲', people: [{ name: '辛禾', aliases: ['阿禾'], notes: '旧友', details: { motivation: '归乡' } }],
    volumes: [{ title: '../雾', outline: '卷纲', chapters: [
      { id: 'a', title: '夜/航', body, outline: '抵埠' }, { id: 'b', title: '夜/航', body: '' },
    ] }, { title: '../雾', chapters: [] }],
    plot: [{ kind: 'clue', name: '银扣', setupChapterId: 'a', authorAnswer: '信物', evidence: { quote: '扣在门上' } }],
    history: [{ body: '旧稿不可见' }], feedback: [{ body: '旁录' }],
  }
  const files = unzipSync(readableBookZip(book))
  assert.deepEqual(Object.keys(files).sort(), [
    '正文/0001 ..＿雾/0001 夜＿航.txt', '正文/0001 ..＿雾/0002 夜＿航.txt', '正文/0002 ..＿雾/',
    '大纲.txt', '人物卡.txt', '伏笔表.txt',
  ].sort())
  assert.equal(strFromU8(files['正文/0001 ..＿雾/0001 夜＿航.txt']), body)
  assert.equal(files['正文/0001 ..＿雾/0002 夜＿航.txt'].length, 0)
  assert.match(strFromU8(files['大纲.txt']), /书纲[\s\S]+卷纲[\s\S]+抵埠/u)
  assert.match(strFromU8(files['人物卡.txt']), /辛禾[\s\S]+归乡/u)
  assert.match(strFromU8(files['伏笔表.txt']), /银扣[\s\S]+信物[\s\S]+夜\/航[\s\S]+扣在门上/u)
  assert.doesNotMatch(Object.values(files).map(bytes => strFromU8(bytes)).join(''), /旧稿不可见|旁录/u)
})
