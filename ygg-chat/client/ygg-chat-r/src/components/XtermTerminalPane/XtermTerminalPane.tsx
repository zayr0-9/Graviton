import React, { useEffect, useMemo, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { Eraser, RotateCcw, X } from 'lucide-react'
import { WorkspaceDockTabs } from '../WorkspaceDockTabs'
import type { MonacoPaneTabItem } from '../MonacoFileEditorPane/MonacoFileEditorPane'

interface XtermTerminalPaneProps {
  tabId: string
  title: string
  cwd: string
  shell: string
  sessionId: string | null
  history: string
  status: 'launching' | 'open' | 'closed' | 'error'
  error: string | null
  exitCode: number | null
  theme: 'vs' | 'vs-dark'
  tabs: MonacoPaneTabItem[]
  activeTabId: string | null
  onInput: (data: string) => void
  onResize: (cols: number, rows: number) => void
  onRestart: () => void
  onClear: () => void
  onClose: () => void
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  tabToolbar?: React.ReactNode
}

type XtermTheme = NonNullable<ConstructorParameters<typeof Terminal>[0]>['theme']

const createTerminalTheme = (theme: 'vs' | 'vs-dark'): XtermTheme =>
  theme === 'vs-dark'
    ? {
        background: '#0a0a0a',
        foreground: '#e5e7eb',
        cursor: '#f9fafb',
        cursorAccent: '#0a0a0a',
        selectionBackground: '#33415588',
        black: '#111827',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#facc15',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#f3f4f6',
        brightBlack: '#6b7280',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde047',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#ffffff',
      }
    : {
        background: '#f8fafc',
        foreground: '#0f172a',
        cursor: '#0f172a',
        cursorAccent: '#f8fafc',
        selectionBackground: '#94a3b84d',
        black: '#0f172a',
        red: '#b91c1c',
        green: '#15803d',
        yellow: '#a16207',
        blue: '#1d4ed8',
        magenta: '#7e22ce',
        cyan: '#0f766e',
        white: '#475569',
        brightBlack: '#64748b',
        brightRed: '#dc2626',
        brightGreen: '#16a34a',
        brightYellow: '#ca8a04',
        brightBlue: '#2563eb',
        brightMagenta: '#9333ea',
        brightCyan: '#0d9488',
        brightWhite: '#1e293b',
      }

export const XtermTerminalPane: React.FC<XtermTerminalPaneProps> = ({
  tabId,
  title,
  cwd,
  shell,
  sessionId,
  history,
  status,
  error,
  exitCode,
  theme,
  tabs,
  activeTabId,
  onInput,
  onResize,
  onRestart,
  onClear,
  onClose,
  onSelectTab,
  onCloseTab,
  tabToolbar,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const writtenHistoryRef = useRef('')
  const inputHandlerRef = useRef(onInput)
  const resizeHandlerRef = useRef(onResize)
  const isWritable = status === 'open' && Boolean(sessionId)
  const terminalTheme = useMemo(() => createTerminalTheme(theme), [theme])
  const statusLabel =
    status === 'launching'
      ? 'Launching…'
      : status === 'open'
        ? 'Running'
        : status === 'error'
          ? 'Error'
          : exitCode == null
            ? 'Closed'
            : `Exited (${exitCode})`

  useEffect(() => {
    inputHandlerRef.current = onInput
  }, [onInput])

  useEffect(() => {
    resizeHandlerRef.current = onResize
  }, [onResize])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const term = new Terminal({
      allowTransparency: true,
      convertEol: false,
      cursorBlink: true,
      fontFamily: 'Consolas, "Cascadia Mono", "SFMono-Regular", Menlo, Monaco, monospace',
      fontSize: 12.5,
      fontWeight: '400',
      lineHeight: 1.28,
      scrollback: 5000,
      theme: terminalTheme,
      disableStdin: !isWritable,
    })
    const fitAddon = new FitAddon()

    term.loadAddon(fitAddon)
    term.loadAddon(new WebLinksAddon())
    term.open(container)
    terminalRef.current = term
    fitAddonRef.current = fitAddon
    writtenHistoryRef.current = ''

    const resizeToContainer = () => {
      try {
        fitAddon.fit()
        const cols = term.cols
        const rows = term.rows
        if (cols > 0 && rows > 0) {
          resizeHandlerRef.current(cols, rows)
        }
      } catch {
        // Ignore transient fit/layout errors while mounting/unmounting.
      }
    }

    const rafId = window.requestAnimationFrame(() => {
      resizeToContainer()
      term.focus()
    })

    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => resizeToContainer()) : null
    resizeObserver?.observe(container)
    window.addEventListener('resize', resizeToContainer)

    const disposeDataListener = term.onData(data => {
      if (isWritable) {
        inputHandlerRef.current(data)
      }
    })

    return () => {
      window.cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
      window.removeEventListener('resize', resizeToContainer)
      disposeDataListener.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
      term.dispose()
    }
  }, [isWritable, terminalTheme])

  useEffect(() => {
    const term = terminalRef.current
    if (!term) return

    term.options.theme = terminalTheme
    term.options.disableStdin = !isWritable
  }, [isWritable, terminalTheme])

  useEffect(() => {
    const term = terminalRef.current
    if (!term) return

    const previouslyWritten = writtenHistoryRef.current

    if (!history) {
      if (previouslyWritten) {
        term.reset()
        term.options.theme = terminalTheme
        term.options.disableStdin = !isWritable
        writtenHistoryRef.current = ''
      }
      return
    }

    if (!previouslyWritten || !history.startsWith(previouslyWritten)) {
      term.reset()
      term.options.theme = terminalTheme
      term.options.disableStdin = !isWritable
      term.write(history)
      writtenHistoryRef.current = history
      return
    }

    if (history.length > previouslyWritten.length) {
      term.write(history.slice(previouslyWritten.length))
      writtenHistoryRef.current = history
    }
  }, [history, isWritable, terminalTheme])

  useEffect(() => {
    if (activeTabId !== tabId) return
    const rafId = window.requestAnimationFrame(() => {
      fitAddonRef.current?.fit()
    })
    return () => {
      window.cancelAnimationFrame(rafId)
    }
  }, [activeTabId, history.length, status, tabId])

  useEffect(() => {
    if (activeTabId !== tabId) return
    const rafId = window.requestAnimationFrame(() => {
      terminalRef.current?.focus()
    })
    return () => {
      window.cancelAnimationFrame(rafId)
    }
  }, [activeTabId, tabId])

  return (
    <section aria-label='Terminal dock' className='workspace-dock-pane relative flex h-full min-h-0 flex-col overflow-hidden rounded-b-2xl'>
      <WorkspaceDockTabs {...{ tabs, activeTabId, onSelectTab, onCloseTab }} toolbar={tabToolbar} />
      <header className='flex shrink-0 items-center justify-between gap-2 p-3'>
        <div className='min-w-0 flex-1'>
          <div className='flex flex-wrap items-center gap-1.5'>
            <strong className='min-w-0 max-w-full truncate text-sm font-semibold'>{title}</strong>
            <span className='workspace-badge' data-tone={status === 'error' ? 'error' : status === 'open' ? 'active' : undefined}>
              {statusLabel}
            </span>
          </div>
          <div className='workspace-muted mt-0.5 truncate text-xs' title={[cwd, shell].filter(Boolean).join(' • ')}>
            {cwd || 'No working directory'} <span aria-hidden='true'>•</span> {shell || 'shell'}
          </div>
        </div>
        <div className='flex shrink-0 items-center gap-1'>
          <button type='button' className='workspace-control' onClick={onRestart} aria-label='Restart terminal' title='Restart terminal'>
            <RotateCcw size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
          <button type='button' className='workspace-control' onClick={onClear} disabled={history.length === 0} aria-label='Clear terminal buffer' title='Clear terminal buffer'>
            <Eraser size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
          <button type='button' className='workspace-control' onClick={onClose} aria-label='Close terminal' title='Close terminal'>
            <X size={18} strokeWidth={2.25} aria-hidden='true' />
          </button>
        </div>
      </header>

      {error ? (
        <div className='workspace-feedback mx-3 mb-2 rounded-xl px-3 py-2 text-xs' data-tone='error'>
          {error}
        </div>
      ) : null}

      <div className={`relative min-h-0 flex-1 ${theme === 'vs-dark' ? 'bg-[#0a0a0a]' : 'bg-[#f8fafc]'}`}>
        <div ref={containerRef} className='h-full w-full px-2 py-2' />

        {status !== 'open' ? (
          <div className='workspace-badge pointer-events-none absolute right-4 top-4'>
            {status === 'launching'
              ? 'Starting shell…'
              : status === 'error'
                ? 'Terminal unavailable'
                : exitCode == null
                  ? 'Session closed'
                  : `Exited with code ${exitCode}`}
          </div>
        ) : null}
      </div>
    </section>
  )
}

export default XtermTerminalPane
