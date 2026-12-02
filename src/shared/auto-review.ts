import type { EvidenceSnapshot, WorkSnapshot } from './webdav'
import { readReviewFinding, ruleLabels } from './work-review.ts'
import type { ReviewFinding } from './work-review'

export const reviewChangeLabels = {
  chapter: '正文保存', person: '人物名称或别名', entry: '百科条目', source: '世界规则出处',
  continuity: '章节历史', secret: '人物知情', event: '事件登记', order: '章节顺序',
} as const
export type ReviewChangeKind = keyof typeof reviewChangeLabels
export type ReviewChange = { kind: ReviewChangeKind; id: string; previous: string | null; reference: string | null }
export type ReviewBasis = {
  kind: ReviewChangeKind; id: string; chapterId?: string; before: string | null; after: string | null
  removed?: string[]; added?: string[]
}
export type ReviewImpact = { chapterId: string; number: number; reasons: string[] }
export type AutoReviewTarget = ReviewImpact & { findings: ReviewFinding[] }
export type AutoReviewReport = { id: string; at: number; changes: ReviewBasis[]; targets: AutoReviewTarget[] }
export type ReviewCheckpoint = { input: string; changes: ReviewBasis[]; impacts: ReviewImpact[]; done: AutoReviewTarget[] }
export type LocalReviewStatus = { workId: string; token: string; paused: boolean; checkpoint: ReviewCheckpoint | null }
export type LocalReviewCapture = { at: number; work: WorkSnapshot; changes: ReviewChange[] }
export type ReviewAdvance = { workId: string; token: string; cursor: number; checkpoint: ReviewCheckpoint; report?: AutoReviewReport }

export function reviewEvidenceVersion(entryId: string, evidence: EvidenceSnapshot) {
  return JSON.stringify([entryId, evidence.chapterId, evidence.start, evidence.end, evidence.quote,
    evidence.before, evidence.after, evidence.bodyHash, evidence.unique])
}

export function mergeAutoReports(...lists: (AutoReviewReport[] | undefined)[]): AutoReviewReport[] {
  // 同一输入可在不同设备重跑。每个目标章只保留最新完成的结果。
  const batches = new Map<string, AutoReviewReport>()
  for (const row of lists.flatMap((list) => list ?? [])) {
    const previous = batches.get(row.id)
    const targets = new Map(previous?.targets.map((target) => [target.chapterId, target]))
    for (const target of row.targets) targets.set(target.chapterId, target)
    batches.set(row.id, { ...row, at: Math.max(row.at, previous?.at ?? 0), targets: [...targets.values()] })
  }
  const seen = new Set<string>()
  return [...batches.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
    .map((row) => {
      const targets = row.targets.filter(({ chapterId }) => {
        if (seen.has(chapterId)) return false
        seen.add(chapterId)
        return true
      }).sort((a, b) => a.number - b.number || a.chapterId.localeCompare(b.chapterId))
      return { ...row, targets }
    }).filter(({ targets }) => targets.length > 0)
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const hash = /^[a-f0-9]{64}$/u
const invalid = (): never => { throw new Error('作品自动审查记录无效。') }

function record(value: unknown, keys: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const row = value as Record<string, unknown>
  if (keys.some((key) => !Object.hasOwn(row, key)) ||
    Object.keys(row).some((key) => !keys.includes(key) && !optional.includes(key))) return invalid()
  return row
}

export function readAutoReports(raw: unknown, chapters: ReadonlySet<string>, readSource: (value: unknown) => EvidenceSnapshot) {
  if (!Array.isArray(raw) || !raw.length) return invalid()
  const ids = new Set<string>(), targets = new Set<string>()
  return raw.map((value): AutoReviewReport => {
    const { id, at, changes, targets: items } = record(value, ['id', 'at', 'changes', 'targets'])
    if (typeof id !== 'string' || !hash.test(id) || ids.has(id) || typeof at !== 'number' ||
      !Number.isSafeInteger(at) || at <= 0 || at > 8_640_000_000_000_000 || !Array.isArray(changes) || !changes.length ||
      !Array.isArray(items) || !items.length) return invalid()
    ids.add(id)
    const basis = changes.map((raw): ReviewBasis => {
      const { kind, id, chapterId, before, after, removed, added } = record(raw, ['kind', 'id', 'before', 'after'],
        ['chapterId', 'removed', 'added'])
      const samples = (value: unknown): value is string[] | undefined => value === undefined ||
        Array.isArray(value) && value.length > 0 && value.length <= 4 &&
          value.every((quote) => typeof quote === 'string' && quote.length <= 400 && quote.trim())
      if (typeof kind !== 'string' || !Object.hasOwn(reviewChangeLabels, kind) || typeof id !== 'string' || !uuid.test(id) ||
        (chapterId !== undefined && (typeof chapterId !== 'string' || !chapters.has(chapterId))) ||
        (before !== null && (typeof before !== 'string' || !hash.test(before))) ||
        (after !== null && (typeof after !== 'string' || !hash.test(after))) || before === after || !samples(removed) || !samples(added)) return invalid()
      return { kind: kind as ReviewChangeKind, id, ...(chapterId ? { chapterId } : {}), before, after,
        ...(removed ? { removed } : {}), ...(added ? { added } : {}) }
    })
    const results = items.map((raw): AutoReviewTarget => {
      const { chapterId, number, reasons, findings } = record(raw, ['chapterId', 'number', 'reasons', 'findings'])
      if (typeof chapterId !== 'string' || !chapters.has(chapterId) || targets.has(chapterId) ||
        typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 ||
        !Array.isArray(reasons) || !reasons.length || reasons.length > 8 ||
        reasons.some((reason) => typeof reason !== 'string' || !reason.trim() || reason.length > 300) ||
        !Array.isArray(findings)) return invalid()
      targets.add(chapterId)
      const seen = new Set<string>()
      return { chapterId, number, reasons, findings: findings.map((raw) => {
        const finding = readReviewFinding(record(raw, ['id', 'category', 'targetId', 'reason', 'sources']), readSource, chapters)
        if (finding.targetId !== chapterId || !Object.hasOwn(ruleLabels, finding.category) || seen.has(finding.id)) return invalid()
        seen.add(finding.id)
        return finding
      }) }
    })
    return { id, at, changes: basis, targets: results }
  })
}
