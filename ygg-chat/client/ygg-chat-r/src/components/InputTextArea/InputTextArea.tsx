import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useSelector } from 'react-redux'
import { useAppDispatch } from '../../hooks/redux'
import { prepareImageFiles } from '../../features/chats/imagePreparation'
import { ChevronRight, Slash } from 'lucide-react'
import { getActionPopoverThemeStyle } from '../ActionPopover/actionPopoverTheme'
import '../ActionPopover/actionPopover.css'
import { selectCcCwd } from '../../features/chats/chatSelectors'
import { chatSliceActions } from '../../features/chats/chatSlice'
import type { ImageDraftTarget } from '../../features/chats/chatTypes'
import { addSelectedFileForChat, setCurrentSelection } from '../../features/ideContext'
import {
  selectCurrentSelection,
  selectMentionableFiles,
  type MentionableFileOption,
} from '../../features/ideContext/ideContextSelectors'
import { useFencedPaste } from '../../hooks/useFencedPaste'
import { useIdeContext } from '../../hooks/useIdeContext'
import { type DirectoryFileEntry, useDirectoryFileSearch, useDirectoryFiles } from '../../hooks/useQueries'
import type { RootState } from '../../store/store'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'
import { modulateColor } from '../ThemeManager/colorModulation'
import { readLocalMentionFile } from '../../utils/readLocalMentionFile'
import { rankFileMatches } from '../../../shared/fileMatchRanking'
import { CHAT_NORMAL_TEXT_SIZE_CLASS, getChatFontSizeOffsetStyle } from '../ChatMessage/chatMessageShared'
import { getPastedImageFiles } from '../../helpers/clipboardImages'
import { getTransferredFiles, isImageFile } from '../../features/fileInsertion/fileInsertion'
import { useFileInsertion, type InputFileInsertionHandle } from '../../features/fileInsertion/useFileInsertion'
import { applyComposerFileDraftChange, copyComposerFileDraftRange, editComposerFileDraft, insertComposerFileDraft, projectComposerFileDraft } from '../../features/fileInsertion/composerFileDraft'
import { ComposerFileChips } from './ComposerFileChips'

type textAreaState = 'default' | 'error' | 'disabled'
// Accept any Tailwind width/max-width class combination (e.g. "w-full max-w-3xl").
type textAreaWidth = string

type SlashCommandSelectionResult = {
  handled: boolean
  clearInput?: boolean
}

interface TextAreaProps {
  label?: string
  placeholder?: string
  value?: string
  onChange?: (value: string) => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  onBlur?: () => void
  state?: textAreaState
  errorMessage?: string
  maxLength?: number
  width?: textAreaWidth
  className?: string
  minRows?: number
  minFontSize?: number
  maxRows?: number
  autoFocus?: boolean
  showCharCount?: boolean
  showHelp?: boolean
  outline?: boolean
  style?: React.CSSProperties
  onProcessMessage?: (processMessage: (message: string) => string) => void
  variant?: 'primary' | 'outline'
  slashCommands?: string[]
  onSlashCommandSelect?: (command: string) => SlashCommandSelectionResult | void
  onAddCurrentIdeContext?: () => boolean
  onClearIdeContexts?: () => void
  selectedIdeContextItems?: Array<{ id: string; label: string }>
  fallbackFileSearchRoot?: string | null
  enableImageAttachments?: boolean
  enableFileInsertion?: boolean
  fileInsertionScope?: string
  onFileInsertionPendingChange?: (pending: boolean) => void
  fileInsertionRef?: React.Ref<InputFileInsertionHandle>
  enableFileMentions?: boolean
  imageDraftTarget?: ImageDraftTarget
  fontSizeOffset?: number
}

const allowedMentionChar = /[A-Za-z0-9._\/\-]/
const normalizeSlashes = (value: string) => value.replace(/\\/g, '/')
const basename = (value: string) => {
  const normalized = normalizeSlashes(value)
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] || normalized
}
const dirname = (value: string) => {
  const normalized = normalizeSlashes(value)
  const idx = normalized.lastIndexOf('/')
  if (idx <= 0) return ''
  return normalized.slice(0, idx)
}

const toMentionableOption = (file: DirectoryFileEntry): MentionableFileOption => {
  const relativePath = file.relativePath || file.name || basename(file.path)
  const normalizedRelativePath = normalizeSlashes(relativePath)
  return {
    kind: file.isDirectory ? 'folder' : 'file',
    path: file.path,
    relativePath: normalizedRelativePath,
    directoryPath: dirname(file.path),
    relativeDirectoryPath: dirname(normalizedRelativePath),
    name: file.name || basename(normalizedRelativePath),
    mention: `@${normalizedRelativePath}`,
  }
}

function findActiveMention(value: string, cursorPos: number) {
  const beforeCursor = value.slice(0, cursorPos)
  const atIndex = beforeCursor.lastIndexOf('@')
  if (atIndex === -1) return null

  const prevChar = atIndex > 0 ? beforeCursor[atIndex - 1] : ''
  if (prevChar && allowedMentionChar.test(prevChar)) return null

  const afterAt = beforeCursor.slice(atIndex + 1)
  let mentionLength = 0
  while (mentionLength < afterAt.length && allowedMentionChar.test(afterAt[mentionLength])) {
    mentionLength += 1
  }

  // Cursor must still be inside the mention (no spaces/newlines/other chars between @ and cursor)
  // Allow empty term when cursor is immediately after @ (for discoverability)
  if (mentionLength !== afterAt.length) return null

  const term = afterAt.slice(0, mentionLength)
  return { start: atIndex, term }
}

// Detect slash command at position 0 (e.g., "/compact", "/clear")
const allowedSlashChar = /[A-Za-z0-9_\-]/

