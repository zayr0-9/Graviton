import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProviderModelRegistry, ensureProviderModelsFile } from '../providerModelRegistry.js'

let root: string
let file: string
const save = (providers: Record<string, unknown>) => writeFile(file, JSON.stringify({ version: 1, providers }))

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'graviton-provider-models-'))
  file = path.join(root, '.ygg', 'provider-models.json')
  vi.stubEnv('YGG_OPENAI_CHATGPT_MAX_CONTEXT_TOKENS', undefined)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe('provider model registry', () => {
  it('uses bundled lists without writing any files; ChatGPT has no GPT-5.5 models', async () => {
    const { providers, warning } = await createProviderModelRegistry(root).read()
    expect(warning).toBeNull()
    expect(providers.openaichatgpt.models.map(model => model.id)).toEqual([
      'gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.6-terra',
    ])
    expect(providers.openaichatgpt.defaultModel).toBe('gpt-6-sol')
    expect(providers.openaichatgpt.models.find(model => model.id === 'gpt-6.3-astra')?.displayName).toBe('GPT-6.3-Astra')
    expect(providers.openaichatgpt.models[0]).toMatchObject({ name: 'GPT-6-Sol', contextLength: 258000, supportsImages: true })
    expect(providers.zai).toMatchObject({ defaultModel: 'glm-5.1', models: [{ id: 'glm-5.1' }, { id: 'glm-4.6' }] })
    expect(providers.deepseek.models[0]).toMatchObject({ id: 'deepseek-flash', supportsImages: false, contextLength: 1048576 })
    expect(providers.bedrock.models).toHaveLength(4)
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('adds, hides, relabels, and sets a default without changing stable ChatGPT names or context ownership', async () => {
    await ensureProviderModelsFile(root)
    await save({ openaichatgpt: {
      models: [{ id: 'gpt-6-sol', label: 'Work', description: 'My label and description' }, { id: 'gpt-custom', label: 'Custom' }],
      hidden: ['gpt-6-luna', 'not-in-this-release'], defaultModel: 'gpt-custom',
    } })
    vi.stubEnv('YGG_OPENAI_CHATGPT_MAX_CONTEXT_TOKENS', '96000')
    const { providers, warning } = await createProviderModelRegistry(root).read()
    const catalog = providers.openaichatgpt
    expect(warning).toBeNull()
    expect(catalog.defaultModel).toBe('gpt-custom')
    expect(catalog.models[0]).toMatchObject({ id: 'gpt-6-sol', name: 'GPT-6-Sol', displayName: 'Work', description: 'My label and description', contextLength: 96000, inputTokenLimit: 96000 })
    expect(catalog.models.at(-1)).toMatchObject({ id: 'gpt-custom', name: 'gpt-custom', displayName: 'Custom' })
    expect(catalog.models.map(model => model.id)).not.toContain('gpt-6-luna')
    expect(providers.deepseek.defaultModel).toBe('deepseek-flash')
  })

  it('reads disk edits, retains the last valid catalog on errors, and restores defaults when removed', async () => {
    const registry = createProviderModelRegistry(root)
    await ensureProviderModelsFile(root)
    await save({ zai: { hidden: ['glm-5.1'] } })
    expect((await registry.read()).providers.zai.defaultModel).toBe('glm-4.6')
    await writeFile(file, '{broken private contents')
    const invalid = await registry.read()
    expect(invalid.warning).toBe('The model overrides are not valid JSON.')
    expect(invalid.providers.zai.defaultModel).toBe('glm-4.6')
    expect((await createProviderModelRegistry(root).read()).providers.zai.defaultModel).toBe('glm-5.1')
    await save({ zai: { defaultModel: 'glm-4.6' } })
    expect(await registry.read()).toMatchObject({ warning: null, providers: { zai: { defaultModel: 'glm-4.6' } } })
    await rm(file)
    expect(await registry.read()).toMatchObject({ warning: null, providers: { zai: { defaultModel: 'glm-5.1' } } })
  })

  it.each([
    { zai: { defaultModel: 'glm-5.1', hidden: ['glm-5.1'] } },
    { zai: { hidden: ['glm-5.1', 'glm-4.6'] } },
    { zai: { models: [{ id: 'glm-5.1' }, { id: 'glm-5.1' }] } },
    { zai: { models: [{ id: 'not a model' }] } },
    { zai: { baseUrl: 'https://example.com' } },
    { openaichatgpt: { models: [{ id: 'openaichatgpt/gpt-custom' }] } },
    { openrouterbyok: {} },
  ])('rejects invalid provider overrides atomically (%j)', async providers => {
    const registry = createProviderModelRegistry(root)
    await ensureProviderModelsFile(root)
    await save(providers)
    const invalid = await registry.read()
    expect(invalid.warning).toBeTruthy()
    expect(invalid.providers.zai.defaultModel).toBe('glm-5.1')
    expect(invalid.providers.openaichatgpt.defaultModel).toBe('gpt-6-sol')
  })

  it('rejects an unsupported version and oversized files without replacing user edits on open', async () => {
    expect(await ensureProviderModelsFile(root)).toBe(file)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, providers: {} })
    const text = '{"version":2,"providers":{}}'
    await writeFile(file, text)
    expect(await ensureProviderModelsFile(root)).toBe(file)
    expect(await readFile(file, 'utf8')).toBe(text)
    const registry = createProviderModelRegistry(root)
    expect((await registry.read()).warning).toContain('version')
    await writeFile(file, ' '.repeat(256 * 1024 + 1))
    expect((await registry.read()).warning).toContain('256 KiB')
  })

  it.skipIf(process.platform === 'win32')('does not read or open a symlink as user configuration', async () => {
    await mkdir(path.dirname(file))
    const target = path.join(root, 'other.json')
    await writeFile(target, '{"version":1,"providers":{"zai":{"hidden":["glm-5.1"]}}}')
    await symlink(target, file)
    expect(await createProviderModelRegistry(root).read()).toMatchObject({
      warning: 'The model overrides must be a regular JSON file.', providers: { zai: { defaultModel: 'glm-5.1' } },
    })
    await expect(ensureProviderModelsFile(root)).rejects.toThrow('regular JSON file')
  })
})
