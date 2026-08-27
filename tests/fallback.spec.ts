import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, ReasoningEffortId, ResolvedRetryPolicy, RetryPolicyConfig, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as retry from '@deepseek-ai/dsh-llm-retry'
import * as fallback from '../src/index.ts'
import type { LlmFallbackConfig } from '../src/types.ts'

type ScriptEntry = Error | StreamChunk[]

/**
 * A scripted adapter with per-route queues: the fallback scenarios need one
 * route to fail while another succeeds, which a single shared script cannot
 * express. Mirrors the llm-retry suite's ScriptedAdapter otherwise.
 */
class RoutedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly queues = new Map<string, ScriptEntry[]>()
  private policies: Readonly<Record<string, ResolvedRetryPolicy | undefined>> = {}

  queue(provider: string, model: string, ...entries: ScriptEntry[]): this {
    this.queues.set(`${provider}::${model}`, entries)
    return this
  }

  configureRetryPolicies(policies: Readonly<Record<string, RetryPolicyConfig | undefined>>): void {
    this.policies = Object.fromEntries(Object.entries(policies).map(([provider, policy]) => [
      provider,
      policy === undefined ? undefined : resolveRetryPolicy(policy, `fallback test provider "${provider}" retryPolicy`),
    ]))
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.policies[provider]
  }

  /** Every scripted model exposes the standard effort ladder, like a real reasoning model. */
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const efforts = (['off', 'low', 'high', 'max'] as const).map(id => ({ id: id as ReasoningEffortId, name: id }))
    return { provider, id: model, name: model, reasoning: { efforts } }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const key = `${options.provider}::${options.model}`
    const queue = this.queues.get(key)
    const entry = queue?.shift()
    if (entry === undefined) throw new Error(`routed adapter: no script for ${key}`)
    if (entry instanceof Error) throw entry
    yield* entry
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const invalidRequest = (message: string): Error => new LlmError(message, 'INVALID_REQUEST')
const serverDown = (): Error => new LlmError('upstream exploded', 'SERVER')

/** The production-shaped mount: llm-retry first, llm-fallback after it. */
async function harness(options: {
  config?: LlmFallbackConfig
  policies?: Readonly<Record<string, RetryPolicyConfig | undefined>>
  adapter?: RoutedAdapter
  settings?: boolean
} = {}): Promise<{
  ctx: Context
  adapter: RoutedAdapter
  fallbackFiber: Fiber
  home: string
}> {
  const ctx = new Context()
  const adapter = options.adapter ?? new RoutedAdapter()
  adapter.configureRetryPolicies(options.policies ?? {})
  await ctx.plugin(LlmRuntime)
  const home = await mkdtemp(join(tmpdir(), 'llm-fallback-'))
  if (options.settings === true) {
    const { FileSettingsProvider } = await import('@deepseek-ai/dsh-settings-file')
    await ctx.plugin(FileSettingsProvider, { path: join(home, 'settings.yaml'), watch: false })
  }
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  // Production waterfall order: the retry plugin mounts in the base bundle and
  // this plugin mounts after it, so in-place retries always run first.
  await ctx.plugin(Object.assign((inner: Context) => {
    retry.apply(inner, {})
  }, { inject: retry.inject }))
  const fallbackFiber = await ctx.plugin(Object.assign((inner: Context) => {
    fallback.apply(inner, options.config ?? { chains: [], healOn: [...fallback.DEFAULT_HEAL_ON], sticky: true })
  }, { inject: fallback.inject }))
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock', 'other', 'third'], adapter)
  return { ctx, adapter, fallbackFiber, home }
}

function create(ctx: Context, id: string, options: { provider: string; model: string }): Agent {
  return ctx.agentLoop.create(SessionId(id), options)
}

function prompt(agent: Agent, text = 'go'): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function fallbackEvents(agent: Agent): Array<Record<string, unknown>> {
  return agent.session.events
    .filter((event): event is Extract<typeof event, { type: 'llm/fallback' }> => event.type === 'llm/fallback')
    .map(event => event.data as unknown as Record<string, unknown>)
}

