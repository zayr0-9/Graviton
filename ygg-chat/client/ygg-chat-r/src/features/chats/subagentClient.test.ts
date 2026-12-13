import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../utils/api', () => ({
  buildLocalApiUrl: vi.fn(async (endpoint: string) => `http://127.0.0.1:3002/api${endpoint}`),
  getCachedLocalApiBase: vi.fn(() => 'http://127.0.0.1:3002/api'),
}))

vi.mock('../../helpers/operationModePromptStorage', () => ({
  getSubagentModePrompt: vi.fn(() => ({ prompt: 'DEFAULT PROMPT' })),
}))

const settings = {
  selectionMode: 'user_managed',
  enabledTools: ['*'],
  orchestratorEnabled: true,
  maxTurns: 42,
  defaultProvider: null as string | null,
  defaultModel: null as string | null,
  reasoningEffort: 'high' as const,
}

vi.mock('../../helpers/subagentToolSettings', () => ({
  loadSubagentToolSettings: vi.fn(() => settings),
  getSubagentMaxTurns: vi.fn(() => settings.maxTurns),
  getSubagentReasoningEffort: vi.fn(() => settings.reasoningEffort),
}))

vi.mock('./toolDefinitions', () => ({
  getAllTools: vi.fn(() => [
    { name: 'read_file', enabled: true },
    { name: 'ripgrep', enabled: true },
    { name: 'bash', enabled: true },
    { name: 'edit_file', enabled: false },
    { name: 'multi_call', enabled: true },
    { name: 'repl', enabled: true },
    { name: 'subagent', enabled: true },
    { name: 'mcp_manager', enabled: true },
    { name: 'mcp__demo__echo', enabled: true, isMcp: true },
  ]),
}))

import { executeSubagentCall, abortSubagentControllers, resolveSubagentSystemPrompt } from './subagentClient'

const encoder = new TextEncoder()

function sseResponse(frames: string[], opts: { keepOpen?: boolean; signal?: AbortSignal } = {}): any {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    text: async () => '',
    body: {
      getReader() {
        let i = 0
        return {
          async read(): Promise<{ done: boolean; value?: Uint8Array }> {
            if (i < frames.length) {
              return { done: false, value: encoder.encode(frames[i++]) }
            }
            if (opts.keepOpen) {
              // Resolves only when the request signal aborts (abort/stall tests).
              return new Promise((_resolve, reject) => {
                const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'))
                if (opts.signal?.aborted) return abort()
                opts.signal?.addEventListener('abort', abort, { once: true })
              })
            }
            return { done: true }
          },
          cancel: async () => {},
        }
      },
    },
  }
}

function ev(obj: any): string {
  return `data: ${JSON.stringify(obj)}\n\n`
}

const baseContext = () => ({
  conversationId: 'c1',
  parentMessageId: 'p1',
  toolCallId: 'call-1',
  streamId: 'parent-stream',
  rootPath: '/repo',
  operationMode: 'execute' as const,
  callerProvider: 'OpenAI (ChatGPT)',
  queryClient: null,
  getState: null,
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  settings.selectionMode = 'user_managed'
  settings.enabledTools = ['*']
  settings.defaultProvider = null
  settings.defaultModel = null
  settings.orchestratorEnabled = true
})

describe('resolveSubagentSystemPrompt', () => {
  it('joins the default subagent prompt with a custom prompt', () => {
    expect(resolveSubagentSystemPrompt('extra')).toBe('DEFAULT PROMPT\n\nextra')
    expect(resolveSubagentSystemPrompt('')).toBe('DEFAULT PROMPT')
  })
})

