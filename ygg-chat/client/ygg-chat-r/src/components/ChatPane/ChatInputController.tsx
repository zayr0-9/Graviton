import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { ConversationId } from '../../../../../shared/types'
import type { ImageDraftTarget } from '../../features/chats/chatTypes'
import { insertFencedText, shouldComposerEnterSubmit } from '../../helpers/chatKeyboardShortcuts'
import type { InputFileInsertionHandle } from '../../features/fileInsertion/useFileInsertion'
import { useIsTouchPrimary } from '../../hooks/useMediaQuery'
import { InputTextArea } from '../InputTextArea/InputTextArea'
import { getSentMessageHistory } from './sentMessageHistory'

export type ChatInputUpdater = string | ((prev: string) => string)

export type ChatInputControllerHandle = {
  getValue: () => string
  setValue: (next: ChatInputUpdater) => void
  clear: () => void
  focus: () => void
  appendFencedText: (text: string) => void
  insertFiles: InputFileInsertionHandle['insertFiles']
  isFileInsertionPending: InputFileInsertionHandle['isPending']
}

export type ComposerSlashCommandResult = {
  handled: boolean
  clearInput?: boolean
}

export type ChatInputControllerProps = {
  conversationId: ConversationId | null
  initialValue: string
  slashCommands?: string[]
  onSlashCommandSelect?: (command: string) => ComposerSlashCommandResult | void
  onHasTextChange: (hasText: boolean) => void
  onSubmit: () => void
  onBlurPersist: (content: string) => void
  onAddCurrentIdeContext?: () => boolean
  onClearIdeContexts?: () => void
  selectedIdeContextItems?: Array<{ id: string; label: string }>
  fallbackFileSearchRoot?: string | null
  imageDraftTarget?: ImageDraftTarget
  enableImageAttachments?: boolean
  fileInsertionScope?: string
  onFileInsertionPendingChange?: (pending: boolean) => void
  enableFileMentions?: boolean
  fontSizeOffset?: number
  autoFocus?: boolean
  compact?: boolean
}

/**
 * Pane-local composer input. Keystrokes stay inside this component so two mounted chat panes
 * never share draft state or force their parent workspace to rerender per character.
 */
