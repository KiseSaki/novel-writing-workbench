import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { utils, write } from 'xlsx'
import { feedbackOwnership, importedFeedback, importedIncome, reviewedIncomeEvidence } from '../src/shared/record-import.ts'
import { readWorkbook } from '../src/shared/record-workbook.ts'
import { checkFeedbackLinks, feedbackCandidates, feedbackKey, feedbackVersion, mergeFeedback, possibleFeedbackDuplicate } from '../src/shared/reader-feedback.ts'
import { formatIncome, incomeKey, incomePreview, incomeTotals, parseIncomeAmount, parseMonth, readIncome, readIncomeList, transferIncome } from '../src/shared/income-ledger.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { DavProtocol } from '../src/shared/webdav-protocol.ts'
import { mergeWork } from '../src/shared/webdav-merge.ts'
import { readSnapshot, retainsDirectory, snapshotVersion } from '../src/shared/work-snapshot.ts'

const id = (number) => '00000000-0000-4000-8000-' + number.toString().padStart(12, '0')
const [book, volume, chapter, dawn, dusk, copyId, copyTwo, firstMark, repeatMark, thirdMark, feedbackId, secondFeedback] =
  Array.from({ length: 12 }, (_, index) => id(index + 1))
const title = '渡口灯影'
const heading = '第1章 渡口'
const quote = '灯还亮着。'
const copy = (id, body, at) => ({ id, kind: 'copy', at, text: heading + '\n\n' + body, sections: [
  { chapterId: chapter, start: 0, bodyStart: heading.length + 2, end: heading.length + 2 + body.length },
] })
const mark = (id, destinationId, copyId, at) => ({ id, kind: 'sent', chapterId: chapter, destinationId, copyId, at })
const work = { id: book, title, volumes: [{ id: volume, title: '第一卷', chapters: [{ id: chapter, title: heading, body: '现稿亮起一盏新灯。' }] }],
  publication: [{ id: dawn, kind: 'destination', name: '晨读', startId: chapter },
    { id: dusk, kind: 'destination', name: '夜读', startId: chapter },
    copy(copyId, '她停下。' + quote + quote, 1), copy(copyTwo, quote + '池水归于平静。', 2),
    mark(firstMark, dawn, copyId, 3), mark(repeatMark, dawn, copyTwo, 4), mark(thirdMark, dusk, copyTwo, 5)] }
const fields = { kind: 'paragraph', platform: '晨读', comment: '这盏灯让我想起旧港。', quote, chapter: '第一章', date: '2026-11-20', platformId: 'C001' }
const evidence = { method: 'paste', text: '原始行\r\n' + fields.comment }

test('反馈导入保留引号内换行和标识，按平台区分，缺少标识时提示候选', () => {
  const rows = importedFeedback([{ method: 'paste', text: '平台\t类型\t章节\t评论原文\t被评原句\t平台评论标识\t日期\n晨读\t段评\t第一章\t"我喜欢\n这里"\t灯还亮着。\t00031\t2026-12-01\n夜读\t章评\t第1章\t读完了\t\t00031\t\n晨读\t书评\t\t想回看\t\t\t' }])
  assert.deepEqual(rows.map((row) => row.fields.kind), ['paragraph', 'chapter', 'book'])
  assert.equal(rows[0].fields.platformId, '00031')
  assert.equal(rows[0].fields.comment, '我喜欢\n这里')
  assert.match(rows[0].evidence.text, /我喜欢\n这里/u)
  assert.notEqual(feedbackKey({ ...rows[0].fields, id: feedbackId }), feedbackKey({ ...rows[1].fields, id: secondFeedback }))
  assert.equal(possibleFeedbackDuplicate({ ...fields, platformId: '' }, fields), true)
  assert.equal(possibleFeedbackDuplicate({ ...fields, platformId: 'C002' }, fields), false)
})

