import React from 'react'
import { Eye, Pencil } from 'lucide-react'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'
import './markdownEditToggle.css'

interface MarkdownEditToggleProps {
  isEditing: boolean
  onToggle: () => void
  editLabel: string
  previewLabel: string
}

export const MarkdownEditToggle: React.FC<MarkdownEditToggleProps> = ({ isEditing, onToggle, editLabel, previewLabel }) => {
  const { theme, enabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()
  const style = enabled
    ? {
        backgroundColor: getThemeModeColor(
          isEditing ? theme.colors.composerToggleActiveBg : theme.colors.settingsCustomThemesButtonBg,
          isDarkMode
        ),
        color: getThemeModeColor(
          isEditing ? theme.colors.composerToggleActiveText : theme.colors.settingsCustomThemesButtonText,
          isDarkMode
        ),
      }
    : undefined

  return (
    <button
      type='button'
      onClick={onToggle}
      title={isEditing ? previewLabel : editLabel}
      aria-label={editLabel}
      aria-pressed={isEditing}
      style={style}
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-[var(--ygg-motion-duration-fast)] motion-safe:active:scale-95 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:focus-visible:ring-orange-400 ${
        isEditing
          ? 'bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-orange-500/15 dark:text-orange-100 dark:hover:bg-orange-500/25'
          : 'bg-white/45 text-neutral-700 hover:bg-white/80 hover:text-neutral-950 dark:bg-black/20 dark:text-neutral-300 dark:hover:bg-white/10 dark:hover:text-white'
      }`}
    >
      <span className='t-icon-swap' data-state={isEditing ? 'b' : 'a'} aria-hidden='true'>
        <Pencil className='t-icon' data-icon='a' size={18} strokeWidth={2.25} />
        <Eye className='t-icon' data-icon='b' size={18} strokeWidth={2.25} />
      </span>
    </button>
  )
}
