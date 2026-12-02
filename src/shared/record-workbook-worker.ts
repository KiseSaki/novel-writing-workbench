import { readWorkbook } from './record-workbook'

self.addEventListener('message', ({ data }: MessageEvent<{ bytes: ArrayBuffer; name: string }>) => {
  try { self.postMessage({ rows: readWorkbook(data.bytes, data.name) }) }
  catch (failure) { self.postMessage({ error: failure instanceof Error ? failure.message : '无法读取这份 Excel 工作簿。' }) }
})
