import { QueryClient, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentRunRow } from '../../../../shared/types'
import { branchSubagentsKey, refreshBranchSubagents, useBranchSubagents } from './useBranchSubagents'

const api = vi.hoisted(() => ({ get: vi.fn(), isLocalServerRuntime: vi.fn(() => true) }))
vi.mock('../utils/api', () => ({ localApi: { get: api.get }, isLocalServerRuntime: api.isLocalServerRuntime }))

// The renderer suite runs without a DOM. Drive the small React lifecycle here,
// but use a real QueryClient/Observer for scope changes, cancellation, and caching.
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (effect: () => void) => { effects.push(effect) },
  useRef: () => previous,
}))
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...await importOriginal<typeof import('@tanstack/react-query')>(),
  useQueryClient: () => client,
  useQuery: (options: Options) => {
    if (observer) observer.setOptions(options)
    else {
      observer = new QueryObserver(client, options)
      unsubscribe = observer.subscribe(() => {})
    }
    return observer.getCurrentResult()
  },
}))

type Key = ReturnType<typeof branchSubagentsKey>
type Options = QueryObserverOptions<SubagentRunRow[], Error, SubagentRunRow[], SubagentRunRow[], Key>
let client: QueryClient
let observer: QueryObserver<SubagentRunRow[], Error, SubagentRunRow[], SubagentRunRow[], Key>
let unsubscribe: (() => void) | undefined
let previous: { current: unknown }
let effects: Array<() => void>

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } })
  previous = { current: null }
  effects = []
  api.get.mockReset()
  api.isLocalServerRuntime.mockReturnValue(true)
})

afterEach(() => {
  unsubscribe?.()
  unsubscribe = undefined
  observer = undefined
  client.clear()
})

function render(conversationId = 'chat', lineageId = 'branch', parentActive = false, tipId?: string) {
  const rows = useBranchSubagents(conversationId, lineageId, parentActive, tipId)
  effects.splice(0).forEach(effect => effect())
  return rows
}

function run(id: string, patch: Partial<SubagentRunRow> = {}): SubagentRunRow {
  return {
    id, conversation_id: 'chat', lineage_id: 'branch', parent_message_id: 'turn-1', tool_call_id: id,
    prompt: 'Scout the code', provider: 'provider', model_name: 'model', system_prompt: null,
    status: 'completed', final_response: null, error: null, turns_used: 1, tool_calls_used: 0,
    handle: '123456', attempt: 0, last_turn_at: null,
    created_at: '2026-09-01T12:00:00.000Z', updated_at: '2026-09-01T12:00:03.000Z', ...patch,
  }
}

function deferredRuns() {
  let resolve!: (value: { runs: SubagentRunRow[] }) => void
  const promise = new Promise<{ runs: SubagentRunRow[] }>(done => { resolve = done })
  return { promise, resolve }
}

function interval() {
  const refreshInterval = observer.options.refetchInterval
  return typeof refreshInterval === 'function' ? refreshInterval(observer.getCurrentQuery()) : refreshInterval
}

describe('useBranchSubagents', () => {
  it('requests only the encoded branch summary and keeps exact ownership across turns', async () => {
    const conversationId = 'chat/1'
    const lineageId = 'Fork+Case&x=y'
    const first = run('first', { conversation_id: conversationId, lineage_id: lineageId })
    const second = run('second', { ...first, id: 'second', parent_message_id: 'turn-2', tool_call_id: 'second' })
    api.get.mockResolvedValue({ runs: [first, second,
      run('sibling', { ...first, id: 'sibling', lineage_id: lineageId.toLowerCase() }),
      run('unowned', { ...first, id: 'unowned', lineage_id: null }),
      run('other-chat', { ...first, id: 'other-chat', conversation_id: 'other' }),
    ] })

    expect(render(conversationId, lineageId)).toEqual([])
    await vi.waitFor(() => expect(render(conversationId, lineageId)).toEqual([first, second]))
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith('/conversations/chat%2F1/subagents?lineageId=Fork%2BCase%26x%3Dy', {
      signal: expect.any(AbortSignal), cache: 'no-store',
    })
    expect(interval()).toBe(false)
  })

  it('does not fetch without concrete branch IDs or a local-server runtime', () => {
    expect(render('', 'branch', true)).toEqual([])
    expect(render('chat', ' ', true)).toEqual([])
    api.isLocalServerRuntime.mockReturnValue(false)
    expect(render()).toEqual([])
    expect(api.get).not.toHaveBeenCalled()
  })

  it('never shows prior-branch rows or accepts a late response after navigation', async () => {
    const late = deferredRuns()
    const sibling = run('sibling', { lineage_id: 'sibling' })
    const other = run('other-chat', { conversation_id: 'other', lineage_id: 'sibling' })
    api.get.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ runs: [sibling] }).mockResolvedValueOnce({ runs: [other] })
    render()
    const signal = api.get.mock.calls[0][1].signal as AbortSignal
    expect(render('chat', 'sibling')).toEqual([])
    expect(signal.aborted).toBe(true)
    await vi.waitFor(() => expect(render('chat', 'sibling')).toEqual([sibling]))
    late.resolve({ runs: [run('old')] })
    expect(render('other', 'sibling')).toEqual([])
    await vi.waitFor(() => expect(render('other', 'sibling')).toEqual([other]))
    expect(client.getQueryData(branchSubagentsKey('chat', 'branch'))).toBeUndefined()
  })

  it('refreshes on a fast parent falling edge and keeps polling only while the detached child is running', async () => {
    const running = run('detached', { status: 'running', attempt: 1 })
    const done = { ...running, status: 'completed' }
    api.get.mockResolvedValueOnce({ runs: [] }).mockResolvedValueOnce({ runs: [running] }).mockResolvedValueOnce({ runs: [done] })

    render()
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true))
    expect(interval()).toBe(false)
    render('chat', 'branch', true)
    expect(interval()).toBe(2000)
    render() // No interval tick between the two parent renders.
    await vi.waitFor(() => expect(render()).toEqual([running]))
    expect(interval()).toBe(2000)
    expect(observer.options.refetchIntervalInBackground).toBe(false)
    await observer.refetch() // Node QueryObserver does not schedule browser timers.
    expect(render()).toEqual([done])
    expect(interval()).toBe(false)
  })

  it('replaces an in-flight initial snapshot on a committed lifecycle signal without a parent-active render', async () => {
    const stale = deferredRuns()
    const child = run('fast-child', { status: 'aborted' })
    const resumed = { ...child, attempt: 1, status: 'running' }
    api.get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ runs: [child] }).mockResolvedValueOnce({ runs: [resumed] })
    render()
    const signal = api.get.mock.calls[0][1].signal as AbortSignal
    await refreshBranchSubagents(client, 'chat', 'unrelated')
    expect(signal.aborted).toBe(false)
    expect(api.get).toHaveBeenCalledTimes(1)
    render('chat', 'branch', false, 'next-tip')
    await vi.waitFor(() => expect(render('chat', 'branch', false, 'next-tip')).toEqual([child]))
    expect(signal.aborted).toBe(true)
    expect(interval()).toBe(false)
    stale.resolve({ runs: [] })
    await refreshBranchSubagents(client, 'chat', 'branch')
    expect(render('chat', 'branch', false, 'next-tip')).toEqual([resumed])
    expect(interval()).toBe(2000)
  })
})
