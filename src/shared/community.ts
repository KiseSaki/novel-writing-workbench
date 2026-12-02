export const communityChannel = 'community:command'
export const roomGoalEvent = 'cn.workbench.writing.goal'
export const roomProgressEvent = 'cn.workbench.writing.progress'

export type Goal = { unit: 'minutes' | 'words'; target: number }
export type CommunitySettings = { endpoint: string; account: string; discussion: string; connected: boolean }
export type CommunityCommand =
  | { op: 'settings' | 'clear' }
  | { op: 'save'; endpoint: string; token: string; discussion: string }
  | { op: 'resolve' | 'join'; room: string }
  | { op: 'create'; name: string; invite: string; goal: Goal }
  | { op: 'state'; room: string }
  | { op: 'progress'; room: string; value: number }
  | { op: 'history'; room: string; from?: string }
  | { op: 'replies'; room: string; root: string; from?: string }
  | { op: 'post'; room: string; text: string; txn: string; root?: string; previous?: string }
export type CommunityApi = (command: CommunityCommand) => Promise<unknown>

export const emptyCommunitySettings: CommunitySettings = { endpoint: '', account: '', discussion: '', connected: false }
export class CommunityError extends Error {}

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function matrixId(value: unknown, pattern: 'room' | 'alias' | 'address' | 'account' | 'event'): string {
  const formats = {
    room: /^![^\s/\\?#]+$/u, alias: /^#[^\s/\\?#:]+:[^\s/\\?#]+$/u,
    address: /^(?:![^\s/\\?#]+|#[^\s/\\?#:]+:[^\s/\\?#]+)$/u,
    account: /^@[^\s/\\?#:]+:[^\s/\\?#]+$/u, event: /^\$[^\s\\]+$/u,
  }
  if (typeof value === 'string' && value.length <= 512 && value.isWellFormed() &&
      !/[\u0000-\u001f\u007f]/u.test(value) && formats[pattern].test(value)) return value
  throw new CommunityError({ room: '请输入有效的 Matrix 房间 ID。', alias: '请输入有效的 Matrix 房间别名。',
    address: '请输入有效的 Matrix 房间 ID 或别名。', account: '请输入完整的 Matrix 账号 ID。', event: '讨论事件无法识别。' }[pattern])
}

export function readGoal(value: unknown): Goal {
  const { unit, target } = object(value)
  if ((unit !== 'minutes' && unit !== 'words') || typeof target !== 'number' || !Number.isInteger(target) ||
      target < 1 || target > (unit === 'minutes' ? 1_440 : 100_000)) {
    throw new CommunityError('请输入有效目标。时长为 1 至 1440 分钟，字数为 1 至 100000 字。')
  }
  return { unit, target }
}

export function progressValue(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000) return value
  throw new CommunityError('拼字进度超出可分享的范围。')
}

export function communityFailure(status: number) {
  if (status === 401) return 'Matrix 访问令牌失效，请打开连接设置重新填写。'
  if (status === 403) return '当前账号没有房间权限。请核对邀请、房间成员身份或发言权限。'
  if (status === 404) return '找不到这个 Matrix 房间、讨论事件或服务接口。请核对设置。'
  if (status === 429) return 'Matrix 服务限制了请求频率，请稍后重试。'
  return 'Matrix 服务暂时无法完成操作，请稍后重试。'
}

export const communityOffline = '暂时无法连接 Matrix。请检查 HTTPS 服务地址或网络后重试。'
export const communityInvalid = 'Matrix 服务返回了无法识别的响应。'

export function readableState(value: unknown, account: string) {
  if (!Array.isArray(value)) throw new CommunityError(communityInvalid)
  const state = value.map(object)
  if (state.some(({ type }) => type === 'm.room.encryption')) {
    throw new CommunityError('此房间启用了端到端加密。请选用未启用端到端加密的房间。')
  }
  const members = new Set(state.filter(({ type, content, state_key }) => type === 'm.room.member' &&
    typeof state_key === 'string' && object(content).membership === 'join').map(({ state_key }) => state_key as string))
  if (!members.has(account)) throw new CommunityError(communityFailure(403))
  return { state, members }
}

export type Room = { id: string; name: string; goal: Goal; members: { account: string; value?: number }[] }

export function readRoom(id: string, value: unknown, account: string): Room {
  const { state, members } = readableState(value, account)
  const goalEvent = state.find(({ type, state_key }) => type === roomGoalEvent && state_key === '')
  if (!goalEvent) throw new CommunityError('这个房间没有拼字目标，请在写作台开房或核对房间 ID。')
  const goal = readGoal(goalEvent.content)
  const name = object(state.find(({ type, state_key }) => type === 'm.room.name' && state_key === '')?.content).name
  const progress = new Map<string, number>()
  for (const { type, state_key, sender, content } of state) {
    if (type !== roomProgressEvent || typeof sender !== 'string' || sender !== state_key || !members.has(sender)) continue
    try { progress.set(sender, progressValue(object(content).value)) } catch { /* 损坏或已清除的进度不参与展示。 */ }
  }
  return { id, name: typeof name === 'string' && name ? name : '拼字房', goal,
    members: [...members].sort().map((member) => ({ account: member, value: progress.get(member) })) }
}

export type DiscussionMessage = { id: string; account: string; text: string }

export function readDiscussion(value: unknown, root?: string) {
  const result = object(value)
  if (!Array.isArray(result.chunk)) throw new CommunityError(communityInvalid)
  const messages: DiscussionMessage[] = []
  for (const item of result.chunk.map(object)) {
    const content = object(item.content)
    const relation = object(content['m.relates_to'])
    if (item.type !== 'm.room.message' || content.msgtype !== 'm.text' || typeof content.body !== 'string') continue
    if (root ? relation.rel_type !== 'm.thread' || relation.event_id !== root : Object.keys(relation).length > 0) continue
    try {
      messages.push({ id: matrixId(item.event_id, 'event'), account: matrixId(item.sender, 'account'), text: content.body })
    } catch { /* 忽略缺少有效标识的事件。 */ }
  }
  const cursor = root ? result.next_batch : result.end
  return { messages, cursor: typeof cursor === 'string' && cursor.length <= 2048 ? cursor : undefined }
}