export const ChatInputController = React.memo(
  React.forwardRef<ChatInputControllerHandle, ChatInputControllerProps>(
    (
      {
        conversationId,
        initialValue,
        slashCommands,
        onSlashCommandSelect,
        onHasTextChange,
        onSubmit,
        onBlurPersist,
        onAddCurrentIdeContext,
        onClearIdeContexts,
        selectedIdeContextItems,
        fallbackFileSearchRoot,
        imageDraftTarget = { kind: 'composer' },
        enableImageAttachments = true,
        fileInsertionScope,
        onFileInsertionPendingChange,
        enableFileMentions = true,
        fontSizeOffset = 0,
        autoFocus = true,
        compact = false,
      },
      ref
    ) => {
      const [value, setValueState] = useState(initialValue)
      const valueRef = useRef(initialValue)
      const wrapperRef = useRef<HTMLDivElement | null>(null)
      const fileInsertionRef = useRef<InputFileInsertionHandle | null>(null)
      const lastHasTextRef = useRef(initialValue.trim().length > 0)
      const historyIndexRef = useRef<number | null>(null)
      const historyDraftRef = useRef('')
      const isTouchPrimary = useIsTouchPrimary()

      const publishHasText = useCallback(
        (nextValue: string) => {
          const hasText = nextValue.trim().length > 0
          if (hasText !== lastHasTextRef.current) {
            lastHasTextRef.current = hasText
            onHasTextChange(hasText)
          }
        },
        [onHasTextChange]
      )

      const setValue = useCallback(
        (next: ChatInputUpdater) => {
          const previous = valueRef.current
          const nextValue = typeof next === 'function' ? next(previous) : next
          valueRef.current = nextValue
          setValueState(nextValue)
          publishHasText(nextValue)
        },
        [publishHasText]
      )

      const clear = useCallback(() => setValue(''), [setValue])
      const focus = useCallback(() => {
        const textarea = wrapperRef.current?.querySelector('textarea')
        if (!textarea) return
        try {
          textarea.focus({ preventScroll: true })
        } catch {
          textarea.focus()
        }
      }, [])

      useEffect(() => {
        valueRef.current = initialValue
        setValueState(initialValue)
        const hasText = initialValue.trim().length > 0
        lastHasTextRef.current = hasText
        historyIndexRef.current = null
        historyDraftRef.current = ''
        onHasTextChange(hasText)
      }, [conversationId, initialValue, onHasTextChange])

      const insertMarkdownText = useCallback(
        (text: string) => {
          if (!text) return
          const next = insertFencedText(valueRef.current, text)
          historyIndexRef.current = null
          historyDraftRef.current = ''
          setValue(next.value)
          window.requestAnimationFrame(() => {
            focus()
            const textarea = wrapperRef.current?.querySelector('textarea')
            if (textarea) textarea.setSelectionRange(textarea.value.length, textarea.value.length)
          })
        },
        [focus, setValue]
      )

      React.useImperativeHandle(
        ref,
        () => ({
          getValue: () => valueRef.current, setValue, clear, focus, appendFencedText: insertMarkdownText,
          insertFiles: files => fileInsertionRef.current?.insertFiles(files) ?? false,
          isFileInsertionPending: () => fileInsertionRef.current?.isPending() ?? false,
        }),
        [clear, focus, insertMarkdownText, setValue]
      )

      const handleChange = useCallback(
        (nextValue: string) => {
          historyIndexRef.current = null
          historyDraftRef.current = ''
          valueRef.current = nextValue
          setValueState(nextValue)
          publishHasText(nextValue)
        },
        [publishHasText]
      )

      const navigateSentMessageHistory = useCallback(
        (direction: 'older' | 'newer') => {
          const history = getSentMessageHistory()
          if (history.length === 0) return false

          if (direction === 'older') {
            if (historyIndexRef.current == null) {
              historyDraftRef.current = valueRef.current
              historyIndexRef.current = history.length - 1
            } else if (historyIndexRef.current > 0) {
              historyIndexRef.current -= 1
            } else {
              return false
            }
          } else {
            if (historyIndexRef.current == null) return false
            if (historyIndexRef.current < history.length - 1) {
              historyIndexRef.current += 1
            } else {
              historyIndexRef.current = null
              setValue(historyDraftRef.current)
              return true
            }
          }

          const historyIndex = historyIndexRef.current
          if (historyIndex == null) return false
          setValue(history[historyIndex])
          return true
        },
        [setValue]
      )

      return (
        <div ref={wrapperRef}>
          <InputTextArea
            value={value}
            onChange={handleChange}
            onKeyDown={event => {
              if (event.key === 'ArrowUp' && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
                if (navigateSentMessageHistory('older')) event.preventDefault()
                return
              }
              if (
                event.key === 'ArrowDown' &&
                event.currentTarget.selectionStart === event.currentTarget.value.length &&
                event.currentTarget.selectionEnd === event.currentTarget.value.length
              ) {
                if (navigateSentMessageHistory('newer')) event.preventDefault()
                return
              }
              if (shouldComposerEnterSubmit(event, isTouchPrimary)) {
                event.preventDefault()
                historyIndexRef.current = null
                historyDraftRef.current = ''
                if (!fileInsertionRef.current?.isPending()) onSubmit()
              }
            }}
            onBlur={() => onBlurPersist(valueRef.current)}
            placeholder='Type your message...'
            state='default'
            width='w-full'
            minRows={1}
            maxRows={compact ? 4 : 25}
            minFontSize={compact ? 16 : undefined}
            autoFocus={autoFocus}
            showCharCount={false}
            showHelp={!isTouchPrimary && !compact}
            slashCommands={slashCommands}
            onSlashCommandSelect={onSlashCommandSelect}
            onAddCurrentIdeContext={onAddCurrentIdeContext}
            onClearIdeContexts={onClearIdeContexts}
            selectedIdeContextItems={selectedIdeContextItems}
            fallbackFileSearchRoot={fallbackFileSearchRoot}
            enableImageAttachments={enableImageAttachments}
            enableFileInsertion
            fileInsertionScope={fileInsertionScope ?? String(conversationId)}
            onFileInsertionPendingChange={onFileInsertionPendingChange}
            fileInsertionRef={fileInsertionRef}
            enableFileMentions={enableFileMentions}
            imageDraftTarget={imageDraftTarget}
            fontSizeOffset={fontSizeOffset}
            className='!border-0 !focus:border-0 !outline-none !shadow-none focus:!ring-0'
          />
        </div>
      )
    }
  )
)

ChatInputController.displayName = 'ChatInputController'