describe('executeSubagentCall request building', () => {
  it.each([
    ['OpenAI (ChatGPT)', 'priority', 'priority'],
    ['OpenAI (ChatGPT)', undefined, undefined],
    ['OpenRouter BYOK', 'priority', undefined],
    ['LM Studio', 'priority', undefined],
  ] as const)('forwards service tier only to resolved Codex children (%s, %s)', async (callerProvider, serviceTier, expected) => {
    let capturedBody: any
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      capturedBody = JSON.parse(init.body)
      return sseResponse([ev({ type: 'complete', result: 'ok' })])
    }))
    await executeSubagentCall({ id: 'tier', arguments: { prompt: 'Scout' } }, { ...baseContext(), callerProvider, serviceTier })
    if (expected) expect(capturedBody.serviceTier).toBe(expected)
    else expect(capturedBody).not.toHaveProperty('serviceTier')
  })

  it('builds the request body from tool args + settings', async () => {
    let capturedBody: any = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        capturedBody = JSON.parse(init.body)
        return sseResponse([ev({ type: 'complete', result: 'ok' })])
      })
    )

    const result = await executeSubagentCall(
      { id: 'call-1', arguments: { prompt: 'do it', systemPrompt: 'be terse', temperature: 0.5 } },
      baseContext()
    )

    expect(result).toBe('ok')
    expect(capturedBody).toMatchObject({
      conversationId: 'c1',
      parentMessageId: 'p1',
      toolCallId: 'call-1',
      streamId: 'parent-stream',
      prompt: 'do it',
      systemPrompt: 'DEFAULT PROMPT\n\nbe terse',
      provider: 'openaichatgpt',
      modelName: 'gpt-6-sol',
      maxTurns: 42,
      reasoningEffort: 'high',
      operationMode: 'execute',
      autoApprove: false,
      rootPath: '/repo',
    })
    expect(capturedBody.tools).toEqual(['read_file', 'ripgrep', 'bash', 'multi_call', 'repl', 'mcp_manager'])
    expect(capturedBody.temperature).toBe(0.5)
  })

  it.each(['gpt-6-sol-fast', 'gpt-5.7-sol'])('sends an explicitly configured ChatGPT model ID verbatim: %s', async modelName => {
    settings.defaultProvider = 'OpenAI (ChatGPT)'
    settings.defaultModel = modelName
    let body: any
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body))
      return sseResponse([ev({ type: 'complete', result: 'ok' })])
    }))
    await executeSubagentCall({ id: 'model', arguments: { prompt: 'Scout' } }, baseContext())
    expect(body).toMatchObject({ provider: 'openaichatgpt', modelName })
  })

  it('never re-enables disabled tools for legacy orchestrator lists', async () => {
    let capturedBody: any = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        capturedBody = JSON.parse(init.body)
        return sseResponse([ev({ type: 'complete', result: 'ok' })])
      })
    )

    await executeSubagentCall(
      { id: 'c', arguments: { prompt: 'x', orchestratorMode: true, tools: ['bash', 'edit_file', 'subagent', 'mcp_manager', 'mcp__demo__echo'] } },
      baseContext()
    )

    expect(capturedBody.tools).toEqual(['bash', 'multi_call', 'repl', 'mcp_manager'])
  })

  it('returns [] tools when the orchestrator is disabled', async () => {
    settings.orchestratorEnabled = false
    let capturedBody: any = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        capturedBody = JSON.parse(init.body)
        return sseResponse([ev({ type: 'complete', result: 'ok' })])
      })
    )

    await executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())
    expect(capturedBody.tools).toEqual([])
  })

  it('applies the saved child tool list only in User managed and forwards per-call exclusions', async () => {
    settings.enabledTools = ['read_file']
    const requests: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)))
      return sseResponse([ev({ type: 'complete', result: 'ok' })])
    }))
    const call = { id: 'child', arguments: { prompt: 'Scout', excludeTools: ['bash'] } }
    await executeSubagentCall(call, baseContext())
    settings.selectionMode = 'model_managed'
    await executeSubagentCall(call, baseContext())
    expect(requests[0].tools).toEqual(['read_file'])
    expect(requests[1].tools).toEqual(['read_file', 'ripgrep', 'bash', 'multi_call', 'repl', 'mcp_manager'])
    expect(requests[1].excludeTools).toEqual(['bash'])
  })

  it('ignores saved manual routing for a model-managed calling provider', async () => {
    settings.defaultProvider = 'OpenAI (ChatGPT)'
    settings.defaultModel = 'manual'
    settings.selectionMode = 'model_managed'
    const fetch = vi.fn(async (_url: string, init: any) => {
      expect(JSON.parse(init.body).provider).toBe('openrouterbyok')
      expect(JSON.parse(init.body).modelName).not.toBe('manual')
      return sseResponse([ev({ type: 'complete', result: 'ok' })])
    })
    vi.stubGlobal('fetch', fetch)
    await executeSubagentCall({ id: 'child', arguments: { prompt: 'Scout' } }, { ...baseContext(), callerProvider: 'OpenRouter BYOK' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('maps a legacy OpenRouter caller to the BYOK provider', async () => {
    let capturedBody: any = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        capturedBody = JSON.parse(init.body)
        return sseResponse([ev({ type: 'complete', result: 'ok' })])
      })
    )

    await executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, { ...baseContext(), callerProvider: 'OpenRouter' })
    expect(capturedBody.provider).toBe('openrouterbyok')
  })

  it('captures autoApprove from live parent state', async () => {
    let capturedBody: any = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        capturedBody = JSON.parse(init.body)
        return sseResponse([ev({ type: 'complete', result: 'ok' })])
      })
    )

    const getState = () => ({ chat: { toolAutoApprove: true, providerState: { currentProvider: 'OpenAI (ChatGPT)' }, streaming: { byId: {} } } }) as any
    await executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, { ...baseContext(), getState })
    expect(capturedBody.autoApprove).toBe(true)
  })

  it('throws when no prompt is supplied', async () => {
    vi.stubGlobal('fetch', vi.fn())
    await expect(executeSubagentCall({ id: 'c', arguments: {} }, baseContext())).rejects.toThrow('requires a prompt')
  })
})

describe('executeSubagentCall SSE handling', () => {
  it('returns the final text from the complete event', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([
          ev({ type: 'started', subagentRunId: 'r1' }),
          ': heartbeat\n\n',
          ev({ type: 'chunk', part: 'text', delta: 'partial' }),
          ev({ type: 'complete', result: 'the answer' }),
        ])
      )
    )
    const result = await executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())
    expect(result).toBe('the answer')
  })

  it('falls back to accumulated text when complete has no result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([ev({ type: 'chunk', part: 'text', delta: 'streamed ' }), ev({ type: 'chunk', part: 'text', delta: 'answer' }), ev({ type: 'complete' })])
      )
    )
    const result = await executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())
    expect(result).toBe('streamed answer')
  })

  it('throws the server error from an error event', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([ev({ type: 'error', error: 'boom' })])))
    await expect(executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())).rejects.toThrow('boom')
  })

  it('throws when the stream ends without a terminal event', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([ev({ type: 'chunk', part: 'text', delta: 'x' })])))
    await expect(executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())).rejects.toThrow(
      'without a terminal event'
    )
  })

  it('throws on a non-ok HTTP status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'server error' })))
    await expect(executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())).rejects.toThrow('HTTP 500')
  })

  it('aborts when abortSubagentControllers is called for the stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) =>
        sseResponse([ev({ type: 'started', subagentRunId: 'r1' })], { keepOpen: true, signal: init.signal })
      )
    )
    const promise = executeSubagentCall({ id: 'c', arguments: { prompt: 'x' } }, baseContext())
    const assertion = expect(promise).rejects.toThrow('Subagent aborted')
    await new Promise(resolve => setTimeout(resolve, 20))
    abortSubagentControllers('parent-stream')
    await assertion
  })
})
