/**
 * Project management (shared-library side) business rules.
 *
 * Location convention (per user request): **project management code lives in `dsh-magica-teamwork/src/sdk`**.
 * Only **pure functions** live here (role determination, private project limit, visibility permissions,
 * pagination normalization); types all reuse the wire types from `./types.js`; do not build another set.
 *
 * Rule sources: the raw "s/v/t" three docs (2 components / 13 endpoints / permission matrix and two product rules).
 *
 * @module dsh-teamwork/sdk/project-management
 */
import type {
  CastboardDevice,
  CastboardIssue,
  CastboardMemberRole,
  CastboardProject,
  CastboardProjectMember,
  CastboardTeamworkPage,
} from './types.js'

/** Global role (`unknown` = not found, **not the same as** a regular user). */
export type RoleLookup = 'administrator' | 'leader' | 'user' | 'unknown'

/** Effective role from the UI's perspective. */
export type EffectiveRole = 'admin' | 'owner' | 'manager' | 'member' | 'none'

/** Private project member limit (**including the owner**). */
export const PRIVATE_PROJECT_MEMBER_LIMIT = 5

/** Pagination defaults and maximum (consistent with the `dsh-teamwork/1` protocol). */
export const PAGE_SIZE_DEFAULT = 20
export const PAGE_SIZE_MAX = 200

/** Session/identity surface (replaces raw's `GET /session`). */
export interface SessionInfo {
  userId: string
  baseUrl: string
  role: RoleLookup
  roleKnown: boolean
  canCreateProject: boolean
}

/** Directory person row. */
export interface PersonRow {
  userId: string
  displayName?: string
  dept?: string
}

/** Directory query result (degrades to an empty list + `degraded` on failure). */
export interface PeopleResult {
  items: PersonRow[]
  degraded: boolean
  reason?: string
}

/**
 * Compute the effective role.
 *
 * Priority: global administrator > project owner (`owner` or `createdBy` match) > member-table role > none.
 */
export function effectiveRoleOf(input: {
  globalRole: RoleLookup
  userId: string | null | undefined
  project?: Pick<CastboardProject, 'owner' | 'createdBy'>
  memberRole?: CastboardMemberRole
}): EffectiveRole {
  if (input.globalRole === 'administrator') return 'admin'
  if (input.userId === null || input.userId === undefined || input.userId === '') return 'none'
  if (input.project !== undefined) {
    if (input.project.owner === input.userId) return 'owner'
    if (input.project.createdBy === input.userId) return 'owner'
  }
  if (input.memberRole !== undefined) return input.memberRole as EffectiveRole
  return 'none'
}

/** Whether a project can be created (`roleKnown === false` **does not block**: not found is not the same as no permission). */
export function canCreateProject(role: RoleLookup, roleKnown: boolean): boolean {
  if (!roleKnown) return true
  return role === 'administrator' || role === 'leader' || role === 'user'
}

/** Whether a private project can be created (ignores role; the member limit is the backstop). */
export function canCreatePrivateProject(userId: string | null | undefined): boolean {
  return typeof userId === 'string' && userId !== ''
}

/** Whether basic project info (name/description/owner) can be edited. */
export function canEditProject(role: EffectiveRole): boolean {
  return role === 'admin' || role === 'owner'
}

/** Whether the project can be deleted. */
export function canDeleteProject(role: EffectiveRole): boolean {
  return role === 'admin' || role === 'owner'
}

/** Whether members can be added/removed or roles changed (a manager can only assign `member`). */
export function canManageMembers(role: EffectiveRole): boolean {
  return role === 'admin' || role === 'owner' || role === 'manager'
}

/** Whether this role can be granted (`owner` cannot be granted directly). */
export function canAssignRole(actor: EffectiveRole, next: CastboardMemberRole): boolean {
  if (next === 'owner') return false
  if (actor === 'admin' || actor === 'owner') return true
  if (actor === 'manager') return next === 'member'
  return false
}

/** Whether the private project is at its limit (**including the owner**). */
export function privateMemberCapReached(memberCount: number, limit = PRIVATE_PROJECT_MEMBER_LIMIT): boolean {
  return memberCount >= limit
}

