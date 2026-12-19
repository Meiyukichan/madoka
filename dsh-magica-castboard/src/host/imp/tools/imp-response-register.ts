/**
 * Wrap a pure spec into a DSH tool definition: only this layer imports `@deepseek-ai/dsh-tools`.
 *
 * @module dsh-magica-castboard/host/imp/tools/imp-response-register
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { DefineToolOptions, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

import { buildImpResponseSpec, type ImpResponseToolDeps } from './imp-response.ts'

export function createImpResponseTool(deps: ImpResponseToolDeps) {
  const spec = buildImpResponseSpec(deps)
  return defineTool<ParameterSchemaSpec, ValueSchemaSpec>(
    spec as unknown as DefineToolOptions<ParameterSchemaSpec, ValueSchemaSpec>,
  )
}
