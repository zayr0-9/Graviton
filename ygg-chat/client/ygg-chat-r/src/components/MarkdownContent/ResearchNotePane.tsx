import React, { useState } from 'react'
import { TextArea } from '../TextArea/TextArea'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'
import { MarkdownContent } from './MarkdownContent'
import { MarkdownEditToggle } from './MarkdownEditToggle'

interface ResearchNotePaneProps {
  content: string
  onChange: (content: string) => void
  fallbackFileSearchRoot: string | null
}

export const ResearchNotePane: React.FC<ResearchNotePaneProps> = ({ content, onChange, fallbackFileSearchRoot }) => {
  const [isEditing, setIsEditing] = useState(false)
  const { theme, enabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()
  const editorStyle = enabled
    ? {
        backgroundColor: getThemeModeColor(theme.colors.settingsCustomThemesInnerCardBg, isDarkMode),
        color: getThemeModeColor(theme.colors.toolJobsPrimaryText, isDarkMode),
      }
    : undefined
  const emptyStyle = enabled ? { color: getThemeModeColor(theme.colors.toolJobsSecondaryText, isDarkMode) } : undefined

  return (
    <div className='flex h-full min-h-0 min-w-0 flex-col gap-2'>
      <div className='flex shrink-0 justify-end px-2'>
        <MarkdownEditToggle
          isEditing={isEditing}
          onToggle={() => setIsEditing(value => !value)}
          editLabel='Edit note Markdown'
          previewLabel='Preview rendered note'
        />
      </div>
      {isEditing ? (
        <div className='flex min-h-0 flex-1 flex-col p-1'>
          <TextArea
            value={content}
            onChange={onChange}
            aria-label='Note Markdown'
            placeholder='Enter research notes…'
            className='w-full !border-0 font-mono leading-relaxed !placeholder-neutral-600 focus-visible:ring-2 focus-visible:ring-blue-600 dark:!placeholder-neutral-400 dark:focus-visible:ring-orange-400'
            style={editorStyle}
            fillAvailableHeight
            autoFocus
            fallbackFileSearchRoot={fallbackFileSearchRoot}
          />
        </div>
      ) : (
        <div className='min-h-0 flex-1 overflow-auto overscroll-contain thin-scrollbar'>
          {content.trim() ? (
            <MarkdownContent content={content} className='break-words' />
          ) : (
            <p className='px-2 py-1 text-xs text-neutral-600 dark:text-neutral-400' style={emptyStyle}>No notes yet</p>
          )}
        </div>
      )}
    </div>
  )
}
