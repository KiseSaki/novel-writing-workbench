import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { LibraryStore } from '../src/main/library-store.ts'
import { ModelConnection } from '../src/main/model-settings.ts'
import { WritingTools } from '../src/main/writing-tools.ts'
import { writingDirections } from '../src/main/analysis-provider.ts'
import { viewpointLabels } from '../src/shared/secret-knowledge.ts'
import { writingFragment, writingTasks } from '../src/shared/writing-tools.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { keyedFields, styleDraftOf } from '../src/shared/style-profile.ts'

const original = '无人借阅首句。\n船家举起青灯。\n未选末句。'
const chosen = '船家举起青灯。'
const evidence = '石阶浸水。'
const secret = 'synthetic-writing-test-only'
const materialText = '潮门只在低潮开启。'
const directions = [{ title: '问灯', text: '阿禾停下来。\n\n她只问了一声。' }, { title: '急行', text: '无人回头。' }]
const accepted = '她只问了一声。'
const range = (body, text) => ({ start: body.indexOf(text), end: body.indexOf(text) + text.length })

async function setup(t) {
  const data = await mkdtemp(path.join(tmpdir(), 'workbench-writing-tools-'))
  const store = new LibraryStore(data)
  const library = await store.open()
  const settings = new ModelConnection(path.join(data, 'model.json'), {
    available: async () => true, encrypt: async () => Buffer.from('合成密文'), decrypt: async () => secret,
  })
  const endpoint = 'https://writing.test/v1/chat/completions'
  await settings.save({ endpoint, model: '合成写作模型', key: secret })
  const home = library.createWork({ bookTitle: '合成·南埠夜航', volumeTitle: '潮声', chapterTitle: '借灯' }).chapter
  const { workId, volumeId, chapterId } = home
  const other = library.createWork({ bookTitle: '别书', volumeTitle: '别卷', chapterTitle: '别章' }).chapter
  library.saveChapter({ chapterId: other.chapterId, revision: 0, body: '别书原文不可发送。' })
  library.world.save({ id: randomUUID(), workId: other.workId, name: '别书设定', kind: 'rule', description: '隔离设定', aliases: [] })
  const directory = library.changeDirectory({ kind: 'add-chapter', workId, volumeId, title: '渡口' })
  const sourceId = directory.volumes[0].chapters.at(-1).id
  library.saveChapter({ chapterId: sourceId, revision: 0, body: '检索章未选首句。' + evidence + '检索章未选尾句。' })
  await store.save({ chapterId, revision: 0, body: original })
  library.openChapter(workId, chapterId)
  const place = randomUUID()
  library.world.save({ id: place, workId, name: '潮门', kind: 'place', description: materialText, aliases: [] })
  library.characters.save({ workId, name: '未选人物', aliases: [], notes: '未选人物资料。' })
  const service = new WritingTools(store, settings)
  const scope = { workId, volumeId, chapterId, revision: 1, body: original, ...range(original, chosen) }
  const excerpt = { chapterId: sourceId, revision: 1, quote: evidence, ...range('检索章未选首句。' + evidence, evidence) }
  const calls = []
  let fail = false, styleReply, constrainedReply
  const raw = new Database(store.dbPath)
  t.after(async () => { raw.close(); store.close(); await rm(data, { recursive: true, maxRetries: 3 }) })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const payload = JSON.parse(options.body)
    const input = JSON.parse(payload.messages[1].content)
    assert.equal(url, endpoint)
    assert.equal(options.redirect, 'manual')
    assert.equal(options.headers.Authorization, 'Bearer ' + secret)
    assert.equal(payload.model, '合成写作模型')
    calls.push({ prompt: payload.messages[0].content, input })
    if (fail) return new Response(null, { status: 503 })
    if (input.samples) return Response.json({ choices: [{ message: { content: JSON.stringify(styleReply) } }] })
    if (input.constraints) return Response.json({ choices: [{ message: { content: JSON.stringify(constrainedReply) } }] })
    return Response.json({ choices: [{ message: { content: JSON.stringify({ options: [
      ...directions, { title: '回显密钥', text: secret }, { title: '重复文', text: directions[0].text },
    ] }) } }] })
  })
  const form = { task: 'brainstorm', instruction: '保留悬念。', materials: ['world:' + place], sources: [excerpt] }
  async function prompt(id, input = {}) { return service.prepare({ id, ...form, ...input }) }
  async function generated() {
    const { id } = await service.open(scope)
    const preview = await prompt(id)
    await service.generate(id, preview.token)
    return id
  }
  const choice = { option: 0, ...range(directions[0].text, accepted) }
  return { library, raw, settings, service, scope, other, excerpt, calls, place, prompt, generated, choice,
    setServiceFailure(value) { fail = value }, setStyleReply(value) { styleReply = value },
    setConstrainedReply(value) { constrainedReply = value } }
}

