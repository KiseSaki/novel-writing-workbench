import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import { createServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { collaborationLimit, collaborationPath, replacementText, reviewSelection } from '../src/shared/collaboration.ts'

class Feedback extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const invalid = () => new Feedback(400, '协作请求内容无效。')
const denied = () => new Feedback(403, '当前身份没有这项作品权限。')
const id = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/u.test(value)) throw invalid()
  return value
}
const tokenDigest = (value) => createHash('sha256').update(value).digest()

function publication(args) {
  const { title, chapters } = args
  if (typeof title !== 'string' || !title.isWellFormed() || !title.trim() || title.length > 160 ||
      !Array.isArray(chapters) || chapters.length > 10_000) throw invalid()
  const seen = new Set()
  return { title, chapters: chapters.map(({ id: chapterId, title, volume, revision, body } = {}) => {
    id(chapterId)
    if (seen.has(chapterId) || ![title, volume].every((text) =>
      typeof text === 'string' && text.isWellFormed() && text.trim() && text.length <= 160) ||
      typeof body !== 'string' || !body.isWellFormed() || body.includes('\0') || body.includes('\r') ||
      !Number.isSafeInteger(revision) || revision < 0) throw invalid()
    seen.add(chapterId)
    return { id: chapterId, title, volume, revision, body }
  }) }
}

function publicSuggestion({ data, reservation, acceptedAt }) {
  return { ...JSON.parse(data), status: acceptedAt !== null ? 'accepted' : reservation ? 'applying' : 'pending',
    ...(acceptedAt === null ? {} : { acceptedAt }) }
}

