import { isSubagentExcluded, type SubagentExclusion } from '../../../../../shared/hostSubagentPreferences.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CLAUDE_CONTEXT_LENGTH, CLAUDE_MODELS, isClaudeProvider } from '../../../../../shared/claudeProvider.js'
import { supportsOpenAIChatGPTMaxReasoning } from '../../../../../shared/openAIChatGPT.js'
import providers from '../../../../../shared/providers.json'
import type { ReasoningEffort } from '../../../../../shared/reasoningLevel.js'
import type { BaseModel } from '../../../../../shared/types.js'
import { getAuthManager } from '../../auth/runtime.js'
import type { ProviderModelRegistry } from '../../providerModelRegistry.js'
import { getLmStudioBaseUrl } from '../providers/lmStudioEmbeddings.js'
import { normalizeBearer } from '../providers/hyperRouterAdapter.js'
import { hasBedrockCredentials } from '../providers/hyperRouterBedrockProvider.js'
import { DEFAULT_OPENROUTER_BYOK_MODEL, fetchOpenRouterByokModels } from '../providers/hyperRouterOpenRouterProvider.js'
import type { ProviderTokenStore } from '../providers/tokenStore.js'
import { claudeProcessEnvironment, resolveClaudeExecutable } from './claudeProcessConfig.js'
import { resolveProviderRoute, type ProviderRoute } from './providerRouter.js'
import type { ToolExecutionContext } from './toolLoopService.js'

type Provider = ProviderRoute | 'claude'
type Model = Pick<BaseModel, 'id'> & Partial<Pick<BaseModel, 'displayName' | 'description' | 'contextLength' | 'thinking' | 'promptCost' | 'completionCost'>>
interface Dependencies {
  exclusions?: () => SubagentExclusion[]
  tokenStore: Pick<ProviderTokenStore, 'getLatest'>
  registry: Pick<ProviderModelRegistry, 'read'>
  claudeReady?: () => Promise<boolean>
  codex?: () => { status: string; sessionId?: string | null }
  localModels?: () => Promise<Model[]>
  routerModels?: () => Promise<Model[]>
}

export function selectionError(code: string, message: string): never {
  // The loop serializes thrown tool errors as text; keep a machine-readable recovery path.
  throw new Error(JSON.stringify({ success: false, code, message }))
}

export function delegationProvider(value: unknown): Provider {
  if (isClaudeProvider(value)) return 'claude'
  const route = typeof value === 'string' && resolveProviderRoute(value)
  if (!route) selectionError('unknown_provider', 'Choose a provider returned by subagent_manager providers.')
  return route
}

export function assertSubagentAllowed(rules: SubagentExclusion[], provider: Provider, model?: string) {
  if (isSubagentExcluded(rules, provider, model)) {
    selectionError('subagent_excluded', 'This delegation is blocked by Settings → Subagent. Use an allowed route or report the limitation.')
  }
}

async function claudeReady(): Promise<boolean> {
  const { stdout } = await promisify(execFile)(await resolveClaudeExecutable(), ['auth', 'status', '--json'], {
    env: claudeProcessEnvironment(), timeout: 5000, maxBuffer: 65536, windowsHide: true,
  })
  return JSON.parse(stdout).loggedIn === true
}

