import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CommunityConnection } from '../src/main/community.ts'
import { readDiscussion, readRoom, roomGoalEvent, roomProgressEvent } from '../src/shared/community.ts'
import { enterRoom, localProgress, roomSession, trackCommunityCount } from '../src/shared/community-session.ts'

const a = '@A:contract.invalid', b = '@B:contract.invalid', room = '!contract:contract.invalid'
const token = 'isolated_test_' + randomBytes(18).toString('hex')
const member = (account, membership = 'join') => ({ type: 'm.room.member', state_key: account, content: { membership } })
const goal = { type: roomGoalEvent, state_key: '', content: { unit: 'words', target: 123 } }
const event = (id, relation) => ({ type: 'm.room.message', event_id: id, sender: a,
  content: { msgtype: 'm.text', body: '合成讨论', ...(relation ? { 'm.relates_to': relation } : {}) } })

test('Windows 社区只向同一 HTTPS 基址发送规定的 Matrix 字段，令牌加密保存并可清除', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-matrix-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'community-settings.enc')
  const key = randomBytes(32), iv = randomBytes(12)
  const storage = {
    available: async () => true,
    encrypt: async (value) => {
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    decrypt: async (encrypted) => {
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(encrypted.subarray(-16))
      return Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString('utf8')
    },
  }
  const calls = []
  let response = { status: 200, json: { user_id: a } }
  const states = [member(a), member(b), goal]
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, method: options.method, headers: options.headers, body: options.body && JSON.parse(options.body) })
    assert.equal(options.redirect, 'manual')
    assert.equal(url.origin, 'https://contract.invalid')
    assert.ok(url.pathname.startsWith('/matrix/_matrix/client/'))
    const value = url.pathname.endsWith('/state') ? states : response.json
    return new Response(JSON.stringify(value), { status: response.status, headers: response.headers })
  })
  const connection = new CommunityConnection(file, storage)
  const write = { op: 'save', endpoint: 'https://contract.invalid/matrix', discussion: '#writers:contract.invalid', token }
  assert.equal((await connection.command({ op: 'settings' })).connected, false)
  await assert.rejects(connection.command({ ...write, endpoint: 'http://contract.invalid' }), /HTTPS/u)
  await assert.rejects(connection.command({ ...write, endpoint: `${write.endpoint}/${token}` }), /令牌栏/u)
  assert.equal(calls.length, 0)
  const saved = await connection.command(write)
  assert.deepEqual(saved, { endpoint: `${write.endpoint}/`, discussion: write.discussion, account: a, connected: true })
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`)
  for (const marker of [write.token, write.endpoint, write.discussion, a]) assert.ok(!(await readFile(file, 'utf8')).includes(marker))
  assert.deepEqual(await new CommunityConnection(file, storage).command({ op: 'settings' }), saved)
  response = { status: 401, json: { error: '服务端错误正文不可透传' } }
  await assert.rejects(connection.command({ ...write, token: 'replacement' }), /访问令牌失效/u)
  assert.deepEqual(await connection.command({ op: 'settings' }), saved)
  response = { status: 302, json: {}, headers: { Location: 'https://elsewhere.invalid' } }
  await assert.rejects(connection.command({ op: 'state', room }), /暂时无法完成/u)
  assert.equal(calls.length, 3)
  response = { status: 200, json: { room_id: room, event_id: '$success' } }
  const unrelated = { body: '正文', prompt: '提示词', workId: '作品', ledger: '账本', webdavPassword: '凭据' }
  await connection.command({ ...unrelated, op: 'create', name: '实例', invite: b, goal: { ...goal.content, ...unrelated } })
  const created = calls.at(-1).body
  assert.deepEqual(Object.keys(created).sort(), ['initial_state', 'invite', 'name', 'power_level_content_override', 'preset', 'visibility'])
  assert.deepEqual(created.initial_state, [goal])
  assert.equal(created.power_level_content_override.events[roomProgressEvent], 0)
  await connection.command({ ...unrelated, op: 'progress', room, value: 44 })
  assert.deepEqual(calls.at(-1).body, { value: 44 })
  assert.equal(decodeURIComponent(calls.at(-1).url.pathname.split('/').at(-1)), a)
  await connection.command({ ...unrelated, op: 'post', room, text: '私下合成回复', root: '$root', previous: '$older', txn: 'a'.repeat(36) })
  assert.deepEqual(calls.at(-1).body, { msgtype: 'm.text', body: '私下合成回复', 'm.relates_to': {
    rel_type: 'm.thread', event_id: '$root', is_falling_back: true, 'm.in_reply_to': { event_id: '$older' },
  } })
  states.push({ type: 'm.room.encryption' })
  await assert.rejects(connection.command({ op: 'progress', room, value: 45 }), /端到端加密/u)
  assert.equal(calls.at(-1).method, 'GET')
  await writeFile(file, '损坏设置', 'utf8')
  await assert.rejects(connection.command({ op: 'settings' }), /安全存储/u)
  assert.equal((await connection.command({ op: 'clear' })).connected, false)
  await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
})

test('房间进度只展示在房成员本人写入的有效值，讨论按 Matrix 根事件配对', () => {
  const share = (account, sender, value) => ({ type: roomProgressEvent, state_key: account, sender, content: { value } })
  const state = [member(a), member(b), member('@left:contract.invalid', 'leave'), goal,
    share(a, b, 99), share(b, b, 7), share('@left:contract.invalid', '@left:contract.invalid', 56)]
  assert.deepEqual(readRoom(room, state, a).members, [{ account: a, value: undefined }, { account: b, value: 7 }])
  assert.throws(() => readRoom(room, state, '@left:contract.invalid'), /房间权限/u)
  const chunk = [event('$root'), event('$answer', { rel_type: 'm.thread', event_id: '$root' }),
    event('$other', { rel_type: 'm.thread', event_id: '$elsewhere' }), event('$edit', { rel_type: 'm.replace', event_id: '$root' })]
  assert.deepEqual(readDiscussion({ chunk, end: 'page' }).messages.map(({ id }) => id), ['$root'])
  assert.deepEqual(readDiscussion({ chunk, next_batch: 'page' }, '$root').messages.map(({ id }) => id), ['$answer'])
})

test('本机进度跨章节保留净增值，暂停只改变主动分享状态', () => {
  const words = { id: room, goal: goal.content }
  const settings = { endpoint: 'https://contract.invalid/', account: a }
  enterRoom(settings, words)
  trackCommunityCount('章甲', 10)
  trackCommunityCount('章甲', 26)
  roomSession.value = { ...roomSession.value, paused: true }
  trackCommunityCount('章乙', 20)
  trackCommunityCount('章乙', 24)
  enterRoom(settings, words)
  assert.equal(roomSession.value.paused, true)
  assert.equal(localProgress(words, Date.now()), 20)
  const minutes = { id: '!next', goal: { unit: 'minutes', target: 25 } }
  enterRoom(settings, minutes)
  assert.equal(roomSession.value.paused, false)
  assert.equal(localProgress(minutes, roomSession.value.started + 125_000), 2)
  roomSession.value = undefined
})
