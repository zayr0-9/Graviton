import React, { useEffect, useId, useRef, useState } from 'react'
import { AgentsHeaderSlots } from './QuietComposerLayout'
import { Check, ChevronDown, MoreHorizontal, GitBranch, Pencil, RefreshCw, X } from 'lucide-react'
import { formatShortcut, isMacKeyboard } from '../../keyboard/commands'
import { useShortcutOverrides } from '../../keyboard/useShortcutOverrides'
import { getThemeModeColor, type CustomChatTheme, type ThemeColorPair } from '../ThemeManager/themeConfig'

interface ConversationToolbarProps {
  compact?: boolean
  headerAgents?: boolean
  modelName?: string
  onOpenModel?: () => void
  title: string
  backgroundColor: string
  treeVisible: boolean
  customTheme: CustomChatTheme
  customThemeEnabled: boolean
  isDarkMode: boolean
  onToggleTree: () => void
  onRefresh: () => void
  onRename: (title: string) => Promise<void>
  onEditingChange: (editing: boolean) => void
}

type ThemeColorToken = {
  [K in keyof CustomChatTheme['colors']]: CustomChatTheme['colors'][K] extends ThemeColorPair ? K : never
}[keyof CustomChatTheme['colors']]

const controlClass = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-black/[0.035] text-stone-600 transition-[background-color,color,transform] duration-[var(--ygg-motion-duration-fast)] hover:bg-black/[0.07] hover:text-stone-950 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 disabled:cursor-wait disabled:opacity-40 dark:bg-white/[0.045] dark:text-stone-300 dark:hover:bg-white/[0.09] dark:hover:text-white dark:focus-visible:ring-orange-400/70 motion-reduce:transform-none'

