/**
 * Self-healing cross-provider model fallback on the agent loop's request
 * recovery extension point. When a model request fails with a healable code
 * and in-place retries are exhausted, the next fallback in the chain is
 * selected and the retry turn is re-bound to it through the same
 * `agent/request` waterfall the runtime model picker uses.
 *
 * Recovery policies compose by waterfall order: mounted after
 * `@deepseek-ai/dsh-llm-retry`, this plugin only sees failures that policy
 * delegated — a spent retry budget, an unretryable code, or an over-cap
 * provider delay — so in-place retries always run first. An `always`-mode
 * primary is respected by delegation: it never settles on this plugin, so
 * chains should watch routes with normal-mode policies.
 *
 * Every decision is durable: a non-surface `llm/fallback` event records the
 * failed route, the failure facts, and the selected fallback before the retry
 * turn opens, so a remote renderer can surface the heal without loading this
 * runtime.
 * @module @deepseek-ai/dsh-llm-fallback
 */

import type { Context, Events } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { FallbackChainConfig, FallbackTargetConfig, LlmFallbackConfig, LlmFallbackEventData } from './types.ts'

export type { FallbackChainConfig, FallbackTargetConfig, LlmFallbackConfig, LlmFallbackEventData } from './types.ts'

export const name = 'llm-fallback'

/** No service is required at mount; the llm registry is consulted per event when present. */
export const inject: readonly string[] = []

/** Failure codes that self-heal by default: transient upstream trouble and model-specific refusals. */
export const DEFAULT_HEAL_ON: readonly string[] = [
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'RATE_LIMIT',
  'EMPTY_RESPONSE',
  'INVALID_REQUEST',
]

const REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const

const targetSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.union([...REASONING_EFFORTS]),
})

const chainSchema = z.object({
  primary: z.object({
    provider: z.string().required(),
    model: z.string(),
  }),
  fallbacks: z.array(targetSchema).required(),
})

/** Runtime schema for {@link LlmFallbackConfig}, shared by the entry config and the settings section. */
export const Config = z.object({
  chains: z.array(chainSchema).default([]),
  healOn: z.array(z.string().required()).default([...DEFAULT_HEAL_ON]),
  sticky: z.boolean().default(true),
})

const NS = settingsNamespace('llm-fallback')

/** Reject a chain the plugin could not honor, naming the offending entry. */
export function assertValid(config: LlmFallbackConfig): void {
  config.chains.forEach((chain, chainIndex) => {
    const at = (detail: string): never => {
      throw new Error(`llm-fallback: chain[${chainIndex}] ${detail}`)
    }
    if (chain.primary.provider.length === 0) at('has an empty primary provider')
    if (chain.primary.model !== undefined && chain.primary.model.length === 0) {
      at('has an empty primary model; omit the field to watch every model on the route')
    }
    if (chain.fallbacks.length === 0) at('has no fallbacks; add at least one target or remove the chain')
    const seen = new Set<string>()
    chain.fallbacks.forEach((fallback, fallbackIndex) => {
      const where = `fallbacks[${fallbackIndex}]`
      if (fallback.provider.length === 0) at(`has ${where} with an empty provider`)
      if (fallback.model.length === 0) at(`has ${where} with an empty model`)
      const key = `${fallback.provider}::${fallback.model}`
      if (seen.has(key)) at(`names ${where} (${key}) more than once`)
      seen.add(key)
      if (chain.primary.model !== undefined
        && chain.primary.provider === fallback.provider
        && chain.primary.model === fallback.model) {
        at(`has ${where} (${key}) equal to its own primary`)
      }
    })
  })
  if (config.healOn.some(code => code.length === 0)) {
    throw new Error('llm-fallback: healOn has an empty failure code')
  }
}

/** Per-agent healing state; entries release with the agent object. */
interface AgentState {
  /** The re-bound route a healed retry (and, when sticky, later requests) use. */
  override: Required<Omit<FallbackTargetConfig, 'reasoningEffort'>> & Pick<FallbackTargetConfig, 'reasoningEffort'> | undefined
  /** Index into the active chain's fallbacks of the next entry to try. */
  index: number
  /** The matched chain's primary, re-resolved against the current config each event. */
  chainKey: { provider: string; model?: string } | undefined
  /** The turn that healed; the non-sticky clear at turn close compares against it. */
  healTurn: number | undefined
}