test('V2.5 样章预览绑定已保存原文，创作预览绑定正式档案和本书稳定人物身份', async (t) => {
  const { library, service, scope, calls, other, excerpt, setStyleReply, setServiceFailure } = await setup(t)
  const { workId } = scope
  const lead = library.characters.save({ workId, name: '青禾', notes: '人物卡私注', aliases: [] })
  const namesake = library.characters.save({ workId, name: '青禾', notes: '另一个人', aliases: [] })
  const { id } = await service.open(scope)
  assert.equal((await service.styleState(id)).profile, null)
  await assert.rejects(service.stylePrepare(id, [other.chapterId], []), /已变化/u)
  const first = await service.stylePrepare(id, [excerpt.chapterId], [lead])
  library.saveChapter({ chapterId: excerpt.chapterId, revision: 1, body: '章内容已改。' })
  await assert.rejects(service.styleGenerate(id, first.token), /已变化/u)
  assert.equal(calls.length, 0)

  const fields = keyedFields((key) => key === 'viewpoint' ? '模型推测视角' : '')
  setStyleReply({ fields, voices: { [lead]: '先问再答' } })
  const second = await service.stylePrepare(id, [excerpt.chapterId], [lead])
  const candidate = await service.styleGenerate(id, second.token)
  const { endpoint, token, model, ...input } = second
  assert.deepEqual(calls[0].input, input)
  assert.deepEqual(input.people, [{ id: lead, title: '青禾' }])
  assert.equal(library.webdav.snapshot(workId).styleProfile, undefined)
  const correction = { ...candidate.draft, fields: { ...candidate.draft.fields, viewpoint: '贴近主角感知' } }
  const confirmed = (await service.styleSave(id, correction, candidate.token)).value.profile
  assert.deepEqual(confirmed.fields.viewpoint, { text: '贴近主角感知', edited: true })
  assert.equal(confirmed.samples[0].revision, 2)
  library.saveChapter({ chapterId: excerpt.chapterId, revision: 2, body: '取样后章又改。' })
  assert.deepEqual((await service.styleState(id)).changedSamples, [excerpt.chapterId])

  setStyleReply({ fields, voices: { [namesake]: '越界猜测' } })
  await assert.rejects(service.styleGenerate(id, (await service.stylePrepare(id, [excerpt.chapterId], [lead])).token), /没有返回有效/u)
  setServiceFailure(true)
  await assert.rejects(service.styleGenerate(id, (await service.stylePrepare(id, [excerpt.chapterId], [lead])).token), /未能收到/u)
  setServiceFailure(false)
  assert.deepEqual(library.webdav.styles.read(workId), confirmed)
  const request = { id, task: 'polish', instruction: '', materials: [], sources: [] }
  await assert.rejects(service.prepare({ ...request, stylePeople: [namesake] }), /已变化/u)
  const writing = await service.prepare({ ...request, stylePeople: [lead] })
  assert.deepEqual(writing.style, [
    { label: '已确认文风档案', text: '叙述视角：贴近主角感知' },
    { label: '对白风格 · 青禾 · ' + lead, text: '先问再答' },
  ])
  const edit = styleDraftOf(confirmed)
  edit.voices[lead] = '保留一句反问'
  await service.styleSave(id, edit)
  await assert.rejects(service.generate(id, writing.token), /已变化/u)
  const unselected = await service.prepare(request)
  await service.generate(id, unselected.token)
  assert.equal(Object.hasOwn(calls.at(-1).input, 'style'), false)
  assert.equal(library.readChapter(scope.chapterId).body, scope.body)
  const { chapter: beside } = library.openChapter(other.workId, other.chapterId)
  assert.equal((await service.open({ ...beside, start: 0, end: 0 })).styleVoices, null)
})

