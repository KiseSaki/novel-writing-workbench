import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Library } from '../src/main/library.ts'
import { BookQa } from '../src/main/book-qa.ts'
import { evidenceSnapshot, selectedAnchor } from '../src/main/text-anchor.ts'

const question = '沈砚第一次出场在哪里'
const ageQuestion = '沈砚多少岁'
const groundedFirst = '按现有确认记录，沈砚第一次出场是在《渡口》。'
const mention = '船家听人提到沈砚。'
const appearance = '沈砚推开舱门，将一盏青灯放在石阶上。'
const notes = '渡口守灯人。'
const key = 'synthetic-book-qa-test-only'
const uncertain = { status: 'insufficient' }

test('问答只发送核对过的本作品已存片段，引用校验失败时整条结论不可用', async (t) => {
  const library = new Library(':memory:')
  t.after(() => library.close())
  const home = library.createWork({ bookTitle: '南埠夜航', volumeTitle: '夜航', chapterTitle: '借灯' }).chapter
  const { workId, volumeId, chapterId } = home
  const other = library.createWork({ bookTitle: '别书', volumeTitle: '夜航', chapterTitle: '借灯' }).chapter
  const source = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '渡口' }).volumes[0].chapters[1].id
  const body = '前句无关。' + appearance + '后句无关。'
  for (const [id, content] of [[chapterId, mention], [source, body], [other.chapterId, '别书的沈砚负责摆渡。']]) {
    assert.equal(library.saveChapter({ chapterId: id, revision: 0, body: content }).kind, 'saved')
  }
  const person = library.characters.save({ workId, name: '沈砚', aliases: ['沈先生'], notes })
  library.characters.save({ workId: other.workId, name: '沈砚', aliases: [], notes: '隔离资料' })
  library.characters.change({ action: 'register', kind: 'appearance', workId, characterId: person,
    selection: { chapterId: source, revision: 1, start: body.indexOf(appearance), end: body.indexOf(appearance) + appearance.length } })
  library.characters.change({ action: 'register', kind: 'mention', workId, characterId: person,
    selection: { chapterId, revision: 1, start: 0, end: mention.length } })
  const connection = { endpoint: 'https://qa.test/v1/chat/completions', model: '合成问答模型' }
  const model = {
    forTask: (purpose) => {
      assert.equal(purpose, 'qa')
      return connection
    },
    unlock: async () => key,
  }
  const qa = new BookQa({ using: async (action) => action(library) }, model)
  const calls = []
  let produce = ({ evidence }) => ({ answer: '沈砚第一次出场在《渡口》。', citations: [evidence[1].id] })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const payload = JSON.parse(options.body)
    const input = JSON.parse(payload.messages[1].content)
    calls.push(input)
    assert.equal(url, connection.endpoint)
    assert.equal(options.redirect, 'manual')
    assert.equal(options.headers.Authorization, 'Bearer ' + key)
    assert.equal(payload.model, connection.model)
    return Response.json({ choices: [{ message: { content: JSON.stringify(produce(input)) } }] })
  })

  assert.deepEqual(await qa.prepare(workId, '无匹配线索甲乙'), uncertain)
  const { status, token, endpoint, model: modelName, ...preview } = await qa.prepare(workId, question)
  assert.equal(status, 'ready')
  assert.equal(endpoint, connection.endpoint)
  assert.equal(modelName, connection.model)
  assert.deepEqual(preview.evidence.map(({ chapterTitle, quote }) => [chapterTitle, quote]), [['借灯', mention], ['渡口', appearance]])
  const [first, second] = preview.evidence
  assert.deepEqual(preview.people, [{ name: '沈砚', aliases: ['沈先生'], notes, details: {},
    records: [{ kind: 'mention', evidenceId: first.id }, { kind: 'appearance', evidenceId: second.id }] }])
  assert.equal(calls.length, 0)
  assert.deepEqual(await qa.source(token, second.id), { status: 'stale' })
  assert.deepEqual(await qa.send(token), { status: 'answered', answer: groundedFirst, citations: [second] })
  assert.deepEqual(calls, [preview])
  assert.deepEqual(await qa.send(token), { status: 'stale' })
  assert.deepEqual(await qa.source(token, first.id), { status: 'stale' })
  const located = await qa.source(token, second.id)
  assert.equal(located.chapter.workId, workId)
  assert.equal(located.chapter.chapterId, source)
  assert.equal(located.chapter.body.slice(located.start, located.end), appearance)

  for (const reply of [
    () => ({ answer: '无依据', citations: [] }),
    ({ evidence }) => ({ answer: '混有旧引用', citations: [evidence[1].id, second.id] }),
    () => ({ answer: '引用不存在', citations: ['fictitious'] }),
    ({ evidence }) => ({ answer: key, citations: [evidence[1].id] }),
  ]) {
    produce = reply
    const current = await qa.prepare(workId, question)
    assert.notEqual(current.evidence[1].id, second.id)
    assert.deepEqual(await qa.send(current.token), uncertain)
  }

  const stale = await qa.prepare(workId, question)
  assert.equal(library.saveChapter({ chapterId, revision: 1, body: mention + '\n潮声不绝。' }).kind, 'saved')
  assert.deepEqual(await qa.send(stale.token), { status: 'stale' })
  assert.equal(calls.length, 5)
  const cancelled = await qa.prepare(workId, question)
  qa.cancel(cancelled.token)
  assert.deepEqual(await qa.send(cancelled.token), { status: 'stale' })
  assert.equal(calls.length, 5)

  async function answer(questionText, raw, cite) {
    const ready = await qa.prepare(workId, questionText)
    assert.equal(ready.status, 'ready')
    const citations = ready.evidence.filter(cite)
    assert.ok(citations.length)
    produce = () => ({ answer: raw, citations: citations.map(({ id }) => id) })
    return { value: await qa.send(ready.token), citations }
  }
  const askAge = (raw, cite) => answer(ageQuestion, raw, cite)
  const atFerry = ({ quote }) => quote === appearance
  const atLamp = ({ quote }) => quote === mention
  assert.deepEqual((await askAge('沈砚今年二十七岁。', atFerry)).value, uncertain)
  assert.deepEqual((await answer(question, '沈砚第一次出场是在《借灯》。', atLamp)).value, uncertain)
  for (const equivalent of [
    '沈砚是在哪一章首次出场的？', '沈砚最早是在哪一章出场的', '哪一章是沈砚第一次出场',
    '请问，沈先生在第几章首度亮相？', '沈砚是在哪一章初登场的？', '在第几章，沈砚首次出场？',
  ]) {
    const result = await answer(equivalent, '沈砚第一次出场是在《渡口》。', atFerry)
    assert.deepEqual(result.value, { status: 'answered', answer: groundedFirst, citations: result.citations })
  }
  const otherPerson = library.characters.save({ workId, name: '余青', aliases: ['沈'], notes: '' })
  assert.equal((await answer('沈砚是在哪一章首次出场的？', groundedFirst, atFerry)).value.status, 'answered')
  for (const ambiguous of ['沈砚和余青是在哪一章首次出场的？', '他在提到沈砚后是哪一章首次出场的？']) {
    assert.deepEqual((await answer(ambiguous, groundedFirst, atFerry)).value, uncertain)
  }
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) {
    library.characters.save({ workId, name, aliases: ['首'], notes: '' })
  }
  assert.equal((await answer('沈先生是在哪一章首次出场的？', groundedFirst, atFerry)).value.status, 'answered')
  library.characters.save({ id: otherPerson, workId, name: '余青', aliases: ['沈先生'], notes: '' })
  assert.deepEqual((await answer('沈先生第一次出场在哪章？', groundedFirst, atFerry)).value, uncertain)
  assert.deepEqual(await qa.prepare(workId, '沈先生是在哪一章首次出场的？'), uncertain)
  library.characters.save({ id: otherPerson, workId, name: '余青', aliases: ['沈'], notes: '' })
  const corrected = await answer(question, '沈砚第一次出场是在《借灯》，今年二十七岁。', () => true)
  assert.deepEqual(corrected.value, { status: 'answered', answer: groundedFirst, citations: [corrected.citations[1]] })
  assert.deepEqual((await answer('沈砚做了什么？', '沈砚今年二十七岁。', atFerry)).value, uncertain)
  assert.equal((await answer('沈砚做了什么？', '沈砚推开舱门。', atFerry)).value.status, 'answered')

  const ageChapter = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '入城' }).volumes[0].chapters[2].id
  const ageLine = '沈砚现年二十八岁。'
  const hearsay = '船家说沈砚今年二十七岁。'
  assert.equal(library.saveChapter({ chapterId: ageChapter, revision: 0, body: hearsay + '\n' + ageLine }).kind, 'saved')
  assert.deepEqual((await askAge('沈砚今年二十七岁。', ({ quote }) => quote === hearsay)).value, uncertain)
  const textual = await askAge('沈砚今年二十八岁。', ({ quote }) => quote === ageLine)
  assert.deepEqual(textual.value, { status: 'answered', answer: '原文明确记载，沈砚的年龄为28岁。', citations: textual.citations })

  library.characters.save({ id: person, workId, name: '沈砚', aliases: ['沈先生'], notes, details: { age: '27岁' } })
  assert.deepEqual((await askAge('沈砚今年二十八岁。', ({ quote }) => quote === ageLine)).value, uncertain)
  assert.equal(library.saveChapter({ chapterId: ageChapter, revision: 1, body: '' }).kind, 'saved')
  const confirmed = await answer('请问沈先生的年龄是多少？', '沈砚今年二十七岁。', atFerry)
  assert.deepEqual(confirmed.value, { status: 'answered', answer: '已确认的人物资料记载，沈砚的年龄为27岁。原文出处用于定位人物。',
    citations: confirmed.citations })

  const late = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '夜市' }).volumes[0].chapters[3].id
  const lateBody = '沈砚赶到夜市。'
  assert.equal(library.saveChapter({ chapterId: late, revision: 0, body: lateBody }).kind, 'saved')
  library.characters.change({ action: 'register', kind: 'appearance', workId, characterId: person,
    selection: { chapterId: late, revision: 1, start: 0, end: lateBody.length } })
  assert.deepEqual((await answer(question, '沈砚第一次出场是在《夜市》。', ({ quote }) => quote === lateBody)).value, uncertain)
  assert.equal(library.saveChapter({ chapterId: source, revision: 1, body: '船头无人。' }).kind, 'saved')
  assert.deepEqual((await answer(question, '沈砚第一次出场是在《夜市》。', ({ quote }) => quote === lateBody)).value, uncertain)
})