let context: Context | undefined
let fallbackFiber: Fiber | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  vi.useRealTimers()
})

describe('self-healing fallback over the real agent loop', () => {
  it('heals an unretryable refusal to the first fallback and completes the turn from it', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('Reasoning is mandatory for this endpoint.'))
      .queue('other', 'm2', textResponse('from-fallback'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      adapter,
    }))
    const agent = create(context, 'heal-first', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toEqual([
      expect.objectContaining({
        turn: 1,
        step: 1,
        attempt: 1,
        from: { provider: 'mock', model: 'm1' },
        to: { provider: 'other', model: 'm2' },
        failure: { code: 'INVALID_REQUEST', message: 'Reasoning is mandatory for this endpoint.' },
      }),
    ])
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({
        role: 'assistant',
        content: [{ type: 'text', text: 'from-fallback' }],
        source: { kind: 'model', provider: 'other', model: 'm2' },
      }),
    )
  })

  it('heals only after the in-place retry budget is spent', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', serverDown(), serverDown(), serverDown())
      .queue('other', 'm2', textResponse('recovered'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['SERVER'], sticky: true },
      policies: { mock: { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } } },
      adapter,
    }))
    const agent = create(context, 'heal-after-retries', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    const retries = agent.session.events.filter(event => event.type === 'llm/retry' as unknown)
    expect(retries).toHaveLength(1)
    expect(fallbackEvents(agent)).toHaveLength(1)
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'other', model: 'm2' } }),
    )
  })

  it('walks the chain while every earlier fallback keeps failing', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('other', 'm2', invalidRequest('still down'))
      .queue('third', 'm3', textResponse('third time works'))
    ;({ ctx: context } = await harness({
      config: {
        chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }, { provider: 'third', model: 'm3' }] }],
        healOn: ['INVALID_REQUEST'],
        sticky: true,
      },
      adapter,
    }))
    const agent = create(context, 'walk-chain', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent).map(event => event.attempt)).toEqual([1, 2])
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'third', model: 'm3' } }),
    )
  })

  it('gives up terminally once the chain is spent', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('other', 'm2', invalidRequest('still down'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      adapter,
    }))
    const agent = create(context, 'chain-spent', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(1)
    const texts = agent.session.deriveMessages().filter(message => message.role === 'assistant')
    expect(texts).toHaveLength(0)
  })

  it('leaves failures outside healOn terminal', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('bad request shape'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['SERVER'], sticky: true },
      adapter,
    }))
    const agent = create(context, 'outside-heal-on', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(0)
  })

  it('respects an always-mode primary: in-place recovery is never preempted', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'), textResponse('in-place recovery'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      policies: { mock: { mode: 'always', backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } } },
      adapter,
    }))
    const agent = create(context, 'always-primary', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(0)
    expect(adapter.requests.every(request => request.provider === 'mock')).toBe(true)
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'mock', model: 'm1' } }),
    )
  })

  it('stays dormant with no chains configured', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
    ;({ ctx: context } = await harness({ config: { chains: [], healOn: ['INVALID_REQUEST'], sticky: true }, adapter }))
    const agent = create(context, 'dormant', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(0)
    expect(adapter.requests.every(request => request.provider === 'mock')).toBe(true)
  })

  it('keeps a sticky heal across turns without touching the failed primary again', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('other', 'm2', textResponse('turn-one'), textResponse('turn-two'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      adapter,
    }))
    const agent = create(context, 'sticky', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()
    prompt(agent, 'again')
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(1)
    const mockRequests = adapter.requests.filter(request => request.provider === 'mock')
    expect(mockRequests).toHaveLength(1)
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'other', model: 'm2' } }),
    )
  })

  it('clears a non-sticky heal at turn close and returns to the primary next turn', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'), textResponse('primary is back'))
      .queue('other', 'm2', textResponse('turn-one'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: false },
      adapter,
    }))
    const agent = create(context, 'non-sticky', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()
    prompt(agent, 'again')
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(1)
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'mock', model: 'm1' } }),
    )
  })

  it('applies the target effort to healed requests', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('other', 'm2', textResponse('low effort'))
    ;({ ctx: context } = await harness({
      config: {
        chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2', reasoningEffort: 'low' }] }],
        healOn: ['INVALID_REQUEST'],
        sticky: true,
      },
      adapter,
    }))
    const agent = create(context, 'effort', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    const healed = adapter.requests.filter(request => request.provider === 'other')
    expect(healed).toHaveLength(1)
    expect(healed[0]?.reasoningEffort).toBe('low')
  })

  it('defers to a runtime model selection made after the heal', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('third', 'm3', textResponse('picked by runtime'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      adapter,
    }))
    // A downstream agent/request listener, as the runtime model picker mounts:
    // it re-routes every request AFTER the first to a hand-picked route, so the
    // first attempt still exercises the failing primary.
    let picked = 0
    await context.plugin(Object.assign((inner: Context) => {
      inner.on('agent/request', async (_payload, next) => {
        const resolved = await next()
        picked++
        if (picked === 1) return resolved
        return { ...resolved, provider: 'third', model: 'm3' }
      })
    }, { inject: [] }))
    const agent = create(context, 'picker-wins', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(1)
    expect(adapter.requests.filter(request => request.provider === 'other')).toHaveLength(0)
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'third', model: 'm3' } }),
    )
  })

  it('adopts chains edited through the settings seam without a remount', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'), invalidRequest('down again'))
      .queue('other', 'm2', textResponse('turn-one'))
      .queue('third', 'm3', textResponse('turn-two'))
    ;({ ctx: context } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: false },
      adapter,
      settings: true,
    }))
    const agent = create(context, 'hot-reload', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()
    expect(fallbackEvents(agent)).toEqual([expect.objectContaining({ to: { provider: 'other', model: 'm2' } })])

    await context.settings.mutate('llm-fallback' as never, [
      { op: 'set', path: [], value: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'third', model: 'm3' }] }], healOn: ['INVALID_REQUEST'], sticky: false } },
    ])
    prompt(agent, 'again')
    await agent.whenIdle()
    expect(fallbackEvents(agent).at(-1)).toEqual(expect.objectContaining({ to: { provider: 'third', model: 'm3' } }))
    expect(agent.session.deriveMessages().at(-1)).toEqual(
      expect.objectContaining({ source: { kind: 'model', provider: 'third', model: 'm3' } }),
    )
  })

  it('refuses a malformed settings section at write time', async () => {
    ;({ ctx: context } = await harness({ settings: true }))
    await expect(context.settings.mutate('llm-fallback' as never, [
      { op: 'set', path: [], value: { chains: [{ primary: { provider: 'p' }, fallbacks: [] }], healOn: ['SERVER'], sticky: true } },
    ])).rejects.toThrow(/chain\[0\] has no fallbacks/)
  })

  it('stops healing after the plugin fiber is disposed', async () => {
    const adapter = new RoutedAdapter()
      .queue('mock', 'm1', invalidRequest('down'))
      .queue('other', 'm2', textResponse('never reached'))
    ;({ ctx: context, fallbackFiber } = await harness({
      config: { chains: [{ primary: { provider: 'mock' }, fallbacks: [{ provider: 'other', model: 'm2' }] }], healOn: ['INVALID_REQUEST'], sticky: true },
      adapter,
    }))
    await fallbackFiber.dispose()
    const agent = create(context, 'disposed', { provider: 'mock', model: 'm1' })
    prompt(agent)
    await agent.whenIdle()

    expect(fallbackEvents(agent)).toHaveLength(0)
    expect(adapter.requests.every(request => request.provider === 'mock')).toBe(true)
  })
})
