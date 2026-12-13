import type { Express } from 'express'
import { hostClientPolicy } from '../../routes/hostClientPolicy.js'
import { z } from 'zod'
import { getAuthManager } from '../../auth/runtime.js'
import { readHostExecutionPreferences } from '../../hostExecutionStore.js'
import { isClaudeProvider } from '../../../../../shared/claudeProvider.js'
import type { ProviderModelRegistry } from '../../providerModelRegistry.js'
import { VoiceError } from '../services/liveVoice.js'
import { VOICE_ROUTING_MODEL } from '../services/voiceContext.js'
import type { ProviderRouter } from '../services/providerRouter.js'
import type { VoiceSessions } from '../services/voiceSession.js'

const scope = z.object({ conversationId: z.string().min(1).max(256), lineageId: z.string().min(1).max(512).nullable() })
const start = scope.extend({ owner: z.string().uuid(), offer: z.string().startsWith('v=').max(65536),
  anchor: z.string().max(256).nullable(), provider: z.string().max(128), modelName: z.string().max(512) })

export function registerVoiceRoutes(app: Express, sessions: VoiceSessions, router: ProviderRouter, models: ProviderModelRegistry) {
  app.use('/api/voice', hostClientPolicy)
  app.post('/api/voice/history', (req, res) => {
    const parsed = scope.safeParse(req.body)
    if (!parsed.success) { res.sendStatus(400); return }
    try {
      if (!sessions.repo.hasHistory(parsed.data.conversationId)) { res.json({ entries: [] }); return }
      const { path } = sessions.repo.snapshot(parsed.data, true)
      res.json({ entries: sessions.repo.history(parsed.data, path).entries })
    } catch { res.status(409).json({ error: 'Voice history unavailable for this branch.' }) }
  })
  app.post('/api/voice/preserve-root', (req, res) => {
    const parsed = scope.extend({ lineageId: z.null(), entryId: z.string().uuid() }).safeParse(req.body)
    if (!parsed.success) { res.sendStatus(400); return }
    try {
      sessions.preserveRoot(parsed.data.conversationId, parsed.data.entryId)
      res.json({ ok: true })
    } catch { res.status(409).json({ error: 'End voice and reload the conversation before branching.' }) }
  })
  app.post('/api/voice/start', async (req, res) => {
    const parsed = start.safeParse(req.body)
    if (!parsed.success) { res.status(400).json({ error: 'Invalid voice request.' }); return }
    if (!['ready', 'refreshing'].includes(getAuthManager().snapshot('codex').status)) {
      res.status(401).json({ error: 'Sign in to OpenAI to use voice.' }); return
    }
    const settings = readHostExecutionPreferences().values.provider
    const input = { ...parsed.data, provider: settings.compactionProvider || parsed.data.provider,
      modelName: settings.compactionModel || parsed.data.modelName }
    try {
      // Claude's native /compact would mutate its session. Use the explicitly consented
      // OpenAI connection for summary-only inference if no override is configured.
      if (!settings.compactionProvider && isClaudeProvider(input.provider)) {
        input.provider = 'openaichatgpt'
        input.modelName = (await models.read()).providers.openaichatgpt.defaultModel
      }
      if (res.destroyed) return
      const call = sessions.start(input)
      res.on('close', () => { if (!res.writableEnded) call.stop() })
      try {
        const fallback = (await models.read()).providers.openaichatgpt.defaultModel
        const answer = await call.prepare(input, router, [VOICE_ROUTING_MODEL, fallback])
        res.set('Cache-Control', 'no-store').json({ answer })
      } catch (error) { call.stop(); throw error }
    } catch (error) {
      if (!res.destroyed) res.status(409).json({ error: error instanceof VoiceError ? error.message : 'Voice setup failed. Check OpenAI and your compaction provider.' })
    }
  })
  app.post('/api/voice/events', (req, res) => {
    const call = sessions.owner(req.body?.owner)
    if (!call) { res.sendStatus(404); return }
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' })
    try {
      call.listen(event => {
        if (res.destroyed || res.writableEnded) return
        res.write(`data: ${JSON.stringify(event)}\n\n`)
        if (event.type === 'closed') res.end()
        if (res.writableLength > 2_000_000) res.destroy()
      })
    } catch { res.sendStatus(409); return }
    res.flushHeaders()
    const ping = setInterval(() => res.write(': heartbeat\n\n'), 12000)
    res.on('close', () => { clearInterval(ping); call.stop() })
  })
  // A failed renderer admission can be reported, never a successful execution.
  // Success comes exclusively from the host's queue and stream events.
  app.post('/api/voice/handoff-unconfirmed', (req, res) => {
    const parsed = z.object({ owner: z.string().uuid(), id: z.string().uuid() }).safeParse(req.body)
    if (!parsed.success) { res.sendStatus(400); return }
    const call = sessions.owner(parsed.data.owner)
    if (!call) { res.sendStatus(404); return }
    call.unconfirmed(parsed.data.id)
    res.json({ ok: true })
  })
  app.post('/api/voice/stop', (req, res) => {
    sessions.owner(req.body?.owner)?.stop()
    res.json({ ok: true })
  })
}
