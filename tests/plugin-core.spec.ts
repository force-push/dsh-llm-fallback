import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { buildPlugin, DEFAULT_HEAL_ON } from '../src/index.ts'
import type { LlmFallbackConfig } from '../src/types.ts'

/** A request-error payload with only the fields the decision core reads. */
function payload(overrides: {
  agent?: Agent
  turn?: number
  step?: number
  provider?: string
  failure?: { message: string; code: string }
  retryPolicy?: { mode: 'normal' | 'always' } | undefined
  aborted?: boolean
} = {}): Parameters<ReturnType<typeof buildPlugin>['recover']>[0] {
  return {
    agent: overrides.agent ?? fakeAgent(),
    turn: overrides.turn ?? 1,
    step: overrides.step ?? 1,
    provider: overrides.provider ?? 'mock',
    failure: { message: 'boom', code: 'SERVER', ...overrides.failure },
    retryPolicy: overrides.retryPolicy === undefined
      ? { mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
      : overrides.retryPolicy,
    signal: { aborted: overrides.aborted === true } as AbortSignal,
  } as unknown as Parameters<ReturnType<typeof buildPlugin>['recover']>[0]
}

/**
 * A minimal Agent stand-in: the decision core reads only the session header
 * and appends durable events. `setHeader` mutates the SAME agent object so
 * WeakMap-keyed healing state carries across attempts, the way consecutive
 * failures of one live agent do.
 */
function fakeAgent(options: {
  provider?: string
  model?: string
  header?: { provider: string; model: string }
} = {}): Agent {
  let header = options.header
  const events: unknown[] = []
  const agent = {
    id: 'test-agent',
    options: { provider: options.provider ?? 'mock', model: options.model ?? 'm1' },
    session: {
      events,
      append: (type: string, data: unknown) => {
        events.push({ type, data })
      },
      requestHeader: () => (header === undefined ? undefined : { config: { ...header } }),
    },
    setHeader(next: { provider: string; model: string }): void {
      header = next
    },
  }
  return agent as unknown as Agent
}

/** Reinterpret the test double back to its real shape for header mutation. */
function setHeader(agent: Agent, header: { provider: string; model: string }): void {
  ;(agent as unknown as { setHeader(next: { provider: string; model: string }): void }).setHeader(header)
}

function config(overrides: Partial<LlmFallbackConfig> = {}): LlmFallbackConfig {
  return {
    chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }],
    healOn: [...DEFAULT_HEAL_ON],
    sticky: true,
    ...overrides,
  }
}

const pass = () => Promise.resolve(undefined)

