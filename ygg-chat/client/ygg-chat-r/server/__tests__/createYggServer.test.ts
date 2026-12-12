import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createYggServer } from '../createYggServer.js'
import type { YggHostCapabilities } from '../hostCapabilities.js'
import { startLocalServer } from '../localServer.js'
import { createProviderModelRegistry } from '../providerModelRegistry.js'
import { resolveYggServerConfig } from '../serverConfig.js'

vi.mock('../localServer.js', () => ({ app: {}, startLocalServer: vi.fn(), stopLocalServer: vi.fn(async () => {}) }))
vi.mock('../headlessServer/services/headlessSystemPrompt.js', () => ({ assertHeadlessPromptsAvailable: vi.fn() }))

const capabilities: YggHostCapabilities = {
  configStore: { get: () => undefined, set: () => {}, delete: () => {} },
  secretStore: { getSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {} },
  toolSandbox: null,
}

let dataDir: string
let overridesFile: string
let handle: Awaited<ReturnType<typeof createYggServer>> | undefined

async function startHost() {
  const config = resolveYggServerConfig({ dataDir, tempDir: dataDir, resourcesDir: dataDir, toolRuntime: { mode: 'local' } })
  handle = await createYggServer(config, capabilities)
  return handle
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'graviton-startup-'))
  overridesFile = path.join(dataDir, '.ygg', 'provider-models.json')
  vi.mocked(startLocalServer).mockReset().mockResolvedValue({
    port: 3002, host: '127.0.0.1', url: 'http://127.0.0.1:3002', dbPath: path.join(dataDir, 'local-sync.db'),
  })
})

afterEach(async () => {
  await handle?.close()
  handle = undefined
  vi.restoreAllMocks()
  await rm(dataDir, { recursive: true, force: true })
})

describe('host startup provider model overrides', () => {
  it('creates an empty overrides file before starting the local server', async () => {
    vi.mocked(startLocalServer).mockImplementationOnce(async () => {
      expect(JSON.parse(await readFile(overridesFile, 'utf8'))).toEqual({ version: 1, providers: {} })
      return { port: 3002, host: '127.0.0.1', url: 'http://127.0.0.1:3002', dbPath: path.join(dataDir, 'local-sync.db') }
    })
    expect((await startHost()).ready).toBe(true)
    expect(startLocalServer).toHaveBeenCalledOnce()
  })

  it('preserves existing overrides exactly', async () => {
    const contents = '{"version":1,"providers":{"openaichatgpt":{"models":[{"id":"gpt-custom"}]}}}\n'
    await mkdir(path.dirname(overridesFile))
    await writeFile(overridesFile, contents)

    expect((await startHost()).ready).toBe(true)
    expect(await readFile(overridesFile, 'utf8')).toBe(contents)
    const { providers, warning } = await createProviderModelRegistry(dataDir).read()
    expect(warning).toBeNull()
    expect(providers.openaichatgpt.models).toContainEqual(expect.objectContaining({ id: 'gpt-custom' }))
  })

  it('keeps startup available with bundled models if the overrides path is unusable', async () => {
    await mkdir(overridesFile, { recursive: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect((await startHost()).ready).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not initialize the provider model overrides file'))
    const { providers, warning } = await createProviderModelRegistry(dataDir).read()
    expect(warning).toBe('The model overrides must be a regular JSON file.')
    expect(providers.openaichatgpt.defaultModel).toBe('gpt-6-sol')
  })
})
