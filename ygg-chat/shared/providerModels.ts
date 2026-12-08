import type { BaseModel } from './types.js'

export const REGISTRY_PROVIDERS = ['openaichatgpt', 'zai', 'deepseek', 'bedrock'] as const
export type RegistryProvider = (typeof REGISTRY_PROVIDERS)[number]

export interface ProviderModelCatalog {
  models: BaseModel[]
  defaultModel: string
}

export interface ProviderModelsResponse {
  providers: Record<RegistryProvider, ProviderModelCatalog>
  warning: string | null
}

export function resolveRegistryProvider(name: string | null | undefined): RegistryProvider | null {
  switch (name?.toLowerCase().replace(/\s+/g, '')) {
    case 'openai(chatgpt)': case 'openaichatgpt': return 'openaichatgpt'
    case 'z.ai/glm': case 'zai/glm': case 'zai': case 'glm': return 'zai'
    case 'deepseek': return 'deepseek'
    case 'bedrock': case 'awsbedrock': case 'aws/bedrock': case 'aws-bedrock':
    case 'amazonbedrock': case 'amazon/bedrock': case 'amazon-bedrock': return 'bedrock'
    default: return null
  }
}
