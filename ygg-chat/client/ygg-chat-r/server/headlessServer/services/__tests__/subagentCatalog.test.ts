import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_HOST_SUBAGENT_PREFERENCES } from '../../../../../../shared/hostSubagentPreferences.js'
import { createProviderModelRegistry } from '../../../providerModelRegistry.js'
import { ProviderTokenStore } from '../../providers/tokenStore.js'
import { SubagentCatalog } from '../subagentCatalog.js'
import { createSubagentDispatchExecutor, createSubagentManagerExecutor } from '../subagentToolExecutor.js'
import type { ToolExecutionContext } from '../toolLoopService.js'

const parent: ToolExecutionContext = {
  conversationId: 'c', messageId: 'm', lineageId: 'l', rootPath: '/workspace', operationMode: 'execute',
  provider: 'OpenAI (ChatGPT)', modelName: 'gpt-6-sol', authSessions: { codex: 'session' },
  subagentDefaults: { ...DEFAULT_HOST_SUBAGENT_PREFERENCES, selectionMode: 'model_managed', defaultProvider: 'LM Studio',
    defaultModel: 'manual', reasoningEffort: 'low', maxTurns: 18 },
  allowedToolNames: new Set(['read_file', 'multi_call', 'repl', 'skill_manager', 'claude_bridge', 'subagent_manager']),
}

function setup() {
  const tokenStore = new ProviderTokenStore()
  const registry = createProviderModelRegistry()
  const read = vi.spyOn(registry, 'read')
  const routerModels = vi.fn(async () => Array.from({ length: 400 }, (_, i) => ({
    id: `lab/model-${i}`, displayName: `Example ${i}`, thinking: i === 0, promptCost: 0.1, completionCost: 0.2,
  })))
  const localModels = vi.fn(async () => [{ id: 'local', contextLength: 8192 }])
  const claudeReady = vi.fn(async () => true)
  const catalog = new SubagentCatalog({ tokenStore, registry, codex: () => ({ status: 'ready', sessionId: 'session' }),
    routerModels, localModels, claudeReady })
  const runForTool = vi.fn(async () => 'result')
  const spawnDetached = vi.fn(async () => ({ handle: '123456', runId: 'r', streamId: 's' }))
  const inline = createSubagentDispatchExecutor({ catalog, leafExecutor: vi.fn(), subagentRunner: { runForTool } })
  const manager = createSubagentManagerExecutor({ catalog, leafExecutor: inline, runner: { spawnDetached } as any })
  const call = (args: Record<string, unknown>, context = parent) => manager({ name: args.action ? 'subagent_manager' : 'subagent', id: 'call', arguments: args }, context)
  return { tokenStore, read, routerModels, localModels, claudeReady, runForTool, spawnDetached, call }
}

