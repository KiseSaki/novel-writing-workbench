import { canonicalText, feedbackKinds, recordId } from './reader-feedback.ts'
import type { FeedbackFields, FeedbackKind, SourceEvidence } from './reader-feedback'
import { incomeStages, parseIncomeAmount, parseMonth } from './income-ledger.ts'
import type { IncomeEvidence, IncomeFields, IncomeStage } from './income-ledger'
import type { TitledItem } from './library'

export type ImportMode = 'feedback' | 'ledger'
export type ImportPicker = (kind: 'image' | 'file') => Promise<File | undefined>
export type ImportText = { text: string; original?: string[]; method: SourceEvidence['method'] }
export type FeedbackSourceWork = { label: string; id: string }
export type FeedbackOwnership = { kind: 'current' | 'other' | 'unknown'; label: string }
export type ImportedFeedback = { fields: FeedbackFields; evidence: SourceEvidence; owner?: FeedbackSourceWork }
export type IncomeDraft = Omit<IncomeFields, 'stage'> & { stage: IncomeStage | ''; amount: string }
export type ImportedIncome = { fields: IncomeDraft; evidence: SourceEvidence; origin?: { row: ParsedRow; column: string } }
export const importRowsLimit = 500
export const importBytesLimit = 12 * 1024 * 1024
const inputError = '资料超过单批 500 行或文本大小上限，请分批导入。'

const feedbackHeaders = {
  kind: ['类型', '评论类型', 'type', 'kind'], platform: ['平台', '来源平台', 'platform', 'site'],
  work: ['作品', '书名', '作品名', '作品名称', '作品标题', '书籍名称', '小说名', 'work', 'book', 'worktitle', 'booktitle'],
  workId: ['作品标识', '作品id', '书籍id', '书籍标识', 'workid', 'bookid'],
  comment: ['评论', '评论内容', '评论原文', '反馈', '原文', '内容', 'comment', 'review', 'text'],
  chapter: ['章号', '章节号', '章节', '章名', 'chapter'],
  quote: ['被评原句', '原句', '被评段落', '引用', 'quote', 'excerpt'],
  date: ['日期', '时间', '评论日期', '评论时间', 'date', 'time'],
  platformId: ['评论标识', '平台评论标识', '评论编号', '评论id', 'id', 'commentid', 'reviewid'],
} as const
const ledgerHeaders = {
  platform: ['平台', '平台名称', '来源平台', 'platform', 'site'], account: ['账号', '作者账号', '账户', 'account'],
  month: ['账期', '月份', '结算月份', '账单月份', '结算日期', '统计月份', 'month', 'period', '日期', 'date'],
  work: ['作品', '书名', '作品名', '作品名称', '图书名', 'work', 'book', 'title'],
  project: ['项目', '收入项目', '款项', '项目名称', '类型', 'project', 'item', 'category'],
  statementId: ['账单标识', '账单编号', '账单号', '账单id', '结算单号', '流水号', 'statementid', 'billid', 'id'],
  stage: ['阶段', '状态', '结算状态', 'stage', 'status'], scope: ['范围', '口径', 'scope'],
  currency: ['币种', '货币', 'currency'], amount: ['金额', '稿酬', '收入金额', 'amount', 'value'],
  estimate: ['预估', '预估金额', '预估收入', 'estimated', 'estimate'],
  settled: ['已结算', '结算金额', '已结算金额', 'settled'],
  paid: ['已到账', '到账金额', '实收', '实付金额', '已到账金额', 'paid', 'received'],
} as const

const headerText = (value: string) => canonicalText(value).replace(/[\s_\-()[\]（）【】/]+/gu, '')
function headers(mode: ImportMode) {
  const aliases: Record<string, readonly string[]> = mode === 'feedback' ? feedbackHeaders : ledgerHeaders
  return new Map(Object.entries(aliases).flatMap(([key, labels]) => labels.map((label) => [headerText(label), key] as const)))
}

