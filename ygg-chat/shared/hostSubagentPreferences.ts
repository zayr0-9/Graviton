import providers from './providers.json'
import { normalizeOpenAIChatGPTModel } from './openAIChatGPT.js'

export type SubagentProvider = keyof typeof providers.providers
export type SubagentExclusion = { provider: SubagentProvider; model: string | null }

// null blocks every model on this provider, including future catalog entries.
// Compare inference IDs, not display labels. Keep model namespaces provider-specific.
export function isSubagentExcluded(rules: readonly SubagentExclusion[], provider: SubagentProvider, model?: string): boolean {
  const key = (id: string) => provider === 'openaichatgpt' ? normalizeOpenAIChatGPTModel(id) : id.trim().toLowerCase()
  return rules.some(rule => rule.provider === provider && (rule.model === null || (model !== undefined && key(rule.model) === key(model))))
}

// Only the old built-in default migrates to dynamic discovery. Preserve custom restrictions, including [].
const LEGACY_DEFAULT_TOOLS = ['read_file', 'read_files', 'glob', 'ripgrep', 'browse_web', 'brave_search', 'edit_file', 'multi_edit', 'multi_call', 'create_file', 'delete_file', 'bash']
export const PARENT_ONLY_TOOLS = new Set(['subagent', 'subagent_manager', 'claude_bridge', 'switch_mode', 'revise_transcript', 'watcher'])
export interface HostSubagentPreferences {
  selectionMode: 'user_managed' | 'model_managed'
  allowClaudeAgent: boolean
  exclusions: SubagentExclusion[]
  /** User-managed tool selection. Kept when switching modes; '*' follows enabled host tools. */
  enabledTools: string[]
  orchestratorEnabled: boolean
  defaultProvider: string | null
  defaultModel: string | null
  maxTurns: number
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh'
}

// undefined inherits eligible tools; [] denies all. Never overwrite the user's list on a mode switch.
export function subagentToolAllowlist(settings?: HostSubagentPreferences): string[] | undefined {
  if (!settings) return undefined
  if (!settings.orchestratorEnabled) return []
  if (settings.selectionMode === 'model_managed' || settings.enabledTools.includes('*')) return undefined
  return settings.enabledTools
}

export const DEFAULT_HOST_SUBAGENT_PREFERENCES: HostSubagentPreferences = {
  selectionMode: 'user_managed', allowClaudeAgent: false, exclusions: [], enabledTools: ['*'],
  orchestratorEnabled: true, defaultProvider: null, defaultModel: null, maxTurns: 120, reasoningEffort: 'medium',
}
export function validateHostSubagentPreferences(input: unknown): HostSubagentPreferences {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid subagent settings')
  if (Object.keys(input).some(key => !Object.prototype.hasOwnProperty.call(DEFAULT_HOST_SUBAGENT_PREFERENCES, key))) throw new Error('Unknown subagent setting')
  const value = { ...DEFAULT_HOST_SUBAGENT_PREFERENCES, ...input }
  if (!Array.isArray(value.enabledTools) || value.enabledTools.length > 2000 || value.enabledTools.some(name => typeof name !== 'string' || !name || name.length > 200)) throw new Error('Invalid subagent tools')
  if (typeof value.orchestratorEnabled !== 'boolean' || !Number.isSafeInteger(value.maxTurns) || value.maxTurns < 1) throw new Error('Invalid subagent limits')
  if (!['low', 'medium', 'high', 'xhigh'].includes(value.reasoningEffort)) throw new Error('Invalid subagent reasoning effort')
  for (const key of ['defaultProvider', 'defaultModel'] as const) if (value[key] !== null && (typeof value[key] !== 'string' || value[key]!.length > 2048)) throw new Error(`Invalid subagent ${key}`)
  if ((value.selectionMode !== 'user_managed' && value.selectionMode !== 'model_managed') || typeof value.allowClaudeAgent !== 'boolean') throw new Error('Invalid subagent policy')
  if (!Array.isArray(value.exclusions) || value.exclusions.length > 1000) throw new Error('Invalid subagent exclusions')
  const exclusions = value.exclusions.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).some(k => k !== 'provider' && k !== 'model') ||
      typeof rule.provider !== 'string' || !Object.hasOwn(providers.providers, rule.provider) ||
      (rule.model !== null && (typeof rule.model !== 'string' || !rule.model.trim() || rule.model.trim() === '*' || rule.model.length > 2048))) {
      throw new Error('Invalid subagent exclusion')
    }
    return { provider: rule.provider, model: rule.model?.trim() ?? null }
  })
  const legacyDefault = value.enabledTools.length === LEGACY_DEFAULT_TOOLS.length && LEGACY_DEFAULT_TOOLS.every((name, i) => value.enabledTools[i] === name)
  return { ...value, exclusions, enabledTools: legacyDefault ? ['*'] : [...value.enabledTools] }
}