test('反馈显式作品归属优先于同章同句，旁书、未知及同名作品不归给当前书', () => {
  const sibling = id(99), twin = id(98)
  const catalog = [{ id: book, title }, { id: sibling, title: '另一本书' }, { id: twin, title: '另一本书' }]
  const input = ['作品\t作品标识\t平台\t章节\t评论原文\t被评原句\t评论标识',
    title + '\t\t晨读\t第一章\t甲书\t灯还亮着。\tONE',
    '另一本书\t' + sibling + '\t晨读\t第一章\t旁书\t灯还亮着。\tTWO',
    '另一本书\t\t晨读\t第一章\t同名未知\t灯还亮着。\tTHREE',
    '未知作者作品\t\t晨读\t第一章\t未知\t灯还亮着。\tFOUR',
    '\t\t晨读\t第一章\t沿用活动书\t灯还亮着。\tFIVE'].join('\n')
  const rows = importedFeedback([{ method: 'paste', text: input }])
  assert.deepEqual(rows.map(({ owner }) => feedbackOwnership(owner, book, catalog)?.kind),
    ['current', 'other', 'unknown', 'unknown', undefined])
  assert.equal(feedbackOwnership({ label: title, id: sibling }, book, catalog)?.kind, 'unknown')
  assert.equal(feedbackOwnership({ label: '', id: book.toUpperCase() }, book, catalog)?.kind, 'current')
  assert.equal(rows.every(({ fields }) => feedbackCandidates(work, fields).length > 1), true)
  assert.doesNotMatch(rows[0].evidence.text, /旁书|TWO/u)
})

test('只匹配实际发稿，保留同一版多处命中、另一版和发稿登记更正前的位置', () => {
  const matches = feedbackCandidates(work, fields)
  assert.deepEqual(matches.map(({ link }) => [link.markId, link.start]), [[repeatMark, 0], [firstMark, 4], [firstMark, 9]])
  assert.deepEqual(feedbackCandidates(work, { ...fields, platform: '夜读' }).map(({ link }) => link.markId), [thirdMark])
  assert.deepEqual(feedbackCandidates(work, { ...fields, quote: '现稿亮起一盏新灯。' }), [])
  const attached = { ...fields, id: feedbackId, link: matches[1].link, evidence: [evidence], revision: 1, updatedAt: 20 }
  checkFeedbackLinks(work, [attached], [])
  const corrected = { ...work, publication: work.publication.map((row) => row.id === firstMark ? { ...row, copyId: copyTwo } : row) }
  checkFeedbackLinks(corrected, [attached])
  assert.equal(feedbackVersion(corrected, attached.link).body, '她停下。' + quote + quote)
  assert.throws(() => checkFeedbackLinks(corrected, [attached], []))
})

test('29 格式只随有反馈的作品，同平台标识并发导入合并原证据和补挂', () => {
  const old = { ...work, version: snapshotVersion(work) }
  assert.equal(old.version, 24)
  assert.deepEqual(readSnapshot(JSON.stringify(old), book).publication, old.publication)
  const draft = { ...fields, id: feedbackId, link: null, evidence: [evidence], revision: 1, updatedAt: 20 }
  const candidate = feedbackCandidates(work, fields)[0]
  const remote = { ...old, version: 29, feedback: [{ ...draft, id: secondFeedback, link: candidate.link,
    evidence: [{ method: 'image', text: '截图识别的原始文本' }], updatedAt: 21 }] }
  const local = { ...old, version: 29, feedback: [draft] }
  assert.deepEqual(mergeFeedback(local.feedback, remote.feedback), mergeFeedback(remote.feedback, local.feedback))
  const { work: merged, conflicts } = mergeWork(old, local, remote)
  assert.equal(conflicts.length, 0)
  assert.equal(merged.version, 29)
  assert.equal(merged.feedback.length, 1)
  assert.equal(merged.feedback[0].link.copyId, copyTwo)
  assert.equal(merged.feedback[0].evidence.length, 2)
  assert.deepEqual(readSnapshot(JSON.stringify(merged), book), merged)
  assert.equal(retainsDirectory(local, merged), true)
  assert.equal(retainsDirectory(local, old), false)
  assert.throws(() => readSnapshot(JSON.stringify({ ...merged, id: id(99) }), book))
})

