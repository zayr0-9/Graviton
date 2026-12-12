import type { AgentsPillSize } from '../../features/ui/runningAgentsUiSlice'

export interface PillSpace { right: number; bottom: number; top?: number; growsDown?: boolean }

export function getAgentsPillLimits(space: PillSpace): AgentsPillSize {
  return {
    width: Math.max(1, space.right - 12),
    height: Math.max(1, space.bottom - (space.top ?? 0) - 12),
  }
}

export function clampAgentsPillSize(size: AgentsPillSize, space: PillSpace): AgentsPillSize {
  const { width: maxWidth, height: maxHeight } = getAgentsPillLimits(space)
  return {
    width: Math.min(maxWidth, Math.max(Math.min(320, maxWidth), size.width)),
    height: Math.min(maxHeight, Math.max(Math.min(240, maxHeight), size.height)),
  }
}

/** The left handle sits opposite the fixed edge: bottom for titlebar, top for floating. */
export function resizeAgentsPillFromCorner(start: AgentsPillSize, dx: number, dy: number, space: PillSpace): AgentsPillSize {
  return clampAgentsPillSize({ width: start.width - dx, height: start.height + (space.growsDown ? dy : -dy) }, space)
}
