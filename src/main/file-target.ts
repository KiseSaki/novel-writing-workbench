import { lstatSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

const sqliteSidecars = ['-journal', '-wal', '-shm']
const metadata = { bigint: true, throwIfNoEntry: false } as const

export function pathKey(file: string) {
  return process.platform === 'win32' ? file.toLowerCase() : file
}

export function hasSqliteSidecars(file: string) {
  return sqliteSidecars.some((suffix) => lstatSync(file + suffix, metadata))
}

export function independentTarget(dbPath: string, selectedPath: string) {
  const name = path.basename(selectedPath)
  if (!path.isAbsolute(selectedPath) ||
      (process.platform === 'win32' && (/[:]/u.test(name) || /[ .]$/u.test(name)))) return

  const canonicalDb = realpathSync.native(dbPath)
  const target = path.join(realpathSync.native(path.dirname(selectedPath)), name)
  const protectedDbFiles = [path.resolve(dbPath), canonicalDb].flatMap(
    (file) => ['', ...sqliteSidecars].map((suffix) => file + suffix),
  )
  const original = lstatSync(target, metadata)
  const isAllowed = (entry: typeof original) => {
    if (protectedDbFiles.some((file) => pathKey(file) === pathKey(target))) return false
    if (!entry) return true
    if (!entry.isFile()) return false
    // 用文件标识识别通过其他扩展名或目录访问的硬链接。
    return !protectedDbFiles.some((file) => {
      const protectedFile = statSync(file, metadata)
      return protectedFile?.dev === entry.dev && protectedFile.ino === entry.ino
    })
  }
  if (!isAllowed(original)) return

  return {
    target,
    unchanged() {
      const current = lstatSync(target, metadata)
      return original?.dev === current?.dev && original?.ino === current?.ino && isAllowed(current)
    },
  }
}