const columns = ['平台', '作品', '账期', '项目', '预估', '已结算', '已到账', '范围', '账单编号']
const ledger = [
  columns,
  ['晨读', title, '2026-11', '稿费', '120', '100', '95', '作品', 'A090'],
  ['晨读', '', '2026年11月', '账号汇总', '', '300', '', '账号总额', 'A091'],
]
const readLedger = (data) => importedIncome(data, [{ id: book, title }]).map((draft) => {
  const { amount, ...fields } = draft.fields
  return readIncome({ ...fields, amount: parseIncomeAmount(amount), evidence: [reviewedIncomeEvidence(draft, fields)], revision: 1, updatedAt: 10 })
})

test('CSV 和两种 Excel 都读出同笔三个阶段及独立账号总额，公式字符串不执行', () => {
  const csv = readLedger([{ method: 'file', text: ledger.map((row) => row.join(',')).join('\n') }])
  assert.deepEqual(csv.map(({ amount }) => amount), [12000, 10000, 9500, 30000])
  for (const kind of ['xlsx', 'xls']) {
    const doc = utils.book_new()
    utils.book_append_sheet(doc, utils.aoa_to_sheet([...ledger, ['晨读', '=1+1', '2026-11', '稿费', 5]]), '合成账单')
    const bytes = write(doc, { bookType: kind, type: 'array' })
    const parsed = readLedger(readWorkbook(bytes, '月报.' + kind))
    assert.deepEqual(parsed.slice(0, 4).map(incomeKey), csv.map(incomeKey))
    assert.equal(parsed[4].workId, null)
    assert.equal(parsed[4].workLabel, '=1+1')
    assert.equal(parsed[4].scope, 'unknown')
  }
  assert.throws(() => readWorkbook(new ArrayBuffer(30), '坏工作簿.xlsx'))
  assert.equal(parseIncomeAmount('¥1,234.56'), 123456)
  assert.equal(parseIncomeAmount('(12.03)'), -1203)
  assert.equal(parseIncomeAmount('1.001'), undefined)
  assert.equal(parseMonth('2026年11月'), '2026-11')
  assert.equal(parseMonth('2026-13'), '')
  assert.equal(formatIncome(-5n), '-0.05')
})

test('重导同账维持金额，调账只更新原账的指定阶段，账号总额对改名仍只计一次', () => {
  const rows = readIncomeList(readLedger([{ method: 'paste', text: ledger.map((row) => row.join('\t')).join('\n') }]))
  const correction = { ...rows.find((row) => row.scope === 'work' && row.stage === 'settled'), amount: 11000 }
  const renamedTotal = { ...rows.find((row) => row.scope === 'account'), project: '账号总额', statementId: 'A092' }
  const changes = incomePreview(rows, [correction, renamedTotal])
  assert.deepEqual(changes.map(({ type }) => type), ['correction', 'duplicate'])
  assert.equal(changes[0].row.amount - changes[0].previous.amount, 1000)
  assert.equal(changes[0].row.revision, 2)
  assert.equal(incomePreview([changes[0].row], [correction])[0].type, 'duplicate')
  const total = incomeTotals(rows.filter((row) => row.scope === 'work'), () => ({ key: book, label: title }))[0]
  assert.deepEqual(total.stages, { estimate: 12000n, paid: 9500n, settled: 10000n })
  assert.throws(() => incomePreview(rows, [correction, { ...correction, amount: 8000 }]), /不同金额/u)
})

