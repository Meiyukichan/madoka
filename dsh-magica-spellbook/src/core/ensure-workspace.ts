/**
 * dsh workspace lookup / creation.
 *
 * The deliberate asymmetry between degrading and throwing:
 * - `ensureWorkspace` / `findWorkspace` without a registry → `undefined` (soft degrade: headless / test deployments still work);
 * - `createWorkspace` without a registry → throws (hard fail: the caller explicitly wants to "create").
 *
 * Paths only get **plain string normalization**, no realpath here — dsh's `create()` / `resolveByPath()` is the sole
 * canonical source.
 *
 * @module dsh-magica-spellbook/core/ensure-workspace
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
  /** Display title when creating (defaults to `basename(path)`, decided by dsh). Ignored if it already exists. */
  title?: string
  /** Attach this session to the member list once found / created. */
  attachSessionId?: string
}

/** Get the registry (no shape validation; returns `undefined` when missing). */
export function getWorkspaceRegistry(ctx: unknown): DshWorkspaceRegistryLike | undefined {
  return serviceOf<DshWorkspaceRegistryLike>(ctx, 'workspaceRegistry')
}

/**
 * Plain string path normalization: `normalize` + strip trailing separators (preserving drive roots).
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

/** Lookup only (no creation). */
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