test('物品首次以正式身份和当前卷章及选区顺序核证，确认摘要和关系只随相关问题发送', async (t) => {
  const library = new Library(':memory:')
  t.after(() => library.close())
  const { workId, volumeId, chapterId } = library.createWork({ bookTitle: '夜航', volumeTitle: '上卷', chapterTitle: '靠岸' }).chapter
  const { chapter: other } = library.createWork({ bookTitle: '别书', volumeTitle: '异卷', chapterTitle: '市集' })
  const next = library.changeDirectory({ kind: 'add-volume', workId, title: '下卷' }).volumes[1].id
  const { id: later } = library.changeDirectory({ kind: 'add-chapter', workId, volumeId: next, title: '归航' }).volumes[1].chapters[0]
  const firstLine = '船头挂起渡口青灯。', nextLine = '灯罩映在湿石上。', duplicate = '城楼青灯点亮。', laterLine = '船头的渡口青灯又亮起来。'
  const summaryLine = '巡船靠岸时听见三声钟响。'
  const firstBody = [firstLine, nextLine, duplicate, summaryLine].join('\n')
  for (const [id, body] of [[chapterId, firstBody], [later, laterLine], [other.chapterId, '别书青灯。']]) {
    assert.equal(library.saveChapter({ chapterId: id, revision: 0, body }).kind, 'saved')
  }
  const main = randomUUID(), same = randomUUID(), unrelated = randomUUID()
  for (const [id, owner, name, aliases, description] of [
    [main, workId, '青灯', ['渡口青灯'], '船头所用。'], [same, workId, '青灯', ['城楼青灯'], '城楼所用。'],
    [unrelated, workId, '星盘', [], '无关条目。'], [randomUUID(), other.workId, '青灯', [], '别书秘密。'],
  ]) library.world.save({ id, workId: owner, kind: 'item', name, aliases, description })
  const person = library.characters.save({ workId, name: '巡夜人', aliases: [], notes: '' })
  library.world.changeReference({ action: 'save', workId, reference: { id: randomUUID(), fromId: main,
    to: { kind: 'character', id: person }, label: '保管人' } })
  function anchor(id, quote) {
    const chapter = library.readChapter(id)
    const start = chapter.body.indexOf(quote)
    return { chapter, selection: { chapterId: id, revision: chapter.revision, start, end: start + quote.length } }
  }
  for (const [id, target, quote] of [[later, main, laterLine], [chapterId, main, nextLine], [chapterId, same, duplicate], [chapterId, main, firstLine]]) {
    library.world.changeSource({ action: 'register', workId, entryId: target, selection: anchor(id, quote).selection })
  }
  const { chapter, selection } = anchor(chapterId, summaryLine)
  const saved = evidenceSnapshot(chapterId, selectedAnchor(chapter, selection), chapter.body)
  library.summaries.put({ id: randomUUID(), revision: 1, text: '渡口青灯随船靠岸。', evidence: saved })
  library.summaries.put({ id: randomUUID(), revision: 0, text: '青灯旧稿秘闻。', evidence: { ...saved, bodyHash: '0'.repeat(64) } })
  const connection = { endpoint: 'https://qa.test/v1/chat/completions', model: '合成问答模型' }
  const model = {
    forTask: (purpose) => {
      assert.equal(purpose, 'qa')
      return connection
    },
    unlock: async () => key,
  }
  const qa = new BookQa({ using: async (action) => action(library) }, model)
  let produce, input
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    input = JSON.parse(JSON.parse(options.body).messages[1].content)
    return Response.json({ choices: [{ message: { content: JSON.stringify(produce(input)) } }] })
  })
  const ask = '渡口青灯第一次出现在哪章？'
  const answer = '渡口青灯第一次出现在《靠岸》。'
  const idOf = (preview, line) => preview.evidence.find(({ quote }) => quote === line).id
  async function reply(question, text, choose) {
    const { status, endpoint, model, token, ...preview } = await qa.prepare(workId, question)
    assert.equal(status, 'ready')
    const citations = choose(preview)
    produce = () => ({ answer: text, citations })
    const value = await qa.send(token)
    assert.deepEqual(input, preview)
    return { value, preview, token }
  }
  const valid = await reply(ask, answer, (preview) => [idOf(preview, firstLine)])
  assert.deepEqual(valid.value, { status: 'answered', answer, citations: [valid.preview.evidence[0]] })
  const firstId = idOf(valid.preview, firstLine)
  const source = await qa.source(valid.token, firstId)
  assert.equal(source.chapter.body.slice(source.start, source.end), firstLine)
  const scope = JSON.stringify(valid.preview)
  assert.ok(['无关条目', '别书秘密', '旧稿秘闻', '保管人'].every((text) => !scope.includes(text)))
  assert.deepEqual(valid.preview.summaries, [{ text: '渡口青灯随船靠岸。', evidenceId: idOf(valid.preview, summaryLine) }])
  assert.equal(valid.preview.world.find(({ aliases }) => aliases.includes('渡口青灯')).firstEvidenceId, firstId)

  for (const [question, text, pick] of [
    [ask, '渡口青灯第一次出现在《归航》。', (p) => [idOf(p, laterLine)]],
    [ask, answer, (p) => [idOf(p, nextLine)]], [ask, answer, (p) => [idOf(p, duplicate)]],
    [ask, '城楼青灯第一次出现在《靠岸》。', (p) => [idOf(p, firstLine)]],
    [ask, answer, () => [firstId]], [ask, answer, (p) => [idOf(p, firstLine), '未知']],
    ['青灯首次出现在哪一章？', '青灯第一次出现在《靠岸》。', (p) => [idOf(p, firstLine)]],
  ]) assert.deepEqual((await reply(question, text, pick)).value, uncertain)
  for (const verb of ['最先出现', '首次见于', '首见于']) {
    const question = `渡口青灯${verb}哪一章？`
    assert.equal((await reply(question, answer, (p) => [idOf(p, firstLine)])).value.answer, answer)
    assert.deepEqual((await reply(question, '渡口青灯最先见于《归航》。', (p) => [idOf(p, laterLine)])).value, uncertain)
  }
  const onsetQuestions = [
    '渡口青灯是从哪一章开始出现的？', '渡口青灯从哪一章开始出现？', '渡口青灯从哪章开始出现？', '渡口青灯在哪一章开始出现？',
    '渡口青灯从第几章起出现？', '从哪一章起，渡口青灯才开始出现？', '在哪一章开始出现渡口青灯？',
    '渡口青灯开始出现的章节是第几章？', '渡口青灯开始在哪一章出现？', '渡口青灯的出现是从哪一章开始的？',
    '请问，从第几章起，渡口青灯才出现？', '从哪一章开始，渡口青灯出现？', '哪一章是渡口青灯开始出现的？',
    '渡口青灯 从 哪一章 开始 出现？',
  ]
  for (const question of onsetQuestions) {
    assert.deepEqual((await reply(question, '渡口青灯从《归航》开始出现。', (p) => [idOf(p, laterLine)])).value, uncertain, question)
    const result = await reply(question, answer, (p) => [idOf(p, firstLine)])
    assert.equal(result.value.answer, answer, question)
    const point = await qa.source(result.token, idOf(result.preview, firstLine))
    assert.equal(point.chapter.body.slice(point.start, point.end), firstLine, question)
  }
  for (const question of ['青灯从哪章开始出现？', '渡口青灯和城楼青灯在哪一章开始出现？', '从哪章起，提到渡口青灯的它开始出现？']) {
    assert.deepEqual((await reply(question, answer, (p) => [idOf(p, firstLine)])).value, uncertain, question)
  }
  const plainLocation = await reply('渡口青灯在哪一章出现？', '《归航》中也有渡口青灯。', (p) => [idOf(p, laterLine)])
  assert.equal(plainLocation.value.answer, '《归航》中也有渡口青灯。')

  const general = await reply('渡口青灯和巡夜人是什么关系？', '巡夜人保管这盏灯。', (p) => [idOf(p, firstLine)])
  assert.equal(general.value.answer, '巡夜人保管这盏灯。')
  assert.deepEqual(general.preview.relations, [{ from: '青灯', fromEntry: general.preview.world.findIndex(({ aliases }) =>
    aliases.includes('渡口青灯')) + 1, label: '保管人', to: '巡夜人', toKind: 'character', toRecord: 1 }])
  const chapterOnly = await qa.prepare(workId, '《靠岸》讲了什么？')
  assert.deepEqual(chapterOnly.summaries.map(({ text }) => text), ['渡口青灯随船靠岸。'])

  const change = await qa.prepare(workId, ask)
  assert.equal(library.saveChapter({ chapterId, revision: 1, body: firstBody.replace(firstLine, '船头挂起空绳。') }).kind, 'saved')
  assert.deepEqual(await qa.send(change.token), { status: 'stale' })
  const missing = await reply(ask, '渡口青灯第一次出现在《归航》。', (p) => [idOf(p, laterLine)])
  assert.deepEqual(missing.value, uncertain)
  assert.equal(missing.preview.summaries.length, 0)
})