/** A local rename draft only reaches persistence on explicit confirmation. */
export function ConversationToolbar({
  title, backgroundColor, treeVisible, customTheme, customThemeEnabled, isDarkMode,
  onToggleTree, onRefresh, onRename, onEditingChange,
  compact = false, headerAgents = false, modelName, onOpenModel,
}: ConversationToolbarProps) {
  const [editing, setEditing] = useState(false)
  const overflowRef = useRef<HTMLDetailsElement>(null)
  const [draft, setDraft] = useState(title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shortcutOverrides = useShortcutOverrides()
  const inputRef = useRef<HTMLInputElement>(null)
  const editRef = useRef<HTMLButtonElement>(null)
  const mountedRef = useRef(false)
  const savingRef = useRef(false)
  const fieldId = useId()
  const feedbackId = `${fieldId}-feedback`
  const color = (token: ThemeColorToken) =>
    customThemeEnabled ? getThemeModeColor(customTheme.colors[token], isDarkMode) : undefined
  const controlStyle = {
    backgroundColor: color('settingsCustomThemesButtonBg'),
    color: color('settingsCustomThemesButtonText'),
  }
  const primaryStyle = {
    backgroundColor: color('settingsCustomThemesPrimaryButtonBg'),
    color: color('settingsCustomThemesPrimaryButtonText'),
  }

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [editing])

  useEffect(() => {
    if (!compact) return
    const dismiss = (event: PointerEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(event.target as Node)) overflowRef.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [compact])

  const finishEditing = () => {
    setEditing(false)
    setError(null)
    onEditingChange(false)
    requestAnimationFrame(() => {
      if (mountedRef.current) {
        if (compact) overflowRef.current?.querySelector('summary')?.focus()
        else editRef.current?.focus()
      }
    })
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (savingRef.current) return
    const trimmed = draft.trim()
    if (!trimmed) {
      setError('Enter a conversation title.')
      inputRef.current?.focus()
      return
    }
    if (trimmed === title.trim()) {
      finishEditing()
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await onRename(trimmed)
      if (mountedRef.current) finishEditing()
    } catch {
      if (mountedRef.current) {
        setError('Could not save the title. Your draft is kept. Try again.')
        requestAnimationFrame(() => {
          if (mountedRef.current) inputRef.current?.focus()
        })
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <div
      className={`min-w-0 p-1.5 text-stone-800 dark:text-stone-100 backdrop-blur-[12px] ${editing && (error || saving) ? 'rounded-3xl' : 'rounded-full'}`}
      style={{ backgroundColor, color: color('toolJobsPrimaryText') }}
      data-conversation-toolbar='true'
      data-quiet-header={compact || undefined}
    >
      <div className='quiet-header-main'>
      {editing ? (
        <form onSubmit={save} aria-label='Rename conversation' aria-busy={saving} onKeyDown={event => {
          if (event.key === 'Escape' && !savingRef.current) {
            event.preventDefault()
            finishEditing()
          }
        }}>
          <label htmlFor={fieldId} className='sr-only'>Conversation title</label>
          <div className='flex min-w-0 items-center gap-1'>
            <input
              ref={inputRef}
              id={fieldId}
              value={draft}
              onChange={event => { setDraft(event.target.value); setError(null) }}
              onKeyDown={event => {
                if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                  event.preventDefault()
                }
              }}
              readOnly={saving}
              aria-invalid={Boolean(error)}
              aria-describedby={error || saving ? feedbackId : undefined}
              className='cloud-text-field h-11 min-w-0 flex-1 rounded-full px-3 text-sm outline-none'
              style={{
                '--cloud-field': color('settingsCustomThemesInnerCardBg') ?? (isDarkMode ? 'rgb(0 0 0 / 20%)' : 'rgb(0 0 0 / 5%)'),
                '--cloud-active-bg': color('composerToggleActiveBg') ?? (isDarkMode ? 'rgb(249 115 22 / 15%)' : '#eff6ff'),
                '--cloud-active-text': color('composerToggleActiveText') ?? (isDarkMode ? '#ffedd5' : '#1d4ed8'),
              } as React.CSSProperties}
            />
            <button type='submit' className={controlClass} style={primaryStyle} disabled={saving || !draft.trim()} title='Save title (Enter)' aria-label='Save title'>
              <Check size={18} strokeWidth={2.25} aria-hidden='true' />
            </button>
            <button type='button' className={controlClass} style={controlStyle} disabled={saving} onClick={finishEditing} title='Cancel rename (Escape)' aria-label='Cancel rename'>
              <X size={18} strokeWidth={2.25} aria-hidden='true' />
            </button>
          </div>
          {(error || saving) && (
            <p id={feedbackId} role={error ? 'alert' : 'status'} className={`px-3 py-1.5 text-xs ${error ? 'text-red-600 dark:text-red-400' : 'text-stone-500 dark:text-stone-400'}`} style={error ? undefined : { color: color('toolJobsMutedText') }}>
              {error || 'Saving title…'}
            </p>
          )}
        </form>
      ) : compact ? (
        <div className='flex min-w-0 items-center gap-1'>
          <h1 className='min-w-0 flex-1 truncate px-2 text-sm' title={title}>{title || 'Untitled conversation'}</h1>
          <button type='button' className='quiet-model-trigger' style={controlStyle} onClick={onOpenModel} title={modelName} aria-label={`Model: ${modelName}, open controls`}><span>{modelName}</span><ChevronDown size={14} /></button>
          <details ref={overflowRef} className='quiet-header-overflow' onKeyDown={event => { if (event.key === 'Escape' && overflowRef.current) { overflowRef.current.open = false; overflowRef.current.querySelector('summary')?.focus() } }}>
            <summary className={controlClass} style={controlStyle} aria-label='Conversation actions' title='Conversation actions'><MoreHorizontal size={18} /></summary>
            <div className='quiet-header-actions' style={{
              backgroundColor: isDarkMode ? '#262626' : '#fff',
              backgroundImage: customThemeEnabled ? `linear-gradient(${color('settingsCustomThemesCardBg')}, ${color('settingsCustomThemesCardBg')})` : undefined,
            }}>
              <button type='button' onClick={() => { if (overflowRef.current) overflowRef.current.open = false; onToggleTree() }}><GitBranch size={18} />{treeVisible ? 'Hide tree view' : 'Show tree view'}</button>
              <button ref={editRef} type='button' onClick={() => { if (overflowRef.current) overflowRef.current.open = false; setDraft(title); setError(null); setEditing(true); onEditingChange(true) }}><Pencil size={18} />Rename conversation</button>
              <button type='button' onClick={() => { if (overflowRef.current) overflowRef.current.open = false; onRefresh() }}><RefreshCw size={18} />Refresh messages</button>
            </div>
          </details>
        </div>
      ) : (
        <div className='flex min-w-0 items-center gap-1'>
          <button type='button' className={`${controlClass} ${treeVisible ? 'bg-blue-50 text-blue-700 dark:bg-orange-500/15 dark:text-orange-100' : ''}`} style={treeVisible ? { backgroundColor: color('composerToggleActiveBg'), color: color('composerToggleActiveText') } : controlStyle}
            aria-pressed={treeVisible} title={`${treeVisible ? 'Hide tree view' : 'Show tree view'} · Focus tree: ${formatShortcut('heimdall.focus', isMacKeyboard(), shortcutOverrides)}`} aria-label={treeVisible ? 'Hide tree view' : 'Show tree view'} onClick={onToggleTree}>
            <GitBranch size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
          <div className='min-w-0 flex-1 px-2'>
            <h1 className='truncate text-sm font-medium text-stone-800 dark:text-stone-100' style={{ color: color('toolJobsPrimaryText') }} title={title || 'Untitled conversation'}>
              {title || 'Untitled conversation'}
            </h1>
          </div>
          <button ref={editRef} type='button' className={controlClass} style={controlStyle} title='Edit conversation title' aria-label='Edit conversation title' onClick={() => {
            setDraft(title)
            setError(null)
            setEditing(true)
            onEditingChange(true)
          }}>
            <Pencil size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
          <button type='button' className={controlClass} style={controlStyle} title='Refresh messages' aria-label='Refresh messages' onClick={onRefresh}>
            <RefreshCw size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
        </div>
      )}
      </div>
      {headerAgents && <AgentsHeaderSlots />}
    </div>
  )
}
