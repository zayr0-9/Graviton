import { useEffect, useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { getTransferredFiles, isImageFile } from '../features/fileInsertion/fileInsertion'
import { insertFencedText } from '../helpers/chatKeyboardShortcuts'
import { isMacKeyboard } from '../keyboard/commands'
import { isNativeShell } from '../platform/clientCapabilities'

export function useFencedPaste(value: string, applyChange?: (value: string, cursor: number) => void) {
  const shiftPressedRef = useRef(false)
  const pendingRef = useRef(false)
  const clipboardRequestRef = useRef(0)
  const pendingCursorRef = useRef<{ textarea: HTMLTextAreaElement; value: string; position: number } | null>(null)

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift') shiftPressedRef.current = true
    }
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift') shiftPressedRef.current = false
      if (event.code === 'KeyV') pendingRef.current = false
    }
    const handleBlur = () => {
      shiftPressedRef.current = false
      pendingRef.current = false
      clipboardRequestRef.current += 1
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleBlur)
    }
  }, [])

  useLayoutEffect(() => {
    const cursor = pendingCursorRef.current
    pendingCursorRef.current = null
    if (cursor?.value === value && document.activeElement === cursor.textarea) {
      cursor.textarea.setSelectionRange(cursor.position, cursor.position)
    }
  })

  const insert = (textarea: HTMLTextAreaElement, text: string) => {
    const next = insertFencedText(textarea.value, text.replace(/\r\n?/g, '\n'), textarea.selectionStart, textarea.selectionEnd)
    if (next.value === textarea.value) {
      textarea.setSelectionRange(next.cursorPosition, next.cursorPosition)
    } else {
      pendingCursorRef.current = { textarea, value: next.value, position: next.cursorPosition }
    }
    applyChange?.(next.value, next.cursorPosition)
  }

  const pasteFromClipboard = async (textarea: HTMLTextAreaElement, clipboard: Clipboard) => {
    const request = ++clipboardRequestRef.current
    const { value, selectionStart, selectionEnd } = textarea
    let text: string
    try {
      text = await clipboard.readText()
    } catch {
      // Keep the draft untouched if the OS denies clipboard access.
      return
    }
    if (!text || request !== clipboardRequestRef.current || document.activeElement !== textarea ||
        textarea.disabled || textarea.readOnly || textarea.value !== value ||
        textarea.selectionStart !== selectionStart || textarea.selectionEnd !== selectionEnd) return
    insert(textarea, text)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.code !== 'KeyV') return
    pendingRef.current = false
    if (event.defaultPrevented || event.nativeEvent.isComposing || !event.shiftKey) return

    // Electron on macOS uses Cmd+Option+Shift+V for Paste and Match Style, so Cmd+Shift+V
    // does not fire a paste event there. Read text during the user gesture instead.
    if (applyChange && !event.currentTarget.readOnly && event.metaKey && !event.ctrlKey && !event.altKey && isNativeShell && isMacKeyboard()) {
      const clipboard = navigator.clipboard
      if (typeof clipboard?.readText === 'function') {
        event.preventDefault()
        void pasteFromClipboard(event.currentTarget, clipboard)
        return
      }
    }

    pendingRef.current = event.metaKey || event.ctrlKey
  }

  const onBlur = () => {
    pendingRef.current = false
    clipboardRequestRef.current += 1
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const shouldFence = shiftPressedRef.current || pendingRef.current
    pendingRef.current = false
    clipboardRequestRef.current += 1
    if (!applyChange || event.defaultPrevented || !shouldFence) return
    if (getTransferredFiles(event.clipboardData).some(file => !isImageFile(file))) return

    const text = event.clipboardData.getData('text/plain')
    if (!text) return

    event.preventDefault()
    insert(event.currentTarget, text)
  }

  return { onKeyDown, onBlur, onPaste }
}