/** The live plugin surface tests drive; built once per plugin instance. */
interface Plugin {
  recover(payload: Parameters<Events['agent/request-error']>[0], next: () => Promise<RequestErrorAction>): Promise<RequestErrorAction>
  applyRequestOverride(agent: Agent, resolved: LlmCallConfig): LlmCallConfig
  clearAtTurnStop(agent: Agent, turn: number): void
  stateOf(agent: Agent): AgentState
}

/**
 * Build the pure decision core. Split from `apply` so tests can drive the
 * waterfall decisions directly; `apply` wires it to the cordis events.
 * @internal exported for the decision suite; not a public surface.
 */
export function buildPlugin(ctx: Context, read: () => LlmFallbackConfig): Plugin {
  const lifetime = new AbortController()
  // Keyed by the agent's stable session id: event payloads may carry distinct
  // scoped wrappers of one agent, and healing state must span every payload.
  const states = new Map<string, AgentState>()

  function stateOf(agent: Agent): AgentState {
    const key = String(agent.id)
    let state = states.get(key)
    if (state === undefined) {
      state = { override: undefined, index: 0, chainKey: undefined, healTurn: undefined }
      states.set(key, state)
    }
    return state
  }

  /** Whether the registry knows the route; an absent llm service answers permissively. */
  function routeAlive(provider: string): boolean {
    const llm = ctx.get('llm') as { listProviders?: () => readonly { id: string }[] } | undefined
    const providers = llm?.listProviders?.()
    return providers === undefined || providers.some(entry => entry.id === provider)
  }

  /** The failed attempt's route as the durable header recorded it. */
  function failedRoute(agent: Agent): { provider: string; model?: string } {
    return agent.session.requestHeader()?.config ?? { provider: '(unknown)' }
  }

  function samePrimary(a: { provider: string; model?: string }, b: { provider: string; model?: string }): boolean {
    return a.provider === b.provider && a.model === b.model
  }

  function matchChain(config: LlmFallbackConfig, route: { provider: string; model?: string }): FallbackChainConfig | undefined {
    return config.chains.find(chain => samePrimary(chain.primary, route))
  }

  function watchChain(config: LlmFallbackConfig, provider: string, model: string | undefined): FallbackChainConfig | undefined {
    return config.chains.find(chain =>
      chain.primary.provider === provider
      && (chain.primary.model === undefined || chain.primary.model === model))
  }

  async function recover(
    { agent, turn, step, provider, failure, retryPolicy, signal }: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    if (signal.aborted || lifetime.signal.aborted) return undefined
    const config = read()
    // An always-mode primary never settles on this plugin: it asked for
    // unbounded in-place recovery, and healing on its behalf on the first
    // failure would contradict that.
    if (retryPolicy?.mode === 'always') return next()
    if (!config.healOn.includes(failure.code)) return next()

    const state = stateOf(agent)
    const route = failedRoute(agent)
    let chain: FallbackChainConfig | undefined

    if (state.override !== undefined) {
      const healedRoute = { provider: state.override.provider, model: state.override.model }
      if (samePrimary(healedRoute, route)) {
        // The current fallback failed: walk the same chain, unless a settings
        // edit withdrew it mid-heal.
        chain = state.chainKey === undefined ? undefined : matchChain(config, state.chainKey)
      }
      if (chain === undefined) {
        // Either the failure came from a route the heal did not select — a
        // fresh selection elsewhere won — or the chain was withdrawn: re-arm
        // on whatever failed now.
        state.override = undefined
        state.index = 0
        state.chainKey = undefined
      }
    }

    if (chain === undefined) {
      chain = watchChain(config, provider, route.model)
      if (chain === undefined) return next()
      state.chainKey = { ...chain.primary }
      state.index = 0
    }

    while (state.index < chain.fallbacks.length) {
      const target = chain.fallbacks[state.index]
      if (target === undefined) break
      state.index++
      if (!routeAlive(target.provider)) continue
      state.override = {
        provider: target.provider,
        model: target.model,
        ...target.reasoningEffort === undefined ? {} : { reasoningEffort: target.reasoningEffort },
      }
      state.healTurn = turn
      agent.session.append('llm/fallback', {
        turn,
        step,
        attempt: state.index,
        sticky: config.sticky,
        failure,
        from: route.model === undefined ? { provider } : { provider, model: route.model },
        to: { ...state.override },
      } satisfies LlmFallbackEventData)
      return { kind: 'retry' }
    }
    // The chain is spent: delegate, so a terminal failure is the loop's call.
    return next()
  }

  function applyRequestOverride(agent: Agent, resolved: LlmCallConfig): LlmCallConfig {
    const state = states.get(String(agent.id))
    if (state?.override === undefined) return resolved
    // The seed of every attempt after the first is the durable header, so a
    // healed route legitimately rides back in as the seed. A downstream
    // selection that is NOT the seed echo — the runtime model picker — won:
    // respect it and self-defuse, because an explicit pick outranks healing.
    const headerRoute = agent.session.requestHeader()?.config
    const seedEcho = headerRoute === undefined
      || (resolved.provider === headerRoute.provider && resolved.model === headerRoute.model)
    if (!seedEcho) {
      state.override = undefined
      state.index = 0
      state.chainKey = undefined
      state.healTurn = undefined
      return resolved
    }
    const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved
    const { override } = state
    return {
      ...withoutInheritedEffort,
      provider: override.provider,
      model: override.model,
      // The configured effort is a plain literal (configuration is data); the
      // request surface carries the branded id, so the seam attaches it here.
      ...override.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: override.reasoningEffort as ReasoningEffortId },
    }
  }

  function clearAtTurnStop(agent: Agent, turn: number): void {
    if (read().sticky) return
    const state = states.get(String(agent.id))
    if (state === undefined || state.healTurn !== turn) return
    // Non-sticky: the healed route would otherwise ride the durable header
    // into every later turn, so the close re-binds the next request to the
    // agent's own route and re-arms the chain for the next failure.
    state.override = {
      provider: agent.options.provider ?? '',
      model: agent.options.model ?? '',
    }
    state.chainKey = { provider: agent.options.provider ?? '' }
    state.index = 0
    state.healTurn = undefined
  }

  return { recover, applyRequestOverride, clearAtTurnStop, stateOf }
}

