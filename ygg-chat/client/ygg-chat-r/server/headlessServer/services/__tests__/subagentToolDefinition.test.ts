import { describe, expect, it } from 'vitest'
import { BUILTIN_TOOL_DEFINITIONS } from '../../../../../../shared/builtinToolDefinitions'

describe('subagent tool definition', () => {
  it.each(['subagent', 'subagent_manager'])('exposes selection and exclusion arguments without a model dump: %s', name => {
    const properties = BUILTIN_TOOL_DEFINITIONS.find(tool => tool.name === name)!.inputSchema.properties
    expect(properties.model).toMatchObject({ type: 'string' })
    expect(properties.model).not.toHaveProperty('enum')
    expect(properties).toHaveProperty('provider')
    expect(properties.reasoningEffort.enum).toContain('max')
    expect(properties).toHaveProperty('excludeTools')
    expect(properties).not.toHaveProperty('tools')
    expect(properties).not.toHaveProperty('orchestratorMode')
    if (name === 'subagent_manager') {
      expect(properties.action.enum).toEqual(expect.arrayContaining(['providers', 'search_models']))
      expect(properties.limit.maximum).toBe(25)
    }
  })

  it('exposes manager wait as a handle-scoped action', () => {
    const manager = BUILTIN_TOOL_DEFINITIONS.find(tool => tool.name === 'subagent_manager')

    expect(manager?.inputSchema.properties.action.enum).toContain('wait')
    expect(manager?.inputSchema.properties.handle.description).toContain('wait')
    expect(manager?.description).toContain('do not poll')
  })

  it('exposes safe-boundary send and optional resume instructions', () => {
    const manager = BUILTIN_TOOL_DEFINITIONS.find(tool => tool.name === 'subagent_manager')
    expect(manager?.inputSchema.properties.action.enum).toContain('send')
    expect(manager?.inputSchema.properties.message.maxLength).toBe(200000)
    expect(manager?.inputSchema.properties.requestId.maxLength).toBe(128)
    expect(manager?.inputSchema.properties.prompt.description).toContain('Optional for resume')
  })

  it('no longer exposes the removed resume/session arguments', () => {
    const subagent = BUILTIN_TOOL_DEFINITIONS.find(tool => tool.name === 'subagent')

    expect(subagent?.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(subagent?.inputSchema.properties).not.toHaveProperty('resume')
    // Retained arguments the thin client maps to the request contract.
    expect(subagent?.inputSchema.properties).toHaveProperty('prompt')
    expect(subagent?.inputSchema.properties).toHaveProperty('excludeTools')
    expect(subagent?.inputSchema.properties).not.toHaveProperty('inheritAutoApprove')
  })
})