test('恢复非空账本与反馈时清空备份中的历史授权，保留该书正文和留版', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'reader-records-'))
  const store = new LibraryStore(root)
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const library = await store.open()
  const workSnapshot = readSnapshot(JSON.stringify({ version: 24, ...work }), book)
  assert.ok(library.webdav.apply(undefined, undefined, workSnapshot, '"initial"', 12))
  const basis = library.webdav.snapshot(book)
  const feedback = [{ ...fields, id: feedbackId, link: feedbackCandidates(basis, fields)[0].link,
    evidence: [evidence], revision: 1, updatedAt: 20 }]
  library.webdav.writeFeedback(book, [], feedback)
  const rows = readLedger([{ method: 'paste', text: ledger.map((row) => row.join('\t')).join('\n') }])
  library.webdav.writeIncome([], rows)
  assert.equal(library.webdav.incomeConsent('isolated', book, true), true)
  assert.equal(library.webdav.incomeConsent('isolated', 'account', true), true)
  const backup = await store.manualBackup(path.join(root, '授权时的书库.sqlite'))
  library.webdav.incomeConsent('isolated', book, false)
  library.webdav.incomeConsent('isolated', 'account', false)
  await store.restore((await store.stageRestore(backup)).id)
  await store.using((db) => {
    assert.equal(db.webdav.incomeConsent('isolated', book), false)
    assert.equal(db.webdav.incomeConsent('isolated', 'account'), false)
    assert.deepEqual(db.webdav.incomeRows(), readIncomeList(rows))
    const restored = db.webdav.snapshot(book)
    assert.deepEqual(restored.feedback, feedback)
    assert.deepEqual(restored.volumes, workSnapshot.volumes)
    assert.deepEqual(restored.publication, workSnapshot.publication)
  })
})

test('账本请求对作品和账号分文件，使用条件创建、回读和授权再检查', async () => {
  const rows = readIncomeList(readLedger([{ method: 'paste', text: ledger.map((row) => row.join('\t')).join('\n') }]))
  const calls = [], files = new Map()
  const utf8 = new TextEncoder()
  const transport = async (method, url, headers, body) => {
    const pathname = url.pathname
    calls.push({ method, pathname, headers })
    const current = files.get(pathname)
    if (method === 'GET') return current ? { status: 200, etag: '"test"', body: utf8.encode(current) } : { status: 404, body: new Uint8Array() }
    assert.equal(headers['If-None-Match'], '*')
    files.set(pathname, body)
    return { status: 201, body: new Uint8Array() }
  }
  const dav = new DavProtocol({ url: new URL('https://invalid.example/workbench/'), authorization: '', destination: 'isolated' }, transport, () => id(90))
  const workRows = rows.filter((row) => row.scope === 'work')
  const accountRows = rows.filter((row) => row.scope === 'account')
  await assert.rejects(transferIncome(dav, book, workRows, async () => { throw new Error('已撤回') }, async () => assert.fail()),
    /已撤回/u)
  assert.equal(files.size, 0)
  for (const [scope, data] of [[book, workRows], ['account', accountRows]]) {
    await transferIncome(dav, scope, data, async () => {}, async (applied) => {
      assert.deepEqual(applied, data)
      return { changed: false }
    })
  }
  assert.deepEqual([...files.keys()], ['/workbench/ledger-' + book + '.json', '/workbench/ledger-account.json'])
  assert.equal(calls.filter(({ method }) => method === 'PUT').length, 2)
  assert.equal(JSON.parse(files.get('/workbench/ledger-account.json')).rows.length, 1)
  await assert.rejects(dav.writeIncome(book, accountRows))
})

