import { constants } from 'node:fs'
import { lstat, mkdir, open, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { BaseModel } from '../../../shared/types.js'
import { REGISTRY_PROVIDERS, type ProviderModelCatalog, type ProviderModelsResponse, type RegistryProvider } from '../../../shared/providerModels.js'
import { resolveOpenAIChatGPTContextLength } from './headlessServer/providers/openaiChatgptProvider.js'
import bundled from './providerModels.defaults.json'

const FILE_NAME = 'provider-models.json'
const MAX_FILE_BYTES = 256 * 1024
const MAX_OVERRIDES_PER_PROVIDER = 256
const modelId = z.string().max(512).regex(/^[a-z0-9][a-z0-9._:/-]*$/i)
const modelOverride = z.strictObject({
  id: modelId,
  label: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().min(1).max(600).optional(),
})
const providerOverride = z.strictObject({
  models: z.array(modelOverride).max(MAX_OVERRIDES_PER_PROVIDER).optional(),
  hidden: z.array(modelId).max(MAX_OVERRIDES_PER_PROVIDER).optional(),
  defaultModel: modelId.optional(),
})
const overridesSchema = z.strictObject({
  version: z.literal(1),
  providers: z.partialRecord(z.enum(REGISTRY_PROVIDERS), providerOverride),
})
type Overrides = z.infer<typeof overridesSchema>['providers']
type Catalog = ProviderModelsResponse['providers']

interface BundledProvider {
  version?: string
  contextLength?: number
  maxCompletionTokens?: number
  outputTokenLimit?: number
  thinking?: boolean
  supportsImages?: boolean
  supportsStructuredOutputs?: boolean
  models: { id: string; name?: string; description?: string }[]
}

function resolveCatalog(overrides: Overrides): Catalog {
  function resolveProvider(provider: RegistryProvider): ProviderModelCatalog {
    const defaults: BundledProvider = bundled[provider]
    const override = overrides[provider]
    const contextLength = defaults.contextLength ?? 4096
    const supportsImages = defaults.supportsImages ?? false
    const entries = new Map<string, BaseModel>(defaults.models.map(entry => [entry.id, makeModel(entry)]))
    function makeModel({ id, name = id, description = `${id} model` }: BundledProvider['models'][number]): BaseModel {
      return {
        id, name, displayName: name, description, version: defaults.version ?? '1.0.0',
        contextLength, inputTokenLimit: contextLength,
        maxCompletionTokens: defaults.maxCompletionTokens ?? 2048, outputTokenLimit: defaults.outputTokenLimit ?? 2048,
        promptCost: 0, completionCost: 0, requestCost: 0,
        thinking: defaults.thinking ?? false, supportsImages, supportsWebSearch: false,
        supportsStructuredOutputs: defaults.supportsStructuredOutputs ?? false,
        inputModalities: supportsImages ? ['text', 'image'] : ['text'], outputModalities: ['text'],
        defaultTemperature: null, defaultTopP: null, defaultFrequencyPenalty: null, topProviderContextLength: null,
      }
    }

    const seen = new Set<string>()
    for (const entry of override?.models ?? []) {
      if (seen.has(entry.id)) throw new RegistryError(`${provider}: duplicate model ID in models.`)
      if (provider === 'openaichatgpt' && !/^[a-z0-9][a-z0-9._-]*$/.test(entry.id)) {
        throw new RegistryError(`${provider}: use a lowercase model ID without a provider prefix.`)
      }
      seen.add(entry.id)
      const model = entries.get(entry.id) ?? makeModel(entry)
      entries.set(entry.id, {
        ...model, displayName: entry.label ?? model.displayName, description: entry.description ?? model.description,
      })
    }

    const hidden = new Set(override?.hidden)
    const models = [...entries.values()].filter(model => !hidden.has(model.id))
    if (!models.length) throw new RegistryError(`${provider}: at least one model must remain visible.`)
    const defaultModel = override?.defaultModel ?? models[0].id
    if (!models.some(model => model.id === defaultModel)) {
      throw new RegistryError(`${provider}: defaultModel must be a visible model ID.`)
    }
    return { models, defaultModel }
  }

  return {
    openaichatgpt: resolveProvider('openaichatgpt'),
    zai: resolveProvider('zai'),
    deepseek: resolveProvider('deepseek'),
    bedrock: resolveProvider('bedrock'),
  }
}

class RegistryError extends Error {}
const bundledCatalog = resolveCatalog({})

async function readOverrides(file: string): Promise<Overrides> {
  const info = await lstat(file)
  if (!info.isFile()) throw new RegistryError('The model overrides must be a regular JSON file.')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  let value: unknown
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new RegistryError('The model overrides must be a regular JSON file.')
    if (stat.size > MAX_FILE_BYTES) throw new RegistryError('The model overrides exceed 256 KiB.')
    const bytes = Buffer.alloc(stat.size + 1)
    let count = 0
    while (count < bytes.length) {
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count)
      if (!bytesRead) break
      count += bytesRead
    }
    if (count !== stat.size) throw new RegistryError('The model overrides changed while being read. Reload models to retry.')
    try { value = JSON.parse(bytes.toString('utf8', 0, count).replace(/^\uFEFF/, '')) }
    catch { throw new RegistryError('The model overrides are not valid JSON.') }
  } finally {
    await handle.close()
  }
  const result = overridesSchema.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    const safeParts = ['version', 'providers', ...REGISTRY_PROVIDERS, 'models', 'hidden', 'defaultModel', 'id', 'label', 'description']
    const location = issue.path.map(part => typeof part === 'number' || safeParts.includes(String(part)) ? part : '?').join('.')
    throw new RegistryError(`Invalid model overrides${location ? ` at ${location}` : ''}. Check the version, provider names and supported fields.`)
  }
  return result.data.providers
}

