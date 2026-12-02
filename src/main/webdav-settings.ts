import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { DavSettings, DavSettingsWrite } from '../shared/webdav'
import { endpoint, directoryName, validAuth, validateSecret } from '../shared/webdav-connection.ts'
import { SyncError } from '../shared/work-snapshot.ts'

export type SecureStorage = {
  available: () => Promise<boolean>
  encrypt: (value: string) => Promise<Buffer>
  decrypt: (encrypted: Buffer) => Promise<string>
}
type Saved = { endpoint: string; directory: string; encryptedAuth: string }
const unavailable = '无法使用系统安全存储。请检查本机凭据存储后重试。'
const locked = '无法从系统安全存储读取 WebDAV 凭据，请重新填写账户和应用密码。'

export class DavConnection {
  private readonly file: string
  private readonly secure: SecureStorage
  private saved: Saved | undefined

  constructor(file: string, secure: SecureStorage) {
    this.file = file
    this.secure = secure
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<Saved>
      if (typeof raw.endpoint === 'string' && typeof raw.directory === 'string' &&
        typeof raw.encryptedAuth === 'string' && /^[\da-z+/]+={0,2}$/iu.test(raw.encryptedAuth)) {
        this.saved = { endpoint: endpoint(raw.endpoint), directory: directoryName(raw.directory), encryptedAuth: raw.encryptedAuth }
      }
    } catch {
      // 本机连接设置缺失或受损时，作者可重新填写。
    }
  }

  async read(): Promise<DavSettings> {
    const saved = this.saved
    if (!saved) return { endpoint: '', directory: '网文创作工作台', account: '', hasPassword: false }
    const auth = await this.unlock(saved).catch(() => undefined)
    return { endpoint: saved.endpoint, directory: saved.directory, account: auth?.account ?? '', hasPassword: Boolean(auth) }
  }

  async prepare(input: DavSettingsWrite) {
    const service = endpoint(input.endpoint)
    const directory = directoryName(input.directory)
    const account = input.account.trim()
    const old = this.saved
    const auth = old && old.endpoint === service && !input.password ? await this.unlock(old) : undefined
    const password = input.password || (auth?.account === account ? auth.password : '')
    validateSecret(service, directory, account, password)
    let encryptedAuth: string
    try {
      if (!await this.secure.available()) throw new Error()
      encryptedAuth = (await this.secure.encrypt(JSON.stringify({ account, password }))).toString('base64')
    } catch {
      throw new SyncError(unavailable)
    }
    return {
      saved: { endpoint: service, directory, encryptedAuth },
      client: this.access(service, directory, account, password),
    }
  }

  save(saved: Saved) {
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(saved), { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, this.file)
      this.saved = saved
    } catch {
      throw new SyncError('WebDAV 设置未能保存到本机。请检查本机存储后重试。')
    } finally {
      try { rmSync(temporary, { force: true }) } catch { /* 保留写入失败的固定反馈。 */ }
    }
  }

  async current() {
    const saved = this.saved
    if (!saved) throw new SyncError('请先在连接设置中保存并验证 WebDAV。')
    const { account, password } = await this.unlock(saved)
    return this.access(saved.endpoint, saved.directory, account, password)
  }

  private async unlock(saved: Saved) {
    try {
      if (!await this.secure.available()) throw new Error()
      const { account, password } = JSON.parse(await this.secure.decrypt(Buffer.from(saved.encryptedAuth, 'base64')))
      if (!validAuth(account, password)) throw new Error()
      return { account, password } as { account: string; password: string }
    } catch {
      throw new SyncError(locked)
    }
  }

  private access(endpoint: string, directory: string, account: string, password: string) {
    const url = new URL(`${encodeURIComponent(directory)}/`, endpoint)
    const destination = createHash('sha256').update(JSON.stringify([url.href, account])).digest('hex')
    return { url, destination, authorization: `Basic ${Buffer.from(`${account}:${password}`, 'utf8').toString('base64')}` }
  }
}
