import { describe, it, expect } from 'vitest'
import { buildServerLoopRequest } from './buildServerLoopRequest'

const base = {
  conversationId: 'conv-1',
  content: 'hello',
  provider: 'lmstudio',
  modelName: 'qwen',
  userId: 'user-1',
  operationMode: 'execute' as const,
  streamId: 'stream-1',
}

describe('buildServerLoopRequest', () => {
  it.each(['send', 'branch', 'edit'] as const)('never forwards direct MCP schemas for %s', op => {
    const { body } = buildServerLoopRequest(op, { ...base, messageId: 'm1', tools: [
      { name: 'mcp_manager' }, { name: 'mcp__server__echo' }, { name: 'legacy', isMcp: true },
    ] })
    expect((body.tools as any[]).map(tool => tool.name)).toEqual(['mcp_manager'])
  })
  it.each(['send', 'branch', 'edit'] as const)('forwards explicit full access for %s without changing other permissions', op => {
    const params = { ...base, messageId: 'm1', rootPath: '/workspace', toolAutoApprove: false, operationMode: 'plan' as const }
    expect(buildServerLoopRequest(op, params).body.fullAccess).toBe(false)
    expect(buildServerLoopRequest(op, { ...params, fullAccess: true }).body).toMatchObject({
      fullAccess: true, rootPath: '/workspace', cwd: '/workspace', toolAutoApprove: false, operationMode: 'plan',
    })
  })
  it.each(['send', 'branch', 'edit'] as const)('forwards Codex service tier for %s and omits it when off', op => {
    const params = { ...base, provider: 'openaichatgpt', modelName: 'gpt-6.1-sol', messageId: 'm1' }
    expect(buildServerLoopRequest(op, { ...params, serviceTier: 'priority' }).body.serviceTier).toBe('priority')
    expect(buildServerLoopRequest(op, params).body).not.toHaveProperty('serviceTier')
  })

  it.each(['send', 'branch', 'edit'] as const)('forwards a valid branch reasoning level for %s and omits anything else', op => {
    const params = { ...base, messageId: 'm1' }
    for (const level of ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(buildServerLoopRequest(op, { ...params, reasoningLevel: level }).body.reasoningLevel).toBe(level)
    }
    expect(buildServerLoopRequest(op, params).body).not.toHaveProperty('reasoningLevel')
    expect(buildServerLoopRequest(op, { ...params, reasoningLevel: 'ultra' as any }).body).not.toHaveProperty('reasoningLevel')
  })

  it.each(['send', 'branch', 'edit'] as const)('sends Max for %s only on supported ChatGPT models without losing the preference', op => {
    const params = { ...base, messageId: 'm1', think: true, reasoningLevel: 'max' as const, reasoningConfig: { effort: 'max', summary: 'auto' } }
    for (const [provider, modelName, effort] of [
      ['openaichatgpt', 'GPT-6.3-Astra', 'max'],
      ['openaichatgpt', 'GPT-6.2-Sol', 'max'],
      ['OpenAI (ChatGPT)', 'GPT-6-Luna', 'max'],
      ['openai', 'gpt-5.6-terra', 'max'],
      ['openaichatgpt', 'gpt-5.5', 'xhigh'],
      ['Claude Code', 'claude-sonnet-5-5', 'xhigh'],
      ['OpenRouter (BYOK)', 'gpt-6.2-sol', 'xhigh'],
    ]) {
      expect(buildServerLoopRequest(op, { ...params, provider, modelName }).body).toMatchObject({
        reasoningLevel: 'max', reasoningConfig: { effort, summary: 'auto' },
      })
    }
    expect(params.reasoningConfig.effort).toBe('max')
  })

  it.each(['send', 'branch', 'edit'] as const)('forwards the deferred notice only with full access for %s', op => {
    const params = { ...base, messageId: 'm1', fullAccessNotificationId: 'toggle-1' }
    expect(buildServerLoopRequest(op, params).body.fullAccessNotificationId).toBeUndefined()
    expect(buildServerLoopRequest(op, { ...params, fullAccess: true }).body.fullAccessNotificationId).toBe('toggle-1')
  })

  it.each(['send', 'branch', 'edit'] as const)('forwards Claude slider settings for %s', op => {
    const params = { ...base, provider: 'Claude Code', modelName: 'claude-sonnet-5-5', messageId: 'm1' }
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      const { body } = buildServerLoopRequest(op, { ...params, think: true, reasoningConfig: { effort } })
      expect(body).toMatchObject({ think: true, reasoningConfig: { effort } })
    }
    const { body } = buildServerLoopRequest(op, { ...params, think: false })
    expect(body.think).toBe(false)
    expect(body.reasoningConfig).toBeUndefined()
  })

  it('builds the send route + core body fields', () => {
    const { path, body } = buildServerLoopRequest('send', { ...base, parentId: 'p1' })
    expect(path).toBe('/conversations/conv-1/messages')
    expect(body).toMatchObject({
      content: 'hello',
      provider: 'lmstudio',
      modelName: 'qwen',
      userId: 'user-1',
      parentId: 'p1',
      operationMode: 'execute',
      includeOperationModePrompt: true,
      streamId: 'stream-1',
    })
  })

  it('forwards current lineage only when continuing and creates a fresh operation identity', () => {
    const first = buildServerLoopRequest('send', { ...base, currentLineageId: 'lineage-1' }).body
    const second = buildServerLoopRequest('send', { ...base, currentLineageId: null }).body

    expect(first.lineageId).toBe('lineage-1')
    expect(typeof first.operationId).toBe('string')
    expect(String(first.operationId).length).toBeGreaterThan(0)
    expect(second.operationId).not.toBe(first.operationId)
    expect('lineageId' in second).toBe(false)
  })

  it('preserves a caller-supplied operation identity across request construction', () => {
    const { body } = buildServerLoopRequest('branch', {
      ...base,
      messageId: 'm9',
      operationId: 'operation-fixed',
    })
    expect(body.operationId).toBe('operation-fixed')
  })

  it.each(['send', 'branch', 'edit'] as const)('forwards the display name separately from prompts for %s', op => {
    const params = { ...base, messageId: 'm1', operationModePrompt: 'Custom baseline' }
    expect(buildServerLoopRequest(op, { ...params, userDisplayName: '  Ada  ' }).body).toMatchObject({
      userDisplayName: 'Ada', operationModePrompt: 'Custom baseline', content: 'hello',
    })
    expect(buildServerLoopRequest(op, { ...params, userDisplayName: '   ' }).body).not.toHaveProperty('userDisplayName')
    expect(buildServerLoopRequest(op, params).body).not.toHaveProperty('userDisplayName')
  })

  it('forwards renderer-selected prompt baselines without sending a supplemental systemPrompt', () => {
    const { body } = buildServerLoopRequest('send', {
      ...base,
      operationModePrompt: 'Custom Agent baseline',
      agentModePrompt: 'Custom Agent baseline',
      subagentModePrompt: 'Custom Subagent baseline',
      planModeVerbosity: 'detailed',
    })

    expect(body).toMatchObject({
      operationModePrompt: 'Custom Agent baseline',
      agentModePrompt: 'Custom Agent baseline',
      subagentModePrompt: 'Custom Subagent baseline',
      planModeVerbosity: 'detailed',
    })
    expect('systemPrompt' in body).toBe(false)
  })

  it('branch/edit require messageId and build the right route', () => {
    expect(buildServerLoopRequest('branch', { ...base, messageId: 'm9' }).path).toBe('/conversations/conv-1/messages/m9/branch')
    expect(buildServerLoopRequest('edit', { ...base, messageId: 'm9' }).path).toBe('/conversations/conv-1/messages/m9/edit-branch')
    expect(() => buildServerLoopRequest('branch', { ...base })).toThrow(/branch requires messageId/)
    expect(() => buildServerLoopRequest('edit', { ...base })).toThrow(/edit requires messageId/)
  })

  it('sends only enabled tools, shaped to {name,description,inputSchema}', () => {
    const { body } = buildServerLoopRequest('send', {
      ...base,
      tools: [
        { name: 'read_file', description: 'r', enabled: true },
        { name: 'write_file', enabled: false },
        { name: 'bash' }, // enabled undefined => treated as enabled
      ],
    })
    expect(body.tools).toEqual([
      { name: 'read_file', description: 'r', inputSchema: { type: 'object', properties: {} } },
      { name: 'bash', description: undefined, inputSchema: { type: 'object', properties: {} } },
    ])
  })

  it('sends an explicit empty tools array when ALL tools are disabled (server must not substitute defaults)', () => {
    const { body } = buildServerLoopRequest('send', {
      ...base,
      tools: [{ name: 'read_file', enabled: false }],
    })
    expect(body.tools).toEqual([])
    expect('tools' in body).toBe(true)
  })

  it('omits the tools field entirely only when tools are not provided', () => {
    const { body } = buildServerLoopRequest('send', { ...base })
    expect('tools' in body).toBe(false)
  })

  it('forwards toolAutoApprove verbatim (true / false / undefined) with no coercion', () => {
    expect(buildServerLoopRequest('send', { ...base, toolAutoApprove: true }).body.toolAutoApprove).toBe(true)
    expect(buildServerLoopRequest('send', { ...base, toolAutoApprove: false }).body.toolAutoApprove).toBe(false)
    expect(buildServerLoopRequest('send', { ...base }).body.toolAutoApprove).toBeUndefined()
  })

  it('sends Claude auto mode only for Claude when tool approval is set to ask', () => {
    const claude = { ...base, provider: 'Claude Code', claudeAutoMode: true }
    expect(buildServerLoopRequest('send', { ...claude, toolAutoApprove: false }).body.claudePermissionMode).toBe('auto')
    expect(buildServerLoopRequest('send', { ...claude, toolAutoApprove: true }).body.claudePermissionMode).toBeUndefined()
    expect(buildServerLoopRequest('send', { ...claude, claudeAutoMode: false, toolAutoApprove: false }).body.claudePermissionMode).toBeUndefined()
    expect(buildServerLoopRequest('send', { ...base, claudeAutoMode: true, toolAutoApprove: false }).body.claudePermissionMode).toBeUndefined()
  })

  it('sends ultracode only for Claude, on every operation', () => {
    for (const op of ['send', 'edit', 'branch'] as const) {
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', provider: 'Claude Code', claudeUltracode: true }).body.claudeUltracode).toBe(true)
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', provider: 'Claude Code', claudeUltracode: false }).body).not.toHaveProperty('claudeUltracode')
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', claudeUltracode: true }).body).not.toHaveProperty('claudeUltracode')
    }
  })

  it('sends plan mode only for Claude, on every operation', () => {
    for (const op of ['send', 'edit', 'branch'] as const) {
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', provider: 'Claude Code', claudePlanMode: true }).body.claudePlanMode).toBe(true)
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', provider: 'Claude Code', claudePlanMode: false }).body).not.toHaveProperty('claudePlanMode')
      expect(buildServerLoopRequest(op, { ...base, messageId: 'm', claudePlanMode: true }).body).not.toHaveProperty('claudePlanMode')
    }
  })

  it('forwards hooksEnabled verbatim and localApiBase (defaulting null)', () => {
    const on = buildServerLoopRequest('send', { ...base, hooksEnabled: true, localApiBase: 'http://x/api' }).body
    expect(on.hooksEnabled).toBe(true)
    expect(on.localApiBase).toBe('http://x/api')

    const off = buildServerLoopRequest('send', { ...base }).body
    expect(off.hooksEnabled).toBeUndefined() // server gates on === true, so undefined == off
    expect(off.localApiBase).toBeNull()
  })

  it('forwards openrouter temperature + serviceTier only when set (no undefined keys)', () => {
    const on = buildServerLoopRequest('send', {
      ...base,
      provider: 'openrouter',
      temperature: 0.7,
      serviceTier: 'priority',
    }).body
    expect(on.provider).toBe('openrouter')
    expect(on.temperature).toBe(0.7)
    expect(on.serviceTier).toBe('priority')

    // Omitted for the local-provider path (undefined temperature / serviceTier) so the
    // lmstudio/zai body is byte-for-byte unchanged.
    const off = buildServerLoopRequest('send', { ...base }).body
    expect('temperature' in off).toBe(false)
    expect('serviceTier' in off).toBe(false)
  })

  it('never forwards legacy OAuth credentials', () => {
    const on = buildServerLoopRequest('send', {
      ...base,
      provider: 'openaichatgpt',
      accessToken: 'tok-abc',
      accountId: 'acct-1',
    }).body
    expect(on.accessToken).toBeUndefined()
    expect(on.accountId).toBeUndefined()

    // Omitted (no undefined/null keys) when the caller has no ChatGPT tokens.
    const off = buildServerLoopRequest('send', { ...base }).body
    expect('accessToken' in off).toBe(false)
    expect('accountId' in off).toBe(false)

    // null (getValidTokens miss) is treated as "not set" — omitted, not sent as null.
    const nulled = buildServerLoopRequest('send', { ...base, accessToken: null, accountId: null }).body
    expect('accessToken' in nulled).toBe(false)
    expect('accountId' in nulled).toBe(false)
  })

  it('resolves edit/branch routes and still requires messageId', () => {
    expect(buildServerLoopRequest('edit', { ...base, messageId: 'm9' }).path).toBe(
      '/conversations/conv-1/messages/m9/edit-branch'
    )
    expect(buildServerLoopRequest('branch', { ...base, messageId: 'm9' }).path).toBe(
      '/conversations/conv-1/messages/m9/branch'
    )
    expect(() => buildServerLoopRequest('edit', { ...base })).toThrow(/edit requires messageId/)
    expect(() => buildServerLoopRequest('branch', { ...base })).toThrow(/branch requires messageId/)
  })

  it('forwards the persisted subagent reasoning effort to the server loop', () => {
    const { body } = buildServerLoopRequest('send', { ...base, subagentReasoningEffort: 'xhigh' })
    expect(body.subagentReasoningEffort).toBe('xhigh')
  })
})

it('marks Explain as explicit child creation without changing ordinary sends or settings', () => {
  const params = { ...base, parentId: 'historical', reasoningConfig: { effort: 'high' }, imageConfig: { size: 'large' } }
  const ordinary = buildServerLoopRequest('send', params)
  const explain = buildServerLoopRequest('send', { ...params, operationId: 'explain', isBranch: true })
  expect(ordinary.body).not.toHaveProperty('isBranch')
  expect(explain.path).toBe(ordinary.path)
  expect(explain.body).toMatchObject({ parentId: 'historical', isBranch: true,
    reasoningConfig: params.reasoningConfig, imageConfig: params.imageConfig })
})
