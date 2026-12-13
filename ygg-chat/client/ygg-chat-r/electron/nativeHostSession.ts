import type { Session } from 'electron'
import { getNativeClientFence, nativeClientHeader } from '../server/nativeClientFence.js'

/** Install on the actual window session, even if it predates session-created. */
export function createNativeHostSessionInstaller(getOrigin: () => string | null, ownsWebContents: (id: number) => boolean,
  ownsVoiceWindow?: (id: number) => boolean) {
  const installed = new WeakSet<Session>()
  return (nativeSession: Session): void => {
    if (installed.has(nativeSession)) return
    installed.add(nativeSession)
    // macOS grants microphone access to the whole app. Embedded pages, including
    // separate webview partitions, must not inherit the main chat's permission.
    if (ownsVoiceWindow) {
      const allowed = (id: number | undefined, permission: string, mainFrame: boolean) => {
        if (permission === 'media' || permission === 'speaker-selection') {
          return mainFrame && id !== undefined && ownsVoiceWindow(id)
        }
        if (permission === 'clipboard-read') return mainFrame && id !== undefined && ownsWebContents(id)
        return ['clipboard-sanitized-write', 'fullscreen', 'keyboardLock', 'pointerLock', 'mediaKeySystem', 'openExternal'].includes(permission)
      }
      nativeSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
        allowed(contents?.id, permission, details.isMainFrame) && !(permission === 'media' && details.mediaType === 'video'))
      nativeSession.setPermissionRequestHandler((contents, permission, respond, details) => {
        const audioOnly = 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'
        respond(allowed(contents?.id, permission, details.isMainFrame) && (permission !== 'media' || audioOnly))
      })
    }
    nativeSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders }
      try {
        const origin = getOrigin()
        if (typeof details.webContentsId === 'number' && ownsWebContents(details.webContentsId) && origin && new URL(details.url).origin === new URL(origin).origin) {
          headers[nativeClientHeader] = getNativeClientFence()
        }
      } catch { /* Unsupported URLs retain their original headers. */ }
      callback({ requestHeaders: headers })
    })
  }
}
