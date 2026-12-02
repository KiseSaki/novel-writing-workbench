import { removeV33Schema } from './legacy-review-schema.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { initializeLibrary, inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { ModelConnection } from '../src/main/model-settings.ts'
import { genreSamples, readWorkflowDefinition, sampleSteps } from '../src/shared/ai-workflows.ts'
import { mergeWork, syncVersion } from '../src/shared/webdav-merge.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'
import { sandboxFixture } from './v3.1-sandbox-fixture.mjs'

const template = (title) => readWorkflowDefinition({
  ...genreSamples.suspense, id: randomUUID(), kind: 'template', title, archived: false,
})
const workflow = () => readWorkflowDefinition({
  id: randomUUID(), kind: 'workflow', title: '提取、确认与审查', archived: false, input: 'chapter-template', steps: sampleSteps,
})

test('V3.2 从 V3.1 库打开现有资料，工作流保存仅更新所属作品并拒绝过期编辑', async (t) => {
  const { work, other } = await sandboxFixture()
  const db = new Database(':memory:')
  initializeLibrary(db)
  const library = new Library(db)
  t.after(() => library.close())
  const endpoint = '合成 WebDAV'
  for (const item of [work, other]) assert.ok(library.webdav.apply(endpoint, undefined, item, '"旧稿"', 1))
  const initial = library.webdav.snapshot(work.id)
  removeV33Schema(db)
  db.exec('DROP TABLE ai_workflows; PRAGMA user_version=26')
  assert.equal(inspectLibrary(db).legacy, true)
  upgradeLegacyLibrary(db)
  assert.equal(db.pragma('user_version', { simple: true }), 40)
  assert.deepEqual(library.webdav.snapshot(work.id), initial)
  const flow = workflow()
  const genre = template('渡口悬疑模板')
  library.webdav.saveWorkflow(work.id, { record: flow, expected: null })
  library.webdav.saveWorkflow(work.id, { record: genre, expected: null })
  const renamed = { ...genre, title: '悬疑模板第二稿' }
  library.webdav.saveWorkflow(work.id, { record: renamed, expected: JSON.stringify(genre) })
  assert.throws(() => library.webdav.saveWorkflow(work.id, { record: genre, expected: JSON.stringify(genre) }), /已变化/u)
  const snapshot = readSnapshot(syncVersion(library.webdav.snapshot(work.id)).json, work.id)
  assert.equal(snapshot.version, 16)
  assert.deepEqual(snapshot.workflows.find(({ id }) => id === genre.id), renamed)
  assert.deepEqual(snapshot.styleProfile, work.styleProfile)
  assert.equal(library.webdav.snapshot(other.id).workflows, undefined)
  assert.equal(library.webdav.snapshot(work.id, true).workflows, undefined)
})

test('V3.2 远端 v16 同项编辑走现有裁决，旧快照和独立定义保留，额外本机数据被拒绝', async () => {
  const { work } = await sandboxFixture()
  const entry = template('共同模板')
  const one = template('手机独立模板'), two = workflow()
  const shape = (records) => readSnapshot(JSON.stringify({ ...work, version: 16, workflows: records }), work.id)
  const original = shape([entry])
  const phone = shape([{ ...entry, prompt: '保留手机版提示词' }, one])
  const desktop = shape([{ ...entry, prompt: '保留桌面版提示词' }, two])
  const id = `workflow:${entry.id}`
  assert.deepEqual(mergeWork(original, phone, desktop).missing, [id])
  const decided = mergeWork(original, phone, desktop, { [id]: { side: 'remote' } })
  assert.deepEqual(decided.missing, [])
  const records = readSnapshot(syncVersion(decided.work).json, work.id).workflows
  assert.deepEqual(records.find((item) => item.id === entry.id), desktop.workflows.find((item) => item.id === entry.id))
  assert.ok(records.some((item) => item.id === one.id))
  assert.ok(records.some((item) => item.id === two.id))
  assert.deepEqual(mergeWork(original, phone, work).work.workflows, phone.workflows)
  for (const field of ['credential', 'modelId', 'activeRun', 'candidates']) {
    assert.throws(() => shape([{ ...entry, [field]: '错误的本机字段' }]), /快照不完整/u)
  }
  assert.throws(() => shape([{ ...two, steps: [{ task: 'extract', role: 'extract' }] }]), /快照不完整/u)
})

test('V3.2 单模型文件迁移后仍能用于已有任务，步骤没有显式映射时无法取到常用凭据', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'model.json')
  const legacy = { endpoint: 'https://model-a.example/v1/chat/completions', model: '模型甲' }
  const addition = { endpoint: 'https://model-b.example/v1/chat/completions', model: '模型乙' }
  const first = randomUUID(), second = randomUUID()
  const cipher = new Map()
  const secure = {
    available: async () => true,
    encrypt: async (key) => {
      const sealed = randomUUID()
      cipher.set(sealed, key)
      return Buffer.from(sealed)
    },
    decrypt: async (buffer) => cipher.get(buffer.toString()) ?? '',
  }
  const encryptedKey = (await secure.encrypt(first)).toString('base64')
  await writeFile(file, JSON.stringify({ ...legacy, encryptedKey }), 'utf8')
  const settings = new ModelConnection(file, secure)
  assert.equal(await settings.unlock(settings.forTask('knowledge')), first)
  assert.equal(settings.forTask('extract'), undefined)
  const created = await settings.change({ op: 'save', ...addition, key: second })
  const id = created.profiles.find(({ model }) => model === addition.model).id
  await settings.change({ op: 'route', purpose: 'extract', id })
  await settings.change({ op: 'route', purpose: 'qa', id })
  const reopened = new ModelConnection(file, secure)
  assert.equal(await reopened.unlock(reopened.forTask('analysis')), first)
  assert.equal(await reopened.unlock(reopened.forTask('extract')), second)
  assert.equal(await reopened.unlock(reopened.forTask('qa')), second)
  assert.equal(reopened.forTask('audit'), undefined)
  const profile = (await reopened.catalog()).profiles.find((item) => item.id === id)
  assert.deepEqual(profile, { ...addition, id, hasKey: true })
  await assert.rejects(reopened.change({ op: 'save', id, ...legacy, key: '' }), /填写密钥/u)
  for (const secret of [first, second]) {
    assert.equal((await readFile(file, 'utf8')).includes(secret), false)
    assert.equal(JSON.stringify(await reopened.catalog()).includes(secret), false)
  }
  await reopened.change({ op: 'remove', id })
  assert.equal(reopened.forTask('extract'), undefined)
  assert.equal((await reopened.catalog()).routes.extract, id)
})