export function startReviewService({ database, accounts, key, cert, host = '127.0.0.1', port = 0, audit = () => {} }) {
  const identities = new Map()
  const digests = new Set()
  for (const account of accounts) {
    const accountId = id(account.id)
    if (identities.has(accountId) || typeof account.name !== 'string' || !account.name.isWellFormed() ||
        !account.name.trim() || account.name.length > 80 || typeof account.author !== 'boolean' ||
        typeof account.tokenHash !== 'string' || !/^[0-9a-f]{64}$/u.test(account.tokenHash) ||
        digests.has(account.tokenHash)) throw new Error('协作服务身份配置无效。')
    digests.add(account.tokenHash)
    identities.set(accountId, { identity: { id: accountId, name: account.name },
      author: account.author, digest: Buffer.from(account.tokenHash, 'hex') })
  }
  const db = new DatabaseSync(database)
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS works (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS grants (
      work TEXT NOT NULL REFERENCES works(id), person TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('read', 'review')), PRIMARY KEY (work, person)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, work TEXT NOT NULL REFERENCES works(id), chapter TEXT NOT NULL,
      data TEXT NOT NULL, ordinal INTEGER
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS current_chapter ON versions(work, chapter) WHERE ordinal IS NOT NULL;
    CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY, work TEXT NOT NULL REFERENCES works(id), version TEXT NOT NULL REFERENCES versions(id),
      data TEXT NOT NULL, device TEXT, reservation TEXT, accepted_at INTEGER
    ) STRICT;
  `)
  const readWork = db.prepare('SELECT id, title, owner FROM works WHERE id=?')
  const readGrant = db.prepare('SELECT role FROM grants WHERE work=? AND person=?')
  const currentChapters = db.prepare('SELECT chapter, data FROM versions WHERE work=? AND ordinal IS NOT NULL ORDER BY ordinal')
  const readVersion = db.prepare('SELECT data FROM versions WHERE work=? AND id=?')
  const suggestionFields = 'data, device, reservation, accepted_at AS acceptedAt, version'
  const readSuggestion = db.prepare(`SELECT ${suggestionFields} FROM suggestions WHERE work=? AND id=?`)

  function access(work, account) {
    const person = account.identity.id
    if (work.owner === person && account.author) return 'author'
    return readGrant.get(work.id, person)?.role
  }

  function details(work, role) {
    const result = { work: { id: work.id, title: work.title, role },
      chapters: currentChapters.all(work.id).map(({ data }) => {
        const { body, ...chapter } = JSON.parse(data)
        return chapter
      }),
      suggestions: db.prepare(`SELECT ${suggestionFields} FROM suggestions WHERE work=? ORDER BY rowid DESC`)
        .all(work.id).map(publicSuggestion) }
    if (role === 'author') {
      result.people = [...identities.values()].map(({ identity }) => identity).filter(({ id }) => id !== work.owner)
      result.grants = db.prepare('SELECT person, role FROM grants WHERE work=? ORDER BY person').all(work.id)
        .flatMap(({ person, role }) => identities.has(person) ? [{ ...identities.get(person).identity, role }] : [])
    }
    return result
  }

  function publish(workId, account, args) {
    const previous = readWork.get(workId)
    if (!account.author || (previous && access(previous, account) !== 'author')) throw denied()
    const { title, chapters } = publication(args)
    const current = new Map(currentChapters.all(workId).map(({ chapter, data }) => [chapter, JSON.parse(data)]))
    db.prepare('INSERT INTO works VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET title=excluded.title')
      .run(workId, title, account.identity.id)
    db.prepare('UPDATE versions SET ordinal=NULL WHERE work=? AND ordinal IS NOT NULL').run(workId)
    const insert = db.prepare('INSERT INTO versions VALUES (?, ?, ?, ?, ?)')
    const restore = db.prepare('UPDATE versions SET ordinal=? WHERE id=?')
    for (const [index, entry] of chapters.entries()) {
      const known = current.get(entry.id)
      if (known && ['title', 'volume', 'body'].every((key) => known[key] === entry[key])) {
        restore.run(index, known.version)
      } else {
        const version = randomUUID()
        insert.run(version, workId, entry.id, JSON.stringify({ ...entry, version, publishedAt: Date.now() }), index)
      }
    }
    // 旧固定稿若仍被建议引用，供该建议回看和采纳使用。
    db.prepare('DELETE FROM versions WHERE work=? AND ordinal IS NULL AND NOT EXISTS (SELECT 1 FROM suggestions WHERE version=versions.id)').run(workId)
    return details(readWork.get(workId), 'author')
  }

  function decide(work, args, op) {
    const suggestionId = id(args.suggestionId), device = id(args.deviceId)
    const record = readSuggestion.get(work.id, suggestionId)
    if (!record) throw new Feedback(404, '本作品没有这条建议。')
    if (record.acceptedAt !== null) return { kind: 'accepted' }
    if (record.device && record.device !== device) {
      throw new Feedback(409, '另一台设备正在采纳。请在发起采纳的设备上完成确认。')
    }
    if (op === 'begin') {
      const reservation = record.reservation ?? randomUUID()
      if (!record.reservation) db.prepare('UPDATE suggestions SET device=?, reservation=? WHERE id=?').run(device, reservation, suggestionId)
      const chapter = JSON.parse(readVersion.get(work.id, record.version).data)
      return { kind: 'ready', reservation,
        application: { workId: work.id, chapter, suggestion: publicSuggestion({ ...record, reservation }) } }
    }
    if (!record.reservation || record.reservation !== args.reservation) throw denied()
    if (op === 'finish') {
      db.prepare('UPDATE suggestions SET accepted_at=?, device=NULL, reservation=NULL WHERE id=?').run(Date.now(), suggestionId)
      return { kind: 'accepted' }
    }
    db.prepare('UPDATE suggestions SET device=NULL, reservation=NULL WHERE id=?').run(suggestionId)
    return { kind: 'conflict' }
  }

  function operation(account, { op, args }) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid()
    if (op === 'session') {
      const works = db.prepare('SELECT id, title, owner FROM works ORDER BY rowid').all()
        .flatMap((work) => {
          const role = access(work, account)
          return role ? [{ id: work.id, title: work.title, role }] : []
        })
      return { identity: account.identity, author: account.author, works }
    }
    const workId = id(args.workId)
    if (op === 'publish') return publish(workId, account, args)
    const work = readWork.get(workId), role = work && access(work, account)
    if (!role) throw denied()
    if (op === 'work') return details(work, role)
    if (op === 'chapter') {
      const row = db.prepare('SELECT data FROM versions WHERE work=? AND chapter=? AND ordinal IS NOT NULL').get(workId, id(args.chapterId))
      if (!row) throw new Feedback(404, '该固定章节已找不到，请刷新作品。')
      return JSON.parse(row.data)
    }
    if (op === 'suggest') {
      if (role !== 'review') throw denied()
      const version = id(args.version), chapterId = id(args.chapterId)
      const row = readVersion.get(workId, version)
      const chapter = row && JSON.parse(row.data)
      if (chapter?.id !== chapterId) throw new Feedback(409, '固定稿版本已变更，请重新打开章节。')
      const { start, end } = args
      const original = reviewSelection(chapter.body, start, end)
      if (!original || typeof args.replacement !== 'string') throw invalid()
      let replacement
      try { replacement = replacementText(args.replacement) } catch (error) { throw new Feedback(400, error.message) }
      if (original === replacement) throw new Feedback(400, '建议的替换文字与原文相同。')
      const suggestion = { id: randomUUID(), chapterId, chapterTitle: chapter.title, author: account.identity, version,
        revision: chapter.revision, start, end, line: chapter.body.slice(0, start).split('\n').length,
        original, replacement, createdAt: Date.now() }
      db.prepare('INSERT INTO suggestions (id, work, version, data) VALUES (?, ?, ?, ?)').run(suggestion.id, workId, version, JSON.stringify(suggestion))
      return details(work, role)
    }
    if (role !== 'author') throw denied()
    if (op === 'grant') {
      const person = id(args.personId)
      if (person === work.owner || !identities.has(person)) throw invalid()
      if (args.role === null) db.prepare('DELETE FROM grants WHERE work=? AND person=?').run(workId, person)
      else {
        if (args.role !== 'read' && args.role !== 'review') throw invalid()
        db.prepare('INSERT INTO grants VALUES (?, ?, ?) ON CONFLICT(work, person) DO UPDATE SET role=excluded.role')
          .run(workId, person, args.role)
      }
      return details(work, role)
    }
    if (op === 'begin' || op === 'finish' || op === 'release') return decide(work, args, op)
    throw invalid()
  }

  const server = createServer({ key, cert }, async (request, response) => {
    let actor, input, status = 200, output
    try {
      if (request.method !== 'POST' || request.url !== collaborationPath) throw new Feedback(404, '协作服务地址无效。')
      const bearer = /^Bearer ([A-Za-z0-9_-]{32,128})$/u.exec(request.headers.authorization ?? '')?.[1]
      if (bearer) {
        const digest = tokenDigest(bearer)
        actor = [...identities.values()].find((account) => timingSafeEqual(account.digest, digest))
      }
      if (!actor) throw new Feedback(401, '协作凭据无效，请重新连接。')
      if (request.headers['content-type'] !== 'application/json') throw invalid()
      const chunks = []
      let bytes = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        if (bytes > collaborationLimit) throw new Feedback(413, '作品超过协作服务的单次传输上限。')
        chunks.push(chunk)
      }
      try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } catch { throw invalid() }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
      db.exec('BEGIN IMMEDIATE')
      try {
        output = JSON.stringify(operation(actor, input))
        if (Buffer.byteLength(output) > collaborationLimit) throw new Feedback(413, '协作返回内容超过单次传输上限。')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    } catch (error) {
      status = error instanceof Feedback ? error.status : 500
      output = JSON.stringify({ message: error instanceof Feedback ? error.message : '协作服务暂时无法完成请求。' })
    }
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(output), ...(status === 413 ? { Connection: 'close' } : {}) })
    response.end(output)
    audit({ actor: actor?.identity.id, op: input?.op, workId: input?.args?.workId, status })
  })
  server.on('close', () => db.close())
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const server = await startReviewService({ ...config, key: readFileSync(config.key), cert: readFileSync(config.cert) })
  const { address, port } = server.address()
  console.log(`协作审阅 HTTPS 服务已监听 ${address}:${port}`)
}