beforeEach(() => {
  for (const name of ['OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'ZAI_API_KEY', 'AWS_BEDROCK_API_KEY', 'BEDROCK_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_BEDROCK_ACCESS_KEY_ID']) vi.stubEnv(name, '')
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('host delegation discovery', () => {
  it('returns only configured providers, never their credentials or model catalogs', async () => {
    const { call, tokenStore, read, routerModels, claudeReady, localModels } = setup()
    tokenStore.upsert({ provider: 'deepseek', userId: 'local', accessToken: 'fake-test-value' })
    vi.stubEnv('OPENROUTER_API_KEY', 'fake-test-value')
    const result = await call({ action: 'providers' })
    expect(result.selectionMode).toBe('model_managed')
    expect(result.providers.map((p: any) => p.id).sort()).toEqual(['claude', 'deepseek', 'lmstudio', 'openaichatgpt', 'openrouterbyok'])
    expect(result.providers.find((p: any) => p.id === 'claude')).toMatchObject({ tool: 'claude_bridge', modes: ['review'] })
    expect(JSON.stringify(result)).not.toMatch(/fake-test-value|session|models/i)
    expect(read).not.toHaveBeenCalled()
    expect(routerModels).not.toHaveBeenCalled()
    claudeReady.mockResolvedValue(false)
    localModels.mockResolvedValue([])
    const changed = await call({ action: 'providers' }, { ...parent, authSessions: { codex: 'changed' } })
    expect(changed.providers.map((p: any) => p.id).sort()).toEqual(['deepseek', 'openrouterbyok'])
  })

  it('inherits the calling provider even with a model override, ignoring saved manual defaults', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test')
    const { call, runForTool, spawnDetached } = setup()
    const ctx = { ...parent, provider: 'openrouter', modelName: 'lab/model-0' }
    await call({ prompt: 'inline', model: 'lab/model-1' }, ctx)
    await call({ action: 'spawn', prompt: 'detached' }, ctx)
    expect(runForTool.mock.calls[0][0]).toMatchObject({ provider: 'openrouterbyok', modelName: 'lab/model-1' })
    expect(spawnDetached.mock.calls[0][0]).toMatchObject({ provider: 'openrouterbyok', modelName: 'lab/model-0' })
  })

  it('inherits eligible parent tools on both model-managed launch paths despite saved manual lists', async () => {
    const { call, runForTool, spawnDetached } = setup()
    const eligible = ['read_file', 'edit_file', 'repl', 'multi_call']
    const ctx = { ...parent, allowedToolNames: new Set([...eligible, 'subagent', 'claude_bridge']),
      subagentDefaults: { ...parent.subagentDefaults!, enabledTools: ['read_file', 'bash'] } }
    await call({ prompt: 'implement' }, ctx)
    expect(runForTool).toHaveBeenCalledWith(expect.objectContaining({ tools: eligible }), expect.anything())
    await call({ action: 'spawn', prompt: 'inspect', excludeTools: ['edit_file'] }, {
      ...ctx, subagentDefaults: { ...ctx.subagentDefaults, enabledTools: [] },
    })
    expect(spawnDetached).toHaveBeenCalledWith(expect.objectContaining({ tools: eligible, disallowedTools: ['edit_file'] }))
    await call({ prompt: 'no tools' }, { ...ctx, subagentDefaults: { ...ctx.subagentDefaults, orchestratorEnabled: false } })
    expect(runForTool).toHaveBeenLastCalledWith(expect.objectContaining({ tools: [] }), expect.anything())
  })

  it('omits excluded providers before probing, filters pairs before paging and rejects blocked defaults', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test')
    const { call, claudeReady, runForTool, spawnDetached } = setup()
    const ctx: ToolExecutionContext = { ...parent, subagentDefaults: { ...parent.subagentDefaults!, exclusions: [
      { provider: 'claude', model: null }, { provider: 'openaichatgpt', model: 'gpt-6-sol' },
      { provider: 'openrouterbyok', model: 'lab/model-0' }, { provider: 'lmstudio', model: 'local' },
    ] } }
    expect((await call({ action: 'providers' }, ctx)).providers.map((row: any) => row.id)).not.toContain('claude')
    await expect(call({ action: 'search_models', provider: 'Claude Code', query: 'opus' }, ctx)).rejects.toThrow('subagent_excluded')
    expect(claudeReady).not.toHaveBeenCalled()
    const result = await call({ action: 'search_models', query: 'lab/model', provider: 'openrouter', limit: 1 }, ctx)
    expect(result).toMatchObject({ totalCount: 399, nextOffset: 1, models: [{ id: 'lab/model-1' }] })
    await expect(call({ prompt: 'inherited' }, ctx)).rejects.toThrow('subagent_excluded')
    await expect(call({ action: 'spawn', prompt: 'default', provider: 'lmstudio' }, ctx)).rejects.toThrow('subagent_excluded')
    await expect(call({ action: 'spawn', prompt: 'explicit', provider: 'openrouter', model: 'lab/model-0' }, ctx)).rejects.toThrow('subagent_excluded')
    await expect(call({ prompt: 'manual' }, { ...ctx, subagentDefaults: { ...ctx.subagentDefaults!, selectionMode: 'user_managed',
      defaultProvider: 'OpenAI (ChatGPT)', defaultModel: 'openaichatgpt/GPT 6 Sol' } })).rejects.toThrow('subagent_excluded')
    expect(runForTool).not.toHaveBeenCalled()
    expect(spawnDetached).not.toHaveBeenCalled()
    await call({ prompt: 'allowed', model: 'gpt-6.2-sol' }, ctx)
    expect(runForTool).toHaveBeenCalledOnce()
  })

  it('filters before pagination and avoids probing unrelated providers', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test')
    const { call, claudeReady, localModels, read } = setup()
    const search = { action: 'search_models', provider: 'OpenRouter BYOK', query: 'EXampLE' }
    const page = await call(search)
    expect(page.models).toHaveLength(10)
    expect(page.nextOffset).toBe(10)
    expect(page.models[0]).toMatchObject({ provider: 'openrouterbyok', id: 'lab/model-0', reasoningEfforts: ['on', 'off'] })
    expect((await call({ ...search, offset: 399 })).nextOffset).toBeNull()
    expect((await call({ ...search, query: 'LAB/MODEL-3', limit: 1 })).models[0].id).toBe('lab/model-3')
    expect(read).not.toHaveBeenCalled()
    expect(claudeReady).not.toHaveBeenCalled()
    expect(localModels).not.toHaveBeenCalled()
    for (const invalid of [{ limit: 26 }, { offset: -1 }, { query: ' ' }]) await expect(call({ ...search, ...invalid })).rejects.toThrow('invalid_search')
  })

  it('searches across catalogs and keeps the Claude handoff distinct', async () => {
    const { call, localModels } = setup()
    const result = await call({ action: 'search_models', query: 'opus' })
    expect(result.models[0]).toMatchObject({ provider: 'claude', tool: 'claude_bridge' })
    expect(localModels).toHaveBeenCalledTimes(1)
    const codex = await call({ action: 'search_models', provider: 'openai', query: 'gpt-6-sol' })
    expect(codex.models[0].reasoningEfforts).toContain('max')
  })

  it('routes both launch paths using exact model IDs and provider-specific reasoning', async () => {
    const { call, runForTool, spawnDetached } = setup()
    await call({ prompt: 'inspect', reasoningEffort: 'max', excludeTools: ['Read', 'repl'] })
    expect(runForTool).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openaichatgpt', modelName: 'gpt-6-sol',
      authSessionId: 'session', reasoningEffort: 'max', maxTurns: 18, tools: ['read_file', 'multi_call', 'repl', 'skill_manager'],
      disallowedTools: expect.arrayContaining(['read_file', 'repl']) }), expect.anything())
    vi.stubEnv('DEEPSEEK_API_KEY', 'test')
    await call({ action: 'spawn', prompt: 'inspect', provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'on' })
    expect(spawnDetached).toHaveBeenCalledWith(expect.objectContaining({ provider: 'deepseek', modelName: 'deepseek-flash',
      think: true, reasoningEffort: undefined, authSessionId: undefined }))
    await call({ action: 'spawn', prompt: 'inspect', provider: 'lmstudio' })
    expect(spawnDetached).toHaveBeenLastCalledWith(expect.objectContaining({ modelName: 'local', contextLength: 8192, reasoningEffort: undefined }))
  })

  it('never silently falls back, escalates a manual selection, or launches on invalid inputs', async () => {
    const { call, runForTool } = setup()
    const manual = { ...parent, subagentDefaults: DEFAULT_HOST_SUBAGENT_PREFERENCES }
    for (const [options, message] of [
      [{ provider: 'missing' }, 'unknown_provider'], [{ provider: 'Claude Code' }, 'use_claude_bridge'],
      [{ provider: 'zai' }, 'provider_unavailable'], [{ model: 'wrong' }, 'unknown_model'],
      [{ provider: 'lmstudio', reasoningEffort: 'max' }, 'unsupported_effort'], [{ excludeTools: 'bash' }, 'invalid_tools'],
    ] as const) await expect(call({ prompt: 'x', ...options })).rejects.toThrow(message)
    await expect(call({ prompt: 'x', provider: 'lmstudio' }, manual)).rejects.toThrow('user_managed')
    await expect(call({ prompt: 'x' }, { ...manual, provider: 'Claude Code' })).rejects.toThrow('use_claude_bridge')
    expect(runForTool).not.toHaveBeenCalled()
    await call({ prompt: 'x', orchestratorMode: true, tools: ['bash'] }, { ...manual,
      subagentDefaults: { ...manual.subagentDefaults, orchestratorEnabled: false } })
    expect(runForTool).toHaveBeenCalledWith(expect.objectContaining({ tools: [] }), expect.anything())
  })
})
