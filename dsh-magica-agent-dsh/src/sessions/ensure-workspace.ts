/**
 * dsh workspace lookup / creation.
 *
 * A deliberate asymmetry between degrading and throwing:
 * - `ensureWorkspace` / `findWorkspace` with no registry → `undefined` (soft degrade: headless / test deployments still work);
 * - `createWorkspace` with no registry → throws (hard failure: the caller explicitly wants to "create").
 *
 * Paths only do **pure string normalization**; no realpath here—dsh's `create()` / `resolveByPath()` is the only canonical implementation.
 *
 * @module dsh-magica-agent-dsh/sessions/ensure-workspace
 */

import { normalize } from 'node:path'
import {
  asSessionId,
  serviceOf,
  type DshWorkspaceLike,
  type DshWorkspaceRegistryLike,
} from '../shared/dsh.ts'

/** Registration options. */
export interface EnsureWorkspaceOptions {
  /** Display title on creation (defaults to `basename(path)`, decided by dsh). Ignored if it already exists. */
  title?: string
  /** Attach this session to the member list after finding / creating. */
  attachSessionId?: string
}

/** Get the registry (no shape validation; `undefined` when missing). */
export function getWorkspaceRegistry(ctx: unknown): DshWorkspaceRegistryLike | undefined {
  return serviceOf<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
}

/**
 * Pure string path normalization: `normalize` + strip trailing separators (preserve drive roots).
 * @param input - Project path in any spelling.
 */
export function normalizeProjectPath(input: string): string {
  if (input === '') return input
  let result = normalize(input)
  while (result.length > 1 && (result.endsWith('\\') || result.endsWith('/'))) {
    const stripped = result.slice(0, -1)
    if (/^[A-Za-z]:$/.test(stripped)) break
    result = stripped
  }
  return result
}

/** Lookup only (does not create). */
export async function findWorkspace(ctx: unknown, projectPath: string): Promise<DshWorkspaceLike | undefined> {
  if (projectPath === '') throw new Error('findWorkspace: projectPath must not be empty')
  const registry = getWorkspaceRegistry(ctx)
  if (registry === undefined) return undefined
  return registry.resolveByPath(normalizeProjectPath(projectPath))
}

/** Find or create, optionally attaching a session. */
export async function ensureWorkspace(
  ctx: unknown,
  projectPath: string,
  options: EnsureWorkspaceOptions = {},
): Promise<DshWorkspaceLike | undefined> {
  if (projectPath === '') throw new Error('ensureWorkspace: projectPath must not be empty')
  const registry = getWorkspaceRegistry(ctx)
  if (registry === undefined) return undefined
  const normalized = normalizeProjectPath(projectPath)
  const existing = await registry.resolveByPath(normalized)
  const workspace = existing ?? (await registry.create(normalized, options.title))
  if (options.attachSessionId !== undefined && typeof workspace.attachSession === 'function') {
    await workspace.attachSession(asSessionId(options.attachSessionId))
  }
  return workspace
}

/** Force creation (throws when the registry is unavailable). */
export async function createWorkspace(
  ctx: unknown,
  projectPath: string,
  title?: string,
): Promise<DshWorkspaceLike> {
  if (projectPath === '') throw new Error('createWorkspace: projectPath must not be empty')
  const registry = getWorkspaceRegistry(ctx)
  if (registry === undefined) {
    throw new Error(
      'createWorkspace: ctx.workspaceRegistry is not available '
        + '(headless/test deployment without dsh-workspace package)',
    )
  }
  return registry.create(normalizeProjectPath(projectPath), title)
}
