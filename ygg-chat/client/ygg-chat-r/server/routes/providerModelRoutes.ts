import type { Express } from 'express'
import type { ProviderModelRegistry } from '../providerModelRegistry.js'

/** Mounted after the shared /api/host policy. The public projection contains no paths. */
export function registerProviderModelRoutes(app: Express, registry: ProviderModelRegistry): void {
  app.get('/api/host/provider-models', async (_req, res) => {
    res.json(await registry.read())
  })
}