test('M3.4 七项作者任务逐项分派，确切发送范围仅含选段和本作品选材，失败可重新预览', async (t) => {
  const { service, scope, calls, prompt, other, excerpt, setServiceFailure } = await setup(t)
  const { id, materials } = await service.open(scope)
  assert.ok(materials.some((item) => item.label.includes('潮门')))
  assert.ok(materials.every((item) => !JSON.stringify(item).includes('别书')))
  for (const task of Object.keys(writingTasks).filter((task) => !['dialogue', 'roleplay', 'unblock'].includes(task))) {
    const preview = await prompt(id, { task })
    const { token, endpoint, model, ...input } = preview
    assert.deepEqual(input, { task, instruction: '保留悬念。', original: chosen,
      materials: [{ label: '设定 · 潮门', text: '潮门\n' + materialText }],
      sources: [{ label: '渡口', text: evidence }] })
    assert.deepEqual(await service.generate(id, token), directions)
    assert.deepEqual(calls.at(-1).input, input)
    assert.ok(calls.at(-1).prompt.includes(writingDirections[task]))
  }
  assert.equal(calls.length, 7)
  await assert.rejects(prompt(id, { sources: [{ ...excerpt, chapterId: other.chapterId }] }), /已变化/u)
  await assert.rejects(prompt(id, { sources: [{ ...excerpt, quote: '不是逐字原文' }] }), /已变化/u)
  assert.equal(calls.length, 7)
  setServiceFailure(true)
  await assert.rejects(service.generate(id, (await prompt(id)).token), /可以继续写作/u)
  setServiceFailure(false)
  assert.deepEqual(await service.generate(id, (await prompt(id)).token), directions)
  assert.equal(writingFragment('潮𠮷水', 1, 2), undefined)
  assert.equal(writingFragment('潮𠮷水', 1, 3), '𠮷')
})

test('V4.7 带条件解卡发送所选线索，保留冲突报告并只在确认采用时写入', async (t) => {
  const { service, library, scope, calls, prompt, setConstrainedReply } = await setup(t)
  const { id } = await service.open(scope)
  const constraints = { required: ['主角进城'], forbidden: ['守卫放水', '添新人物'] }
  await assert.rejects(prompt(id, { task: 'unblock', constraints: { required: [], forbidden: [] } }), /至少一项/u)
  const report = { clues: [{ ref: 3, use: '按已知开门时间核验。' }], costs: [{ person: '阿禾', price: '交出借来的青灯。' }],
    checks: [{ status: 'met', reason: '成功进城。' }, { status: 'met', reason: '守卫照常核验。' }, { status: 'met', reason: '仅用既有人物。' }] }
  const valid = { ...directions[0], report }
  const conflict = { ...directions[1], report: { ...report, checks: [report.checks[0],
    { status: 'unmet', reason: '守卫放水。' }, { status: 'unmet', reason: '添新人物。' }] } }
  setConstrainedReply({ options: [valid, { title: '伪造线索', text: '没有材料', report: { ...report, clues: [{ ref: 9, use: '无来源' }] } }, conflict] })
  const preview = await prompt(id, { task: 'unblock', constraints })
  assert.deepEqual(preview.constraints, constraints)
  const applied = await service.generate(id, preview.token)
  assert.deepEqual(applied, [valid, conflict])
  assert.deepEqual(calls.at(-1).input.constraints, constraints)
  assert.match(calls.at(-1).prompt, /report\.checks/u)
  assert.equal(library.readChapter(scope.chapterId).body, original)
  assert.equal(library.readOutline({ ...scope, level: 'chapter' }).body, '')
  service.cancel(id)
  await assert.rejects(service.apply({ id, choice: { option: 0, ...range(valid.text, accepted) }, destination: 'chapter' }), /已变化/u)
  const opened = await service.open(scope)
  const ready = await prompt(opened.id, { task: 'unblock', constraints })
  await service.generate(opened.id, ready.token)
  await service.apply({ id: opened.id, choice: { option: 0, ...range(valid.text, accepted) }, destination: 'chapter' })
  assert.equal(library.readOutline({ ...scope, level: 'chapter' }).body, accepted)
  assert.equal(library.readChapter(scope.chapterId).body, original)
})

