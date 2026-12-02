import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SaveQueue } from '../src/renderer/save-queue.ts'

const initial = { body: '', revision: 0 }

function deferred() {
  const { promise, resolve } = Promise.withResolvers()
  return { promise, resolve }
}

test('在途新文字不得被旧回执标成已保存，且只能串行用新修订号提交', async () => {
  const first = deferred()
  const second = deferred()
  const writes = []
  const statuses = []
  const queue = new SaveQueue('章甲', initial, (write) => {
    writes.push(write)
    return writes.length === 1 ? first.promise : second.promise
  }, (status) => statuses.push(status))

  queue.edit('甲')
  const flushing = queue.flush()
  await Promise.resolve()
  queue.edit('甲乙')
  assert.equal(queue.flush(), flushing)
  assert.deepEqual(writes, [{ chapterId: '章甲', revision: 0, body: '甲' }])
  first.resolve({ kind: 'saved', revision: 1 })
  await Promise.resolve()
  assert.equal(queue.status, 'saving')
  assert.equal(statuses.includes('saved'), false)
  assert.deepEqual(writes[1], { chapterId: '章甲', revision: 1, body: '甲乙' })

  second.resolve({ kind: 'saved', revision: 2 })
  assert.equal(await flushing, true)
  assert.equal(queue.savedRevision, 2)
  assert.equal(statuses.at(-1), 'saved')
})

test('停输 500 毫秒、持续输入约 3 秒，组合时暂停', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const writes = []
  const queue = new SaveQueue('章甲', initial, async (write) => {
    writes.push(write.body)
    return { kind: 'saved', revision: write.revision + 1 }
  }, () => {})

  queue.edit('起')
  mock.timers.tick(499)
  await Promise.resolve()
  assert.deepEqual(writes, [])
  mock.timers.tick(1)
  await Promise.resolve()
  assert.deepEqual(writes, ['起'])
  await queue.flush()

  queue.edit('起0')
  for (let i = 1; i <= 7; i++) {
    mock.timers.tick(400)
    queue.edit(`起${i}`)
  }
  mock.timers.tick(199)
  await Promise.resolve()
  assert.deepEqual(writes, ['起'])
  mock.timers.tick(1)
  await Promise.resolve()
  assert.deepEqual(writes, ['起', '起7'])
  await queue.flush()

  queue.edit('起7句')
  queue.setComposing(true)
  mock.timers.tick(3500)
  assert.equal(await queue.flush(true), false)
  assert.deepEqual(writes, ['起', '起7'])
  queue.edit('起7句子')
  queue.setComposing(false)
  mock.timers.tick(0)
  await Promise.resolve()
  assert.deepEqual(writes, ['起', '起7', '起7句子'])
})

test('丢失回执后用同一快照确认，再保存最新文字；冲突暂停提交', async () => {
  const writes = []
  const queue = new SaveQueue('章乙', initial, async (write) => {
    writes.push(write)
    if (writes.length === 1) throw new Error('回执丢失')
    return writes.length === 2 ? { kind: 'saved', revision: 1 } : { kind: 'conflict' }
  }, () => {})

  queue.edit('此前快照')
  assert.equal(await queue.flush(), false)
  assert.equal(queue.status, 'failed')
  queue.edit('最新草稿')
  assert.equal(await queue.flush(), false)
  assert.equal(writes.length, 1)
  assert.equal(await queue.flush(true), false)
  assert.equal(queue.status, 'conflict')
  assert.equal(await queue.flush(true), false)
  assert.deepEqual(writes, [
    { chapterId: '章乙', revision: 0, body: '此前快照' },
    { chapterId: '章乙', revision: 0, body: '此前快照' },
    { chapterId: '章乙', revision: 1, body: '最新草稿' },
  ])
})

test('手机进后台时可提交已上屏的文字，组词期间仍暂停自动和手动保存', async () => {
  const writes = []
  const queue = new SaveQueue('章甲', initial, async (write) => {
    writes.push(write)
    return { kind: 'saved', revision: write.revision + 1 }
  }, () => {})
  queue.edit('已上屏')
  queue.setComposing(true)
  assert.equal(await queue.flush(true), false)
  assert.equal(await queue.flushCompleted(), true)
  assert.deepEqual(writes, [{ chapterId: '章甲', revision: 0, body: '已上屏' }])
  queue.edit('已上屏后续写')
  queue.setComposing(false)
  assert.equal(await queue.flush(), true)
  assert.deepEqual(writes.at(-1), { chapterId: '章甲', revision: 1, body: '已上屏后续写' })
})

test('确定回滚后只用原修订号重试最新草稿', async () => {
  const writes = []
  const queue = new SaveQueue('章丙', initial, async (write) => {
    writes.push(write)
    if (write.body === '旧草稿') return { kind: 'rolled-back', baseConfirmed: true }
    return { kind: 'saved', revision: write.revision + 1 }
  }, () => {})

  queue.edit('旧草稿')
  assert.equal(await queue.flush(), false)
  assert.equal(queue.status, 'failed')
  queue.edit('最新改稿')
  assert.equal(await queue.flush(true), true)
  assert.equal(queue.status, 'saved')
  assert.equal(queue.savedRevision, 1)
  assert.deepEqual(writes, [
    { chapterId: '章丙', revision: 0, body: '旧草稿' },
    { chapterId: '章丙', revision: 0, body: '最新改稿' },
  ])
})

test('核对前确认本次回滚时仍须解决此前的未知回执', async () => {
  const writes = []
  const queue = new SaveQueue('章丁', initial, async (write) => {
    writes.push(write)
    if (writes.length === 1) throw new Error('回执丢失')
    if (writes.length === 2) return { kind: 'rolled-back', baseConfirmed: false }
    return { kind: 'saved', revision: writes.length === 3 ? 1 : 2 }
  }, () => {})

  queue.edit('旧草稿')
  assert.equal(await queue.flush(), false)
  queue.edit('最新改稿')
  assert.equal(await queue.flush(true), false)
  assert.equal(queue.status, 'failed')
  assert.equal(await queue.flush(true), true)
  assert.deepEqual(writes.map(({ revision, body }) => [revision, body]), [
    [0, '旧草稿'], [0, '旧草稿'], [0, '旧草稿'], [1, '最新改稿'],
  ])
})
