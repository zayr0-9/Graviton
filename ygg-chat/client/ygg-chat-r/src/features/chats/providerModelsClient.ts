import { resolveRegistryProvider, type ProviderModelCatalog, type ProviderModelsResponse, type RegistryProvider } from '../../../../../shared/providerModels'
import type { QueryClient } from '@tanstack/react-query'
import type { Model } from './chatTypes'
import { localApi } from '../../utils/api'

export function fetchProviderModels(signal?: AbortSignal): Promise<ProviderModelsResponse> {
  return localApi.get<ProviderModelsResponse>('/host/provider-models', { signal, cache: 'no-store' })
}

const catalogSelectionKey = (provider: RegistryProvider) => `selectedModel:${provider}`

export function saveCatalogSelection(provider: RegistryProvider, model: Model): void {
  localStorage.setItem(catalogSelectionKey(provider), model.id || model.name)
}

export function getStoredCatalogSelectionName(provider: RegistryProvider): string | null {
  try {
    const stored = localStorage.getItem(catalogSelectionKey(provider))
    if (stored) return stored
    const value = JSON.parse(localStorage.getItem('selectedModel') ?? 'null')?.name
    return typeof value === 'string' ? value : null
  } catch { return null }
}

export function findModelByIdentity(models: Model[], name: string | null | undefined): Model | undefined {
  return models.find(model => model.id === name || model.name === name)
}

export function resolveCatalogModelSelection(catalog: ProviderModelCatalog, selectedName?: string | null) {
  const { models } = catalog
  const defaultModel = models.find(model => model.id === catalog.defaultModel)
  if (!defaultModel) throw new Error('The host returned a model catalog without a visible default.')
  return { models, default: defaultModel, selected: findModelByIdentity(models, selectedName) ?? defaultModel }
}

/** Explicit reload updates every cached static provider in the current renderer. */
export async function reloadProviderModels(queryClient: QueryClient): Promise<ProviderModelsResponse> {
  const filter = { predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === 'models' && typeof queryKey[1] === 'string' && Boolean(resolveRegistryProvider(queryKey[1])) }
  const snapshot = await fetchProviderModels()
  await queryClient.cancelQueries(filter)
  // The selected field may reflect the former default; only an explicit stored preference wins.
  for (const [key] of queryClient.getQueriesData(filter)) {
    const provider = resolveRegistryProvider(key[1] as string)
    if (provider) queryClient.setQueryData(key, resolveCatalogModelSelection(snapshot.providers[provider], getStoredCatalogSelectionName(provider)))
  }
  return snapshot
}
