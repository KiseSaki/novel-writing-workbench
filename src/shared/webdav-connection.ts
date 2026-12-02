import { isUnicodeText } from './library.ts'
import { SyncError } from './work-snapshot.ts'

export function endpoint(value: string) {
  try {
    const cleaned = value.trim()
    if (!/^https:\/\//iu.test(cleaned) || /[\s\\?#]/u.test(cleaned) || cleaned.length > 2048) throw new Error()
    const url = new URL(cleaned)
    if (!url.hostname || url.username || url.password) throw new Error()
    // 将同一目录常用的转义形式归一化，同时拒绝服务端可能另行解释的分隔符。
    const parts = url.pathname.split('/').map((segment) => {
      const value = decodeURIComponent(segment)
      if (/[/\\\u0000-\u001f\u007f]/u.test(value)) throw new Error()
      return encodeURIComponent(value)
    })
    url.pathname = parts.join('/').replace(/\/+$/u, '') + '/'
    return url.href
  } catch {
    throw new SyncError('请输入 HTTPS 服务地址，地址中请勿填写凭据、查询参数或片段。')
  }
}

export function directoryName(value: string) {
  const cleaned = value.trim()
  if (!cleaned || cleaned.length > 100 || cleaned === '.' || cleaned === '..' ||
    /[/\\\u0000-\u001f\u007f]/u.test(cleaned) || !isUnicodeText(cleaned)) {
    throw new SyncError('请输入服务地址下的一层专用目录名称。')
  }
  return cleaned
}

export function validAuth(account: unknown, password: unknown): boolean {
  return typeof account === 'string' && typeof password === 'string' &&
    account.length > 0 && account.length <= 256 && isUnicodeText(account) && !/[:\u0000-\u001f\u007f]/u.test(account) &&
    password.length > 0 && password.length <= 4096 && isUnicodeText(password) && !/[\u0000-\u001f\u007f]/u.test(password)
}

export function validateSecret(service: string, directory: string, account: string, password: string) {
  if (!validAuth(account, password)) throw new SyncError('请填写有效的 WebDAV 账户和应用密码。')
  if ([service, decodeURIComponent(service), directory, account].some((field) => field === password ||
    (password.length >= 8 && field.includes(password)))) {
    throw new SyncError('请只在应用密码栏填写密码。')
  }
}
