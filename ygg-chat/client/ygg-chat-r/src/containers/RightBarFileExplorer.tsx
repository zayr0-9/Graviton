import { ArrowLeft, ChevronRight, File, Folder, FolderPlus, House, Pencil, Plus, Search, Terminal, X } from 'lucide-react'
import { useRef, useState, type ComponentPropsWithoutRef } from 'react'
import type { DirectoryFileEntry } from '../hooks/useQueries'
import './rightBarFileExplorer.css'

interface RightBarFileExplorerProps {
  workspacePath: string
  currentPath: string
  canGoBack: boolean
  query: string
  isSearch: boolean
  followGitignore: boolean
  respectingGitignore?: boolean
  truncated?: boolean
  loading: boolean
  error: unknown
  files: DirectoryFileEntry[]
  activeFilePath?: string
  onGoToRoot: () => void
  onGoBack: () => void
  onQueryChange: (value: string) => void
  onClearSearch: () => void
  onToggleGitignore: () => void
  onOpenDirectory: (file: DirectoryFileEntry) => void
  onOpenFile: (file: DirectoryFileEntry) => void
  onOpenTerminal: () => void
  onInsertPath?: (path: string) => void
}

function ExplorerIconButton({ label, title = label, className = '', children, ...props }: ComponentPropsWithoutRef<'button'> & {
  label: string
}) {
  return (
    <button type='button' title={title} aria-label={label} className={`explorer-icon ${className}`} {...props}>
      {children}
    </button>
  )
}

const controlIcon = { size: 18, strokeWidth: 2.25, 'aria-hidden': true } as const

