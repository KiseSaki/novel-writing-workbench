import { randomUUID } from 'node:crypto'
import { Agent, request } from 'node:https'
import { getCACertificates } from 'node:tls'
import { DavProtocol, networkFailure, tlsFailure } from '../shared/webdav-protocol.ts'
import type { DavAccess, DavSend } from '../shared/webdav-protocol.ts'
import { SyncError } from '../shared/work-snapshot.ts'

export { DavStatus, parseCatalog } from '../shared/webdav-protocol.ts'

function nodeTransport(agent: Agent): DavSend {
  return (method, url, headers, content, timeout, limit) => {
    const body = content !== undefined ? Buffer.from(content, 'utf8') : undefined
    return new Promise((resolve, reject) => {
      const outgoing = request(url, {
        method, agent, rejectUnauthorized: true, signal: AbortSignal.timeout(timeout),
        headers: {
          ...(body ? { 'Content-Length': String(body.length) } : {}), ...headers,
        },
      }, (incoming) => {
        const status = incoming.statusCode ?? 0
        const tags = incoming.headersDistinct.etag
        const etag = tags?.length === 1 ? tags[0] : undefined
        const chunks: Buffer[] = []
        let bytes = 0
        incoming.on('error', () => reject(new SyncError(networkFailure)))
        if ((method !== 'GET' || status !== 200) && (method !== 'PROPFIND' || status !== 207)) {
          incoming.resume()
          resolve({ status, etag, body: Buffer.alloc(0) })
          return
        }
        incoming.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > limit) {
            reject(new SyncError('远端响应超出同步大小上限。本机稿保持原样。'))
            incoming.destroy()
          } else chunks.push(chunk)
        })
        incoming.on('end', () => resolve({ status, etag, body: Buffer.concat(chunks, bytes) }))
      })
      outgoing.on('error', (error: NodeJS.ErrnoException) => {
        const certificateError = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/u.test(error.code ?? '')
        reject(new SyncError(certificateError ? tlsFailure : networkFailure))
      })
      outgoing.end(body)
    })
  }
}

export class WebDavClient extends DavProtocol {
  private readonly agent: Agent

  constructor(access: DavAccess) {
    const ca = [...new Set([...getCACertificates('default'), ...getCACertificates('system')])]
    const agent = new Agent({ ca, rejectUnauthorized: true, keepAlive: true, maxSockets: 4 })
    super(access, nodeTransport(agent), randomUUID)
    this.agent = agent
  }

  close() { this.agent.destroy() }
}
