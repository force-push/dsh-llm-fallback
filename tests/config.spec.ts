import { describe, expect, expectTypeOf, it } from 'vitest'
import type { SessionEventMap } from '@deepseek-ai/dsh-session'
import { assertValid, Config, DEFAULT_HEAL_ON } from '../src/index.ts'
import type { LlmFallbackConfig, LlmFallbackEventData } from '../src/types.ts'

describe('llm-fallback configuration', () => {
  it('keeps the browser-safe fallback payload identical to the session event', () => {
    expectTypeOf<LlmFallbackEventData>().toEqualTypeOf<SessionEventMap['llm/fallback']>()
  })

  it('materializes dormant defaults for an empty section', () => {
    const parsed = Config({}) as LlmFallbackConfig
    expect(parsed).toEqual({
      chains: [],
      healOn: ['SERVER', 'TIMEOUT', 'TRANSPORT', 'RATE_LIMIT', 'EMPTY_RESPONSE', 'INVALID_REQUEST'],
      sticky: true,
    })
    expect(DEFAULT_HEAL_ON).toHaveLength(parsed.healOn.length)
    expect(() => { assertValid(parsed) }).not.toThrow()
  })

  it('accepts a well-formed chain', () => {
    const config: LlmFallbackConfig = {
      chains: [{
        primary: { provider: 'mock' },
        fallbacks: [{ provider: 'other', model: 'm2' }],
      }],
      healOn: ['SERVER'],
      sticky: false,
    }
    expect(() => { assertValid(config) }).not.toThrow()
  })

  it('refuses an empty primary provider', () => {
    const config = { chains: [{ primary: { provider: '' }, fallbacks: [{ provider: 'o', model: 'm' }] }], healOn: ['SERVER'], sticky: true }
    expect(() => { assertValid(config) }).toThrow('chain[0] has an empty primary provider')
  })

  it('refuses an empty primary model string and points at omitting the field', () => {
    const config = { chains: [{ primary: { provider: 'p', model: '' }, fallbacks: [{ provider: 'o', model: 'm' }] }], healOn: ['SERVER'], sticky: true }
    expect(() => { assertValid(config) })
      .toThrow('has an empty primary model; omit the field to watch every model on the route')
  })

  it('refuses a chain with no fallbacks', () => {
    const config = { chains: [{ primary: { provider: 'p' }, fallbacks: [] }], healOn: ['SERVER'], sticky: true }
    expect(() => { assertValid(config) })
      .toThrow('chain[0] has no fallbacks; add at least one target or remove the chain')
  })

  it('refuses empty provider or model strings on a fallback', () => {
    const emptyProvider = { chains: [{ primary: { provider: 'p' }, fallbacks: [{ provider: '', model: 'm' }] }], healOn: [], sticky: true }
    expect(() => { assertValid(emptyProvider) })
      .toThrow('has fallbacks[0] with an empty provider')
    const emptyModel = { chains: [{ primary: { provider: 'p' }, fallbacks: [{ provider: 'o', model: '' }] }], healOn: [], sticky: true }
    expect(() => { assertValid(emptyModel) })
      .toThrow('has fallbacks[0] with an empty model')
  })

  it('refuses duplicate fallback targets inside one chain', () => {
    const config = {
      chains: [{
        primary: { provider: 'p' },
        fallbacks: [{ provider: 'o', model: 'm' }, { provider: 'o', model: 'm' }],
      }],
      healOn: [],
      sticky: true,
    }
    expect(() => { assertValid(config) })
      .toThrow('names fallbacks[1] (o::m) more than once')
  })

  it('refuses a fallback equal to a model-scoped primary', () => {
    const config = {
      chains: [{
        primary: { provider: 'p', model: 'm1' },
        fallbacks: [{ provider: 'p', model: 'm1' }],
      }],
      healOn: [],
      sticky: true,
    }
    expect(() => { assertValid(config) })
      .toThrow('has fallbacks[0] (p::m1) equal to its own primary')
  })

  it('allows a model-scoped fallback on the same route as the primary', () => {
    const config: LlmFallbackConfig = {
      chains: [{
        primary: { provider: 'p', model: 'm1' },
        fallbacks: [{ provider: 'p', model: 'm2' }],
      }],
      healOn: ['SERVER'],
      sticky: true,
    }
    expect(() => { assertValid(config) }).not.toThrow()
  })

  it('refuses an empty healOn code', () => {
    const config = { chains: [], healOn: ['SERVER', ''], sticky: true }
    expect(() => { assertValid(config) })
      .toThrow('llm-fallback: healOn has an empty failure code')
  })

  it('reports the chain index of the offending entry', () => {
    const config = {
      chains: [
        { primary: { provider: 'a' }, fallbacks: [{ provider: 'b', model: 'm' }] },
        { primary: { provider: 'c' }, fallbacks: [] },
      ],
      healOn: [],
      sticky: true,
    }
    expect(() => { assertValid(config) }).toThrow('chain[1] has no fallbacks')
  })
})
