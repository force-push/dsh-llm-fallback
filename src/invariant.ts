/**
 * Cordis invariant companion for the fallback plugin.
 *
 * No runtime invariant: the chain shape is validated where it is written
 * (`assertValid` through the settings namespace's `validate` hook), and the
 * per-decision facts — chain membership, liveness, attempt ordering — are
 * durable in the `llm/fallback` session events the heal appends, which the
 * persistence suite pins directly. Like every companion, this module exists
 * so the invariant registry sees one owner per package and a deployment can
 * mount package checks uniformly.
 * @module @deepseek-ai/dsh-llm-fallback/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-llm-fallback'

/** Cordis companion plugin name. */
export const name = 'llm-fallback-invariant'
/** Services required before the companion can register. */
export const inject = ['invariants']

/** No runtime invariant: settings validation owns the only mutable-value relationship. */
const install: InvariantInstaller = () => {}

/**
 * Register the intentionally empty invariant contribution.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
