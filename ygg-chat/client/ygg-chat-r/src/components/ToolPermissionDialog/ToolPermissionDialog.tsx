import React from 'react'
import { ToolCall } from '../../features/chats/chatTypes'
import { claudePlanFromToolCall } from '../ChatMessage/chatMessageShared'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'

interface ToolPermissionDialogProps {
  toolCall: ToolCall
  onGrant: () => void
  onDeny: () => void
  onAllowAll?: () => void
  /** Claude runs only: approve this call and let Claude's auto classifier handle the rest of the run. */
  onAllowAuto?: () => void
  variant?: 'permission' | 'operation-mode-upgrade'
  compact?: boolean
  busy?: boolean
  transcriptRevision?: import('../../../../../shared/transcriptRevision').TranscriptRevisionPreview
}

export const ToolPermissionDialog: React.FC<ToolPermissionDialogProps> = ({
  toolCall,
  onGrant,
  onDeny,
  onAllowAll,
  onAllowAuto,
  variant = 'permission',
  transcriptRevision,
  compact = false,
  busy = false,
}) => {
  const claudePlan = variant === 'operation-mode-upgrade' ? claudePlanFromToolCall(toolCall.name, toolCall.arguments) : null
  const isClaudePlanExit = variant === 'operation-mode-upgrade' && toolCall.name === 'ExitPlanMode'
  // The model asked for Agent mode itself (switch_mode); show its reason, not the raw arguments.
  const isSwitchModeRequest = variant === 'operation-mode-upgrade' && toolCall.name === 'switch_mode'
  const switchReason =
    isSwitchModeRequest && typeof toolCall.arguments?.reason === 'string' ? toolCall.arguments.reason.trim() : ''
  // The full plan renders in the transcript; the dialog previews it as text.
  const formattedArgs = claudePlan ? claudePlan.plan : switchReason || JSON.stringify(toolCall.arguments, null, 2)
  const bashDescription =
    toolCall.name === 'bash' && typeof toolCall.arguments?.description === 'string'
      ? toolCall.arguments.description.trim()
      : ''
  const { theme: customTheme, enabled: customThemeEnabled } = useCustomChatTheme()
  const isDarkMode = useHtmlDarkMode()

  const dialogBgColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogBg, isDarkMode)
    : isDarkMode
      ? '#17171700'
      : 'rgba(255, 255, 255, 0)'
  const dialogBorderColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogBorder, isDarkMode)
    : isDarkMode
      ? '#44444400'
      : 'rgba(229, 229, 229, 0)'
  const titleTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogTitleText, isDarkMode)
    : isDarkMode
      ? '#f5f5f5'
      : '#262626'
  const toolNameTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogToolNameText, isDarkMode)
    : isDarkMode
      ? '#fb923c'
      : '#2563eb'
  const badgeTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogBadgeText, isDarkMode)
    : isDarkMode
      ? '#a3a3a3'
      : '#525252'
  const commandBgColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogCommandBg, isDarkMode)
    : isDarkMode
      ? '#000000'
      : '#f5f5f5'
  const commandTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogCommandText, isDarkMode)
    : isDarkMode
      ? '#d4d4d8'
      : '#1d4ed8'

  const denyButtonBorderColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogDenyButtonBorder, isDarkMode)
    : isDarkMode
      ? 'rgba(159, 18, 57, 0.8)'
      : '#b91c1c'
  const denyButtonTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogDenyButtonText, isDarkMode)
    : isDarkMode
      ? '#fca5a5'
      : '#b91c1c'

  const allowButtonBorderColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogAllowButtonBorder, isDarkMode)
    : isDarkMode
      ? '#525252'
      : '#d4d4d4'
  const allowButtonTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogAllowButtonText, isDarkMode)
    : isDarkMode
      ? '#f5f5f5'
      : '#262626'

  const allowAllButtonBorderColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogAllowAllButtonBorder, isDarkMode)
    : isDarkMode
      ? '#525252'
      : '#d4d4d4'
  const allowAllButtonTextColor = customThemeEnabled
    ? getThemeModeColor(customTheme.colors.toolPermissionDialogAllowAllButtonText, isDarkMode)
    : isDarkMode
      ? '#fdba74'
      : '#1e40af'

  return (
    <div
      className={`mx-1 min-w-0 rounded-[16px] border px-1.5 py-1 backdrop-blur-sm ${compact ? '' : 'animate-in slide-in-from-bottom-2 fade-in duration-200'}`}
      aria-busy={busy || undefined}
      style={{
        backgroundColor: dialogBgColor,
        borderColor: dialogBorderColor,
      }}
    >
      {/* Header */}
      <div className='flex items-center px-1'>
        <div className='mb-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-2'>
          <h3 className='text-sm' style={{ color: titleTextColor }}>
            {transcriptRevision ? 'Apply this revision?' : variant === 'operation-mode-upgrade' ? 'Switch to Agent Mode?' : 'Permission requested'}
          </h3>
          {!transcriptRevision && <span
            className='min-w-0 truncate rounded-md px-1 py-0.5 text-xs leading-tight' title={toolCall.name}
            style={{ color: toolNameTextColor }}
          >
            {toolCall.name}
          </span>}
          {bashDescription && (
            <span
              className='min-w-0 truncate text-[11px] mt-0.5'
              style={{ color: badgeTextColor }}
              title={bashDescription}
            >
              {bashDescription}
            </span>
          )}
        </div>


      </div>

      {transcriptRevision && (
        <div className='px-1 text-xs' style={{ color: titleTextColor }}>
          <p>Only this branch’s display will change.</p>
          <p className='break-words line-clamp-2' title={transcriptRevision.excerpt}>
            {new Date(transcriptRevision.messageDate).toLocaleString()} · {transcriptRevision.excerpt}
          </p>
        </div>
      )}

      {variant === 'operation-mode-upgrade' && (
        <p className='px-1 text-[11px]' style={{ color: badgeTextColor }}>
          {isClaudePlanExit
            ? 'Claude finished planning. Approve the plan to leave plan mode and let it implement it in Agent Mode.'
            : isSwitchModeRequest
              ? 'The assistant is asking to switch to Agent Mode so it can make changes.'
              : 'This tool requires Agent Mode because it can modify files, system state, or app state.'}
        </p>
      )}

      {/* Terminal-style command preview */}
      <div
        className={`relative mt-1 overflow-y-auto overscroll-contain rounded-lg px-3 py-2 thin-scrollbar ${compact ? 'max-h-24' : transcriptRevision ? 'max-h-[min(30dvh,16rem)]' : 'sm:max-h-8 md:max-h-10 lg:max-h-18 xl:max-h-28 2xl:max-h-32'}`}
        tabIndex={compact || transcriptRevision ? 0 : undefined}
        aria-label={transcriptRevision ? 'Proposed changes' : compact ? 'Tool details' : undefined}
        style={{ backgroundColor: commandBgColor }}
      >
        {/* <div
          className='pointer-events-none font-mono absolute right-0 top-2 text-[12px] uppercase tracking-[0.14em]'
          style={{ color: commandLabelTextColor }}
        >
          COMMAND
        </div> */}

        {transcriptRevision ? transcriptRevision.edits.map(({ block, before, after }, index) => (
          <div key={index} className='mb-2 last:mb-0 text-xs' style={{ color: commandTextColor }}>
            <p>Text block {block + 1} · Remove</p>
            <pre className='whitespace-pre-wrap break-words font-mono'>{before}</pre>
            {after && <><p className='mt-1'>Add</p><pre className='whitespace-pre-wrap break-words font-mono'>{after}</pre></>}
          </div>
        )) : (
          <pre className='whitespace-pre-wrap break-all text-[10px] leading-5 font-mono'>
            <span style={{ color: commandTextColor }}>{formattedArgs}</span>
          </pre>
        )}
      </div>

      {/* Actions */}
      <div className='mt-1.5 flex flex-wrap items-center justify-end gap-1.5 px-1'>
        <button
          type='button'
          onClick={onDeny}
          disabled={busy}
          className='rounded-full border px-3 py-1.5 text-[11px] font-medium leading-none backdrop-blur-xl transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.02] hover:bg-current/5 hover:opacity-100 active:translate-y-0 active:scale-95 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-50 dark:focus-visible:ring-rose-400/70 dark:focus-visible:ring-offset-yBlack-900'
          style={{
            backgroundColor: compact && customThemeEnabled ? denyButtonBorderColor : 'transparent',
            borderColor: denyButtonBorderColor,
            color: denyButtonTextColor,
          }}
        >
          {transcriptRevision ? 'Decline' : isClaudePlanExit ? 'Keep Planning' : variant === 'operation-mode-upgrade' ? 'Stay in Plan Mode' : 'Deny'}
        </button>
        <button
          type='button'
          onClick={onGrant}
          disabled={busy}
          className='rounded-full border px-3 py-1.5 text-[11px] font-medium leading-none backdrop-blur-xl transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.02] hover:bg-current/5 active:translate-y-0 active:scale-95 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-50 dark:focus-visible:ring-orange-400/70 dark:focus-visible:ring-offset-yBlack-900'
          style={{
            backgroundColor: 'transparent',
            borderColor: allowButtonBorderColor,
            color: allowButtonTextColor,
          }}
        >
          {transcriptRevision ? 'Apply revision' : isClaudePlanExit ? 'Approve Plan' : variant === 'operation-mode-upgrade' ? 'Switch to Agent Mode' : 'Allow Once'}
        </button>
        {!transcriptRevision && variant === 'permission' && onAllowAuto && (
          <button
            type='button'
            onClick={onAllowAuto}
            disabled={busy}
            title="Allow this call, then let Claude's auto classifier approve routine actions for the rest of the run (it still asks when unsure)"
            className='rounded-full border px-3 py-1.5 text-[11px] font-medium leading-none backdrop-blur-xl transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.02] hover:bg-current/5 active:translate-y-0 active:scale-95 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-50 dark:focus-visible:ring-orange-400/70 dark:focus-visible:ring-offset-yBlack-900'
            style={{
              backgroundColor: 'transparent',
              borderColor: allowButtonBorderColor,
              color: allowButtonTextColor,
            }}
          >
            Auto
          </button>
        )}
        {!transcriptRevision && variant === 'permission' && onAllowAll && (
          <button
            type='button'
            onClick={onAllowAll}
            disabled={busy}
            className='rounded-full border px-3 py-1.5 text-[11px] font-semibold leading-none backdrop-blur-xl transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.02] hover:bg-current/5 active:translate-y-0 active:scale-95 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 focus-visible:ring-offset-2 focus-visible:ring-offset-neutral-50 dark:focus-visible:ring-orange-400/70 dark:focus-visible:ring-offset-yBlack-900'
            style={{
              backgroundColor: 'transparent',
              borderColor: allowAllButtonBorderColor,
              color: allowAllButtonTextColor,
            }}
          >
            Always Allow
          </button>
        )}
      </div>
    </div>
  )
}