test('识别全文和原始多行只供本机核对，甲书的账本写入请求不含旁书或账号总额', async () => {
  const header = ['平台', '作品', '账期', '项目', '已结算', '范围', '账单编号', '旁书附加列']
  const original = [header,
    ['晨读', title, '2026-11', '稿费', '100', '作品', 'A01', '旁书附加列隐私-659'],
    ['晨读', '旁书秘密标题', '2026-11', '稿费', '987', '作品', 'B01', ''],
    ['晨读', '', '2026-11', '秘密账号汇总', '654', '账号总额', 'T01', ''],
  ].map((row) => row.join('\t')).join('\n')
  const rows = readLedger([{ method: 'image', text: original.replace('\t100\t', '\t110\t'), original: [original] }])
  assert.equal(rows.length, 3)
  assert.equal(rows[0].amount, 11000)
  assert.match(rows[0].evidence[0].text, /确认金额：110\.00 CNY\n来源金额：100/u)
  const selected = readIncomeList([rows[0]], book)
  let body
  const encoder = new TextEncoder()
  const dav = new DavProtocol({ url: new URL('https://invalid.example/workbench/'), authorization: '', destination: 'isolated' },
    async (method, url, headers, payload) => {
      assert.match(url.pathname, /ledger-/u)
      if (method === 'PUT') { body = payload; return { status: 201, body: new Uint8Array() } }
      return body ? { status: 200, etag: '"private"', body: encoder.encode(body) } : { status: 404, body: new Uint8Array() }
    }, () => id(99))
  await transferIncome(dav, book, selected, async () => {}, async () => ({ changed: false }))
  assert.match(body, /来源金额/u)
  assert.doesNotMatch(body, /旁书|987|秘密账号|654|659|B01|T01/u)
})

test('横向压成一行的三栏 OCR 纠错后重新生成范围安全的来源，旧证据回读不重传', async () => {
  const mixed = [
    '平台：晨读\t平台:晨读\t平台:晨读',
    '作品：渡口灯影\t作品:旁书\t范围:账号总额',
    '账期：2026-11\t账期:2026-11\t账期:2026-11',
    '项目：稿费\t项目:旁书专款\t项目:账号总额',
    '账单编号：BILL30\t账单编号:RSIDE789\t账单编号:RACCT456',
    '已结算：100.00\t已结算:789.00\t已结算:456.00',
  ].join('\n')
  const original = importedIncome([{ method: 'image', text: mixed }], [{ id: book, title }])[0]
  assert.match(original.evidence.text, /RSIDE789[\s\S]+RACCT456/u)
  const { fields: { amount: _, ...fields } } = original
  const reviewed = { ...fields, platform: '晨读', month: '2026-11', project: '稿费', statementId: 'BILL30',
    scope: 'work', workId: book, workLabel: title, stage: 'settled', amount: 10000 }
  const source = reviewedIncomeEvidence(original, reviewed)
  assert.equal(source.reportedAmount, undefined)
  const newRow = readIncome({ ...reviewed, evidence: [source], revision: 1, updatedAt: 11 })
  const prior = { ...newRow, evidence: [{ method: 'image', text: mixed }] }
  const wire = { version: 1, scope: book, rows: [prior] }
  let body = JSON.stringify(wire), put = 0
  const encoder = new TextEncoder()
  const dav = new DavProtocol({ url: new URL('https://invalid.example/workbench/'), authorization: '', destination: 'isolated' },
    async (method, _url, headers, payload) => {
      if (method === 'PUT') {
        assert.equal(headers['If-Match'], '"previous"')
        body = payload; put++
        return { status: 204, body: new Uint8Array() }
      }
      return { status: 200, etag: '"previous"', body: encoder.encode(body) }
    }, () => id(99))
  await transferIncome(dav, book, [newRow], async () => {}, async (rows) => {
    assert.deepEqual(rows, [newRow])
    return { changed: false }
  })
  assert.equal(put, 1)
  assert.match(body, /确认金额：100\.00/u)
  assert.doesNotMatch(body, /旁书|RSIDE789|RACCT456|789\.00|456\.00|账号总额/u)
})

test('反馈纠错保留同平台同标识的原行，排除同批未选反馈及未知列', () => {
  const original = [
    '平台\t评论原文\t评论标识\t旁书资料',
    '晨读\t第一条评论\tONE\t旁书隐私',
    '夜读\t另一平台评论\tTWO\t',
  ].join('\n')
  const [selected] = importedFeedback([{ method: 'image', text: original.replace('第一条评论', '第一条校对后的评论'), original: [original] }])
  assert.match(selected.evidence.text, /第一条评论[\s\S]+第一条校对后的评论/u)
  assert.doesNotMatch(selected.evidence.text, /另一平台|旁书|TWO/u)
})
