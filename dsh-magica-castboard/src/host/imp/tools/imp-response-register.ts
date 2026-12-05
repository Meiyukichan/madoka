/**
 * 把纯规格包成 DSH 工具定义：只有这一层 import `@deepseek-ai/dsh-tools`。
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
