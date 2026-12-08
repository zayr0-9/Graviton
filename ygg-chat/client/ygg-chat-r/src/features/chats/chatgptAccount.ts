import { getPublicAuth } from '../../lib/auth/publicState'
import { isBrowserClient } from '../../platform/clientCapabilities'
import { disconnectHostCodex, readHostCodexUsage } from '../../lib/auth/transport'
export type { OpenAIUsageSnapshot, OpenAIUsageResult } from '../../../server/auth/codexUsage'
import type { OpenAIUsageResult } from '../../../server/auth/codexUsage'

export const CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api'
export const CHATGPT_CODEX_ENDPOINT = '/codex/responses'
/** Legacy non-Electron transport is unsupported; no raw credentials are exported. */
export async function getValidTokens(): Promise<{ accessToken: string; accountId: string } | null> {
  throw new Error('ChatGPT requires the server-owned Electron transport')
}
export function isOpenAIAuthenticated(): boolean {
  const status = getPublicAuth()?.codex.status
  return status === 'ready' || status === 'refreshing'
}
export function getOpenAIAccountEmail(): string | null { return getPublicAuth()?.codex.email ?? null }
export async function clearTokens(): Promise<void> {
  if (isBrowserClient) await disconnectHostCodex()
  else await window.electronAPI!.openaiChatGPT.clearTokens()
}
export async function fetchOpenAIUsageStatus(): Promise<OpenAIUsageResult> {
  if (isBrowserClient) return readHostCodexUsage<OpenAIUsageResult>()
  return window.electronAPI!.openaiChatGPT.usage() as Promise<OpenAIUsageResult>
}
