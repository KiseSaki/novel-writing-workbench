import { canonicalText, mergeEvidence, readEvidenceList, recordId, recordText, recordTime, sameRecord, staleRecords } from './reader-feedback.ts'
import type { SourceEvidence } from './reader-feedback'
import type { TitledItem } from './library'
import type { DavProtocol } from './webdav-protocol'

export const incomeStages = { estimate: '预估', settled: '已结算', paid: '已到账' } as const
export type IncomeStage = keyof typeof incomeStages
export type IncomeScope = 'work' | 'account' | 'unknown'
export type IncomeFields = {
  platform: string; account: string; month: string; project: string; statementId: string
  stage: IncomeStage; scope: IncomeScope; workId: string | null; workLabel: string; currency: string
}
export type IncomeEvidence = SourceEvidence & { reportedAmount?: string }
export type IncomeRow = IncomeFields & { amount: number; evidence: IncomeEvidence[]; revision: number; updatedAt: number }
export type IncomeChange = { key: string; row: IncomeRow; previous?: IncomeRow; type: 'new' | 'correction' | 'duplicate' }
export type LedgerScope = TitledItem['id'] | 'account'
export const incomeDisabled = '请先为这个范围授权账本 WebDAV 同步。'
export interface LedgerApi {
  state(): Promise<{ works: TitledItem[]; rows: IncomeRow[] }>
  save(expected: IncomeRow[], rows: IncomeRow[]): Promise<{ warning?: string }>
  consent(scope: LedgerScope, enabled?: boolean): Promise<boolean>
  synchronize(scope: LedgerScope): Promise<{ changed: boolean; warning?: string }>
}

export function incomeKey(row: IncomeFields) {
  const { scope, workId, workLabel, platform, account, month, project, statementId, currency, stage } = row
  const period = [canonicalText(platform), canonicalText(account), month, currency, stage]
  if (scope === 'account') return JSON.stringify([scope, ...period])
  return JSON.stringify([scope, scope === 'work' ? workId : canonicalText(workLabel), ...period,
    canonicalText(project), statementId.trim()])
}

export function parseMonth(input: string): string {
  const parts = /^(\d{4})[-/.年](\d{1,2})(?:月|[-/.]\d{1,2}(?:日)?)?$/u.exec(input.normalize('NFKC').trim())
  return parts && Number(parts[2]) >= 1 && Number(parts[2]) <= 12 ? parts[1] + '-' + parts[2].padStart(2, '0') : ''
}

const maxCents = 100_000_000_000_000
export function parseIncomeAmount(input: string) {
  const clean = input.normalize('NFKC').trim().replace(/^(?:[A-Z]{3}\s*|[¥$€£]\s*)/u, '').replace(/\s*元$/u, '')
    .replace(/^\(([^()]+)\)$/u, '-$1')
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/u.test(clean)) return
  const [whole, fraction = ''] = clean.replaceAll(',', '').split('.')
  const cents = Number(whole) * 100 + (whole.startsWith('-') ? -1 : 1) * Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) && Math.abs(cents) <= maxCents ? cents : undefined
}

export function formatIncome(amount: number | bigint) {
  const cents = BigInt(amount)
  const magnitude = cents < 0n ? -cents : cents
  return (cents < 0n ? '-' : '') + (magnitude / 100n).toString() + '.' + (magnitude % 100n).toString().padStart(2, '0')
}

function confirmedIncomeEvidence(row: IncomeFields & { amount: number }, value: IncomeEvidence[]) {
  const work = row.scope === 'account' ? '账号总额' : row.workLabel || '作品未知'
  const fields = ['平台：' + row.platform, row.account ? '账号：' + row.account : '', '作品与范围：' + work,
    '账期：' + row.month, '项目：' + row.project, row.statementId ? '账单标识：' + row.statementId : '',
    '阶段：' + incomeStages[row.stage], '确认金额：' + formatIncome(row.amount) + ' ' + row.currency].filter(Boolean).join('\n')
  // 证据只从已确认字段重建，旧版保存的任意识别原文不参与账本读写及上传。
  return mergeEvidence(readEvidenceList(value).map(({ method }, index): IncomeEvidence => {
    const source = value[index].reportedAmount
    const reportedAmount = recordText(source, 40) && parseIncomeAmount(source) !== undefined ? source : undefined
    return { method, text: reportedAmount ? fields + '\n来源金额：' + reportedAmount : fields,
      ...(reportedAmount ? { reportedAmount } : {}) }
  }))
}