type ParsedRow = { values: Record<string, string>; labels: Record<string, string> }
export function readDelimited(text: string, delimiter: string): string[][] {
  const result: string[][] = []
  let row: string[] = [], field = '', quoted = false
  const pushField = () => { row.push(field); field = '' }
  const pushRow = () => {
    pushField()
    if (row.some((cell) => cell.trim())) result.push(row)
    if (result.length > importRowsLimit + 25 || row.length > 100) throw new Error(inputError)
    row = []
  }
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index++ }
      else if (char === '"') quoted = false
      else field += char
    } else if (char === delimiter) pushField()
    else if (char === '\n') pushRow()
    else if (char === '"' && !field) quoted = true
    else field += char
  }
  if (quoted) throw new Error('表格中有未闭合的引号，请核对来源文字。')
  pushRow()
  return result
}

function tableRows(mode: ImportMode, rows: string[][], names: ReadonlyMap<string, string>): ParsedRow[] | undefined {
  let keys: (string | undefined)[] = []
  const header = rows.findIndex((row, index) => {
    if (index > 20) return false
    keys = row.map((entry) => names.get(headerText(entry)))
    return mode === 'feedback' ? keys.includes('comment') : keys.some((key) => ['amount', 'estimate', 'settled', 'paid'].includes(key ?? ''))
  })
  if (header === -1) return
  return rows.slice(header + 1).filter((row) => row.some((entry) => entry.trim())).map((row) => ({
    values: Object.fromEntries(keys.flatMap((key, index) => key ? [[key, row[index]?.trim() ?? '']] : [])),
    labels: Object.fromEntries(keys.flatMap((key, index) => key ? [[key, rows[header][index]]] : [])),
  }))
}

function textRows(mode: ImportMode, text: string): ParsedRow[] {
  if (text.length > 1_000_000) throw new Error(inputError)
  const source = text.replace(/^\ufeff/u, '').replace(/\r\n?/gu, '\n').trim()
  if (!source) return []
  const names = headers(mode)
  const separator = ['\t', ',', ';'].find((candidate) =>
    source.split('\n', 21).some((line) => line.includes(candidate) && line.split(candidate).filter((cell) =>
      names.has(headerText(cell.trim().replace(/^"|"$/gu, '')))).length >= 2))
  if (separator) {
    const table = tableRows(mode, readDelimited(source, separator), names)
    if (table) return table
  }
  const result: ParsedRow[] = []
  let values: Record<string, string> = {}, labels: Record<string, string> = {}, lines: string[] = [], field = ''
  const flush = () => {
    if (lines.length) {
      const raw = lines.join('\n')
      if (!Object.keys(values).length && mode === 'feedback') values.comment = raw
      result.push({ values, labels })
    }
    values = {}; labels = {}; lines = []; field = ''
  }
  for (const line of source.split('\n')) {
    const label = /^([^:：=]{1,34})[:：=]\s*(.*)$/u.exec(line.trim())
    const key = label && names.get(headerText(label[1]))
    if (!line.trim()) { flush(); continue }
    if (key && label) {
      if (Object.hasOwn(values, key)) flush()
      field = key
      labels[key] = label[1]
      values[key] = label[2]
    } else if (field === 'comment' || field === 'quote') values[field] += '\n' + line
    else if (mode === 'feedback' && !Object.keys(values).length) {
      if (lines.length) flush()
      values.comment = line
    }
    lines.push(line)
  }
  flush()
  if (result.length > importRowsLimit) throw new Error(inputError)
  return result
}

function feedbackEvidenceKey(row: Record<string, string>, fallback: string) {
  const platform = canonicalText(row.platform || fallback)
  return platform && row.platformId ? JSON.stringify([platform, row.platformId,
    canonicalText(row.work ?? ''), canonicalText(row.workId ?? '')]) : ''
}

function incomeEvidenceKey(row: Record<string, string>, fallback: string) {
  const platform = canonicalText(row.platform || fallback), month = parseMonth(row.month ?? '')
  if (!platform || !month || !row.statementId) return ''
  return JSON.stringify([platform, month, row.statementId, canonicalText(row.work ?? ''), canonicalText(row.scope ?? ''),
    canonicalText(row.account ?? ''), canonicalText(row.project ?? '')])
}

