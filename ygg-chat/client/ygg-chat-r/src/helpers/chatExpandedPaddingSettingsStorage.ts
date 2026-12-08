import { useSyncExternalStore } from 'react'

const STORAGE_KEY = 'chat:expandedPadding'
const CHANGE_EVENT = 'expandedChatPaddingChange'
export const DEFAULT_EXPANDED_CHAT_PADDING = 48
export const MAX_EXPANDED_CHAT_PADDING = 360
export const EXPANDED_CHAT_PADDING_STEP = 8

let unsavedPadding: number | undefined

function normalizePadding(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_EXPANDED_CHAT_PADDING
  return Math.max(0, Math.min(MAX_EXPANDED_CHAT_PADDING, Math.round(value / EXPANDED_CHAT_PADDING_STEP) * EXPANDED_CHAT_PADDING_STEP))
}

function loadExpandedChatPadding(): number {
  if (unsavedPadding !== undefined) return unsavedPadding
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored?.trim()) return normalizePadding(Number(stored))
  } catch { /* The default is safe when storage is unavailable. */ }
  return DEFAULT_EXPANDED_CHAT_PADDING
}

export function saveExpandedChatPadding(value: number): void {
  const padding = normalizePadding(value)
  try {
    localStorage.setItem(STORAGE_KEY, String(padding))
    unsavedPadding = undefined
  } catch {
    unsavedPadding = padding
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) {
      unsavedPadding = undefined
      onChange()
    }
  }
  window.addEventListener(CHANGE_EVENT, onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange)
    window.removeEventListener('storage', onStorage)
  }
}

export function useExpandedChatPadding(): number {
  return useSyncExternalStore(subscribe, loadExpandedChatPadding, () => DEFAULT_EXPANDED_CHAT_PADDING)
}