test('V2.3 对话辅助冻结目标章与角色已知，拒绝混入作者选材并验证真实请求', async (t) => {
  const { library, service, settings, scope, calls, excerpt, other } = await setup(t)
  const { workId, chapterId } = scope
  const personId = library.characters.save({ workId, name: '阿禾', notes: '人物卡夹带作者答案', aliases: [] })
  const friend = library.characters.save({ workId, name: '阿禾', notes: '', aliases: [] })
  const outside = library.characters.save({ workId: other.workId, name: '别书阿禾', notes: '', aliases: [] })
  const record = (value) => {
    const saved = { id: randomUUID(), chapterId, ...value }
    library.secrets.save(workId, { record: saved })
    return saved
  }
  const partial = record({ kind: 'secret', title: '作者专用标题', answer: '作者最终答案' })
  const missing = record({ kind: 'secret', title: '从未登记的秘密', answer: '未登记答案' })
  const unknown = record({ kind: 'secret', title: '明确未知的秘密', answer: '明确未知答案' })
  record({ kind: 'knowledge', secretId: unknown.id, personId, status: 'unknown', text: '' })
  record({ kind: 'knowledge', secretId: missing.id, personId: friend, status: 'known', text: '他人私知' })
  const state = record({ kind: 'knowledge', secretId: partial.id, personId, status: 'partial', text: '只知旧锁有划痕' })
  record({ kind: 'reveal', secretId: partial.id, chapterId: excerpt.chapterId, text: '读者在后章才揭晓' })
  record({ kind: 'knowledge', secretId: partial.id, chapterId: excerpt.chapterId, personId, status: 'known', text: '角色在后章才确认' })
  const { id, perspectiveOptions } = await service.open(scope)
  const labels = viewpointLabels(perspectiveOptions.people)
  assert.equal(labels.get(personId), '阿禾 · ' + personId.slice(0, 8))
  assert.equal(labels.get(friend), '阿禾 · ' + friend.slice(0, 8))
  const form = { id, task: 'dialogue', instruction: '追问锁的来处。', materials: [], sources: [], perspective: { chapterId, personId } }
  for (const invalid of [{ perspective: { chapterId, personId: outside } },
    { perspective: { chapterId: other.chapterId, personId } }, { materials: ['person:' + personId] }, { sources: [excerpt] }]) {
    await assert.rejects(service.prepare({ ...form, ...invalid }), /对话辅助/u)
  }
  const { token, endpoint: _endpoint, model: _model, ...input } = await service.prepare(form)
  assert.deepEqual(input, { task: 'dialogue', instruction: form.instruction, original: '', sources: [],
    perspective: { chapter: '借灯', person: '阿禾' }, materials: [{ label: '部分知道', text: '只知旧锁有划痕' }] })
  assert.deepEqual(calls, [])
  await service.generate(id, token)
  assert.deepEqual(calls.map((call) => call.input), [input])
  assert.match(calls[0].prompt, /部分知情不得补全/u)
  const otherView = await service.prepare({ ...form, perspective: { chapterId, personId: friend } })
  await service.generate(id, otherView.token)
  assert.deepEqual(calls.at(-1).input.materials, [{ label: '知道', text: '他人私知' }])
  const trial = { ...form, task: 'roleplay' }
  await assert.rejects(service.prepare(trial), /模型设置/u)
  await settings.change({ op: 'route', purpose: 'roleplay', id: (await settings.catalog()).routes.default })
  const roleplay = await service.prepare(trial)
  await service.generate(id, roleplay.token)
  assert.deepEqual(calls.at(-1).input, { ...input, task: 'roleplay' })
  assert.match(calls.at(-1).prompt, /不代说其他人物/u)
  const later = await service.prepare({ ...form, perspective: { chapterId: excerpt.chapterId, personId } })
  library.secrets.save(workId, { record: { ...state, text: '只知旧锁有两道划痕' } })
  await service.generate(id, later.token)
  assert.deepEqual(calls.at(-1).input.materials, [{ label: '知道', text: '角色在后章才确认' }])
  const stale = await service.prepare(form)
  library.secrets.save(workId, { record: { ...state, text: '已修订前章' } })
  await assert.rejects(service.generate(id, stale.token), /已变化/u)
  assert.equal(calls.length, 4)
})

