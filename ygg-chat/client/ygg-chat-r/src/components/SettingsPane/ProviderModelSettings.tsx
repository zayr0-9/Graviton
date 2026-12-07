import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { reloadProviderModels } from '../../features/chats/providerModelsClient'
import { isNativeShell } from '../../platform/clientCapabilities'
import { Button } from '../Button/button'
import { getThemeModeColor, useCustomChatTheme, useHtmlDarkMode } from '../ThemeManager/themeConfig'

export function ProviderModelSettings() {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<'open' | 'reload' | null>(null)
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null)
  const { theme, enabled } = useCustomChatTheme()
  const dark = useHtmlDarkMode()
  const text = enabled ? { color: getThemeModeColor(theme.colors.toolJobsPrimaryText, dark) } : undefined
  const notes = enabled ? { color: getThemeModeColor(theme.colors.toolJobsMutedText, dark) } : undefined
  const buttonText = enabled ? { color: getThemeModeColor(theme.colors.settingsCustomThemesButtonText, dark) } : undefined
  const openFile = isNativeShell ? window.electronAPI?.providerModels?.openFile : undefined

  async function run(action: 'open' | 'reload') {
    setBusy(action)
    setMessage(null)
    try {
      if (action === 'open') {
        await openFile?.()
        return
      }
      const { warning } = await reloadProviderModels(queryClient)
      setMessage(warning
        ? { text: `${warning} Keeping the last valid model list.`, error: true }
        : { text: 'Models reloaded.', error: false })
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Could not update provider models.', error: true })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className='flex flex-col gap-3'>
      <p className='text-sm text-stone-600 dark:text-stone-300' style={notes}>
        Edit <code>.ygg/provider-models.json</code> in the host’s data directory, then reload models.
      </p>
      <div className='flex flex-wrap gap-2'>
        {openFile && (
          <Button variant='outline2' size='small' style={buttonText} className='focus-visible:ring-2 focus-visible:ring-current' disabled={busy !== null} onClick={() => void run('open')}>
            {busy === 'open' ? 'Opening…' : 'Open model overrides'}
          </Button>
        )}
        <Button variant='outline2' size='small' style={buttonText} className='focus-visible:ring-2 focus-visible:ring-current' disabled={busy !== null} onClick={() => void run('reload')}>
          {busy === 'reload' ? 'Reloading…' : 'Reload models'}
        </Button>
      </div>
      {message && (
        <p role={message.error ? 'alert' : 'status'} className='text-sm text-stone-900 dark:text-stone-100' style={text}>
          {message.text}
        </p>
      )}
    </div>
  )
}