function sourceRows(mode: ImportMode, input: ImportText, keyOf: (row: Record<string, string>) => string) {
  const found = new Map<string, ParsedRow | undefined>()
  for (const original of input.original ?? []) {
    let rows: ParsedRow[]
    try { rows = textRows(mode, original) }
    catch { continue }
    for (const row of rows) {
      const key = keyOf(row.values)
      if (key) found.set(key, found.has(key) ? undefined : row)
    }
  }
  return found
}

function evidence(input: ImportText, current: ParsedRow, previous?: ParsedRow, amountColumn?: string): SourceEvidence {
  // 每条只留下本行已识别字段。账单的金额列还要限定为本条阶段。
  const render = ({ values, labels }: ParsedRow) => Object.entries(values).flatMap(([key, value]) =>
    value && (!amountColumn || !['amount', 'estimate', 'settled', 'paid'].includes(key) || amountColumn === key) ?
      [(labels[key] || key) + '：' + value] : []).join('\n')
  const edited = render(current)
  const original = previous ? render(previous) : ''
  const raw = original && original !== edited ? '识别原行\n' + original + '\n\n核对后的行\n' + edited : edited
  return { method: input.method, text: raw.slice(0, 12000).replace(/[\uD800-\uDBFF]$/u, '') }
}

function reviewKind(input: string, chapter: string, quote: string): FeedbackKind {
  const value = canonicalText(input)
  return (Object.entries(feedbackKinds).find(([key, label]) => key === value || label === value)?.[0] as FeedbackKind | undefined) ??
    (quote ? 'paragraph' : chapter ? 'chapter' : 'book')
}

export function feedbackOwnership(owner: FeedbackSourceWork | undefined, workId: string, works: TitledItem[]): FeedbackOwnership | undefined {
  if (!owner) return
  const explicitId = canonicalText(owner.id)
  const label = canonicalText(owner.label)
  const labelIds = label ? works.filter((work) => recordId(label) ? work.id === label : canonicalText(work.title) === label)
    .map((work) => work.id) : undefined
  const candidates = explicitId ? works.filter(({ id }) => id === explicitId && (!labelIds || labelIds.includes(id))) :
    works.filter(({ id }) => labelIds?.includes(id))
  const match = candidates.length === 1 ? candidates[0] : undefined
  return { kind: match ? match.id === workId ? 'current' : 'other' : 'unknown', label: match?.title ?? (owner.label || owner.id) }
}

export function importedFeedback(inputs: ImportText[], fallbackPlatform = ''): ImportedFeedback[] {
  const result = inputs.flatMap((input) => {
    const previous = sourceRows('feedback', input, (row) => feedbackEvidenceKey(row, fallbackPlatform))
    return textRows('feedback', input.text).map((current) => {
      const row = current.values
      return {
        fields: { kind: reviewKind(row.kind ?? '', row.chapter ?? '', row.quote ?? ''), platform: row.platform || fallbackPlatform,
          comment: row.comment ?? '', chapter: row.chapter ?? '', quote: row.quote ?? '', date: row.date ?? '', platformId: row.platformId ?? '' },
        owner: row.work?.trim() || row.workId?.trim() ? { label: row.work?.trim() ?? '', id: row.workId?.trim() ?? '' } : undefined,
        evidence: evidence(input, current, previous.get(feedbackEvidenceKey(row, fallbackPlatform))),
      }
    })
  })
  if (result.length > importRowsLimit) throw new Error(inputError)
  return result
}

function stageFrom(source: string): IncomeStage | '' {
  const stage = canonicalText(source)
  if (['预估', '预计', '预估收入', 'estimate', 'estimated', 'pending'].includes(stage)) return 'estimate'
  if (['已结算', '结算', 'settled'].includes(stage)) return 'settled'
  if (['已到账', '到账', '实收', '已支付', 'paid', 'received'].includes(stage)) return 'paid'
  return ''
}

