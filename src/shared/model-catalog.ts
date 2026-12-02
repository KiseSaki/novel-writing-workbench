export const modelPurposes = {
  analysis: '人物分析', knowledge: '章节知识', writing: 'AI 创作', style: '文风提炼',
  qa: '问本书', review: '作品审查', extract: '工作流提取', audit: '工作流审查', roleplay: '角色试演',
} as const

export type ModelPurpose = keyof typeof modelPurposes
export type ModelProfile = { id: string; endpoint: string; model: string; hasKey: boolean }
export type ModelCatalog = { profiles: ModelProfile[]; routes: Partial<Record<ModelPurpose | 'default', string>> }
export type ModelCommand =
  | { op: 'save'; id?: string; endpoint: string; model: string; key: string }
  | { op: 'remove'; id: string }
  | { op: 'route'; purpose: ModelPurpose | 'default'; id: string | null }

export type ModelsApi = { state(): Promise<ModelCatalog>; change(command: ModelCommand): Promise<ModelCatalog> }
export const modelsChannel = 'analysis:model-catalog'

export function isModelPurpose(value: unknown): value is ModelPurpose {
  return typeof value === 'string' && Object.hasOwn(modelPurposes, value)
}

export function usesDefault(purpose: ModelPurpose) {
  return purpose !== 'extract' && purpose !== 'audit' && purpose !== 'roleplay'
}

export function configuredModel(state: ModelCatalog, purpose: ModelPurpose): ModelProfile | undefined {
  const id = state.routes[purpose] ?? (usesDefault(purpose) ? state.routes.default : undefined)
  return state.profiles.find((profile) => profile.id === id)
}
