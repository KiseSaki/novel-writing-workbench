import { read, utils } from 'xlsx'
import { importRowsLimit, spreadsheetText } from './record-import.ts'
import type { ImportText } from './record-import'

function checkZip(buffer: ArrayBuffer) {
  const data = new DataView(buffer)
  const invalid = 'Excel 工作簿结构无效或超过本机展开上限。'
  let end = data.byteLength - 22
  for (; end >= Math.max(0, data.byteLength - 65_557); end--) {
    if (data.getUint32(end, true) === 0x06054b50 && end + 22 + data.getUint16(end + 20, true) === data.byteLength) break
  }
  if (end < Math.max(0, data.byteLength - 65_557)) throw new Error(invalid)
  const entries = data.getUint16(end + 10, true)
  let cursor = data.getUint32(end + 16, true), expanded = 0
  if (!entries || entries > 1500 || data.getUint16(end + 4, true) !== 0 || data.getUint16(end + 6, true) !== 0 ||
    data.getUint32(end + 12, true) !== end - cursor) throw new Error(invalid)
  for (let index = 0; index < entries; index++) {
    if (cursor + 46 > end || data.getUint32(cursor, true) !== 0x02014b50) throw new Error(invalid)
    expanded += data.getUint32(cursor + 24, true)
    cursor += 46 + data.getUint16(cursor + 28, true) + data.getUint16(cursor + 30, true) + data.getUint16(cursor + 32, true)
    if (expanded > 32 * 1024 * 1024) throw new Error(invalid)
  }
  if (cursor !== end) throw new Error(invalid)
}

export function readWorkbook(buffer: ArrayBuffer, filename: string): ImportText[] {
  const data = new Uint8Array(buffer)
  if (/\.xlsx$/iu.test(filename)) checkZip(buffer)
  else if (![0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((byte, index) => byte === data[index])) {
    throw new Error('请选择 Excel 工作簿（XLS 或 XLSX）。')
  }
  const book = read(buffer, { type: 'array', dense: true, cellFormula: false, cellHTML: false, bookVBA: false,
    sheetRows: importRowsLimit + 22, dateNF: 'yyyy-mm-dd' })
  // 只提取显示值，导入过程不执行工作簿内容。
  if (book.SheetNames.length > 32) throw new Error('工作簿工作表数量超过单批上限。')
  let count = 0
  const result: ImportText[] = []
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name]
    if (!sheet || !sheet['!ref']) continue
    const range = utils.decode_range(sheet['!ref'])
    if (range.e.c - range.s.c >= 100) throw new Error('工作簿列数超过单批上限。')
    const rows = utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: '', blankrows: false, dateNF: 'yyyy-mm-dd' })
    if ((sheet['!fullref'] && sheet['!fullref'] !== sheet['!ref']) ||
      (count += Math.max(0, rows.length - 1)) > importRowsLimit) throw new Error('工作簿超过单批 500 行，请拆分后导入。')
    if (rows.length) result.push({ method: 'file', text: spreadsheetText(rows) })
  }
  if (!result.length) throw new Error('工作簿中没有可导入的数据。')
  return result
}