describe('fallback decision core', () => {
  it('heals permissively when no llm service is mounted', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    const decision = await plugin.recover(payload({ agent }), pass)
    expect(decision).toEqual({ kind: 'retry' })
    expect(agent.session.events).toHaveLength(1)
  })

  it('skips a fallback route the registry does not list and heals to the next live one', async () => {
    const plugin = buildPlugin({ get: () => ({ listProviders: () => [{ id: 'mock' }, { id: 'third' }] }) } as never, () => config({
      chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'ghost', model: 'g' }, { provider: 'third', model: 'm3' }] }],
    }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    const decision = await plugin.recover(payload({ agent }), pass)
    expect(decision).toEqual({ kind: 'retry' })
    expect(agent.session.events[0]).toMatchObject({
      type: 'llm/fallback',
      data: { attempt: 2, to: { provider: 'third', model: 'm3' } },
    })
  })

  it('returns undefined on an aborted signal before matching any chain', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ aborted: true }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).not.toHaveBeenCalled()
  })

  it('delegates an always-mode primary without consulting chains', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ agent, retryPolicy: { mode: 'always' } }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).toHaveBeenCalledTimes(1)
    expect(agent.session.events).toHaveLength(0)
  })

  it('delegates a failure code outside healOn', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({ healOn: ['SERVER'] }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    const decision = await plugin.recover(payload({ agent, failure: { message: 'no', code: 'POLICY' } }), pass)
    expect(decision).toBeUndefined()
    expect(agent.session.events).toHaveLength(0)
  })

  it('delegates when no chain watches the failed provider', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'elsewhere', model: 'x' } })
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ agent, provider: 'elsewhere' }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).toHaveBeenCalledTimes(1)
  })

  it('respects a model-scoped chain: a different model on the same route is not watched', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({
      chains: [{ primary: { provider: 'mock', model: 'm1' }, fallbacks: [{ provider: 'other', model: 'm2' }] }],
    }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'other-model' } })
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ agent }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).toHaveBeenCalledTimes(1)
  })

  it('walks to the next fallback when the healed route fails again', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({
      chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }, { provider: 'third', model: 'm3' }] }],
    }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    setHeader(agent, { provider: 'other', model: 'm2' })
    const second = await plugin.recover(payload({ agent, provider: 'other' }), pass)
    expect(second).toEqual({ kind: 'retry' })
    expect(agent.session.events.at(-1)).toMatchObject({
      type: 'llm/fallback',
      data: { attempt: 2, to: { provider: 'third', model: 'm3' } },
    })
  })

  it('delegates when the chain is spent', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    setHeader(agent, { provider: 'other', model: 'm2' })
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ agent, provider: 'other' }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).toHaveBeenCalledTimes(1)
    expect(agent.session.events).toHaveLength(1)
  })

  it('re-arms on a failure from a route the heal did not select', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    setHeader(agent, { provider: 'third', model: 'm3' })
    const downstream = vi.fn(pass)
    const decision = await plugin.recover(payload({ agent, provider: 'third' }), downstream)
    expect(decision).toBeUndefined()
    expect(downstream).toHaveBeenCalledTimes(1)
    expect(agent.session.events).toHaveLength(1)
  })

  it('applies the override to a request that still names the agent route', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    const resolved = { provider: 'mock', model: 'm1', messages: [] } as unknown as LlmCallConfig
    const applied = plugin.applyRequestOverride(agent, resolved)
    expect(applied).toMatchObject({ provider: 'other', model: 'm2' })
    expect(applied).not.toHaveProperty('reasoningEffort')
  })

  it('applies the target effort over an inherited one', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({
      chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2', reasoningEffort: 'low' }] }],
    }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    const resolved = { provider: 'mock', model: 'm1', reasoningEffort: 'max' } as unknown as LlmCallConfig
    expect(plugin.applyRequestOverride(agent, resolved)).toMatchObject({ provider: 'other', reasoningEffort: 'low' })
  })

  it('clears an inherited effort when the target declares none', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    const resolved = { provider: 'mock', model: 'm1', reasoningEffort: 'max' } as unknown as LlmCallConfig
    const applied = plugin.applyRequestOverride(agent, resolved)
    expect(applied).toMatchObject({ provider: 'other', model: 'm2' })
    expect(applied).not.toHaveProperty('reasoningEffort')
  })

  it('leaves a runtime-picked request alone: an explicit selection beats healing', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    const picked = { provider: 'third', model: 'm3' } as unknown as LlmCallConfig
    expect(plugin.applyRequestOverride(agent, picked)).toBe(picked)
  })

  it('passes a request through when the agent never healed', () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent()
    const resolved = { provider: 'mock', model: 'm1' } as unknown as LlmCallConfig
    expect(plugin.applyRequestOverride(agent, resolved)).toBe(resolved)
  })

  it('re-binds the agent route when the healing turn closes under non-sticky semantics', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({ sticky: false }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent, turn: 3 }), pass)
    plugin.clearAtTurnStop(agent, 2)
    expect(plugin.stateOf(agent).override).toBeDefined()
    plugin.clearAtTurnStop(agent, 3)
    // The close restores the agent's own route: the healed route would
    // otherwise ride the durable header into every later turn.
    expect(plugin.stateOf(agent).override).toEqual({ provider: 'mock', model: 'm1' })
    expect(plugin.stateOf(agent).chainKey).toEqual({ provider: 'mock' })
    expect(plugin.stateOf(agent).healTurn).toBeUndefined()
  })

  it('keeps the heal across a turn close under sticky semantics', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({ sticky: true }))
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent, turn: 3 }), pass)
    plugin.clearAtTurnStop(agent, 3)
    expect(plugin.stateOf(agent).override).toBeDefined()
  })

  it('ignores a turn stop for an agent it never healed', () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config({ sticky: false }))
    const agent = fakeAgent()
    expect(() => { plugin.clearAtTurnStop(agent, 1) }).not.toThrow()
  })

  it('records the failed model from the durable request header', async () => {
    const plugin = buildPlugin({ get: () => undefined } as never, () => config())
    const agent = fakeAgent({ header: { provider: 'mock', model: 'm1' } })
    await plugin.recover(payload({ agent }), pass)
    expect(agent.session.events[0]).toMatchObject({
      type: 'llm/fallback',
      data: { from: { provider: 'mock', model: 'm1' }, to: { provider: 'other', model: 'm2' }, attempt: 1, sticky: true },
    })
  })
})