function findActiveSlashCommand(value: string, cursorPos: number) {
  // Slash commands must start at position 0
  if (!value.startsWith('/')) return null

  const beforeCursor = value.slice(0, cursorPos)
  // Only process if cursor is within the slash command (after the /)
  if (!beforeCursor.startsWith('/')) return null

  const afterSlash = beforeCursor.slice(1)
  let commandLength = 0
  while (commandLength < afterSlash.length && allowedSlashChar.test(afterSlash[commandLength])) {
    commandLength += 1
  }

  // If there's a space after the command, we're done with autocomplete
  if (commandLength < afterSlash.length && afterSlash[commandLength] === ' ') {
    return null
  }

  const term = afterSlash.slice(0, commandLength)
  return { start: 0, term }
}

export const InputTextArea: React.FC<TextAreaProps> = ({
  label,
  placeholder = 'Type your message...',
  value = '',
  onChange,
  onKeyDown,
  onPaste,
  onBlur,
  state = 'default',
  errorMessage,
  maxLength = 1000000,
  width = 'max-w-3xl',
  className = '',
  minRows = 1,
  minFontSize,
  maxRows = 25,
  autoFocus = false,
  showCharCount = false,
  showHelp = true,
  outline = false,
  style,
  onProcessMessage, // redundant with onChange but included for backward compatibility for now
  variant = 'primary',
  slashCommands,
  onSlashCommandSelect,
  onAddCurrentIdeContext,
  onClearIdeContexts,
  selectedIdeContextItems = [],
  fallbackFileSearchRoot = null,
  enableImageAttachments = false,
  enableFileInsertion = false,
  fileInsertionScope,
  onFileInsertionPendingChange,
  fileInsertionRef,
  enableFileMentions = true,
  imageDraftTarget = { kind: 'composer' },
  fontSizeOffset = 0,
  ...rest
}) => {
  const dispatch = useAppDispatch()
  const preparation = useSelector((s: RootState) => s.chat.composition)
  const imageDrafts = useSelector((s: RootState) => s.chat.composition.imageDrafts)
  const currentImageDraftTarget = useSelector((s: RootState) => s.chat.composition.imageDraftTarget)
  const currentSelection = useSelector(selectCurrentSelection)
  const mentionableFiles = useSelector(selectMentionableFiles)
  const extensionConnected = useSelector((s: RootState) => s.ideContext.extensionConnected)
  const chatCwd = useSelector(selectCcCwd)
  const effectiveFallbackFileSearchRoot =
    (typeof fallbackFileSearchRoot === 'string' && fallbackFileSearchRoot.trim()) ||
    (typeof chatCwd === 'string' && chatCwd.trim()) ||
    null
  const shouldUseLocalFileFallback =
    enableFileMentions &&
    !!effectiveFallbackFileSearchRoot &&
    (!extensionConnected || mentionableFiles.length === 0)
  const { requestFileContent } = useIdeContext()
  const id = useId()
  const errorId = `${id}-error`
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileDraft = useMemo(() => enableFileInsertion ? projectComposerFileDraft(value) : { value, files: [] }, [enableFileInsertion, value])
  const displayValue = fileDraft.value
  const editCursor = useRef<{ value: string; cursor: number } | null>(null)
  React.useLayoutEffect(() => {
    const edit = editCursor.current
    editCursor.current = null
    if (edit?.value === value && document.activeElement === textareaRef.current) {
      textareaRef.current?.setSelectionRange(edit.cursor, edit.cursor)
    }
  })
  const listRef = useRef<HTMLDivElement>(null)
  const [dragOver, setDragOver] = useState(false)
  const [showFileList, setShowFileList] = useState(false)
  const [selectedFileIndex, setSelectedFileIndex] = useState(0)
  const [filteredFiles, setFilteredFiles] = useState<MentionableFileOption[]>([])
  const [activeMention, setActiveMention] = useState<{ start: number; term: string } | null>(null)
  const activeMentionTerm = activeMention?.term?.trim() || ''
  const {
    data: fallbackDirectoryData,
    isLoading: isFallbackDirectoryLoading,
    isFetching: isFallbackDirectoryFetching,
    error: fallbackDirectoryError,
  } = useDirectoryFiles(shouldUseLocalFileFallback && !activeMentionTerm ? effectiveFallbackFileSearchRoot : null)
  const {
    data: fallbackFileSearchData,
    isLoading: isFallbackSearchLoading,
    isFetching: isFallbackSearchFetching,
    error: fallbackFileSearchError,
  } = useDirectoryFileSearch(
    shouldUseLocalFileFallback && activeMentionTerm ? effectiveFallbackFileSearchRoot : null,
    shouldUseLocalFileFallback && activeMentionTerm ? activeMentionTerm : null,
    true,
    100
  )
  const fallbackMentionableFiles = useMemo(() => {
    const source = activeMentionTerm ? fallbackFileSearchData?.files || [] : fallbackDirectoryData?.files || []
    const options = source.map(toMentionableOption)
    return activeMentionTerm ? rankFileMatches(options, activeMentionTerm) : options
  }, [activeMentionTerm, fallbackDirectoryData?.files, fallbackFileSearchData?.files])
  const isFallbackMentionLoading = shouldUseLocalFileFallback
    ? activeMentionTerm
      ? isFallbackSearchLoading || isFallbackSearchFetching
      : isFallbackDirectoryLoading || isFallbackDirectoryFetching
    : false
  const fallbackMentionError = activeMentionTerm ? fallbackFileSearchError : fallbackDirectoryError
  const shouldShowFallbackFileListState =
    shouldUseLocalFileFallback && !!activeMention && (isFallbackMentionLoading || !!fallbackMentionError || filteredFiles.length === 0)

  const imageDraftTargetMatches =
    currentImageDraftTarget?.kind === imageDraftTarget.kind &&
    (imageDraftTarget.kind === 'composer' ||
      (currentImageDraftTarget?.kind === 'branch' &&
        String(currentImageDraftTarget.messageId) === String(imageDraftTarget.messageId)))
  const visibleImageDrafts = enableImageAttachments && imageDraftTargetMatches ? imageDrafts : []

  const ideSelectionText = currentSelection?.selectedText?.trim() || ''
  const hasIdeContextSelection = ideSelectionText.length > 0
  const ideSelectionPreview =
    ideSelectionText.length > 1200
      ? `${ideSelectionText.slice(0, 1200)}
…`
      : ideSelectionText
  const ideSelectionPath =
    currentSelection?.relativePath ||
    currentSelection?.filePath?.split(/[\\/]/).pop() ||
    currentSelection?.filePath ||
    'current file'
  const ideSelectionLocation = currentSelection
    ? `${ideSelectionPath}:${currentSelection.startLine}-${currentSelection.endLine}`
    : null
  const [showContextAddedNotice, setShowContextAddedNotice] = useState(false)
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()

  useEffect(() => {
    console.log('[MonacoIdeSelection][InputTextArea] currentSelection changed', {
      extensionConnected,
      hasIdeContextSelection,
      filePath: currentSelection?.filePath ?? null,
      relativePath: currentSelection?.relativePath ?? null,
      startLine: currentSelection?.startLine ?? null,
      endLine: currentSelection?.endLine ?? null,
      length: currentSelection?.selectedText?.length ?? 0,
      preview: currentSelection?.selectedText?.slice(0, 120) ?? null,
    })
  }, [currentSelection, extensionConnected, hasIdeContextSelection])

  const handleAddContextClick = () => {
    if (!onAddCurrentIdeContext || !hasIdeContextSelection) return
    const wasAdded = onAddCurrentIdeContext()
    if (!wasAdded) return

    setShowContextAddedNotice(true)
    window.setTimeout(() => setShowContextAddedNotice(false), 1200)
  }

  const handleClearIdeContextsClick = () => {
    dispatch(setCurrentSelection(null))
    onClearIdeContexts?.()
    setShowContextAddedNotice(false)
  }

  // Slash command autocomplete state
  const slashListRef = useRef<HTMLDivElement>(null)
  const [showSlashList, setShowSlashList] = useState(false)
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0)
  const [filteredSlashCommands, setFilteredSlashCommands] = useState<string[]>([])
  const [activeSlashCommand, setActiveSlashCommand] = useState<{ start: number; term: string } | null>(null)

  const applyInputChange = (newValue: string, cursorPos: number) => {
    if (state === 'disabled') return
    const next = applyComposerFileDraftChange(fileDraft, newValue, cursorPos)
    if (fileDraft.files.length && projectComposerFileDraft(next.value).value !== newValue) editCursor.current = next
    onChange?.(next.value)
    updateAutocomplete(fileDraft.files.length ? projectComposerFileDraft(next.value).value : newValue, next.cursor)
  }

  const updateAutocomplete = (newValue: string, cursorPos: number) => {
    // Check for slash commands first (must start at position 0)
    if (slashCommands && slashCommands.length > 0) {
      const slashCmd = findActiveSlashCommand(newValue, cursorPos)
      if (slashCmd) {
        setActiveSlashCommand(slashCmd)
        setActiveMention(null) // Clear file mention when slash command is active
        return
      }
    }
    setActiveSlashCommand(null)

    // Check for file mentions only when this pane owns a file-selection context.
    const mention = enableFileMentions ? findActiveMention(newValue, cursorPos) : null
    if (mention) {
      setActiveMention(mention)
    } else {
      setActiveMention(null)
    }
  }

  const fencedPaste = useFencedPaste(displayValue, state !== 'disabled' && onChange ? applyInputChange : undefined)

  const scrollToSelectedItem = (index: number) => {
    if (listRef.current) {
      const listElement = listRef.current
      const selectedElement = listElement.children[index] as HTMLElement
      if (selectedElement) {
        selectedElement.scrollIntoView({
          block: 'nearest',
          behavior: 'smooth',
        })
      }
    }
  }

  const scrollToSelectedSlashItem = (index: number) => {
    if (slashListRef.current) {
      const listElement = slashListRef.current
      const selectedElement = listElement.children[index] as HTMLElement
      if (selectedElement) {
        selectedElement.scrollIntoView({
          block: 'nearest',
          behavior: 'smooth',
        })
      }
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const field = e.currentTarget
    if (fileDraft.files.length && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const start = field.selectionStart
      const end = field.selectionEnd
      if (start === end && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        const crossed = fileDraft.files.find(file => e.key === 'ArrowLeft'
          ? file.start < start && start <= file.end
          : file.start <= start && start < file.end)
        if (crossed) {
          e.preventDefault()
          const cursor = e.key === 'ArrowLeft' ? crossed.start : crossed.end
          field.setSelectionRange(cursor, cursor)
          updateAutocomplete(displayValue, cursor)
          return
        }
      }
    }

    // Handle slash command list navigation
    if (showSlashList && filteredSlashCommands.length > 0) {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setSelectedSlashIndex(prev => {
            const newIndex = prev < filteredSlashCommands.length - 1 ? prev + 1 : 0
            setTimeout(() => scrollToSelectedSlashItem(newIndex), 0)
            return newIndex
          })
          return
        case 'ArrowUp':
          e.preventDefault()
          setSelectedSlashIndex(prev => {
            const newIndex = prev > 0 ? prev - 1 : filteredSlashCommands.length - 1
            setTimeout(() => scrollToSelectedSlashItem(newIndex), 0)
            return newIndex
          })
          return
        case 'Enter':
        case 'Tab':
          e.preventDefault()
          handleSlashCommandSelection(filteredSlashCommands[selectedSlashIndex])
          return
        case 'Escape':
          e.preventDefault()
          setShowSlashList(false)
          return
      }
    }

    if (showFileList && filteredFiles.length > 0) {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          setSelectedFileIndex(prev => {
            const newIndex = prev < filteredFiles.length - 1 ? prev + 1 : 0
            setTimeout(() => scrollToSelectedItem(newIndex), 0)
            return newIndex
          })
          return
        case 'ArrowUp':
          e.preventDefault()
          setSelectedFileIndex(prev => {
            const newIndex = prev > 0 ? prev - 1 : filteredFiles.length - 1
            setTimeout(() => scrollToSelectedItem(newIndex), 0)
            return newIndex
          })
          return
        case 'Enter':
          e.preventDefault()
          handleFileSelection(filteredFiles[selectedFileIndex])
          return
        case 'Escape':
          e.preventDefault()
          setShowFileList(false)
          return
      }
    }
    onKeyDown?.(e)
    fencedPaste.onKeyDown(e)
  }

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) =>
    applyInputChange(e.target.value, e.target.selectionStart ?? e.target.value.length)

  const handleChipClipboard = (event: React.ClipboardEvent<HTMLTextAreaElement>, cut: boolean) => {
    const { selectionStart: start, selectionEnd: end, readOnly } = event.currentTarget
    if (start === end || !fileDraft.files.some(file => file.start < end && start < file.end)) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', copyComposerFileDraftRange(fileDraft, start, end))
    if (cut && !readOnly && onChange) {
      const next = editComposerFileDraft(fileDraft, start, end, '')
      editCursor.current = next
      onChange(next.value)
      updateAutocomplete(projectComposerFileDraft(next.value).value, next.cursor)
    }
  }

  const fileInsertion = useFileInsertion({
    inputRef: textareaRef,
    value,
    displayValue,
    insert: (_display, text, start, end) => insertComposerFileDraft(fileDraft, text, start, end),
    onChange: onChange ? next => {
      onChange(next)
      setActiveMention(null)
      setActiveSlashCommand(null)
    } : undefined,
    enabled: enableFileInsertion && state !== 'disabled',
    scope: fileInsertionScope,
  })
  const { insertFiles, isPending: isFileInsertionPending, pending: fileInsertionPending } = fileInsertion
  React.useImperativeHandle(fileInsertionRef, () => ({ insertFiles, isPending: isFileInsertionPending }), [insertFiles, isFileInsertionPending])
  React.useLayoutEffect(() => {
    onFileInsertionPendingChange?.(fileInsertionPending)
  }, [fileInsertionPending, onFileInsertionPendingChange])
  React.useLayoutEffect(() => () => onFileInsertionPendingChange?.(false), [onFileInsertionPendingChange])

  const handleDragEnter = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (state !== 'disabled') setDragOver(true)
  }

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    if (state !== 'disabled') setDragOver(true)
  }

  const handleDragLeave = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
  }

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    if (state === 'disabled') return
    const files = getTransferredFiles(e.dataTransfer)
    if (enableImageAttachments) {
      const images = files.filter(isImageFile)
      if (images.length) void dispatch(prepareImageFiles(images, imageDraftTarget))
    }
    insertFiles(files.filter(file => !isImageFile(file)))
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    onPaste?.(e)
    fencedPaste.onPaste(e)
    if (e.defaultPrevented || state === 'disabled') return
    const files = enableFileInsertion ? getTransferredFiles(e.clipboardData) : []
    const images = enableImageAttachments ? getPastedImageFiles(e.clipboardData) : []
    const handled = insertFiles(files.filter(file => !isImageFile(file)))
    if (handled || images.length) e.preventDefault()
    if (images.length) void dispatch(prepareImageFiles(images, imageDraftTarget))
    if (!e.defaultPrevented && enableFileInsertion) {
      const pasted = projectComposerFileDraft(e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'))
      if (pasted.files.length && onChange) {
        e.preventDefault()
        const next = editComposerFileDraft(fileDraft, e.currentTarget.selectionStart, e.currentTarget.selectionEnd, pasted)
        editCursor.current = next
        onChange(next.value)
        setActiveMention(null)
        setActiveSlashCommand(null)
      }
    }
  }

  const handleFileSelection = (file: MentionableFileOption) => {
    if (!activeMention) {
      setShowFileList(false)
      return
    }

    const mention = activeMention
    const mentionToken = shouldUseLocalFileFallback ? file.path : file.relativePath || file.name

    try {
      const next = editComposerFileDraft(fileDraft, mention.start, mention.start + 1 + mention.term.length, `@${mentionToken} `)
      onChange?.(next.value)

      setTimeout(() => {
        if (textareaRef.current) {
          const cursorPos = next.cursor
          textareaRef.current.focus()
          textareaRef.current.setSelectionRange(cursorPos, cursorPos)
        }
      }, 0)

      if (file.kind === 'file') {
        if (shouldUseLocalFileFallback) {
          void (async () => {
            try {
              const contents = await readLocalMentionFile(file.path)
              dispatch(
                addSelectedFileForChat({
                  path: file.path,
                  relativePath: file.relativePath,
                  directoryPath: file.directoryPath,
                  relativeDirectoryPath: file.relativeDirectoryPath,
                  name: file.name,
                  contents,
                  contentLength: contents.length,
                })
              )
            } catch (error) {
              console.error('Failed to load fallback @mention file contents:', error)
            }
          })()
        } else {
          void requestFileContent(file.path).catch(error => {
            console.error('Failed to load IDE @mention file contents:', error)
          })
        }
      }
    } catch (error) {
      console.error('Failed to process @mention selection:', error)
    } finally {
      setActiveMention(null)
      setShowFileList(false)
      setSelectedFileIndex(0)
    }
  }

  // Handle slash command selection from autocomplete
  const handleSlashCommandSelection = (command: string) => {
    if (!activeSlashCommand) {
      setShowSlashList(false)
      return
    }

    const commandResult = onSlashCommandSelect?.(command)
    if (commandResult && commandResult.handled) {
      if (commandResult.clearInput) {
        const after = displayValue.slice(activeSlashCommand.start + 1 + activeSlashCommand.term.length)
        // Trim normal whitespace, not the invisible leading edge of a filename chip.
        const trimmed = after.trimStart()
        const next = editComposerFileDraft(fileDraft, 0, displayValue.length - trimmed.length, '')
        onChange?.(next.value)

        setTimeout(() => {
          if (textareaRef.current) {
            textareaRef.current.focus()
            const cursorPos = trimmed.length
            textareaRef.current.setSelectionRange(cursorPos, cursorPos)
          }
        }, 0)
      }

      setActiveSlashCommand(null)
      setShowSlashList(false)
      return
    }

    if (textareaRef.current) {
      // Replace the partial command with the selected one
      // The command already includes the `/` prefix, so just add a trailing space
      const after = displayValue.slice(activeSlashCommand.start + 1 + activeSlashCommand.term.length).trimStart()
      const next = editComposerFileDraft(fileDraft, 0, displayValue.length - after.length, `${command} `)
      onChange?.(next.value)

      setTimeout(() => {
        if (textareaRef.current) {
          const cursorPos = command.length + 1 // After the command and space
          textareaRef.current.focus()
          textareaRef.current.setSelectionRange(cursorPos, cursorPos)
        }
      }, 0)
    }

    setActiveSlashCommand(null)
    setShowSlashList(false)
  }

  // Auto-resize functionality with debounced execution to prevent forced reflows
  const adjustHeightTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  const adjustHeight = () => {
    const textarea = textareaRef.current
    if (!textarea) return

    requestAnimationFrame(() => {
      textarea.style.height = 'auto'

      const computedStyle = window.getComputedStyle(textarea)
      const fallbackLineHeight = 24
      const parsedLineHeight = parseFloat(computedStyle.lineHeight)
      const lineHeight = Number.isNaN(parsedLineHeight) ? fallbackLineHeight : parsedLineHeight
      const paddingTop = parseFloat(computedStyle.paddingTop) || 0
      const paddingBottom = parseFloat(computedStyle.paddingBottom) || 0
      const verticalPadding = paddingTop + paddingBottom
      const minHeight = Math.max(minRows, 1) * lineHeight + verticalPadding
      const maxHeight = maxRows ? maxRows * lineHeight + verticalPadding : undefined

      const scrollHeight = textarea.scrollHeight
      let newHeight = Math.max(scrollHeight, minHeight)

      if (maxHeight && newHeight > maxHeight) {
        newHeight = maxHeight
        textarea.style.overflowY = 'auto'
      } else {
        textarea.style.overflowY = 'hidden'
      }

      textarea.style.height = `${newHeight}px`
    })
  }

  const debouncedAdjustHeight = () => {
    if (adjustHeightTimeoutRef.current) {
      clearTimeout(adjustHeightTimeoutRef.current)
    }
    adjustHeightTimeoutRef.current = setTimeout(adjustHeight, 16) // ~60fps
  }

  // Adjust height when value changes (debounced)
  useEffect(() => {
    debouncedAdjustHeight()
  }, [displayValue, minRows, maxRows])

  // Filter slash commands when active command changes
  useEffect(() => {
    if (activeSlashCommand && slashCommands) {
      const term = activeSlashCommand.term.toLowerCase()
      const filtered = slashCommands.filter(cmd => {
        const normalized = cmd.startsWith('/') ? cmd.slice(1) : cmd
        return normalized.toLowerCase().startsWith(term)
      })
      setFilteredSlashCommands(filtered)
      setShowSlashList(filtered.length > 0)
      setSelectedSlashIndex(0)
    } else {
      setFilteredSlashCommands([])
      setShowSlashList(false)
      setSelectedSlashIndex(0)
    }
  }, [activeSlashCommand, slashCommands])

  // Close slash list on outside click
  useEffect(() => {
    if (!showSlashList) return

    const handleClickOutside = (e: MouseEvent) => {
      if (slashListRef.current && !slashListRef.current.contains(e.target as Node)) {
        setShowSlashList(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showSlashList])

  // Adjust height on mount and cleanup timeout
  useEffect(() => {
    adjustHeight()
    return () => {
      if (adjustHeightTimeoutRef.current) {
        clearTimeout(adjustHeightTimeoutRef.current)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minRows, maxRows])

  // Programmatic focus when autoFocus toggles to true (e.g., after streaming finishes)
  useEffect(() => {
    if (autoFocus && textareaRef.current) {
      textareaRef.current.focus()
    }
  }, [autoFocus])

  // Handle clicking outside to close file list
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        showFileList &&
        listRef.current &&
        textareaRef.current &&
        !listRef.current.contains(event.target as Node) &&
        !textareaRef.current.contains(event.target as Node)
      ) {
        setShowFileList(false)
      }
    }

    if (showFileList) {
      document.addEventListener('mousedown', handleClickOutside)
      return () => document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [showFileList])

  // Re-filter when mention state or available files change
  useEffect(() => {
    if (!activeMention) {
      setFilteredFiles([])
      setSelectedFileIndex(0)
      setShowFileList(false)
      return
    }

    if (shouldUseLocalFileFallback) {
      if (!isFallbackMentionLoading) {
        setFilteredFiles(fallbackMentionableFiles)
        setSelectedFileIndex(0)
      }
      setShowFileList(true)
      return
    }

    const filtered = rankFileMatches(mentionableFiles, activeMention.term)
    setFilteredFiles(filtered)
    setSelectedFileIndex(0)
    setShowFileList(filtered.length > 0)
  }, [
    activeMention,
    fallbackMentionableFiles,
    isFallbackMentionLoading,
    mentionableFiles,
    shouldUseLocalFileFallback,
  ])

  const variantStyles = {
    primary:
      'text-stone-900 dark:text-stone-200 placeholder-neutral-700 dark:placeholder-neutral-200 border-secondary-600 outline-none focus:border-secondary-600 focus:ring-1 focus:ring-opacity-50 dark:focus:ring-secondary-600',
    outline:
      'rounded-3xl text-neutral-900 dark:text-neutral-300 border border-neutral-300 focus:border-neutral-400 dark:border-neutral-700 outline-none dark:focus:border-neutral-600',
  }

  const textareaStyle = {
    ...style,
    ...getChatFontSizeOffsetStyle(fontSizeOffset),
    ...(minFontSize ? { fontSize: `max(${minFontSize}px, calc(1em + ${fontSizeOffset}px))` } : {}),
  }
  const baseStyles = outline
    ? `${width} px-3 py-2 sm:px-4 sm:py-2 md:px-4 md:py-2 lg:px-4 lg:py-2 2xl:px-4 2xl:py-2 overflow-hidden bg-transparent ${CHAT_NORMAL_TEXT_SIZE_CLASS} ${variantStyles[variant]}`
    : `${width} px-3 py-1 sm:px-3 sm:py-1 md:px-3 md:py-1 lg:px-3 lg:py-1 2xl:px-3 2xl:py-1 rounded-xl transition-all duration-200 overflow-hidden bg-transparent ${CHAT_NORMAL_TEXT_SIZE_CLASS}`
  const labelClasses = state === 'disabled' ? 'opacity-40' : ''

  const stateStyles = outline
    ? {
        default: `${baseStyles}`,
        error: `${baseStyles} text-stone-800 dark:text-stone-200 placeholder-neutral-700 dark:placeholder-neutral-200 border-red-500 outline-none focus:border-red-400 focus:ring-2 focus:ring-red-500 focus:ring-opacity-50`,
        disabled: `${baseStyles} text-stone-800 dark:text-stone-200 border-gray-700 placeholder-neutral-700 dark:placeholder-neutral-200 cursor-not-allowed`,
      }
    : {
        default: `${baseStyles} bg-transparent text-stone-900 dark:text-stone-200 placeholder-neutral-700 dark:placeholder-neutral-200 border-gray-600 outline-none focus:border-neutral-300 focus:ring-0 focus:ring-neutral-300 focus:ring-opacity-50 dark:focus:ring-0 `,
        error: `${baseStyles} bg-gray-800 text-stone-800 dark:text-stone-200 placeholder-neutral-700 dark:placeholder-neutral-200 border-red-500 outline-none focus:border-red-400 focus:ring-2 focus:ring-red-500 focus:ring-opacity-50`,
        disabled: `${baseStyles} bg-gray-900 text-stone-800 dark:text-stone-200 border-gray-700 placeholder-neutral-700 dark:placeholder-neutral-200 cursor-not-allowed`,
      }

  const slashMenuStyle = customThemeEnabled
    ? getActionPopoverThemeStyle(customTheme, isDarkMode)
    : undefined

  const fileChipThemeStyle = useMemo(() => {
    if (!customThemeEnabled || !fileDraft.files.length) return undefined
    const accent = getThemeModeColor(customTheme.colors.chatInputAreaBorder, isDarkMode)
    const surface = isDarkMode ? '#1c1917' : '#ffffff'
    const tint = (amount: number) => modulateColor(accent, {
      saturate: 0.55,
      lighten: 12,
      mix: { color: surface, amount },
    })
    return {
      ...getActionPopoverThemeStyle(customTheme, isDarkMode),
      '--composer-file-fill': tint(0.82),
      '--composer-file-highlight': tint(0.70),
    } as React.CSSProperties
  }, [customThemeEnabled, customTheme, isDarkMode, fileDraft.files.length])

  const ideContextPillStyle = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.ideContextPillBg, isDarkMode),
        borderColor: getThemeModeColor(customTheme.colors.ideContextPillBorder, isDarkMode),
        color: getThemeModeColor(customTheme.colors.ideContextPillText, isDarkMode),
      }
    : undefined

  const ideContextAddButtonStyle = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.ideContextAddButtonBg, isDarkMode),
        borderColor: getThemeModeColor(customTheme.colors.ideContextAddButtonBorder, isDarkMode),
        color: getThemeModeColor(customTheme.colors.ideContextAddButtonText, isDarkMode),
      }
    : undefined

  const ideContextPreviewStyle = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.ideContextPreviewBg, isDarkMode),
        borderColor: getThemeModeColor(customTheme.colors.ideContextPreviewBorder, isDarkMode),
      }
    : undefined

  const ideContextPreviewFileTextStyle = customThemeEnabled
    ? {
        color: getThemeModeColor(customTheme.colors.ideContextPreviewFileText, isDarkMode),
      }
    : undefined

  const ideContextPreviewCodeTextStyle = customThemeEnabled
    ? {
        color: getThemeModeColor(customTheme.colors.ideContextPreviewCodeText, isDarkMode),
      }
    : undefined

  const ideContextSelectedPillStyle = customThemeEnabled
    ? {
        backgroundColor: getThemeModeColor(customTheme.colors.ideContextSelectedPillBg, isDarkMode),
        borderColor: getThemeModeColor(customTheme.colors.ideContextSelectedPillBorder, isDarkMode),
        color: getThemeModeColor(customTheme.colors.ideContextSelectedPillText, isDarkMode),
      }
    : undefined

  const ideContextClearButtonStyle = customThemeEnabled
    ? {
        borderColor: getThemeModeColor(customTheme.colors.ideContextClearButtonBorder, isDarkMode),
        color: getThemeModeColor(customTheme.colors.ideContextClearButtonText, isDarkMode),
      }
    : undefined

  const ideContextAddedTextStyle = customThemeEnabled
    ? {
        color: getThemeModeColor(customTheme.colors.ideContextAddedText, isDarkMode),
      }
    : undefined

  return (
    <div className={`flex flex-col gap-0`}>
      {label && (
        <label
          htmlFor={id}
          className={`text-md font-medium text-neutral-800 dark:text-neutral-200 pb-2 ${labelClasses}`}
        >
          {label}
        </label>
      )}

      <div className={`relative`}>
        {/* Slash Command Autocomplete Dropdown */}
        {showSlashList && filteredSlashCommands.length > 0 && (
          <div
            ref={slashListRef}
            className='slash-cloud absolute bottom-full left-0 z-50 mb-3 max-h-80 w-[min(22rem,calc(100vw-2rem))] overflow-y-auto p-2 thin-scrollbar'
            style={slashMenuStyle}
            role='group'
            aria-label='Slash commands'
          >
            <div className='px-3 pb-3 pt-2'>
              <div
                className='text-[10px] font-semibold uppercase tracking-[0.18em] text-neutral-500 dark:text-neutral-400'
                style={{ color: 'var(--cloud-muted)' }}
              >
                Commands
              </div>
              <div
                className='mt-1 text-xs text-neutral-500 dark:text-neutral-400'
                style={{ color: 'var(--cloud-muted)' }}
              >
                Pick an action for this conversation
              </div>
            </div>
            <div className='space-y-1'>
              {filteredSlashCommands.map((command, index) => {
                const selected = index === selectedSlashIndex
                const commandLabel = command.startsWith('/') ? command : `/${command}`
                const commandDescription = (() => {
                  const normalized = command.replace(/^\/+/, '').toLowerCase()
                  if (normalized === 'status-openai') return 'Show Codex usage limits'
                  if (normalized === 'compact') return 'Summarize this branch context'
                  if (normalized.startsWith('bench')) return 'Benchmark chat rendering'
                  if (normalized.startsWith('theme-demo')) return 'Cycle saved custom themes'
                  return 'Insert command'
                })()

                return (
                  <button
                    key={command}
                    type='button'
                    className='slash-cloud-command group/slash flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors duration-[var(--ygg-motion-duration-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 dark:focus-visible:ring-orange-400/70'
                    data-selected={selected}
                    onFocus={() => setSelectedSlashIndex(index)}
                    onMouseEnter={() => setSelectedSlashIndex(index)}
                    onClick={() => handleSlashCommandSelection(command)}
                  >
                    <span
                      className='slash-cloud-icon flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors duration-[var(--ygg-motion-duration-fast)]'
                      aria-hidden='true'
                    >
                      <Slash
                        size={18}
                        strokeWidth={2.25}
                        className='origin-center transition-transform duration-[var(--ygg-motion-duration-layout)] ease-[var(--ygg-motion-ease-emphasized)] group-data-[selected=true]/slash:rotate-[20deg] motion-reduce:transform-none motion-reduce:transition-none'
                      />
                    </span>
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate text-sm font-semibold'>{commandLabel}</span>
                      <span
                        className='mt-0.5 block truncate text-xs text-neutral-500 dark:text-neutral-400'
                        style={{ color: 'var(--cloud-muted)' }}
                      >
                        {commandDescription}
                      </span>
                    </span>
                    <span
                      className={`transition-opacity duration-[var(--ygg-motion-duration-fast)] ${
                        selected ? 'opacity-100' : 'opacity-0 group-hover/slash:opacity-60'
                      }`}
                      aria-hidden='true'
                    >
                      <ChevronRight size={16} strokeWidth={2.25} />
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Floating file list */}
        {showFileList && (filteredFiles.length > 0 || shouldShowFallbackFileListState) && (
          <div
            ref={listRef}
            className='absolute acrylic-input-chat-light z-50 mb-1 w-full max-h-96 overflow-y-auto rounded-b-lg rounded-3xl thin-scrollbar'
            style={{
              bottom: '100%',
              left: 0,
              border: 'none',
            }}
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                className={`px-3 py-2 cursor-pointer text-[10px] rounded-lg sm:text-[8px] md:text-[8px] lg:text-[10px] 2xl:text-[12px] 3xl:text-[14px] 4xl:text-[16px] last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'text-stone-800 dark:bg-neutral-700 bg-neutral-200 transform transition-all duration-100 mx-1 dark:text-stone-200'
                    : 'text-stone-800 dark:text-stone-200'
                }`}
                onClick={() => handleFileSelection(file)}
                onMouseEnter={() => setSelectedFileIndex(index)}
              >
                <div className='flex justify-between gap-2'>
                  <div className='pl-2 font-medium sm:text-xs md:text-xs lg:text-sm 3xl:text-base 4xl:text-lg truncate basis-2/5'>
                    {file.kind === 'folder' ? '📁 ' : '📄 '}
                    {file.name}
                  </div>
                  <div
                    className='pl-2 overflow-left text-[10px] sm:text-xs md:text-xs lg:text-sm 3xl:text-base 4xl:text-lg text-stone-800 dark:text-stone-300 truncate rtl text-left basis-3/5'
                    title={file.relativePath || file.path}
                  >
                    {file.kind === 'folder' ? file.relativePath : file.relativeDirectoryPath || '/'}
                  </div>
                </div>
              </div>
            ))}
            {shouldUseLocalFileFallback && fallbackMentionError && (
              <div className='px-3 py-2 text-xs text-red-600 dark:text-red-300'>
                {fallbackMentionError instanceof Error ? fallbackMentionError.message : 'Failed to load files'}
              </div>
            )}
            {shouldUseLocalFileFallback && !fallbackMentionError && filteredFiles.length === 0 && (
              <div className='px-3 py-2 text-xs text-stone-700 dark:text-stone-300'>No matches</div>
            )}
          </div>
        )}

        {(hasIdeContextSelection || selectedIdeContextItems.length > 0) && (
          <div className='mb-2 mt-1 ml-1 flex flex-wrap items-center gap-2'>
            {hasIdeContextSelection && (
              <div className='group relative inline-flex max-w-full items-center gap-1'>
                <span
                  className='inline-flex items-center rounded-full border dark:border-orange-400/60 border-blue-400/60 bg-blue-100/80 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide dark:border-orange-500/60 dark:bg-neutral-900/40 text-neutral-900 dark:text-neutral-200'
                  style={ideContextPillStyle}
                >
                  ide context detected
                </span>
                <button
                  type='button'
                  onClick={handleAddContextClick}
                  className='inline-flex mt-0.5 h-5.5 w-5.5 items-center justify-center rounded-full border border-blue-400/60 dark:border-orange-400/70 bg-blue-100/80 dark:bg-transparent text-xs font-bold text-neutral-900 hover:bg-orange-300/80 dark:border-orange-500/60 dark:bg-neutral-800/60 dark:text-orange-100 dark:hover:bg-orange-700/70'
                  style={ideContextAddButtonStyle}
                  title='Add this IDE context to message context list'
                  aria-label='Add IDE context'
                >
                  +
                </button>

                <div
                  className='pointer-events-none thin-scrollbar absolute bottom-full left-0 z-50 mb-2 hidden w-[24rem] max-w-[90vw] rounded-md border bg-neutral-100/80 dark:bg-neutral-50/95 p-2 shadow-sm group-hover:block dark:border-orange-500/40 dark:bg-neutral-900/95'
                  style={ideContextPreviewStyle}
                >
                  {ideSelectionLocation && (
                    <div className='mb-1 text-[10px] font-semibold text-orange-900 dark:text-orange-200' style={ideContextPreviewFileTextStyle}>
                      {ideSelectionLocation}
                    </div>
                  )}
                  <pre
                    className='max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-orange-950 dark:text-orange-100'
                    style={ideContextPreviewCodeTextStyle}
                  >
                    {ideSelectionPreview}
                  </pre>
                </div>
              </div>
            )}

            {showContextAddedNotice && (
              <span className='text-[10px] font-semibold text-blue-700 dark:text-orange-300' style={ideContextAddedTextStyle}>
                context added
              </span>
            )}

            {selectedIdeContextItems.length > 0 && (
              <div className='flex flex-wrap gap-1'>
                {selectedIdeContextItems.map(item => (
                  <span
                    key={item.id}
                    className='inline-flex items-center rounded-full border shadow-sm dark:bg-orange-100/70 px-2 py-0.5 text-[11px] text-neutral-900 dark:border-orange-500/40 dark:bg-transparent dark:text-orange-100'
                    style={ideContextSelectedPillStyle}
                    title={item.label}
                  >
                    {item.label}
                  </span>
                ))}
              </div>
            )}

            <button
              type='button'
              onClick={handleClearIdeContextsClick}
              className='ml-auto inline-flex items-center mr-2 rounded-full border border-neutral-400/70 px-2 py-0.25 text-[10px] font-semibold uppercase tracking-wide text-neutral-700 hover:bg-neutral-200/70 dark:border-orange-500/40 dark:text-orange-100 dark:hover:bg-orange-700/40'
              style={ideContextClearButtonStyle}
              title='Clear detected and added IDE contexts'
              aria-label='Clear IDE contexts'
            >
              clear
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          id={id}
          placeholder={placeholder}
          value={displayValue}
          rows={minRows}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            fencedPaste.onBlur()
            onBlur?.()
          }}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onPaste={handlePaste}
          onCopy={event => handleChipClipboard(event, false)}
          onCut={event => handleChipClipboard(event, true)}
          disabled={state === 'disabled'}
          // maxLength={maxLength}
          className={`${stateStyles[state]} thin-scrollbar resize-none ${dragOver ? 'border-blue-500 ring-2 ring-blue-500' : ''} ${className}`}
          style={textareaStyle}
          aria-invalid={state === 'error'}
          aria-describedby={state === 'error' && errorMessage ? errorId : undefined}
          autoFocus={autoFocus}
          {...rest}
        />

        {fileDraft.files.length > 0 && (
          <div onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
            <ComposerFileChips key={fileInsertionScope} draft={fileDraft} inputRef={textareaRef} themeStyle={fileChipThemeStyle} />
          </div>
        )}

        {/* Character count indicator */}
        {showCharCount && (
          <div className='absolute bottom-5 right-2 text-[10px] sm:text-[8px] md:text-[8px] lg:text-[10px] 2xl:text-[12px] 3xl:text-[14px] 4xl:text-[16px] text-stone-800 dark:text-stone-200'>
            {value.length}
          </div>
        )}
        {/* Help text indicator */}
        {showHelp && value.length <= 0 && (
          // <div className='absolute top-4 right-2 text-[10px] sm:text-[8px] md:text-[8px] lg:text-[10px] 2xl:text-[10px] 3xl:text-[12px] 4xl:text-[14px] text-stone-800 dark:text-stone-200'>
          //   {/* {value.length}/{maxLength} */}
          //   Shift+Enter
          //   <br />
          //   for new line
          // </div>
          <span className='absolute bottom-1 right-2 hidden sm:block font-mono text-[10px] text-neutral-400/60 dark:text-neutral-600 whitespace-nowrap select-none'>
            SHIFT+ENTER <span className='opacity-50'>NEW LINE</span>
          </span>
        )}
      </div>

      {enableFileInsertion && (fileInsertionPending || fileInsertion.errors.length > 0) && (
        <div role='status' className='px-3 py-1 text-xs text-stone-700 dark:text-stone-300'
          style={customThemeEnabled ? {
            color: getThemeModeColor(customTheme.colors.toolJobsPrimaryText, isDarkMode),
          } : undefined}>
          {fileInsertionPending && <span>Reading files… </span>}
          {fileInsertion.errors.map((error, index) => <div key={index}>{error}</div>)}
          <button type='button' className='underline focus-visible:outline' onClick={fileInsertionPending ? fileInsertion.cancel : fileInsertion.dismiss}>
            {fileInsertionPending ? 'Cancel import' : 'Dismiss'}
          </button>
        </div>
      )}

      {/* Image draft previews (hidden while editing a branch) */}
      {enableImageAttachments && imageDraftTargetMatches && (preparation.imagePreparationPending > 0 || preparation.imagePreparationError) && (
        <div role='status' className='px-3 py-1 text-xs text-stone-500 dark:text-stone-400'>
          {preparation.imagePreparationError || 'Preparing image…'}
          <button type='button' className='ml-2 underline' onClick={() => dispatch(chatSliceActions.imageDraftsCleared({ target: imageDraftTarget }))}>
            Discard images
          </button>
        </div>
      )}
      {visibleImageDrafts.length > 0 && (
        <div className='mt-2 px-2 flex flex-wrap gap-2'>
          {visibleImageDrafts.map((img, idx) => (
            <div
              key={idx}
              className='relative w-16 h-16 rounded-md overflow-hidden border border-gray-600 bg-neutral-800 group'
              title={img.name}
            >
              <img src={img.dataUrl} alt={img.name || `image-${idx}`} className='w-full h-full object-cover' />
              <button
                onClick={() => dispatch(chatSliceActions.imageDraftRemoved({ index: idx, target: imageDraftTarget }))}
                className='absolute top-0 right-0 w-5 h-5 bg-red-400 hover:bg-red-700 text-white rounded-bl-md opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-xs font-bold'
                aria-label='Remove image'
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {state === 'error' && errorMessage && (
        <span id={errorId} className='text-sm text-red-400 mt-1'>
          {errorMessage}
        </span>
      )}
    </div>
  )
}
