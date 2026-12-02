import RecordWorkbook from './record-workbook-worker?worker&inline'
import type { ImportText } from './record-import'
import { importBytesLimit } from './record-import'

function workbook(bytes: ArrayBuffer, name: string, signal: AbortSignal) {
  return new Promise<ImportText[]>((resolve, reject) => {
    signal.throwIfAborted()
    const reader = new RecordWorkbook()
    const cleanup = () => {
      reader.terminate()
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
    }
    const cancel = () => { cleanup(); reject(new Error('工作簿读取已取消或超时。')) }
    const timeout = setTimeout(cancel, 25_000)
    signal.addEventListener('abort', cancel, { once: true })
    reader.onmessage = ({ data }: MessageEvent<{ rows?: ImportText[]; error?: string }>) => {
      cleanup()
      if (data.rows) resolve(data.rows)
      else reject(new Error(data.error ?? '无法读取这份 Excel 工作簿。'))
    }
    reader.onerror = () => { cleanup(); reject(new Error('无法在本机读取这份 Excel 工作簿。')) }
    reader.postMessage({ bytes, name }, [bytes])
  })
}

export async function readRecordSheet(file: File, signal: AbortSignal): Promise<ImportText[]> {
  if (file.size > importBytesLimit) throw new Error('表格超过 12 MB，请拆分后导入。')
  const bytes = await file.arrayBuffer()
  signal.throwIfAborted()
  if (/\.(csv|tsv)$/iu.test(file.name)) {
    let text: string
    try {
      const utf16 = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 2))
      const encoding = utf16[0] === 0xff && utf16[1] === 0xfe ? 'utf-16le' :
        utf16[0] === 0xfe && utf16[1] === 0xff ? 'utf-16be' : 'utf-8'
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    } catch {
      text = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
    }
    if (text.includes('\0')) throw new Error('表格含有无法解析的字符，请检查编码。')
    return [{ method: 'file', text }]
  }
  if (!/\.xlsx?$/iu.test(file.name)) throw new Error('请选择 CSV、TSV、XLS 或 XLSX 文件。')
  return workbook(bytes, file.name, signal)
}
