import { beforeEach, describe, expect, it, vi } from 'vitest'
const data = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../headlessServer/config/settingsStore.js', () => ({ getSettingsStore: () => ({ get: (key: string) => data.get(key), set: (key: string, value: unknown) => data.set(key, structuredClone(value)) }) }))
import { importHostExecutionPreferences, readHostExecutionPreferences, saveHostExecutionPreferences } from '../hostExecutionStore.js'
import { resolveInferenceToolsByName } from '../headlessServer/index.js'
beforeEach(() => data.clear())
describe('host execution preferences', () => {
  it('imports only stored values once and never includes full access', () => {
    const first = importHostExecutionPreferences({ 'chat:defaultToolAutoApprove': 'true', fullAccess: 'true' })
    expect(first.values.toolAutoApprove).toBe(true)
    expect(first.values).not.toHaveProperty('fullAccess')
    expect(importHostExecutionPreferences({ 'chat:defaultToolAutoApprove': 'false' })).toEqual(first)
  })
  it('rejects stale, foreign and unknown settings patches', () => {
    const initial = readHostExecutionPreferences()
    const request = { ...initial, expectedRevision: initial.revision, patch: { toolAutoApprove: true } }
    const saved = saveHostExecutionPreferences(request)
    expect(saved.values.toolAutoApprove).toBe(true)
    expect(() => saveHostExecutionPreferences(request)).toThrow('changed')
    expect(() => saveHostExecutionPreferences({ ...request, hostId: 'other', expectedRevision: saved.revision })).toThrow('changed')
    expect(() => saveHostExecutionPreferences({ ...request, expectedRevision: saved.revision, patch: { fullAccess: true } as any })).toThrow('Unknown')
  })
})

it('imports valid provider fields despite obsolete or malformed legacy fields', () => {
  const imported = importHostExecutionPreferences({ ygg_provider_settings: JSON.stringify({
    showProviderSelector: false, oldDeprecatedField: true, compactionModel: 'kept-model', openRouterTemperature: 'bad',
  }) })
  expect(imported.values.provider.compactionModel).toBe('kept-model')
  expect(imported.values.provider.openRouterTemperature).toBeNull()
  expect(imported.values.provider).not.toHaveProperty('oldDeprecatedField')
  expect(importHostExecutionPreferences({ ygg_provider_settings: '{}' }).revision).toBe(imported.revision)
})

it('allows independent-domain saves and rejects same-domain stale updates', () => {
  const initial = readHostExecutionPreferences()
  const request = { ...initial, expectedRevision: initial.revision, expectedRevisions: initial.revisions }
  saveHostExecutionPreferences({ ...request, patch: { toolAutoApprove: true } })
  const result = saveHostExecutionPreferences({ ...request, patch: { planModeVerbosity: 'detailed' } })
  expect(result.values.toolAutoApprove).toBe(true)
  expect(result.values.planModeVerbosity).toBe('detailed')
  expect(() => saveHostExecutionPreferences({ ...request, patch: { toolAutoApprove: false } })).toThrow('changed')
})
it('merges acknowledged per-tool patches without removing unrelated tools', () => {
  const first = readHostExecutionPreferences()
  const next = saveHostExecutionPreferences({ ...first, expectedRevision: first.revision, patch: { tools: { read_file: true } } })
  const last = saveHostExecutionPreferences({ ...next, expectedRevision: next.revision, patch: { tools: { bash: false } } })
  expect(last.values.tools).toEqual({ read_file: true, bash: false })
})

it('preserves untouched domain bases while importing a newly added domain', () => {
  const initial = readHostExecutionPreferences()
  const saved = saveHostExecutionPreferences({ ...initial, expectedRevision: initial.revision, patch: { toolAutoApprove: true } })
  const imported = importHostExecutionPreferences({ ygg_subagent_tool_settings: JSON.stringify({ maxTurns: 42 }) })
  expect(imported.revisions?.toolAutoApprove).toBe(saved.revisions?.toolAutoApprove)
  expect(imported.revisions?.subagent).toBe((saved.revisions?.subagent ?? 0) + 1)
  expect(imported.values.subagent.maxTurns).toBe(42)
})

it('defaults old settings to Auto and persists hook policy with independent revision ownership', () => {
  const initial = readHostExecutionPreferences()
  expect(initial.values.hookGeneration).toEqual({ provider: 'auto', openAiModel: 'gpt-6-luna', claudeModel: '' })
  const request = { ...initial, expectedRevision: initial.revision, expectedRevisions: initial.revisions }
  saveHostExecutionPreferences({ ...request, patch: { toolAutoApprove: true } })
  const saved = saveHostExecutionPreferences({ ...request, patch: { hookGeneration: { ...initial.values.hookGeneration, provider: 'claudecode', claudeModel: 'sonnet' } } })
  expect(readHostExecutionPreferences().values.hookGeneration).toEqual(saved.values.hookGeneration)
  expect(() => saveHostExecutionPreferences({ ...request, patch: { hookGeneration: initial.values.hookGeneration } })).toThrow('changed')
  for (const invalid of [{ provider: 'other' }, { claudeModel: '--dangerous' }, { openAiModel: '' }, { claudeModel: 'a b' }]) {
    expect(() => saveHostExecutionPreferences({ ...saved, expectedRevision: saved.revision, patch: { hookGeneration: { ...saved.values.hookGeneration, ...invalid } as any } })).toThrow('hook')
  }
})

