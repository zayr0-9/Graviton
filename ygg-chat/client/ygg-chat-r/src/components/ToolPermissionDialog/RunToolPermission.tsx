import { useMemo, useRef, useState } from 'react'
import { isClaudeProvider } from '../../../../../shared/claudeProvider'
import { respondToOperationModeUpgrade, respondToToolPermission, respondToToolPermissionAndEnableAll } from '../../features/chats/chatActions'
import { buildToolPermissionDecisions, toolPermissionDecisionKey, type ToolPermissionDecision } from '../../features/chats/toolPermissionSelection'
import { useAppDispatch, useAppSelector } from '../../hooks/redux'
import { ToolPermissionDialog } from './ToolPermissionDialog'

export function useRunToolPermission(streamId: string | null | undefined) {
  const upgrades = useAppSelector(state => streamId ? state.chat.operationModeUpgradeRequestsByStream[streamId] : undefined)
  const revision = useAppSelector(state => streamId ? state.chat.transcriptRevisionRequestsByStream?.[streamId] : undefined)
  const permissions = useAppSelector(state => streamId ? state.chat.toolPermissionRequestsByStream[streamId] : undefined)
  return useMemo(() => streamId ? buildToolPermissionDecisions(streamId, upgrades, revision, permissions)[0] : undefined,
    [streamId, upgrades, revision, permissions])
}

// Keep one in-flight answer per exact request across surface handoffs within this renderer.
const pendingAnswers = new Set<string>()

export function RunToolPermission({ decision, compact = false, claudeFallback = false, updateComposer = false }: {
  decision: ToolPermissionDecision; compact?: boolean; claudeFallback?: boolean; updateComposer?: boolean
}) {
  const dispatch = useAppDispatch()
  const { streamId, toolCallId, kind, request } = decision
  const provider = useAppSelector(state => state.chat.streaming.byId[streamId]?.provider)
  const canUseAuto = kind === 'permission' && (provider ? isClaudeProvider(provider) : claudeFallback)
  const key = toolPermissionDecisionKey(decision)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const answer = async (action: 'allow' | 'deny' | 'always' | 'auto') => {
    if (pendingAnswers.has(key)) return
    pendingAnswers.add(key)
    // Keep keyboard focus inside this panel while its buttons are disabled.
    if (panelRef.current?.contains(document.activeElement)) panelRef.current.focus({ preventScroll: true })
    setBusyKey(key)
    setFailure(null)
    try {
      const target = { streamId, toolCallId }
      const result = kind === 'upgrade'
        ? await dispatch(respondToOperationModeUpgrade({ ...target, approved: action === 'allow', updateComposer })).unwrap()
        : action === 'always' ? await dispatch(respondToToolPermissionAndEnableAll(target)).unwrap()
          : await dispatch(respondToToolPermission({ ...target, kind, allowed: action !== 'deny', auto: action === 'auto' })).unwrap()
      if (result) setFailure({ key, message: result })
    } catch {
      setFailure({ key, message: 'Could not send your answer. Try again.' })
    } finally {
      pendingAnswers.delete(key)
      setBusyKey(current => current === key ? null : current)
    }
  }

  return <div ref={panelRef} tabIndex={-1} className='min-w-0 focus:outline-none'>
    <ToolPermissionDialog key={key}
      toolCall={request.toolCall}
      variant={kind === 'upgrade' ? 'operation-mode-upgrade' : 'permission'}
      transcriptRevision={decision.kind === 'revision' ? decision.request.transcriptRevision : undefined}
      compact={compact}
      busy={busyKey === key}
      onGrant={() => void answer('allow')}
      onDeny={() => void answer('deny')}
      onAllowAll={kind === 'permission' ? () => void answer('always') : undefined}
      onAllowAuto={canUseAuto ? () => void answer('auto') : undefined}
    />
    {failure?.key === key && <p role='status' className='px-3 pb-1 text-xs'>{failure.message}</p>}
  </div>
}
