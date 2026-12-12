export function isOpenAIChatGPTProviderName(providerName: unknown): boolean {
  if (typeof providerName !== 'string') return false
  const normalized = providerName.trim().toLowerCase().replace(/\s+/g, '')
  return normalized === 'openai' || normalized === 'openaichatgpt' || normalized === 'openai(chatgpt)'
}

export function normalizeOpenAIChatGPTModel(model: string): string {
  // Normalize display labels without substituting a different model.
  return (model || '').trim().replace(/^openaichatgpt\//i, '').toLowerCase().replace(/\s+/g, '-')
}

// Exact model IDs advertising Max in the signed-in Codex model catalog. Legacy
// and unknown models keep their existing ceiling until support is confirmed.
const MAX_REASONING_MODELS = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
])

export function supportsOpenAIChatGPTMaxReasoning(model: string | null | undefined): boolean {
  return model != null && MAX_REASONING_MODELS.has(normalizeOpenAIChatGPTModel(model))
}
