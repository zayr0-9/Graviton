import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import { registerHostRuntimeRoutes } from '../routes/hostRuntimeRoutes.js'
import { getNativeClientFence, nativeClientHeader } from '../nativeClientFence.js'
import { resolveYggServerConfig } from '../serverConfig.js'
import { configureServerHost, resetServerHost, setServerInternalOrigin } from '../serverHost.js'

const fixture = vi.hoisted(() => {
  const values = new Map<string, unknown>()
  const snapshot = { status: 'ready', version: 1, userId: 'user', sessionId: 'session' }
  return { values, state: { codex: snapshot, user: { id: 'user' } }, check: vi.fn(async () => {}), unsubscribe: vi.fn() }
})
vi.mock('../auth/runtime.js', () => ({
  publicAuthState: () => fixture.state,
  getAuthManager: () => ({ check: fixture.check, subscribe: () => fixture.unsubscribe }),
  disconnectAuth: vi.fn(),
}))
vi.mock('../auth/codexUsage.js', () => ({ fetchOpenAIUsageStatus: async () => ({ type: 'unauthenticated' }) }))
vi.mock('../headlessServer/config/settingsStore.js', () => ({ getSettingsStore: () => ({ get: (k: string) => fixture.values.get(k), set: (k: string, v: unknown) => fixture.values.set(k, v) }) }))
let server: Server | undefined
afterEach(async () => {
  resetServerHost()
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined }
})
async function start() {
  const app = express(); app.use(express.json()); registerHostRuntimeRoutes(app)
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server!.once('listening', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}
describe('host public identity', () => {
  it('returns protocol/identity, no credential or migration endpoint', async () => {
    const origin = await start()
    const response = await fetch(`${origin}/api/host/runtime`)
    const data = await response.json()
    expect(data).toMatchObject({ protocol: 1, auth: { user: { id: 'user' } } })
    expect(data.epoch).toBeTypeOf('string')
    expect((await fetch(`${origin}/api/host/runtime`, { headers: { origin: 'null', 'sec-fetch-site': 'cross-site' } })).status).toBe(200)
    expect((await fetch(`${origin}/api/host/auth/codex/disconnect`, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
    expect((await fetch(`${origin}/api/host/auth/codex/disconnect`, { method: 'POST', headers: { origin: 'https://unrelated.example', 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
    expect((await fetch(`${origin}/api/host/auth/codex/disconnect`, { method: 'POST', body: 'form' })).status).toBe(415)
    // No account: local sign-in and logout routes are gone.
    expect((await fetch(`${origin}/api/host/auth/local`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
    expect((await fetch(`${origin}/api/host/auth/logout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
    expect(JSON.stringify(data)).not.toMatch(/accessToken|refreshToken/)
    expect((await fetch(`${origin}/api/host/auth/migrate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
  })
})

it('accepts fenced native cross-site fetches with absent/file/null Origin but rejects untrusted callers', async () => {
  const url = await start()
  for (const origin of [undefined, 'file://', 'null']) {
    const headers: Record<string, string> = { 'sec-fetch-site': 'cross-site', [nativeClientHeader]: getNativeClientFence() }
    if (origin) headers.origin = origin
    expect((await fetch(`${url}/api/host/runtime`, { headers })).status).toBe(200)
    expect((await fetch(`${url}/api/host/auth/check`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })).status).toBe(200) // Reached handler, not policy denial.
  }
  for (const fence of [undefined, 'forged']) {
    const headers: Record<string, string> = { 'sec-fetch-site': 'cross-site' }
    if (fence) headers[nativeClientHeader] = fence
    expect((await fetch(`${url}/api/host/runtime`, { headers })).status).toBe(403)
  }
})

it.each([
  ['127.0.0.1', 'loopback'],
  ['0.0.0.0', 'trusted-network-unprotected'],
  ['192.168.1.20', 'trusted-network-unprotected'],
])('reports runtime exposure from the bind host %s, not from permission to bind', async (bindHost, exposure) => {
  const url = await start()
  configureServerHost(resolveYggServerConfig({
    bindHost, allowNonLoopbackBind: true, dataDir: '.', tempDir: '.', resourcesDir: '.',
  }), {})
  setServerInternalOrigin(url)
  const data = await (await fetch(`${url}/api/host/runtime`)).json()
  expect(data.network).toEqual({ bindHost, port: Number(new URL(url).port), exposure, deviceAuthentication: false })
})

it('cannot change Claude Code hook permissions through HTTP, even with valid revisions', async () => {
  const origin = await start()
  const url = `${origin}/api/host/execution-preferences`
  const snapshot = await (await fetch(url)).json()
  for (const withFence of [false, true]) {
    const response = await fetch(url, { method: 'PATCH',
      headers: { 'content-type': 'application/json', ...(withFence ? { [nativeClientHeader]: getNativeClientFence() } : {}) },
      body: JSON.stringify({ hostId: snapshot.hostId, epoch: snapshot.epoch, expectedRevision: snapshot.revision, patch: { allowClaudeNativeHooks: true } }) })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('desktop Settings') })
  }
  expect(await (await fetch(url)).json()).toMatchObject({ values: { allowClaudeNativeHooks: false } })
})

it('does not accept external opt-in to writable Claude jobs or cross-provider routing', async () => {
  const url = `${await start()}/api/host/execution-preferences`
  const snapshot = await (await fetch(url)).json()
  for (const patch of [{ allowClaudeAgent: true }, { selectionMode: 'model_managed' }, { exclusions: [{ provider: 'zai', model: null }] }]) {
    const response = await fetch(url, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: snapshot.hostId, epoch: snapshot.epoch, expectedRevision: snapshot.revision,
        patch: { subagent: { ...snapshot.values.subagent, ...patch } } }) })
    expect(response.status).toBe(403)
  }
})
