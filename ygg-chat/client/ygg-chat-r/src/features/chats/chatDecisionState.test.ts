import './__testSupport__/localStorageShim'
import { describe, expect, it } from 'vitest'
import reducer, { chatSliceActions } from './chatSlice'
import { selectToolPermissionDecisions } from './toolPermissionSelection'
import type { ToolCallPermissionRequest } from './chatTypes'

describe('branch-scoped tool decision state', () => {
  it('keeps simultaneous permission requests isolated by stream', () => {
    let state = reducer(undefined, { type: '@@init' })
    state = reducer(
      state,
      chatSliceActions.toolPermissionRequested({
        toolCall: { id: 'tc-a', name: 'bash', arguments: {} } as any,
        streamId: 'stream-a',
        toolCallId: 'tc-a',
      })
    )
    state = reducer(
      state,
      chatSliceActions.toolPermissionRequested({
        toolCall: { id: 'tc-b', name: 'edit_file', arguments: {} } as any,
        streamId: 'stream-b',
        toolCallId: 'tc-b',
      })
    )

    expect(state.toolPermissionRequestsByStream['stream-a'][0].toolCallId).toBe('tc-a')
    expect(state.toolPermissionRequestsByStream['stream-b'][0].toolCallId).toBe('tc-b')

    state = reducer(state, chatSliceActions.toolPermissionRespondedForStream('stream-b'))
    expect(state.toolPermissionRequestsByStream['stream-a'][0].toolCallId).toBe('tc-a')
    expect(state.toolPermissionRequestsByStream['stream-b']).toBeUndefined()
  })

  it('clears only the terminal stream across all decision kinds', () => {
    let state = reducer(undefined, { type: '@@init' })
    state = reducer(
      state,
      chatSliceActions.operationModeUpgradeRequested({
        toolCall: { id: 'upgrade-a', name: 'edit_file', arguments: {} } as any,
        streamId: 'stream-a',
        toolCallId: 'upgrade-a',
      })
    )
    state = reducer(
      state,
      chatSliceActions.planClarificationRequested({
        id: 'clarify-b',
        questions: [{ id: 'q1', question: 'Continue?' }],
        streamId: 'stream-b',
        toolCallId: 'clarify-b',
      })
    )

    state = reducer(state, chatSliceActions.decisionRequestsClearedForStream('stream-a'))
    expect(state.operationModeUpgradeRequestsByStream['stream-a']).toBeUndefined()
    expect(state.planClarificationRequestsByStream['stream-b']?.toolCallId).toBe('clarify-b')
  })
})

const request = (toolCallId: string): ToolCallPermissionRequest => ({
  streamId: 'run', toolCallId, toolCall: { id: toolCallId, name: 'read_file', arguments: {}, status: 'pending' },
})

it('retains multiple waiters on one stream in order through replay and exact settlement', () => {
  let state = reducer(undefined, chatSliceActions.toolPermissionRequested(request('one')))
  state = reducer(state, chatSliceActions.toolPermissionRequested(request('two')))
  state = reducer(state, chatSliceActions.toolPermissionRequested(request('one')))
  state = reducer(state, chatSliceActions.stateReset())
  expect(selectToolPermissionDecisions(state, 'run').map(decision => decision.toolCallId)).toEqual(['one', 'two'])
  state = reducer(state, chatSliceActions.decisionSettled({ streamId: 'run', toolCallId: 'one' }))
  expect(selectToolPermissionDecisions(state, 'run').map(decision => decision.toolCallId)).toEqual(['two'])
  state = reducer(state, chatSliceActions.decisionRequestsClearedForStream('run'))
  expect(selectToolPermissionDecisions(state, 'run')).toEqual([])
})

it('does not clear the permission phase when a late upgrade HTTP acknowledgement arrives for the same call', () => {
  let state = reducer(undefined, chatSliceActions.operationModeUpgradeRequested(request('same')))
  state = reducer(state, chatSliceActions.toolPermissionRequested(request('same')))
  expect(selectToolPermissionDecisions(state, 'run').map(decision => decision.kind)).toEqual(['upgrade', 'permission'])
  state = reducer(state, chatSliceActions.decisionSettled({ streamId: 'run', toolCallId: 'same', kind: 'upgrade' }))
  expect(selectToolPermissionDecisions(state, 'run').map(decision => decision.kind)).toEqual(['permission'])
})