const getFilePath = (dataDir: string) => path.join(dataDir, '.ygg', FILE_NAME)

/** Initialize at host startup or when opening the file; never overwrite an existing file. */
export async function ensureProviderModelsFile(dataDir: string): Promise<string> {
  const file = getFilePath(dataDir)
  const folder = path.dirname(file)
  await mkdir(folder).catch(error => { if (error?.code !== 'EEXIST') throw error })
  if (!(await lstat(folder)).isDirectory()) throw new Error('The .ygg folder is not a regular directory.')
  await writeFile(file, '{\n  "version": 1,\n  "providers": {}\n}\n', { flag: 'wx', mode: 0o600 })
    .catch(error => { if (error?.code !== 'EEXIST') throw error })
  if (!(await lstat(file)).isFile()) throw new Error('The model overrides must be a regular JSON file.')
  return file
}

export interface ProviderModelRegistry {
  read(): Promise<ProviderModelsResponse>
}

export function createProviderModelRegistry(dataDir?: string): ProviderModelRegistry {
  let catalog = bundledCatalog
  let pending: Promise<ProviderModelsResponse> | undefined

  async function read(): Promise<ProviderModelsResponse> {
    let warning: string | null = null
    if (dataDir) {
      const file = getFilePath(dataDir)
      try {
        // Do not follow a symlink out of the managed data folder.
        if (!(await lstat(path.dirname(file))).isDirectory()) throw new RegistryError('The .ygg folder is not a regular directory.')
        catalog = resolveCatalog(await readOverrides(file))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') catalog = bundledCatalog
        else warning = error instanceof RegistryError ? error.message : 'Could not read the model overrides file.'
      }
    }
    // ChatGPT's global context setting remains authoritative, even on invalid catalog edits.
    const contextLength = resolveOpenAIChatGPTContextLength()
    return { providers: {
      ...catalog,
      openaichatgpt: { ...catalog.openaichatgpt, models: catalog.openaichatgpt.models.map(model => ({
        ...model, contextLength, inputTokenLimit: contextLength,
      })) },
    }, warning }
  }

  return { read: () => pending ??= read().finally(() => { pending = undefined }) }
}
