import express from 'express'
import type { Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const auth = vi.hoisted(() => ({ generation: 0, sessionId: null as string | null, accept: vi.fn() }))
vi.mock('../../../auth/runtime.js', () => ({
  getAuthManager: () => ({ generation: () => auth.generation, snapshot: () => ({ slot: 'codex', status: auth.sessionId ? 'ready' : 'signed_out', sessionId: auth.sessionId, email: 'test@example.com' }) }),
  acceptCodexSession: (tokens: unknown) => { auth.accept(tokens); auth.generation++; auth.sessionId = 'new-session' },
}))
import { registerOpenAiOAuthRoutes, stopOpenAiOAuth } from '../../../routes/managedOAuthRoutes.js'
import { createProviderModelRegistry, ensureProviderModelsFile } from '../../../providerModelRegistry.js'
import { registerProviderModelRoutes } from '../../../routes/providerModelRoutes.js'
import { registerProviderAuthRoutes } from '../providerAuthRoutes.js'
import { ProviderTokenStore } from '../../providers/tokenStore.js'
let server: Server
let dataDir: string
let base: string
const nativeFetch = globalThis.fetch
const post = (path: string, body: unknown) => nativeFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
beforeEach(async () => {
  auth.generation = 0; auth.sessionId = null; auth.accept.mockClear()
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-model-routes-'))
  const registry = createProviderModelRegistry(dataDir)
  const app = express(); app.use(express.json()); registerOpenAiOAuthRoutes(app, registry)
  registerProviderModelRoutes(app, registry)
  registerProviderAuthRoutes(app, { tokenStore: new ProviderTokenStore(), providerModels: registry })
  server = app.listen(0); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  vi.restoreAllMocks(); stopOpenAiOAuth(); await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(dataDir, { recursive: true, force: true })
})
describe('server-owned Codex login', () => {
  it('commits tokens only on server and returns a token-free completion snapshot', async () => {
    const start = await (await post('/api/openai/auth/start', {})).json() as any
    const access = `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } })).toString('base64url')}.s`
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ access_token: access, refresh_token: 'secret-refresh', expires_in: 3600 })))
    expect((await post('/api/openai/auth/exchange', { state: start.state, code: 'code' })).status).toBe(200)
    const result = await (await post('/api/openai/auth/complete', { state: start.state })).json() as any
    expect(result.success).toBe(true)
    expect(JSON.stringify(result)).not.toContain('secret-refresh')
    expect(JSON.stringify(result)).not.toContain('accessToken')
    expect(auth.accept).toHaveBeenCalledTimes(1)
    auth.sessionId = null; auth.generation++
    expect((await post('/api/openai/auth/complete', { state: start.state })).status).toBe(409)
  })
  it('rejects unknown callback state and removed raw refresh endpoint', async () => {
    expect((await post('/api/openai/auth/exchange', { state: 'unknown', code: 'code' })).status).toBe(400)
    expect((await post('/api/openai/auth/refresh', { refreshToken: 'secret' })).status).toBe(410)
    expect(auth.accept).not.toHaveBeenCalled()
  })
})

describe('ChatGPT model catalog', () => {
  it('lists the supported models in picker order without the GPT-5.5 family', async () => {
    const response = await nativeFetch(`${base}/api/openai/models`)
    expect(response.status).toBe(200)
    const { models } = await response.json() as { models: { id: string }[] }
    expect(models.map(model => model.id)).toEqual([
      'gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.6-terra',
    ])
  })
})

it('shares overrides and last valid data across new and compatible model discovery routes', async () => {
  const file = await ensureProviderModelsFile(dataDir)
  await writeFile(file, JSON.stringify({ version: 1, providers: { openaichatgpt: {
    models: [{ id: 'gpt-fixture', label: 'Fixture model' }], hidden: ['gpt-6-sol'], defaultModel: 'gpt-fixture',
  }, zai: { hidden: ['glm-5.1'] } } }))
  const get = async (route: string) => {
    const response = await nativeFetch(`${base}${route}`)
    expect(response.status).toBe(200)
    return response.json()
  }
  const catalog = await get('/api/host/provider-models')
  const legacy = await get('/api/openai/models')
  const summary = await get('/api/provider-auth/models')
  expect(catalog.warning).toBeNull()
  expect(catalog.providers.openaichatgpt.defaultModel).toBe('gpt-fixture')
  expect(legacy.models.at(-1)).toMatchObject({ id: 'gpt-fixture', name: 'gpt-fixture', displayName: 'Fixture model' })
  expect(legacy.models.every((model: any) => model.name === model.id)).toBe(true)
  expect(legacy.models.map((model: any) => model.id)).not.toContain('gpt-6-sol')
  expect(summary.providers.find((provider: any) => provider.name === 'openaichatgpt').models).toEqual(legacy.models.map((model: any) => model.id))
  expect(summary.providers.find((provider: any) => provider.name === 'zai').models).toEqual(['glm-4.6'])
  await writeFile(file, '{invalid')
  expect(await get('/api/openai/models')).toEqual(legacy)
  const invalid = await get('/api/host/provider-models')
  expect(invalid.warning).toContain('not valid JSON')
  expect(invalid.providers).toEqual(catalog.providers)
  expect(JSON.stringify(invalid)).not.toContain(dataDir)
})
