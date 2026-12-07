import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderModelCatalog, ProviderModelsResponse } from '../../../../../shared/providerModels'
import { resolveRegistryProvider } from '../../../../../shared/providerModels'
import type { Model } from './chatTypes'
import { findModelByIdentity, getStoredCatalogSelectionName, reloadProviderModels, resolveCatalogModelSelection, saveCatalogSelection } from './providerModelsClient'
import { localApi } from '../../utils/api'

vi.mock('../../utils/api', () => ({ localApi: { get: vi.fn() } }))

const older = { id: 'gpt-6-sol', name: 'GPT-6-Sol', displayName: 'Work' } as Model
const newer = { id: 'gpt-new', name: 'gpt-new', displayName: 'New model' } as Model
const catalog: ProviderModelCatalog = { models: [older, newer], defaultModel: newer.id }
const snapshot = { providers: { openaichatgpt: catalog }, warning: null } as ProviderModelsResponse

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals() })

describe('provider models client', () => {
  it('matches stored identities without treating an edited label as a model key', () => {
    expect(resolveCatalogModelSelection(catalog, older.name)).toMatchObject({ default: newer, selected: older })
    expect(resolveCatalogModelSelection(catalog, older.id).selected).toBe(older)
    expect(resolveCatalogModelSelection(catalog, older.displayName).selected).toBe(newer)
    expect(findModelByIdentity([newer], older.name)).toBeUndefined()
  })

  it('maps only static providers, preserving existing picker aliases', () => {
    expect(resolveRegistryProvider('OpenAI (ChatGPT)')).toBe('openaichatgpt')
    expect(resolveRegistryProvider('Z.AI / GLM')).toBe('zai')
    expect(resolveRegistryProvider('amazon/bedrock')).toBe('bedrock')
    for (const live of ['Claude Code', 'OpenRouter BYOK', 'LM Studio']) expect(resolveRegistryProvider(live)).toBeNull()
  })

  it('keeps per-provider picks without modifying the legacy preference used by live providers', () => {
    const storage = new Map([['selectedModel', JSON.stringify({ name: older.name })]])
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) })
    expect(getStoredCatalogSelectionName('openaichatgpt')).toBe(older.name)
    saveCatalogSelection('openaichatgpt', newer)
    saveCatalogSelection('zai', { id: 'glm-5.1', name: 'glm-5.1' } as Model)
    expect(getStoredCatalogSelectionName('openaichatgpt')).toBe(newer.id)
    expect(getStoredCatalogSelectionName('zai')).toBe('glm-5.1')
    expect(JSON.parse(storage.get('selectedModel')!)).toEqual({ name: older.name })
  })

  it('reloads existing static keys from a single host response and leaves live models alone', async () => {
    const queryClient = new QueryClient()
    const chatgpt = ['models', 'OpenAI (ChatGPT)']
    const live = ['models', 'LM Studio']
    const previous = { models: [older], default: older, selected: older }
    queryClient.setQueryData(chatgpt, previous)
    queryClient.setQueryData(live, previous)
    vi.stubGlobal('localStorage', { getItem: () => null })
    vi.mocked(localApi.get).mockResolvedValue(snapshot)
    expect(await reloadProviderModels(queryClient)).toBe(snapshot)
    expect(queryClient.getQueryData(chatgpt)).toEqual({ models: catalog.models, default: newer, selected: newer })
    expect(queryClient.getQueryData(live)).toBe(previous)
    expect(localApi.get).toHaveBeenCalledOnce()
    queryClient.clear()
  })

  it('does not discard the cache if the host refresh fails', async () => {
    const queryClient = new QueryClient()
    const key = ['models', 'OpenAI (ChatGPT)']
    queryClient.setQueryData(key, { models: [older], default: older, selected: older })
    vi.mocked(localApi.get).mockRejectedValue(new Error('Host unavailable'))
    await expect(reloadProviderModels(queryClient)).rejects.toThrow('Host unavailable')
    expect(queryClient.getQueryData(key)).toMatchObject({ selected: older })
    queryClient.clear()
  })
})