it('blocks native hooks by default, only accepts booleans, and persists opt-in and revocation', () => {
  const initial = readHostExecutionPreferences()
  const request = { ...initial, expectedRevision: initial.revision, expectedRevisions: initial.revisions }
  expect(initial.values.allowClaudeNativeHooks).toBe(false)
  expect(() => saveHostExecutionPreferences({ ...request, patch: { allowClaudeNativeHooks: 'true' as any } })).toThrow('Invalid')
  const enabled = saveHostExecutionPreferences({ ...request, patch: { allowClaudeNativeHooks: true } })
  expect(readHostExecutionPreferences().values.allowClaudeNativeHooks).toBe(true)
  expect(() => saveHostExecutionPreferences({ ...request, patch: { allowClaudeNativeHooks: false } })).toThrow('changed')
  saveHostExecutionPreferences({ ...request, expectedRevisions: enabled.revisions, patch: { allowClaudeNativeHooks: false } })
  expect(readHostExecutionPreferences().values.allowClaudeNativeHooks).toBe(false)
})

it('migrates default child tools without opting into spending or Claude edits, preserving manual selections', () => {
  const legacy = { defaultModel: 'saved', selectionMode: 'model_managed', allowClaudeAgent: true,
    enabledTools: ['read_file', 'read_files', 'glob', 'ripgrep', 'browse_web', 'brave_search', 'edit_file', 'multi_edit', 'multi_call', 'create_file', 'delete_file', 'bash'] }
  const imported = importHostExecutionPreferences({ ygg_subagent_tool_settings: JSON.stringify(legacy) })
  expect(imported.values.subagent).toMatchObject({ selectionMode: 'user_managed', allowClaudeAgent: false, defaultModel: 'saved', enabledTools: ['*'] })
  const request = { ...imported, expectedRevision: imported.revision, patch: { subagent: { ...imported.values.subagent,
    selectionMode: 'model_managed' as const, allowClaudeAgent: true, enabledTools: ['glob'] } } }
  const next = saveHostExecutionPreferences(request)
  expect(next.values.subagent).toMatchObject({ defaultModel: 'saved', enabledTools: ['glob'], selectionMode: 'model_managed', allowClaudeAgent: true })
  expect(() => saveHostExecutionPreferences(request)).toThrow('changed')
  expect(() => saveHostExecutionPreferences({ ...request, expectedRevision: next.revision, patch: { subagent: { allowClaudeAgent: 'true' } as any } })).toThrow('Invalid')
})

it('uses live host tools in Model managed and restores the manual list when switching back', () => {
  const initial = readHostExecutionPreferences()
  const saved = saveHostExecutionPreferences({ ...initial, expectedRevision: initial.revision, patch: {
    tools: { read_file: true, edit_file: true, repl: true, multi_call: true, bash: false },
    subagent: { ...initial.values.subagent, selectionMode: 'model_managed', enabledTools: ['read_file'] },
  } })
  const names = ['read_file', 'edit_file', 'repl', 'multi_call', 'bash', 'subagent_manager']
  const eligible = resolveInferenceToolsByName(names).resolvedNames
  expect(eligible.sort()).toEqual(['edit_file', 'multi_call', 'read_file', 'repl'])
  expect(resolveInferenceToolsByName(undefined).resolvedNames).toEqual(expect.arrayContaining(eligible))
  expect(resolveInferenceToolsByName([]).resolvedNames).toEqual([])
  const manual = saveHostExecutionPreferences({ ...saved, expectedRevision: saved.revision, patch: {
    subagent: { ...saved.values.subagent, selectionMode: 'user_managed' },
  } })
  expect(resolveInferenceToolsByName(names).resolvedNames).toEqual(['read_file'])
  saveHostExecutionPreferences({ ...manual, expectedRevision: manual.revision, patch: {
    subagent: { ...manual.values.subagent, selectionMode: 'model_managed', orchestratorEnabled: false },
  } })
  expect(resolveInferenceToolsByName(undefined).resolvedNames).toEqual([])
})

it('validates and persists delegation exclusions without erasing them on older partial updates', () => {
  const initial = readHostExecutionPreferences()
  expect(initial.values.subagent.exclusions).toEqual([])
  const exclusions = [{ provider: 'openrouterbyok' as const, model: null }, { provider: 'lmstudio' as const, model: 'a/b' }]
  const saved = saveHostExecutionPreferences({ ...initial, expectedRevision: initial.revision, patch: { subagent: { ...initial.values.subagent, exclusions } } })
  expect(readHostExecutionPreferences().values.subagent.exclusions).toEqual(exclusions)
  const legacy = saveHostExecutionPreferences({ ...saved, expectedRevision: saved.revision, patch: { subagent: { maxTurns: 50 } as any } })
  expect(legacy.values.subagent.exclusions).toEqual(exclusions)
  for (const invalid of [null, ['bad'], [{ provider: 'unknown', model: null }], [{ provider: 'zai', model: ' ' }], [{ provider: 'claude' }]]) {
    expect(() => saveHostExecutionPreferences({ ...legacy, expectedRevision: legacy.revision, patch: { subagent: { exclusions: invalid } as any } })).toThrow('Invalid')
  }
  expect(saveHostExecutionPreferences({ ...legacy, expectedRevision: legacy.revision, patch: { subagent: { ...legacy.values.subagent, exclusions: [] } } }).values.subagent.exclusions).toEqual([])
})
