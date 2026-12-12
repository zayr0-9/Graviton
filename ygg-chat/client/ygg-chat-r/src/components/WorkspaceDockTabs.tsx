import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import type { MonacoPaneTabItem } from './MonacoFileEditorPane/MonacoFileEditorPane'

interface WorkspaceDockTabsProps {
  tabs: MonacoPaneTabItem[]
  activeTabId: string | null
  onSelectTab: (id: string) => void
  onCloseTab: (id: string) => void
  toolbar?: ReactNode
}

const kindLabels = { terminal: 'Term', diff: 'Diff', browser: 'Web', file: null }

export function WorkspaceDockTabs({ tabs, activeTabId, onSelectTab, onCloseTab, toolbar }: WorkspaceDockTabsProps) {
  return (
    <div className='workspace-dock-tabs flex shrink-0 items-center gap-2 px-2'>
      <div role='tablist' aria-label='Workspace tabs' className='thin-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto p-1.5'>
        {tabs.map(tab => (
          <div key={tab.id} role='presentation' className='workspace-dock-tab flex w-max max-w-[15rem] shrink-0 items-center rounded-full' data-active={tab.id === activeTabId}>
            <button
              type='button'
              role='tab'
              aria-selected={tab.id === activeTabId}
              onClick={() => onSelectTab(tab.id)}
              title={tab.title || tab.label}
              className='workspace-dock-tab-label workspace-focus flex h-9 min-w-0 items-center gap-1.5 rounded-full pl-3 pr-1.5 text-left text-xs font-medium'
            >
              {tab.isDirty && <span role='img' aria-label='Unsaved changes' title='Unsaved changes' className='workspace-tab-dirty size-1.5 shrink-0 rounded-full' />}
              <span className='truncate'>{tab.label}</span>
              {tab.kind && kindLabels[tab.kind] && <span className='workspace-dock-tab-detail shrink-0 text-[10px]'>{kindLabels[tab.kind]}</span>}
              {tab.isSaving && <span className='workspace-dock-tab-detail shrink-0 text-[10px]'>Saving…</span>}
            </button>
            <button type='button' className='workspace-control workspace-control-small shrink-0' onClick={() => onCloseTab(tab.id)} aria-label={`Close ${tab.label}`} title='Close tab'>
              <X size={14} strokeWidth={2.25} aria-hidden='true' />
            </button>
          </div>
        ))}
      </div>
      {toolbar && <div className='flex shrink-0 items-center gap-2'>{toolbar}</div>}
    </div>
  )
}
