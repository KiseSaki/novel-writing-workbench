import { open } from 'node:fs/promises'
import path from 'node:path'
import { draftSizeMessage, isDraftFileName, maximumDraftBytes, readDraftBytes } from '../shared/draft-import.ts'

async function readLimited(file: string): Promise<Buffer | undefined> {
  try {
    const source = await open(file, 'r')
    try {
      const info = await source.stat()
      if (!info.isFile()) throw new Error('不是普通文件')
      if (info.size > maximumDraftBytes) return
      // 留出一个字节以识别读取期间增大的文件。
      const buffer = Buffer.allocUnsafe(maximumDraftBytes + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await source.read(buffer, length, buffer.length - length, null)
        if (!bytesRead) break
        length += bytesRead
      }
      return buffer.subarray(0, length)
    } finally {
      await source.close()
    }
  } catch {
    throw new Error('未能读取旧稿文件，请确认文件仍可访问后再试。')
  }
}

export async function readDraft(file: string) {
  const fileName = path.basename(file)
  if (!isDraftFileName(fileName)) throw new Error('请选择一份 UTF-8 .txt 旧稿。')
  const bytes = await readLimited(file)
  if (!bytes) throw new Error(draftSizeMessage)
  return readDraftBytes(fileName, bytes)
}
