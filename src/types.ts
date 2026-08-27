/**
 * Browser-safe payload types and the session-event augmentation for the
 * self-healing fallback plugin. Everything here is serializable: the durable
 * `llm/fallback` event rides the session log and must render remotely without
 * loading the policy runtime.
 * @module @deepseek-ai/dsh-llm-fallback/types
 */

import type { LlmFailure } from '@deepseek-ai/dsh-llm/types'

/** One fallback target: a registered route, a model on it, and its effort. */
export interface FallbackTargetConfig {
  /** Provider route that must have a registered adapter when the heal fires. */
  provider: string
  /** Model id interpreted by that provider's adapter. */
  model: string
  /**
   * Effort sent with requests on the fallback model; absent clears any
   * inherited effort, restoring the fallback model's provider/default
   * behavior — the same semantics the runtime model picker applies. A plain
   * literal union: configuration is data, and the wire-facing branded id is
   * attached at the request seam.
   */
  reasoningEffort?: 'off' | 'low' | 'high' | 'max'
}

/** One healing chain: the route to watch and the ordered fallbacks to try. */
export interface FallbackChainConfig {
  /**
   * The watched route. `model` absent watches every model on the provider
   * route; present, it watches exactly that model.
   */
  primary: { provider: string; model?: string }
  /** Ordered fallback targets; the first live entry that has not been tried heals. */
  fallbacks: FallbackTargetConfig[]
}

/** Plugin configuration: the settings document and composition entry shape. */
export interface LlmFallbackConfig {
  /** Healing chains; an empty list keeps the plugin mounted but dormant. */
  chains: FallbackChainConfig[]
  /** Failure codes that trigger a heal; anything else delegates downstream. */
  healOn: string[]
  /**
   * Whether a heal persists for the agent's remaining life (`true`) or is
   * cleared when the turn that healed closes (`false`).
   */
  sticky: boolean
}

/** Durable, non-surface record of one model-request heal. */
export interface LlmFallbackEventData {
  /** Turn whose failed request triggered the heal. */
  turn: number
  /** Step containing the failed request attempt. */
  step: number
  /** 1-based position, in the chain, of the fallback this heal selected. */
  attempt: number
  /** The sticky semantics in force when the heal was decided. */
  sticky: boolean
  /** The full failure facts that triggered the heal. */
  failure: LlmFailure
  /** The failed request's route and model, as recorded by its request header. */
  from: { provider: string; model?: string }
  /** The fallback the next attempt is re-bound to. */
  to: FallbackTargetConfig
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Durable, non-surface record of one self-healing model fallback. */
    'llm/fallback': LlmFallbackEventData
  }
}