/**
 * Whether a member can be added.
 *
 * Reject when a private project is at its limit (role changes are rejected too, otherwise the limit can
 * be bypassed). **Removing members is always allowed** (otherwise deadlock).
 */
export function canAddMember(input: {
  visibility: string
  memberCount: number
  alreadyMember?: boolean
  limit?: number
}): boolean {
  if (input.visibility !== 'private') return true
  if (input.alreadyMember === true) return true
  return !privateMemberCapReached(input.memberCount, input.limit)
}

/**
 * Whether visibility can be switched: **global administrator only**; read-only windows cannot;
 * switching to `private` also requires the member count to be within the limit.
 */
export function canSwitchVisibility(input: {
  globalRole: RoleLookup
  readOnly?: boolean
  next: string
  memberCount: number
  limit?: number
}): boolean {
  if (input.globalRole !== 'administrator') return false
  if (input.readOnly === true) return false
  if (input.next !== 'private') return true
  return !privateMemberCapReached(input.memberCount, input.limit)
}

/** Pagination normalization: page ≥ 1, page size 1..200 (default 20). */
export function normalizePageQuery(pageNum?: number, pageSize?: number): { pageNum: number; pageSize: number } {
  const page = Number.isInteger(pageNum) && (pageNum ?? 0) >= 1 ? (pageNum as number) : 1
  const size =
    Number.isInteger(pageSize) && (pageSize ?? 0) >= 1 ? Math.min(pageSize as number, PAGE_SIZE_MAX) : PAGE_SIZE_DEFAULT
  return { pageNum: page, pageSize: size }
}

/** Slice a page in memory (server-side pagination is the protocol's job; this is for tests and small data). */
export function pageOf<T>(items: readonly T[], pageNum?: number, pageSize?: number): CastboardTeamworkPage<T> {
  const { pageNum: page, pageSize: size } = normalizePageQuery(pageNum, pageSize)
  const start = (page - 1) * size
  return { items: items.slice(start, start + size), pageNum: page, pageSize: size, total: items.length }
}

/** Session info + `canCreateProject` (the equivalent of `GET /session`). */
export function sessionOf(input: { userId: string; baseUrl: string; globalRole: RoleLookup }): SessionInfo {
  const roleKnown = input.globalRole !== 'unknown'
  return {
    userId: input.userId,
    baseUrl: input.baseUrl,
    role: input.globalRole,
    roleKnown,
    canCreateProject: canCreateProject(input.globalRole, roleKnown),
  }
}

/** Read model for the project management tab (consumed directly by the component layer). */
export interface ProjectManagementModel {
  session: SessionInfo
  role: EffectiveRole
  projects: CastboardTeamworkPage<CastboardProject>
  devices: CastboardTeamworkPage<CastboardDevice>
  issues: CastboardTeamworkPage<CastboardIssue>
}

/** Capability set for the project detail page (saves scattering calculations across components). */
export function detailCapabilities(input: {
  session: SessionInfo
  detail: { owner: string | null; createdBy: string | null; visibility: string; memberCount: number }
  members: readonly CastboardProjectMember[]
  readOnly?: boolean
}): {
  role: EffectiveRole
  canEdit: boolean
  canDelete: boolean
  canManageMembers: boolean
  canAddMember: boolean
  canSwitchVisibility: boolean
  canBecomePrivate: boolean
} {
  const self = input.members.find(member => member.accountId === input.session.userId)
  const role = effectiveRoleOf({
    globalRole: input.session.role,
    userId: input.session.userId,
    project: { owner: input.detail.owner, createdBy: input.detail.createdBy },
    memberRole: self?.role as CastboardMemberRole | undefined,
  })
  const memberCount = Math.max(input.detail.memberCount, input.members.length)
  return {
    role,
    canEdit: canEditProject(role),
    canDelete: canDeleteProject(role),
    canManageMembers: canManageMembers(role),
    canAddMember: canManageMembers(role) && canAddMember({ visibility: input.detail.visibility, memberCount }),
    canSwitchVisibility: canSwitchVisibility({
      globalRole: input.session.role,
      readOnly: input.readOnly,
      next: 'private',
      memberCount,
    }),
    canBecomePrivate: !privateMemberCapReached(memberCount),
  }
}
