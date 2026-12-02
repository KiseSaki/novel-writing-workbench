import { isUnicodeText } from './library.ts'
import type { ModelPurpose } from './model-catalog'

export const workflowsChannel = 'work:ai-workflows'
export const workflowTasks = { extract: '提取候选', confirm: '作者逐项确认', audit: '审查本章' } as const
export const workflowRoles = ['extract', 'audit'] as const satisfies readonly ModelPurpose[]
export const materialFields = { terms: '术语', structure: '结构', prompt: '提示词' } as const
export type WorkflowMaterial = Record<keyof typeof materialFields, string>
export type WorkflowStep = { task: 'confirm' } | { task: 'extract' | 'audit'; role: typeof workflowRoles[number] }
export type Workflow = { id: string; kind: 'workflow'; title: string; archived: boolean; input: 'chapter' | 'chapter-template'; steps: WorkflowStep[] }
export type GenreTemplate = { id: string; kind: 'template'; title: string; archived: boolean } & WorkflowMaterial
export type WorkflowDefinition = Workflow | GenreTemplate
export type WorkflowWrite = { record: WorkflowDefinition; expected: string | null }
export type WorkflowDefinitionsApi = {
  list(workId: string): Promise<WorkflowDefinition[]>
  save(workId: string, command: WorkflowWrite): Promise<{ warning?: string }>
}

export const sampleSteps: WorkflowStep[] = [
  { task: 'extract', role: 'extract' }, { task: 'confirm' }, { task: 'audit', role: 'audit' },
]
export const genreSamples = {
  suspense: { title: '悬疑模板', terms: '目击证词、缺口、误导线索、揭示',
    structure: '先交代可验证的异常，再埋下可被复查的细节。揭示前给出可供读者推理的依据。',
    prompt: '区分已证实事实、角色猜测与作者保留信息。提取时标明原句，审查时检查线索公平性。' },
  progression: { title: '升级流模板', terms: '阶段、门槛、代价、突破、兑现',
    structure: '建立当前瓶颈，写明尝试与代价，再兑现突破后的变化。',
    prompt: '追踪升级前后的能力和资源变化，检查突破条件、代价与兑现是否有原文支撑。' },
} satisfies Record<string, WorkflowMaterial & { title: string }>

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const invalid = (): never => { throw new Error('工作流或题材模板内容无效，请检查名称、步骤和材料。') }

function fields(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) return invalid()
  return value as Record<string, unknown>
}

function content(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || !isUnicodeText(value) || /[\u0000\r]/u.test(value)) return invalid()
  return value
}

export function readWorkflowMaterial(value: unknown): WorkflowMaterial {
  const { terms, structure, prompt } = fields(value, Object.keys(materialFields))
  return { terms: content(terms, 4000), structure: content(structure, 4000), prompt: content(prompt, 4000) }
}

export function readWorkflowDefinition(value: unknown): WorkflowDefinition {
  const common = ['id', 'kind', 'title', 'archived']
  const kind = (value as { kind?: unknown } | null)?.kind
  const raw = fields(value, [...common, ...(kind === 'template' ? Object.keys(materialFields) : ['input', 'steps'])])
  const { id, archived } = raw
  const title = content(raw.title, 160)
  if (typeof id !== 'string' || !uuid.test(id) || typeof archived !== 'boolean' || !title.trim() ||
    title.trim() !== title || /[\u0000-\u001f\u007f]/u.test(title)) return invalid()
  if (kind === 'template') {
    const { terms, structure, prompt } = raw
    return { id, kind, title, archived, ...readWorkflowMaterial({ terms, structure, prompt }) }
  }
  if (kind !== 'workflow' || (raw.input !== 'chapter' && raw.input !== 'chapter-template') || !Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 8) return invalid()
  const steps: WorkflowStep[] = raw.steps.map((input: unknown) => {
    const task = (input as { task?: unknown } | null)?.task
    if (task === 'confirm') { fields(input, ['task']); return { task } }
    const { role } = fields(input, ['task', 'role'])
    if ((task !== 'extract' && task !== 'audit') || (role !== 'extract' && role !== 'audit')) return invalid()
    return { task, role }
  })
  for (const [index, step] of steps.entries()) {
    if (step.task === 'extract' && steps[index + 1]?.task !== 'confirm' ||
      step.task === 'confirm' && steps[index - 1]?.task !== 'extract') return invalid()
  }
  return { id, kind, title, archived, input: raw.input, steps }
}

export function readWorkflowDefinitions(value: unknown): WorkflowDefinition[] {
  if (!Array.isArray(value) || !value.length) return invalid()
  const records = value.map(readWorkflowDefinition).sort((a, b) => a.id.localeCompare(b.id))
  if (new Set(records.map(({ id }) => id)).size !== records.length) return invalid()
  return records
}

export type WorkflowRequest = {
  role: typeof workflowRoles[number]
  template?: WorkflowMaterial
}
export type WorkflowAudit = WorkflowRequest & { revision: number; accepted: { text: string; quote: string }[] }

export function readWorkflowRequest(value: unknown): WorkflowRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const { role, template } = value as Record<string, unknown>
  if (role !== 'extract' && role !== 'audit') return invalid()
  return { role, ...(template === undefined ? {} : { template: readWorkflowMaterial(template) }) }
}

export function readWorkflowAudit(value: unknown): WorkflowAudit {
  const context = readWorkflowRequest(value)
  const { revision, accepted } = value as Record<string, unknown>
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
    !Array.isArray(accepted) || accepted.length > 100) return invalid()
  return { ...context, revision, accepted: accepted.map((item) => {
    const { text, quote } = fields(item, ['text', 'quote'])
    return { text: content(text, 4000), quote: content(quote, 8000) }
  }) }
}