export function readIncome(value: IncomeRow): IncomeRow {
  if (!value || !recordText(value.platform, 160, true) || !recordText(value.account, 160) ||
    typeof value.month !== 'string' || !value.month || parseMonth(value.month) !== value.month ||
    !recordText(value.project, 160, true) || !recordText(value.statementId, 160) || !recordText(value.workLabel, 160) ||
    !Object.hasOwn(incomeStages, value.stage) || !['account', 'work', 'unknown'].includes(value.scope) ||
    (value.scope === 'work' ? !recordId(value.workId) : value.workId !== null) ||
    (value.scope === 'account' && value.workLabel !== '') || typeof value.currency !== 'string' || !/^[A-Z]{3}$/u.test(value.currency) ||
    !Number.isSafeInteger(value.amount) || Math.abs(value.amount) > maxCents ||
    !recordTime(value.updatedAt) || !recordTime(value.revision) || value.revision < 1) throw new Error(staleRecords)
  const { platform, account, month, project, statementId, stage, scope, workId, workLabel, currency, amount, updatedAt, revision } = value
  return { platform, account, month, project, statementId, stage, scope, workId, workLabel, currency, amount,
    evidence: confirmedIncomeEvidence(value, value.evidence), updatedAt, revision }
}

export function incomeScope({ scope, workId }: IncomeFields) { return scope === 'work' ? workId! : scope }

export function readIncomeList(value: unknown, scope?: LedgerScope): IncomeRow[] {
  if (!Array.isArray(value) || value.length > 10000) throw new Error(staleRecords)
  const rows = value.map(readIncome).sort((a, b) => incomeKey(a) < incomeKey(b) ? -1 : Number(incomeKey(a) !== incomeKey(b)))
  if (new Set(rows.map(incomeKey)).size !== rows.length || (scope && rows.some((row) => incomeScope(row) !== scope))) throw new Error(staleRecords)
  return rows
}

export function incomePreview(expected: IncomeRow[], drafts: IncomeRow[]) {
  const prior = new Map(expected.map((row) => [incomeKey(row), row]))
  const next = new Map<string, IncomeChange>()
  for (const draft of drafts) {
    const key = incomeKey(draft), previous = prior.get(key), inBatch = next.get(key)
    if (inBatch && inBatch.row.amount !== draft.amount) throw new Error('同一笔账在本批有不同金额。请核对并仅选择正确的一行。')
    const original = inBatch?.row ?? previous
    const type = !previous ? 'new' : previous.amount === draft.amount ? 'duplicate' : 'correction'
    const row = type === 'duplicate' && previous ? { ...previous } : { ...draft, revision: (previous?.revision ?? 0) + 1 }
    row.evidence = mergeEvidence(original?.evidence ?? [], draft.evidence)
    next.set(key, { key, type, row, previous })
  }
  return [...next.values()]
}

export function mergeIncome(local: IncomeRow[], remote: IncomeRow[]) {
  const rows = new Map(local.map((row) => [incomeKey(row), row]))
  for (const row of remote) {
    const key = incomeKey(row), previous = rows.get(key)
    if (!previous) { rows.set(key, row); continue }
    if (previous.amount !== row.amount && row.revision === previous.revision) {
      throw new Error('两端对同一笔账保存了不同金额。请在导入预览中核对并确认正确金额，再重试同步。')
    }
    const winner = [previous, row].sort((a, b) => b.revision - a.revision || b.updatedAt - a.updatedAt ||
      (JSON.stringify(a) < JSON.stringify(b) ? -1 : Number(!sameRecord(a, b))))[0]
    rows.set(key, { ...winner, evidence: mergeEvidence(previous.evidence, row.evidence) })
  }
  return readIncomeList([...rows.values()])
}

export async function transferIncome(client: DavProtocol, scope: LedgerScope, expected: IncomeRow[],
  check: () => Promise<void>, apply: (rows: IncomeRow[]) => Promise<{ changed: boolean; warning?: string }>) {
  const remote = await client.readIncome(scope)
  const rows = mergeIncome(expected, remote?.rows ?? [])
  if (remote?.needsRewrite || !sameRecord(rows, remote?.rows ?? [])) {
    await check()
    await client.writeIncome(scope, rows, remote?.etag)
    const verified = await client.readIncome(scope)
    if (verified?.needsRewrite || !sameRecord(rows, verified?.rows)) throw new Error('账本回读与提交内容不同，本机账本保持原样。请重新同步。')
  }
  return apply(rows)
}

export type IncomeTotal = { key: string; label: string; currency: string; stages: Partial<Record<IncomeStage, bigint>> }
export function incomeTotals(rows: IncomeRow[], group: (row: IncomeRow) => { key: string; label: string }) {
  const totals = new Map<string, IncomeTotal>()
  for (const row of rows) {
    const { key, label } = group(row)
    const id = JSON.stringify([key, row.currency])
    const total = totals.get(id) ?? { key, label, currency: row.currency, stages: {} }
    total.stages[row.stage] = (total.stages[row.stage] ?? 0n) + BigInt(row.amount)
    totals.set(id, total)
  }
  return [...totals.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN') ||
    left.currency.localeCompare(right.currency))
}