/**
 * Install self-healing fallback recovery.
 * @param ctx - plugin context owning the listeners and their disposal.
 * @param config - composition entry configuration; the `llm-fallback` settings
 *   section replaces it wholesale once one is stored.
 */
export function apply(ctx: Context, config: LlmFallbackConfig = { chains: [], healOn: [...DEFAULT_HEAL_ON], sticky: true }): void {
  assertValid(config)
  let current = (): LlmFallbackConfig => config
  installSettingsSection(ctx, NS, Config, config, {
    validate: assertValid,
    setSource: (source) => {
      current = source
    },
    onChange: () => {
      // Nothing to re-register: every decision re-reads `current()`, so an
      // edited chain or code list is live on the next failure.
    },
  })

  const lifetime = new AbortController()
  const plugin = buildPlugin(ctx, () => current())

  const disposeError = ctx.on('agent/request-error', (payload, next) => {
    // A waterfall may hold this callback past disposal; the lifetime guard in
    // `recover` keeps a stale callback from healing after teardown.
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    return Promise.resolve(plugin.recover(payload, next))
  })

  const disposeRequest = ctx.on('agent/request', async ({ agent }, next): Promise<LlmCallConfig> => {
    const resolved = await next()
    if (lifetime.signal.aborted) return resolved
    return plugin.applyRequestOverride(agent, resolved)
  })

  const disposeTurnStop = ctx.on('agent/turn-stopping', ({ agent, turn }): void => {
    plugin.clearAtTurnStop(agent, turn)
  })

  ctx.effect(() => () => {
    disposeError()
    disposeRequest()
    disposeTurnStop()
    lifetime.abort(new Error('llm-fallback plugin disposed'))
  }, 'llm-fallback: dispose listeners and refuse stale heals')
}
