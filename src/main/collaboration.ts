import { request } from 'node:https'
import { getCACertificates } from 'node:tls'
import { collaborationLimit, collaborationPath } from '../shared/collaboration'
import type { AdoptionResult, ReviewApplication, ReviewConnection } from '../shared/collaboration'
import type { LibraryStore } from './library-store'
import { AnalysisUserError } from './analysis-error'

const unavailable = '协作服务暂时无法连接，请检查 HTTPS 地址后重试。'
const localFailure = '本机采纳未能确认，请在此设备重试。'
const identityPattern = /^[A-Za-z0-9_-]{1,100}$/u

function identifier(value: unknown) {
  if (typeof value !== 'string' || !identityPattern.test(value)) throw new AnalysisUserError('协作请求内容无效。')
  return value
}

function call(connection: ReviewConnection, op: string, args: object): Promise<unknown> {
  if (typeof connection?.endpoint !== 'string' || connection.endpoint.length > 2048 ||
      typeof connection.token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(connection.token)) {
    throw new AnalysisUserError('请输入 HTTPS 协作服务地址和有效的身份密钥。')
  }
  let url: URL
  try {
    url = new URL(connection.endpoint)
    if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error()
    url.pathname = collaborationPath
  } catch {
    throw new AnalysisUserError('请输入 HTTPS 协作服务根地址。')
  }
  const body = Buffer.from(JSON.stringify({ op, args }), 'utf8')
  if (body.length > collaborationLimit) throw new AnalysisUserError('作品超过协作服务的单次传输上限。')
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method: 'POST', ca: [...new Set([...getCACertificates('default'), ...getCACertificates('system')])],
      signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json',
        'Content-Length': body.length, 'Cache-Control': 'no-store' },
    }, (incoming) => {
      const chunks: Buffer[] = []
      let bytes = 0
      incoming.on('error', () => reject(new AnalysisUserError(unavailable)))
      incoming.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > collaborationLimit) {
          reject(new AnalysisUserError('协作返回内容超过单次传输上限。'))
          incoming.destroy()
        } else chunks.push(chunk)
      })
      incoming.on('end', () => {
        try {
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
          if (incoming.statusCode === 200) resolve(value)
          else reject(new AnalysisUserError(typeof value?.message === 'string' && value.message.length <= 160 ? value.message : unavailable))
        } catch { reject(new AnalysisUserError(unavailable)) }
      })
    })
    outgoing.on('error', () => reject(new AnalysisUserError(unavailable)))
    outgoing.end(body)
  })
}

type Request = { op: string; args: Record<string, unknown>; connection: ReviewConnection }
type Reservation = { kind: 'accepted' } | { kind: 'ready'; reservation: string; application: ReviewApplication }

export class Collaboration {
  private readonly adopting = new Set<string>()
  constructor(private readonly store: LibraryStore, private readonly copy: (text: string) => void) {}

  async execute({ op, args, connection }: Request) {
    if (op === 'copy') {
      if (typeof args.text !== 'string' || args.text.length > collaborationLimit || !args.text.isWellFormed()) {
        throw new AnalysisUserError('净稿内容无法复制。')
      }
      this.copy(args.text)
      return
    }
    if (op === 'manuscript' || op === 'publish') {
      const workId = identifier(args.workId)
      const manuscript = await this.store.using((db) => db.reviewManuscript(workId))
      return op === 'manuscript' ? manuscript : call(connection, 'publish', { workId, ...manuscript })
    }
    if (op === 'adopt') {
      const workId = identifier(args.workId), suggestionId = identifier(args.suggestionId), deviceId = identifier(args.deviceId)
      if (this.adopting.has(suggestionId)) throw new AnalysisUserError('此建议正在采纳。')
      this.adopting.add(suggestionId)
      try { return await this.adopt(connection, workId, suggestionId, deviceId) }
      finally { this.adopting.delete(suggestionId) }
    }
    if (['session', 'work', 'chapter', 'suggest', 'grant'].includes(op)) return call(connection, op, args)
    throw new AnalysisUserError('协作请求内容无效。')
  }

  private async adopt(connection: ReviewConnection, workId: string, suggestionId: string, deviceId: string): Promise<AdoptionResult> {
    const expected = await this.store.using((db) => db)
    const owner = { workId, suggestionId, deviceId }
    const reply = await call(connection, 'begin', owner) as Reservation
    if (reply?.kind === 'accepted') return { kind: 'accepted' }
    if (reply?.kind !== 'ready' || reply.application?.workId !== workId ||
        reply.application.suggestion?.id !== suggestionId) throw new AnalysisUserError(unavailable)
    const receipt = { ...owner, reservation: identifier(reply.reservation) }
    const result = await this.store.writeProtected((db) => {
      if (db !== expected) throw new AnalysisUserError(localFailure)
      return db.adoptReview(reply.application)
    })
    if (!result.value) {
      await call(connection, 'release', receipt)
      return { kind: 'conflict' }
    }
    let pending = false
    try {
      const finished = await call(connection, 'finish', receipt) as { kind?: string }
      pending = finished?.kind !== 'accepted'
    } catch { pending = true }
    return { kind: 'saved', chapterId: result.value, warning: result.dailyBackupWarning, pending }
  }
}
