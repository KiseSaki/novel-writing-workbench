import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { AnalysisUserError } from './analysis-error.ts'
import { isModelPurpose, usesDefault } from '../shared/model-catalog.ts'
import type { ModelCatalog, ModelCommand, ModelPurpose } from '../shared/model-catalog'
import type { ModelSettings, ModelSettingsWrite } from '../shared/chapter-analysis'

type Connection = { endpoint: string; model: string; encryptedKey: string }
type SecureStorage = {
  available: () => Promise<boolean>
  encrypt: (key: string) => Promise<Buffer>
  decrypt: (encrypted: Buffer) => Promise<string>
}
type Routes = ModelCatalog['routes']
const legacyId = 'default'

function endpoint(value: string) {
  const cleaned = value.trim()
  try {
    if (!/^https:\/\//iu.test(cleaned) || /[\s\\]/u.test(cleaned) || /[?#]/u.test(cleaned) ||
      cleaned.length > 2_048) throw new Error()
    const url = new URL(cleaned)
    if (url.username || url.password || !url.hostname) throw new Error()
    decodeURIComponent(url.pathname)
    return url
  } catch {
    throw new AnalysisUserError('请输入完整的 HTTPS 接口地址，地址中请勿填写查询参数或凭据。')
  }
}

function modelName(value: string) {
  const name = value.trim()
  if (!name || !name.isWellFormed() || name.length > 200 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new AnalysisUserError('请输入有效的模型名称。')
  }
  return name
}

const validKey = (key: string) => /^[\x21-\x7e]{1,4096}$/u.test(key)

export class ModelConnection {
  private readonly file: string
  private readonly secure: SecureStorage
  private connections = new Map<string, Connection>()
  private routes: Routes = {}
  private saving = false

  constructor(file: string, secure: SecureStorage) {
    this.file = file
    this.secure = secure
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (saved.version === 2 && Array.isArray(saved.profiles)) {
        for (const profile of saved.profiles) {
          const id = profile?.id
          if (id === legacyId || typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id)) this.load(id, profile)
        }
        for (const [purpose, id] of Object.entries(saved.routes ?? {})) {
          if ((purpose === 'default' || isModelPurpose(purpose)) && typeof id === 'string' && (id === legacyId || /^[a-f0-9-]{36}$/u.test(id))) {
            this.routes[purpose] = id
          }
        }
      } else if (this.load(legacyId, saved)) this.routes.default = legacyId
    } catch { /* 本机设置缺失或受损时，可由作者重新填写。 */ }
  }

  private load(id: string, saved: Partial<Connection>) {
    if (typeof saved?.endpoint !== 'string' || typeof saved.model !== 'string' ||
      typeof saved.encryptedKey !== 'string' || !/^[\da-z+/]+={0,2}$/iu.test(saved.encryptedKey)) return false
    try {
      this.connections.set(id, { endpoint: endpoint(saved.endpoint).href, model: modelName(saved.model), encryptedKey: saved.encryptedKey })
      return true
    } catch { return false }
  }

  forTask(purpose: ModelPurpose): Readonly<Connection> | undefined {
    const id = this.routes[purpose] ?? (usesDefault(purpose) ? this.routes.default : undefined)
    return id ? this.connections.get(id) : undefined
  }

  get current() { return this.forTask('analysis') }

  read(purpose: ModelPurpose = 'analysis'): ModelSettings {
    const connection = this.forTask(purpose)
    return connection ? { endpoint: connection.endpoint, model: connection.model, hasKey: true }
      : { endpoint: '', model: '', hasKey: false }
  }

  async catalog(): Promise<ModelCatalog> {
    const routes = { ...this.routes }
    const profiles = await Promise.all([...this.connections].map(async ([id, connection]) => ({
      id, endpoint: connection.endpoint, model: connection.model,
      hasKey: await this.unlock(connection).then(() => true, () => false),
    })))
    return { profiles, routes }
  }

  private persist(connections: Map<string, Connection>, routes: Routes) {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      const profiles = [...connections].map(([id, connection]) => ({ id, ...connection }))
      writeFileSync(temporary, JSON.stringify({ version: 2, profiles, routes }), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, this.file)
      this.connections = connections
      this.routes = routes
    } catch {
      throw new AnalysisUserError('模型设置未能写入本机，请检查本机存储后重试。')
    } finally {
      try { rmSync(temporary, { force: true }) } catch { /* 不转发本机路径或底层错误。 */ }
    }
  }

  async change(command: ModelCommand): Promise<ModelCatalog> {
    if (this.saving) throw new AnalysisUserError('模型设置正在保存，请稍候。')
    if (command.op === 'save') {
      if (command.id && !this.connections.has(command.id)) throw new AnalysisUserError('此模型已找不到，请重新选择。')
      await this.save(command, command.id ?? randomUUID())
    } else {
      const connections = new Map(this.connections)
      const routes = { ...this.routes }
      if (command.op === 'route') {
        if (command.id && !connections.has(command.id)) throw new AnalysisUserError('此模型已找不到，请重新选择。')
        if (command.id) routes[command.purpose] = command.id
        else delete routes[command.purpose]
      } else {
        if (!connections.delete(command.id)) throw new AnalysisUserError('此模型已找不到，请重新选择。')
      }
      this.persist(connections, routes)
    }
    return this.catalog()
  }

  async save(input: ModelSettingsWrite, id = this.routes.analysis ?? this.routes.default ?? legacyId): Promise<ModelSettings> {
    if (this.saving) throw new AnalysisUserError('模型设置正在保存，请稍候。')
    this.saving = true
    try {
      const url = endpoint(input.endpoint)
      const model = modelName(input.model)
      const previous = this.connections.get(id)
      if (input.key && !validKey(input.key)) throw new AnalysisUserError('请输入有效的密钥。')
      const key = input.key || (previous && url.origin === new URL(previous.endpoint).origin && await this.unlock(previous))
      if (!key) throw new AnalysisUserError('请为此服务填写密钥。')
      if (decodeURIComponent(url.pathname).includes(key) || url.href.includes(key) || model.includes(key)) {
        throw new AnalysisUserError('请只在密钥栏填写密钥。')
      }
      const encryptedKey = !input.key && previous ? previous.encryptedKey : await this.encrypt(key)
      this.persist(new Map(this.connections).set(id, { endpoint: url.href, model, encryptedKey }),
        !this.connections.size && !this.routes.default ? { ...this.routes, default: id } : this.routes)
      return { endpoint: url.href, model, hasKey: true }
    } finally {
      this.saving = false
    }
  }

  async unlock(connection: Connection): Promise<string> {
    try {
      if (!await this.secure.available()) throw new Error()
      const key = await this.secure.decrypt(Buffer.from(connection.encryptedKey, 'base64'))
      if (!validKey(key)) throw new Error()
      return key
    } catch {
      throw new AnalysisUserError('无法从系统安全存储读取密钥，请在模型设置中重新填写。')
    }
  }

  private async encrypt(key: string) {
    try {
      if (!await this.secure.available()) throw new Error()
      return (await this.secure.encrypt(key)).toString('base64')
    } catch {
      throw new AnalysisUserError('无法使用系统安全存储。请检查本机凭据存储后重试。')
    }
  }
}
