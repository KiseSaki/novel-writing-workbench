import type { Chapter, LibraryWrite, Outline, OutlineLevel, TextSelection } from './library'
import { isUnicodeText } from './library.ts'
import type { Perspective, PerspectiveInput, SecretState } from './secret-knowledge'
import type { StyleCandidate, StyleDraft, StylePreview, StyleState } from './style-profile'

export const writingTasks = {
  brainstorm: '头脑风暴', unblock: '带条件解卡', outline: '从设定生纲', reverse: '从正文反推大纲',
  continue: '续写', expand: '扩写', polish: '润色', dialogue: '对话辅助', roleplay: '角色口吻试演', scene: '场景辅助',
} as const

export type WritingTask = keyof typeof writingTasks
export const outlineNames: Record<OutlineLevel, string> = { chapter: '章纲', volume: '卷纲', work: '总纲' }
export type WritingScope = Pick<Chapter, 'workId' | 'volumeId' | 'chapterId' | 'revision' | 'body'> &
  { start: number; end: number; generation?: string }
export type WritingExcerpt = TextSelection & { quote: string }
export type WritingMaterial = { id: string; label: string; text: string }
export type WritingCatalog = { id: string; chapterTitle: string; original: string; materials: WritingMaterial[];
  outlines: Record<OutlineLevel, Outline>; service: { endpoint: string; model: string } | null;
  perspectiveOptions: Pick<SecretState, 'chapters' | 'people'>; styleVoices: string[] | null;
  roleplayReady: boolean; styleReady: boolean }
export type WritingRequest = { id: string; task: WritingTask; instruction: string; materials: string[]; sources: WritingExcerpt[];
  perspective?: Perspective; stylePeople?: string[]; constraints?: unknown }
export type WritingInput = { task: WritingTask; instruction: string; original: string; sources: { label: string; text: string }[];
  materials: { label: string; text: string }[]; perspective?: PerspectiveInput; style?: { label: string; text: string }[];
  constraints?: WritingConstraints }
export type WritingPreview = WritingInput & { token: string; endpoint: string; model: string }
export type WritingConstraints = { required: string[]; forbidden: string[] }
export type WritingCheck = { status: 'met' | 'unmet' | 'uncertain'; reason: string }
export type WritingReport = { clues: { ref: number; use: string }[]; costs: { person: string; price: string }[]; checks: WritingCheck[] }
export type WritingOption = { title: string; text: string; report?: WritingReport }
export type WritingChoice = { option: number; start: number; end: number } | { level: OutlineLevel; start: number; end: number }
export type WritingDestination = 'insert' | 'replace' | OutlineLevel
export type WritingAdoption = { id: string; choice: WritingChoice; destination: WritingDestination }
export type WritingApplied =
  | { type: 'chapter'; body: string; revision: number; start: number; end: number }
  | { type: 'outline'; level: OutlineLevel; outline: Outline }

export interface WritingToolsApi {
  open(scope: WritingScope): Promise<WritingCatalog>
  prepare(request: WritingRequest): Promise<WritingPreview>
  generate(id: string, token: string): Promise<WritingOption[]>
  cancel(id: string): Promise<void>
  apply(adoption: WritingAdoption): Promise<LibraryWrite<WritingApplied>>
  styleState(id: string): Promise<StyleState>
  stylePrepare(id: string, chapters: string[], people: string[]): Promise<StylePreview>
  styleGenerate(id: string, token: string): Promise<StyleCandidate>
  styleSave(id: string, draft: StyleDraft, token?: string): Promise<LibraryWrite<StyleState>>
}

export const writingChannel = 'writing:tools'
export const staleWriting = '正文、选区或资料已变化，请回到正文重新打开 AI 创作。'
export const failedWriting = 'AI 创作暂未完成，请检查本机存储或模型设置后重试。'

export const invalidConstraints = '请填写至少一项硬条件。每类最多 8 条，每条不超过 200 字。'
export const constrainedWritingPrompt = '只返回 JSON 对象 {"options":[]}，给出 2 至 4 个有实质差别的走向，每项含 title、text 和 report。' +
  'text 是可落笔片段，以空行分段。report.clues 是用到的已有线索，每项含 ref 和 use（如何使用）。' +
  'ref 从 1 开始，依次指向非空的 original（如有）、sources 中各项和 materials 中各项。没有依据时用空数组，不要编造来源。' +
  'report.costs 列出承担代价的人及具体代价，每项含 person 和 price。report.checks 按 constraints.required 后接 constraints.forbidden 的顺序，' +
  '给每条条件一个 {"status":"met|unmet|uncertain","reason":"具体理由"}。必须发生且已发生、禁止发生且未发生才算 met。' +
  '保留有对比价值的冲突方向，违反条件标 unmet，无法判断标 uncertain。'

export function readWritingConstraints(raw: unknown): WritingConstraints {
  const fail = () => { throw new Error(invalidConstraints) }
  const list = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length > 8) return fail()
    const lines = value.map((line) => {
      if (typeof line !== 'string' || !line.trim() || line.trim().length > 200 || !isUnicodeText(line) || /[\r\n\0]/u.test(line)) return fail()
      return line.trim()
    })
    if (new Set(lines).size !== lines.length) return fail()
    return lines
  }
  if (!raw || typeof raw !== 'object' || !('required' in raw) || !('forbidden' in raw)) return fail()
  const required = list(raw.required), forbidden = list(raw.forbidden)
  if (!required.length && !forbidden.length) return fail()
  return { required, forbidden }
}

export function writingClueMaterials(input: WritingInput) {
  return [...(input.original.trim() ? [{ label: '当前正文选区', text: input.original }] : []), ...input.sources, ...input.materials]
}

export function writingFragment(text: string, start: number, end: number): string | undefined {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > text.length ||
      /[\uDC00-\uDFFF]/u.test(text.charAt(start)) || /[\uDC00-\uDFFF]/u.test(text.charAt(end))) return
  const fragment = text.slice(start, end)
  if (isUnicodeText(fragment) && !fragment.includes('\0')) return fragment
}
