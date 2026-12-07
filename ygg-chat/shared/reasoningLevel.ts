import { isOpenAIChatGPTProviderName, supportsOpenAIChatGPTMaxReasoning } from './openAIChatGPT.js'

/**
 * A branch's chosen reasoning level, recorded as `meta.reasoningLevel` on the rows a run
 * persists. It is the user's choice for the branch, kept even while the selected model
 * cannot think, so switching back to a thinking model restores it.
 */
export const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]
export type ReasoningEffort = Exclude<ReasoningLevel, 'off'>

export const isReasoningLevel = (value: unknown): value is ReasoningLevel =>
  typeof value === 'string' && (REASONING_LEVELS as readonly string[]).includes(value)

export const allowsMaxReasoning = (provider: string | null | undefined, model: string | null | undefined): boolean =>
  isOpenAIChatGPTProviderName(provider) && supportsOpenAIChatGPTMaxReasoning(model)

/** Apply a model's Max availability without changing the saved branch choice. */
export const limitReasoningEffort = (effort: ReasoningEffort, allowMax: boolean): ReasoningEffort =>
  effort === 'max' && !allowMax ? 'xhigh' : effort