test('M3.4 取消、范围变化、切章和模型变化均使发送确认失效', async (t) => {
  const { library, raw, service, settings, scope, other, excerpt, calls, prompt } = await setup(t)
  let { id } = await service.open(scope)
  let preview = await prompt(id)
  service.cancel(id)
  await assert.rejects(service.generate(id, preview.token), /已变化/u)
  ;({ id } = await service.open(scope))
  preview = await prompt(id)
  raw.prepare('UPDATE chapters SET body = body || ? WHERE id = ?').run('同修订的新字', scope.chapterId)
  await assert.rejects(service.generate(id, preview.token), /已变化/u)
  raw.prepare('UPDATE chapters SET body = ? WHERE id = ?').run(original, scope.chapterId)
  preview = await prompt(id)
  raw.prepare('UPDATE chapters SET revision = revision + 1 WHERE id = ?').run(excerpt.chapterId)
  await assert.rejects(service.generate(id, preview.token), /已变化/u)
  preview = await prompt(id, { sources: [] })
  await settings.save({ endpoint: 'https://writing.test/v1/chat/completions', model: '变更模型', key: '' })
  await assert.rejects(service.generate(id, preview.token), /已变化/u)
  preview = await prompt(id, { sources: [] })
  library.openChapter(other.workId, other.chapterId)
  await assert.rejects(service.generate(id, preview.token), /已变化/u)
  assert.deepEqual(calls, [])
  assert.equal(library.chapterHistory(scope.chapterId).versions.length, 0)
})

test('M3.4 正文采用事务回滚历史与正文，重试后一次提交并可逐字找回原稿', async (t) => {
  const { library, raw, service, scope, generated, choice } = await setup(t)
  const id = await generated()
  const apply = (destination = 'replace') => service.apply({ id, choice, destination })
  raw.exec("CREATE TRIGGER stop_adoption BEFORE UPDATE OF body ON chapters BEGIN SELECT RAISE(ABORT, '合成事务回滚'); END")
  await assert.rejects(apply(), /合成事务回滚/u)
  assert.equal(library.readChapter(scope.chapterId).body, original)
  assert.deepEqual(library.chapterHistory(scope.chapterId).versions, [])
  raw.exec('DROP TRIGGER stop_adoption')
  const results = await Promise.allSettled([apply(), apply()])
  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected'])
  const expected = original.replace(chosen, accepted)
  assert.equal(results[0].value.value.body, expected)
  const { current, versions } = library.chapterHistory(scope.chapterId)
  assert.equal(current.body, expected)
  assert.equal(current.revision, 2)
  assert.equal(versions.length, 1)
  assert.equal(library.readChapterVersion(scope.chapterId, versions[0].id), original)
  const snapshot = readSnapshot(JSON.stringify(library.webdav.snapshot(scope.workId)), scope.workId)
  assert.equal(snapshot.history[0].body, original)
  assert.ok(!JSON.stringify(snapshot).includes(directions[1].text))
})

test('M3.4 目标大纲和已有方案按原文与修订核对，正式保存只写指定层级', async (t) => {
  const { library, service, scope, generated, choice, other, raw } = await setup(t)
  let id = await generated()
  library.saveOutline({ ...scope, level: 'volume', revision: 0, body: '新增卷纲。' })
  await assert.rejects(service.apply({ id, destination: 'volume', choice }), /已变化/u)
  library.openChapter(other.workId, other.chapterId)
  await assert.rejects(service.apply({ id, destination: 'chapter', choice }), /已变化/u)
  library.openChapter(scope.workId, scope.chapterId)
  const plan = await service.apply({ id, destination: 'chapter', choice: { option: 0, start: 0, end: directions[0].text.length } })
  assert.equal(plan.value.outline.body, directions[0].text)
  assert.equal(library.readOutline({ ...scope, level: 'work' }).body, '')
  assert.equal(library.readChapter(scope.chapterId).body, original)

  ;({ id } = await service.open(scope))
  const saved = { level: 'chapter', ...range(plan.value.outline.body, accepted) }
  raw.prepare('UPDATE chapter_outlines SET body = ? WHERE owner_id = ?').run('同修订异文。', scope.chapterId)
  await assert.rejects(service.apply({ id, destination: 'insert', choice: saved }), /已变化/u)
  raw.prepare('UPDATE chapter_outlines SET body = ? WHERE owner_id = ?').run(plan.value.outline.body, scope.chapterId)
  const result = await service.apply({ id, destination: 'insert', choice: saved })
  assert.equal(result.value.body, original.replace(chosen, chosen + accepted))
  assert.equal(library.readOutline({ ...scope, level: 'chapter' }).body, plan.value.outline.body)
})