async function localModels(): Promise<Model[]> {
  const base = getLmStudioBaseUrl()
  const res = await fetch(`${base}/models`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
  if (!res.ok) return []
  const { data } = await res.json() as { data?: Record<string, unknown>[] }
  if (!Array.isArray(data)) return []
  return data.flatMap(row => {
    const id = row?.id ?? row?.name ?? row?.model
    const length = Number(row?.context_length ?? row?.contextLength ?? row?.max_context_tokens)
    return typeof id === 'string' && id.trim() && id.length <= 512
      ? [{ id, contextLength: Number.isSafeInteger(length) && length > 0 ? length : undefined }] : []
  })
}

const levels = ['low', 'medium', 'high', 'xhigh']
function efforts(provider: Provider, model: Model): string[] {
  if (provider === 'claude' || (provider === 'openaichatgpt' && supportsOpenAIChatGPTMaxReasoning(model.id))) return [...levels, 'max']
  if (provider === 'openaichatgpt') return levels
  if (provider === 'deepseek' || provider === 'zai' || (provider === 'openrouterbyok' && model.thinking)) return ['on', 'off']
  return []
}

/** Only explicit discovery and model-managed launches use this service. Never run inference to probe access. */
export class SubagentCatalog {
  constructor(private readonly deps: Dependencies) {}

  exclusions(context: ToolExecutionContext) {
    return this.deps.exclusions?.() ?? context.subagentDefaults?.exclusions ?? []
  }

  private async available(id: Provider, context: ToolExecutionContext, local: () => Promise<Model[]>): Promise<boolean> {
    switch (id) {
      case 'openaichatgpt': {
        const auth = this.deps.codex?.() ?? getAuthManager().snapshot('codex')
        return ['ready', 'refreshing'].includes(auth.status) && (!context.authSessions || auth.sessionId === context.authSessions.codex)
      }
      case 'claude': return !!context.rootPath && context.allowedToolNames?.has('claude_bridge') !== false && await (this.deps.claudeReady ?? claudeReady)()
      case 'lmstudio': return (await local()).length > 0
      case 'bedrock': return hasBedrockCredentials(this.deps.tokenStore)
      default: {
        const key = { deepseek: 'DEEPSEEK_API_KEY', zai: 'ZAI_API_KEY', openrouterbyok: 'OPENROUTER_API_KEY' }[id]
        return Boolean(normalizeBearer(this.deps.tokenStore.getLatest(id)?.accessToken) || normalizeBearer(process.env[key]))
      }
    }
  }

  // Cache within this operation only: no stale login decisions or duplicate LM Studio requests.
  private lookup(context: ToolExecutionContext) {
    let localResult: Promise<Model[]> | undefined
    let registry: ReturnType<ProviderModelRegistry['read']> | undefined
    const local = () => localResult ??= (this.deps.localModels ?? localModels)()
    const available = (id: Provider) => this.available(id, context, local).catch(() => false)
    const models = async (id: Provider): Promise<{ models: Model[]; defaultModel?: string }> => {
      if (id === 'claude') return { models: CLAUDE_MODELS.map(id => ({ id, contextLength: CLAUDE_CONTEXT_LENGTH })) }
      if (id === 'lmstudio') return { models: await local() }
      if (id === 'openrouterbyok') return { models: await (this.deps.routerModels ?? fetchOpenRouterByokModels)(), defaultModel: DEFAULT_OPENROUTER_BYOK_MODEL }
      registry ??= this.deps.registry.read()
      return (await registry).providers[id]
    }
    return { available, models }
  }

  async discover(args: Record<string, unknown>, context: ToolExecutionContext) {
    const selectionMode = context.subagentDefaults?.selectionMode ?? 'user_managed'
    const rules = this.exclusions(context)
    const ids = (Object.keys(providers.providers) as Provider[]).filter(id => !isSubagentExcluded(rules, id))
    const lookup = this.lookup(context)
    if (args.action === 'providers') {
      const ready = await Promise.all(ids.map(id => lookup.available(id)))
      const canWrite = context.operationMode === 'execute' && context.subagentDefaults?.allowClaudeAgent && context.subagentDefaults.orchestratorEnabled
        && context.allowedToolNames?.has('edit_file') && context.allowedToolNames.has('create_file')
      return { selectionMode, providers: ids.filter((_, i) => ready[i]).map(id => ({
        id, name: providers.providers[id].name,
        ...(id === 'claude' ? { tool: 'claude_bridge', nativeSubagents: Boolean(canWrite) && !rules.some(rule => rule.provider === 'claude'), modes: canWrite ? ['review', 'agent'] : ['review'] } : { tool: 'subagent_manager' }),
      })) }
    }
    const { query, limit = 10, offset = 0 } = args
    if (typeof query !== 'string' || !query.trim() || query.length > 200 || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25 || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      selectionError('invalid_search', 'Provide a nonblank query (up to 200 characters), limit 1–25 and nonnegative offset.')
    }
    const needle = query.trim().toLowerCase()
    const terms = needle.split(/\s+/)
    const targets = args.provider === undefined ? ids : [delegationProvider(args.provider)]
    const failed: Provider[] = []
    const pages = await Promise.all(targets.map(async provider => {
      assertSubagentAllowed(rules, provider)
      if (!await lookup.available(provider)) {
        if (args.provider !== undefined) selectionError('provider_unavailable', 'Provider not connected. Use providers to see available choices.')
        return []
      }
      try {
        const { models } = await lookup.models(provider)
        return models.filter(m => {
          const text = `${m.id} ${m.displayName ?? ''}`.toLowerCase()
          return !isSubagentExcluded(rules, provider, m.id) && terms.every(term => text.includes(term))
        }).map(m => ({
          provider, id: m.id, name: (m.displayName || m.id).slice(0, 180), description: m.description?.slice(0, 180),
          tool: provider === 'claude' ? 'claude_bridge' : 'subagent_manager',
          reasoningEfforts: efforts(provider, m), contextLength: m.contextLength,
          ...(provider === 'openrouterbyok' ? { promptCost: m.promptCost, completionCost: m.completionCost } : {}),
        }))
      } catch { failed.push(provider); return [] }
    }))
    const matches = pages.flat().sort((a, b) => Number(b.id.toLowerCase() === needle) - Number(a.id.toLowerCase() === needle))
    const next = offset + limit
    return { selectionMode, models: matches.slice(offset, next), totalCount: matches.length,
      nextOffset: next < matches.length ? next : null, ...(failed.length ? { catalogUnavailable: failed } : {}) }
  }

  async select(provider: ProviderRoute, model: unknown, effort: unknown, context: ToolExecutionContext) {
    const lookup = this.lookup(context)
    const rules = this.exclusions(context)
    assertSubagentAllowed(rules, provider, typeof model === 'string' ? model : undefined)
    if (!await lookup.available(provider)) selectionError('provider_unavailable', 'Provider not connected. Use providers to see available choices.')
    const catalog = await lookup.models(provider).catch(() => selectionError('catalog_unavailable', 'Could not load the selected provider catalog. Retry or choose another provider.'))
    const selected = model === undefined ? catalog.models.find(m => m.id === catalog.defaultModel) ?? catalog.models[0]
      : catalog.models.find(m => m.id === model)
    if (!selected) selectionError('unknown_model', 'Use search_models and pass an exact model ID from this provider.')
    assertSubagentAllowed(rules, provider, selected.id)
    const options = efforts(provider, selected)
    if (effort !== undefined && (typeof effort !== 'string' || !options.includes(effort))) {
      selectionError('unsupported_effort', `Supported reasoningEffort: ${options.join(', ') || 'none'}. Omit to use the provider default.`)
    }
    return { modelName: selected.id, contextLength: selected.contextLength,
      reasoningEffort: provider === 'openaichatgpt' ? effort as ReasoningEffort | undefined : undefined,
      think: effort === 'on' ? true : effort === 'off' ? false : undefined }
  }
}