function accountTotalRow(row: Record<string, string>) {
  return ['账号总额', '账户总额', '账号汇总', '总额', 'account', 'total'].includes(canonicalText(row.scope ?? '')) ||
    /^(?:账号|账户)(?:总额|汇总|合计)$/u.test(row.project ?? '') ||
    /^(?:账号|账户)(?:总额|汇总|合计)$/u.test(row.work ?? '')
}

export function reviewedIncomeEvidence(imported: ImportedIncome, fields: IncomeFields): IncomeEvidence {
  const plain = { method: imported.evidence.method, text: '' }
  if (!imported.origin) return plain
  const { row: { values }, column } = imported.origin
  // 识别行只要含有无法归属的并排列，就不转载其原始内容。
  const mixed = Object.values(values).some((text) => /[\t\r\n]|[：:=].*[：:=]/u.test(text))
  const same = (field: string, value: string) => canonicalText(values[field] ?? '') === canonicalText(value)
  const scope = fields.scope === 'account' ? accountTotalRow(values) :
    !accountTotalRow(values) && Boolean(values.work) && same('work', fields.workLabel)
  const explicitStage = column === 'amount' ? stageFrom(values.stage ?? '') : column
  const reportedAmount = values[column]?.trim()
  if (mixed || !scope || !fields.statementId || explicitStage !== fields.stage ||
    !same('statementId', fields.statementId) || !same('platform', fields.platform) ||
    !same('account', fields.account) || !same('project', fields.project) || parseMonth(values.month ?? '') !== fields.month ||
    (values.currency ? !same('currency', fields.currency) : fields.currency !== 'CNY') ||
    !reportedAmount || reportedAmount.length > 40 || parseIncomeAmount(reportedAmount) === undefined) return plain
  return { ...plain, reportedAmount }
}

export function importedIncome(inputs: ImportText[], works: TitledItem[], fallbackPlatform = ''): ImportedIncome[] {
  const matchWorks = (name: string) => works.filter(({ title }) => canonicalText(title) === canonicalText(name))
  const result = inputs.flatMap((input) => {
    const previous = sourceRows('ledger', input, (row) => incomeEvidenceKey(row, fallbackPlatform))
    return textRows('ledger', input.text).flatMap((current) => {
      const row = current.values
      const original = previous.get(incomeEvidenceKey(row, fallbackPlatform))
      const accountTotal = accountTotalRow(row)
      const workMatches = row.work && !accountTotal ? matchWorks(row.work) : []
      const workId = workMatches.length === 1 ? workMatches[0].id : null
      const currencyHint = row.currency?.normalize('NFKC').trim().toUpperCase()
      const amounts: [IncomeStage | '', string, string][] = (Object.keys(incomeStages) as IncomeStage[])
        .flatMap((stage) => row[stage] ? [[stage, row[stage], stage]] : [])
      if (row.amount || !amounts.length) amounts.push([stageFrom(row.stage ?? ''), row.amount ?? '', 'amount'])
      return amounts.map(([stage, amount, column]) => ({
        fields: {
          platform: row.platform || fallbackPlatform, account: row.account ?? '', month: parseMonth(row.month ?? '') || (row.month ?? ''),
          project: row.project || (accountTotal ? '账号总额' : ''), statementId: row.statementId ?? '',
          scope: accountTotal ? 'account' : workId ? 'work' : 'unknown',
          workId, workLabel: accountTotal ? '' : row.work ?? '', currency: currencyHint === '人民币' || currencyHint === 'RMB' ? 'CNY' :
            currencyHint || (/^\s*\$/u.test(amount) ? 'USD' : /^\s*€/u.test(amount) ? 'EUR' : /^\s*£/u.test(amount) ? 'GBP' : 'CNY'),
          stage, amount,
        } satisfies IncomeDraft,
        evidence: evidence(input, current, original, column),
        origin: original || !input.original ? { row: original ?? current, column } : undefined,
      }))
    })
  })
  if (result.length > importRowsLimit) throw new Error(inputError)
  return result
}

export function spreadsheetText(rows: string[][]) {
  return rows.map((row) => row.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join('\t')).join('\n')
}