export function RightBarFileExplorer({
  workspacePath, currentPath, canGoBack, query, isSearch, followGitignore, respectingGitignore, truncated,
  loading, error, files, activeFilePath, onGoToRoot, onGoBack, onQueryChange, onClearSearch, onToggleGitignore,
  onOpenDirectory, onOpenFile, onOpenTerminal, onInsertPath,
}: RightBarFileExplorerProps) {
  const searchRef = useRef<HTMLInputElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [clearing, setClearing] = useState<{ text: string; scrollLeft: number } | null>(null)
  const [filterInteracted, setFilterInteracted] = useState(false)
  const followDirectory = (action: () => void, fromKeyboard: boolean) => {
    if (fromKeyboard) headingRef.current?.focus({ preventScroll: true })
    action()
  }

  const clearSearch = () => {
    const input = searchRef.current
    if (input && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setClearing({ text: query, scrollLeft: input.scrollLeft })
    }
    onClearSearch()
    input?.focus({ preventScroll: true })
  }

  const displayPath = (currentPath || workspacePath).replace(workspacePath, '') || '/'
  const showSkeleton = loading && !files.length && !error
  const loadingText = isSearch ? 'Searching subdirectories…' : 'Loading files…'
  const resultStatus = [
    respectingGitignore === false && followGitignore ? 'No Git repository found; searching all files' : '',
    truncated ? 'Results limited' : '',
  ].filter(Boolean).join(' · ')

  return (
    <section aria-label='File explorer' className='right-bar-explorer flex min-h-0 min-w-0 flex-1 flex-col gap-2 rounded-[22px] p-2'>
      <div className='flex shrink-0 items-center justify-between gap-2 pl-2'>
        <div className='min-w-0'>
          <h2 ref={headingRef} tabIndex={-1} className='rounded text-sm font-semibold' aria-label={`Explorer: ${displayPath}`}>Explorer</h2>
          <div className='explorer-muted truncate text-xs' title={currentPath || workspacePath}>
            {displayPath}
          </div>
        </div>
        <div className='explorer-toolbar flex shrink-0 items-center gap-0.5 rounded-full p-0.5'>
          <ExplorerIconButton label='Go to root' disabled={currentPath === workspacePath} onClick={event => followDirectory(onGoToRoot, event.detail === 0)}>
            <House {...controlIcon} />
          </ExplorerIconButton>
          <ExplorerIconButton label='Go back' disabled={!canGoBack} onClick={event => followDirectory(onGoBack, event.detail === 0)}>
            <ArrowLeft {...controlIcon} />
          </ExplorerIconButton>
          {onInsertPath && currentPath && (
            <ExplorerIconButton label='Insert current directory path' onClick={() => onInsertPath(currentPath)}>
              <FolderPlus {...controlIcon} />
            </ExplorerIconButton>
          )}
          <ExplorerIconButton label='Open terminal here' onClick={onOpenTerminal}>
            <Terminal {...controlIcon} />
          </ExplorerIconButton>
        </div>
      </div>

      <div className='flex shrink-0 items-center gap-1.5' role='search' aria-label='Workspace files'>
        <div className='explorer-search workspace-text-field flex h-10 min-w-0 flex-1 items-center rounded-full pl-3 pr-1'>
          <Search className='explorer-muted shrink-0' {...controlIcon} size={16} />
          <div className={`t-clear relative flex min-w-0 flex-1 items-center overflow-hidden ${clearing && !query ? 'is-clearing' : ''}`}>
            <input
              ref={searchRef}
              type='search'
              aria-label='Search files'
              title={`Search in ${workspacePath}`}
              value={query}
              onChange={event => {
                setClearing(null)
                onQueryChange(event.target.value)
              }}
              onKeyDown={event => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  event.stopPropagation()
                  clearSearch()
                }
              }}
              placeholder='Search files'
              className='min-w-0 flex-1 bg-transparent px-2 py-2 text-[13px]'
            />
            {clearing && !query && (
              <>
                <span className='t-clear-mirror px-2 text-[13px]' aria-hidden='true' onAnimationEnd={() => setClearing(null)}>
                  <span style={{ marginInlineStart: -clearing.scrollLeft }}>{clearing.text}</span>
                </span>
                <span className='t-clear-placeholder explorer-muted px-2 text-[13px]' aria-hidden='true'>Search files</span>
              </>
            )}
          </div>
          <ExplorerIconButton label='Clear search' className='explorer-clear' disabled={!query} onClick={clearSearch}>
            <X {...controlIcon} size={16} />
          </ExplorerIconButton>
        </div>
        <button
          type='button'
          role='switch'
          aria-checked={followGitignore}
          aria-label='Respect .gitignore in file search'
          title='Respect .gitignore in file search'
          className='explorer-filter flex h-10 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium'
          onClick={() => {
            setFilterInteracted(true)
            onToggleGitignore()
          }}
        >
          .gitignore
          <span className={`t-toggle ${filterInteracted ? 'is-init' : ''}`} data-on={followGitignore} aria-hidden='true'>
            <span className='t-toggle-thumb' />
          </span>
        </button>
      </div>

      <div role='status' className={(loading && !showSkeleton) || (!loading && isSearch && resultStatus) ? 'explorer-muted shrink-0 px-2 text-xs' : 'sr-only'}>
        {loading ? loadingText : isSearch ? resultStatus : ''}
      </div>

      <div className={`t-skel relative min-h-0 flex-1 ${showSkeleton ? 'is-resetting' : 'is-revealed'}`}>
        <div className={`t-skel-skeleton pointer-events-none space-y-2 overflow-hidden px-2 pt-2 ${showSkeleton ? 'is-pulsing' : ''}`} aria-hidden='true'>
          {showSkeleton && <p className='explorer-muted text-xs'>{loadingText}</p>}
          {['w-3/5', 'w-2/5', 'w-1/2'].map(width => (
            <div key={width} className={`explorer-skeleton-bar h-4 rounded-full ${width}`} />
          ))}
        </div>
        <div className='t-skel-content thin-scrollbar overflow-y-auto overscroll-contain px-0.5 pb-0.5' aria-busy={loading} inert={showSkeleton}>
          {Boolean(error) && (
            <p role='alert' className='explorer-error mb-1 rounded-xl px-2.5 py-2 text-xs wrap-anywhere'>
              {error instanceof Error ? error.message : isSearch ? 'Failed to search files' : 'Failed to load files'}
            </p>
          )}
          {!loading && !error && files.length === 0 && (
            <p role='status' className='explorer-muted px-2 py-2 text-xs'>{isSearch ? 'No matches' : 'Empty directory'}</p>
          )}
          {files.length > 0 && (
            <ul className='space-y-0.5' aria-label={isSearch ? 'Search results' : 'Directory contents'}>
              {files.map(file => {
                const Icon = file.isDirectory ? Folder : File
                const name = (
                  <>
                    <Icon className={file.isDirectory ? 'explorer-folder shrink-0' : 'explorer-file shrink-0'} {...controlIcon} size={16} />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate'>{file.name}</span>
                      {isSearch && file.relativePath && file.relativePath !== file.name && (
                        <span className='explorer-muted block truncate text-xs'>{file.relativePath}</span>
                      )}
                    </span>
                  </>
                )
                const active = activeFilePath === file.path
                return (
                  <li key={file.path} className='explorer-row flex min-w-0 items-center gap-1 rounded-2xl pr-1' aria-current={active || undefined}>
                    {file.isDirectory ? (
                      <button type='button' className='explorer-entry flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[13px]' title={file.path} onClick={event => followDirectory(() => onOpenDirectory(file), event.detail === 0)}>
                        {name}
                        <ChevronRight className='explorer-chevron shrink-0' size={14} aria-hidden='true' />
                      </button>
                    ) : (
                      <button type='button' className='explorer-entry flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[13px]' title={file.path} onClick={() => onOpenFile(file)}>
                        {name}
                      </button>
                    )}
                    {(!file.isDirectory || onInsertPath) && (
                      <div className='explorer-row-actions flex shrink-0 items-center gap-0.5 rounded-full p-0.5'>
                        {!file.isDirectory && (
                          <ExplorerIconButton title='Open in editor' label={`Open ${file.name} in editor`} onClick={() => onOpenFile(file)}>
                            <Pencil {...controlIcon} size={15} />
                          </ExplorerIconButton>
                        )}
                        {onInsertPath && (
                          <ExplorerIconButton title='Insert path to input' label={`Insert path for ${file.name}`} onClick={() => onInsertPath(file.path)}>
                            <Plus {...controlIcon} size={16} />
                          </ExplorerIconButton>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}
