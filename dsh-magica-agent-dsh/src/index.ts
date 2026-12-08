/**
 * DSH agent executor plugin: creates one executor and registers it into the
 * spellbook process-level registry. It never has a second executor instance.
 *
 * @module dsh-magica-agent-dsh
 */
import {
  ensureAgentExecutors,
  registerAgentExecutor,
} from '@meiyukichan/dsh-magica-spellbook/agent'

import { createDshExecutor, type DshExecutorOptions } from './executor.ts'
import { AGENT_ALIASES, AGENT_ID } from './identity.ts'

export interface Config extends DshExecutorOptions { }

export const name = 'dsh-magica-agent-dsh'

export function apply(ctx: unknown, config: Config = {}): void {
  // A profile may load this package twice: once as a bundle row and once as an
  // explicitly installed one. The first apply owns the executor; the second is a
  // no-op instead of a duplicate-id failure.
  const registry = ensureAgentExecutors(ctx)
  if (registry.has(AGENT_ID)) return

  const executor = createDshExecutor(ctx, config)
  const dispose = registerAgentExecutor(ctx as never, {
    descriptor: {
      ...executor.descriptor,
      id: AGENT_ID,
      aliases: [...AGENT_ALIASES],
    },
    source: AGENT_ID,
    executor,
  })
  const context = ctx as { effect?: (callback: () => unknown, label?: string) => unknown }
  context.effect?.(() => dispose, 'dsh-magica-agent-dsh: registry')
}

export { createDshExecutor, AGENT_ALIASES, AGENT_ID }
export type { DshExecutorOptions }
export * from './sessions/index.ts'
