import { getServerInternalOrigin, tryGetServerConfig } from '../serverHost.js'
import { isLoopbackHost } from '../serverConfig.js'
import { readHostExecutionPreferences, saveHostExecutionPreferences } from '../hostExecutionStore.js'
import { getHostPromptStore } from '../hostPromptStore.js'
import { randomUUID } from 'node:crypto'
import { hostEpoch } from '../hostEpoch.js'
import { hostClientPolicy } from './hostClientPolicy.js'
import type { Express } from 'express'
import { HOST_CLIENT_PROTOCOL } from '../../../../shared/hostRuntime.js'
import { disconnectAuth, getAuthManager, publicAuthState } from '../auth/runtime.js'
import { fetchOpenAIUsageStatus } from '../auth/codexUsage.js'
import { getSettingsStore } from '../headlessServer/config/settingsStore.js'

/** Public identity projection only (always the local user). No credential migration or generic storage/RPC. */
export function registerHostRuntimeRoutes(app: Express): void {
  app.use('/api/host', hostClientPolicy)
  const epoch = hostEpoch
  const store = getSettingsStore()
  let hostId = store.get('host_client_id')
  if (typeof hostId !== 'string') { hostId = randomUUID(); store.set('host_client_id', hostId) }
  const status = () => ({ ...publicAuthState(), epoch })
  app.get('/api/host/runtime', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const config = tryGetServerConfig()
    let port: number | null = null
    try { port = Number(new URL(getServerInternalOrigin()).port) } catch { /* Isolated route fixtures need no listener configuration. */ }
    res.json({ protocol: HOST_CLIENT_PROTOCOL, epoch, hostId, auth: status(),
      network: { bindHost: config?.bindHost ?? null, port, exposure: config && !isLoopbackHost(config.bindHost) ? 'trusted-network-unprotected' : 'loopback', deviceAuthentication: false },
      capabilities: { browserUi: true, sharedRuns: false } })
  })
  // Attached browsers poll these every few seconds. `no-cache` (overriding the policy's
  // `no-store` for identity routes) lets them revalidate the ETag and receive 304 instead
  // of the full settings body each time.
  const revalidated = (res: { setHeader: (name: string, value: string) => unknown }) => res.setHeader('Cache-Control', 'private, no-cache')
  app.get('/api/host/execution-preferences', (_req, res) => { revalidated(res); res.json(readHostExecutionPreferences()) })
  app.patch('/api/host/execution-preferences', (req, res) => {
    // Preserve the browser's existing tool toggle, but never let it opt into provider routing or writable Claude jobs.
    const child = req.body?.patch?.subagent
    if (child && typeof child === 'object') {
      const current = readHostExecutionPreferences().values.subagent
      if ((child.allowClaudeAgent === true && !current.allowClaudeAgent) ||
          (child.selectionMode === 'model_managed' && current.selectionMode !== 'model_managed')) {
        res.status(403).json({ error: 'Enable delegation permissions in Graviton’s desktop Settings.' })
        return
      }
    }
    // Only the desktop main window can opt into automatic execution of repo hooks.
    if (req.body?.patch && Object.hasOwn(req.body.patch, 'allowClaudeNativeHooks')) {
      res.status(403).json({ error: 'Change Claude Code hook permissions in Graviton’s desktop Settings.' })
      return
    }
    try { res.json(saveHostExecutionPreferences(req.body)) }
    catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : 'Settings update failed' }) }
  })
  app.get('/api/host/prompts', (_req, res) => { revalidated(res); res.json(getHostPromptStore().snapshot()) })
  app.put('/api/host/prompts', (req, res) => {
    try { res.json(getHostPromptStore().save(req.body?.expectedRevision, req.body?.prompts, req.body)) }
    catch (error) { res.status((error as any)?.status === 409 ? 409 : 400).json({ error: error instanceof Error ? error.message : 'Invalid prompts', snapshot: (error as any)?.snapshot }) }
  })
  app.get('/api/host/auth/status', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(status()) })
  app.post('/api/host/auth/check', async (_req, res) => {
    try { await getAuthManager().check(); res.json(status()) }
    catch { res.status(503).json({ error: 'Host identity is temporarily unavailable.' }) }
  })
  app.post('/api/host/auth/codex/disconnect', (_req, res) => { disconnectAuth('codex'); res.json(status()) })
  app.get('/api/host/auth/codex/usage', async (_req, res) => { res.json(await fetchOpenAIUsageStatus()) })
  app.get('/api/host/auth/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()
    const send = () => {
      if (!res.destroyed && !res.writableEnded && !res.write(`data: ${JSON.stringify(status())}\n\n`)) res.end()
    }
    const unsubscribe = getAuthManager().subscribe(send)
    send()
    const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n') }, 15000)
    const cleanup = () => { clearInterval(heartbeat); unsubscribe() }
    res.once('close', cleanup)
    req.once('aborted', cleanup)
  })
}
