/**
 * UI-side permission checks (pure, six of them; aligned with the SDK's `effectiveRoleOf` but with no I/O).
 *
 * Names match the SDK: `canEditProject` / `canDeleteProject` / `canManageMembers` /
 * `canAssignRole` / `canCreateProject` / `canEditIssue`.
 *
 * @module dsh-magica-teamwork/client/model/permissions
 */

/** Role. */
export type ClientRole = 'owner' | 'admin' | 'member' | 'viewer'

/** Check input. */
export interface PermissionInput {
  role: ClientRole | undefined
  /** Whether the user is a global admin. */
  globalAdmin?: boolean
  /** Whether the project is private. */
  private?: boolean
  /** Whether the user is the project creator. */
  creator?: boolean
}

/** Manager or higher. */
function isManaging(input: PermissionInput): boolean {
  return input.globalAdmin === true || input.role === 'owner' || input.role === 'admin'
}

/** Can create a project: anyone (including viewer? no). */
export function canCreateProject(input: PermissionInput): boolean {
  return input.role !== undefined && input.role !== 'viewer'
}

/** Can edit a project: manager-level, or the creator of a private project. */
export function canEditProject(input: PermissionInput): boolean {
  if (isManaging(input)) return true
  return input.private === true && input.creator === true
}

/** Can delete a project: **only the owner or a global admin**. */
export function canDeleteProject(input: PermissionInput): boolean {
  return input.globalAdmin === true || input.role === 'owner'
}

/** Can manage members: manager-level. */
export function canManageMembers(input: PermissionInput): boolean {
  return isManaging(input)
}

/** Can change someone else's role: manager-level, and never the owner. */
export function canAssignRole(input: PermissionInput, targetRole: ClientRole): boolean {
  if (input.globalAdmin === true) return true
  if (!isManaging(input)) return false
  if (targetRole === 'owner') return false
  return true
}

/** Can edit issues: non-viewer. */
export function canEditIssue(input: PermissionInput): boolean {
  return input.role !== undefined && input.role !== 'viewer'
}

/** Can switch visibility: **global admins only** (one of the two product rules in raw v). */
export function canSwitchVisibility(input: PermissionInput): boolean {
  return input.globalAdmin === true
}
