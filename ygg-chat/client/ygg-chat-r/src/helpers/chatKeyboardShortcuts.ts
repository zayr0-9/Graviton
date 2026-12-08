import type { BaseModel } from '../../../../shared/types'

export const MODEL_SHORTCUT_SLOTS_STORAGE_KEY = 'chat:modelShortcutSlots'
export const MODEL_SHORTCUT_SLOTS_CHANGE_EVENT = 'chatModelShortcutSlotsChange'

export type ModelShortcutSlot = {
  provider: string
  model: BaseModel
}

export type ModelShortcutSlots = Partial<Record<number, ModelShortcutSlot>>

const isValidSlotNumber = (slot: number): boolean => Number.isInteger(slot) && slot >= 1 && slot <= 9

const isModelShortcutSlot = (value: unknown): value is ModelShortcutSlot => {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<ModelShortcutSlot>
  return (
    typeof candidate.provider === 'string' &&
    candidate.provider.trim().length > 0 &&
    Boolean(candidate.model) &&
    typeof candidate.model?.name === 'string' &&
    candidate.model.name.trim().length > 0
  )
}

export const loadModelShortcutSlots = (): ModelShortcutSlots => {
  try {
    const raw = window.localStorage.getItem(MODEL_SHORTCUT_SLOTS_STORAGE_KEY)
    if (!raw) return {}

    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return {}

    const slots: ModelShortcutSlots = {}
    for (let slot = 1; slot <= 9; slot += 1) {
      const value = parsed[String(slot)]
      if (isModelShortcutSlot(value)) slots[slot] = value
    }
    return slots
  } catch {
    return {}
  }
}

export const saveModelShortcutSlot = (
  slot: number,
  assignment: ModelShortcutSlot | null
): ModelShortcutSlots => {
  if (!isValidSlotNumber(slot)) return loadModelShortcutSlots()

  const slots = loadModelShortcutSlots()
  if (assignment && isModelShortcutSlot(assignment)) {
    slots[slot] = assignment
  } else {
    delete slots[slot]
  }

  try {
    window.localStorage.setItem(MODEL_SHORTCUT_SLOTS_STORAGE_KEY, JSON.stringify(slots))
    window.dispatchEvent(new CustomEvent(MODEL_SHORTCUT_SLOTS_CHANGE_EVENT, { detail: slots }))
  } catch {
    // Keep shortcuts non-fatal when storage is unavailable.
  }

  return slots
}

export const getMarkdownFenceForText = (text: string): string => {
  const longestBacktickRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), match => match[0].length))
  return '`'.repeat(Math.max(3, longestBacktickRun + 1))
}

export const wrapPastedTextInMarkdownFence = (text: string): string => {
  const fence = getMarkdownFenceForText(text)
  return `${fence}\n${text}\n${fence}`
}

export const insertFencedText = (
  value: string,
  text: string,
  selectionStart = value.length,
  selectionEnd = selectionStart
): { value: string; cursorPosition: number } => {
  const before = value.slice(0, selectionStart)
  const separator = before && !before.endsWith('\n') ? '\n' : ''
  const insertion = separator + wrapPastedTextInMarkdownFence(text) + '\n'
  return {
    value: before + insertion + value.slice(selectionEnd),
    cursorPosition: selectionStart + insertion.length,
  }
}

/** Chat-window toggles run in capture phase so autocomplete cannot consume them. */
export const handleChatToggleShortcut = (
  event: KeyboardEvent,
  actions: {
    toggleOperationMode: () => void
    toggleFastServiceTier?: () => void
  }
): boolean => {
  if (event.defaultPrevented || event.isComposing || event.altKey) return false

  let toggle: (() => void) | undefined
  if (event.key === 'Tab' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
    toggle = actions.toggleOperationMode
  } else if (event.code === 'KeyF' && event.ctrlKey && !event.metaKey && !event.shiftKey) {
    toggle = actions.toggleFastServiceTier
  }
  if (!toggle) return false

  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat) toggle()
  return true
}

/**
 * Whether Enter in the composer should send. On a hardware keyboard plain Enter sends and
 * Shift+Enter adds a line. On-screen keyboards have no Shift+Enter, so on touch-primary devices
 * Enter adds a line and the send button sends; Ctrl/Cmd+Enter still sends from a paired keyboard.
 */
export const shouldComposerEnterSubmit = (
  event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
  touchPrimary: boolean
): boolean => {
  if (event.key !== 'Enter' || event.shiftKey) return false
  if (touchPrimary) return event.ctrlKey || event.metaKey
  return true
}
