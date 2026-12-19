/**
 * Endpoint table: **the single source of truth**. Hand-written path literals are not allowed in method bodies (INV-3).
 *
 * 51 table entries / 50 protocol endpoints (`projectList` and `teamworkProjectMine` share `/projects/mine`).
 * Per-entry semantics, inputs, outputs, and error codes are in `docs/design/api-design.zh.md`;
 * the mapping from table entries to group methods is in design doc §7.2 / §9.1.
 */

export type CastboardHttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

/**
 * Auth levels:
 *  - `public`: no auth headers
 *  - `signed`: two-header auth (no session → local 401 `login_required`, zero requests)
 *  - `admin`: two-header auth + local 403 when the known role is not `administrator`
 *  - `local`: two-header auth **or** `X-Shutdown-Token` (loopback), no local role blocking
 */
export type CastboardAuthMode = 'public' | 'signed' | 'admin' | 'local'

export interface CastboardEndpoint {
  readonly method: CastboardHttpMethod
  /** Contains `{issueId}` / `{id}` / `{accountId}` / `{fileId}` placeholders; **does not include** the `/dsh-teamwork/v1` prefix */
  readonly path: string
  readonly auth: CastboardAuthMode
  /** true = the endpoint is inherently idempotent and can be retried unconditionally; when false the caller may set it true per call given a business idempotency key (D15) */
  readonly retry: boolean
}

export const CASTBOARD_ENDPOINTS = {
  // ── Accounts (7) ───────────────────────────────────────────────────
  authToken: { method: 'POST', path: '/auth/token', auth: 'public', retry: false },
  authRegister: { method: 'POST', path: '/auth/register', auth: 'public', retry: false },
  authLogin: { method: 'POST', path: '/auth/login', auth: 'public', retry: false },
  authMe: { method: 'GET', path: '/auth/me', auth: 'signed', retry: true },
  authLogout: { method: 'POST', path: '/auth/logout', auth: 'signed', retry: false },
  authPassword: { method: 'PUT', path: '/auth/password', auth: 'signed', retry: false },
  authAccountLookup: { method: 'GET', path: '/auth/accounts', auth: 'admin', retry: true },

  // ── Projects (11: includes 1 alias) ────────────────────────────────
  teamworkProjectList: { method: 'GET', path: '/projects', auth: 'signed', retry: true },
  teamworkProjectMine: { method: 'GET', path: '/projects/mine', auth: 'signed', retry: true },
  /** Read-only view alias (same path as `teamworkProjectMine`; legacy castboard's `project.list()`) */
  projectList: { method: 'GET', path: '/projects/mine', auth: 'signed', retry: true },
  projectMembers: { method: 'GET', path: '/projects/{id}/members', auth: 'signed', retry: true },
  teamworkProjectDetail: { method: 'GET', path: '/projects/{id}', auth: 'signed', retry: true },
  teamworkProjectAccounts: { method: 'GET', path: '/projects/{id}/accounts', auth: 'signed', retry: true },
  teamworkProjectCreate: { method: 'POST', path: '/projects', auth: 'signed', retry: false },
  teamworkProjectUpdate: { method: 'PUT', path: '/projects/{id}', auth: 'signed', retry: true },
  teamworkProjectDelete: { method: 'DELETE', path: '/projects/{id}', auth: 'signed', retry: true },
  teamworkProjectMemberAdd: { method: 'POST', path: '/projects/{id}/members', auth: 'signed', retry: true },
  teamworkProjectMemberRemove: {
    method: 'DELETE',
    path: '/projects/{id}/members/{accountId}',
    auth: 'signed',
    retry: true,
  },
  teamworkProjectTransferOwner: { method: 'PUT', path: '/projects/{id}/owner', auth: 'signed', retry: true },

  // ── Devices and workspaces (6) ─────────────────────────────────────
  deviceSync: { method: 'POST', path: '/devices/batch', auth: 'signed', retry: true },
  deviceList: { method: 'GET', path: '/devices', auth: 'signed', retry: true },
  teamworkDeviceMine: { method: 'GET', path: '/devices/mine', auth: 'signed', retry: true },
  teamworkDeviceDelete: { method: 'DELETE', path: '/devices/{id}', auth: 'signed', retry: true },
  workspaceUpsert: { method: 'POST', path: '/device-workspaces', auth: 'signed', retry: true },
  workspaceList: { method: 'GET', path: '/device-workspaces', auth: 'signed', retry: true },

  // ── Issues (17) ────────────────────────────────────────────────────
  issueSubmit: { method: 'POST', path: '/issues/batch', auth: 'signed', retry: false },
  issueList: { method: 'GET', path: '/issues', auth: 'signed', retry: true },
  issueGet: { method: 'GET', path: '/issues/{issueId}', auth: 'signed', retry: true },
  issueReplace: { method: 'PUT', path: '/issues/{issueId}', auth: 'signed', retry: true },
  issueAbandon: { method: 'DELETE', path: '/issues/{issueId}', auth: 'signed', retry: true },
  issueUpdateStatuses: { method: 'POST', path: '/issues/status/batch', auth: 'signed', retry: true },
  issueCommentListSince: { method: 'GET', path: '/issues/comments', auth: 'signed', retry: true },
  issueCommentCursor: { method: 'GET', path: '/issues/comments/cursor', auth: 'signed', retry: true },
  issueCommentAdd: { method: 'POST', path: '/issues/{issueId}/comments', auth: 'signed', retry: false },
  issueCommentList: { method: 'GET', path: '/issues/{issueId}/comments', auth: 'signed', retry: true },
  issueAttachmentAdd: { method: 'POST', path: '/issues/attachments/batch', auth: 'signed', retry: true },
  issueAttachmentList: { method: 'GET', path: '/issues/{issueId}/attachments', auth: 'signed', retry: true },
  issueAttachmentListByTarget: { method: 'GET', path: '/attachments', auth: 'signed', retry: true },
  issueSourceList: { method: 'GET', path: '/issue-sources', auth: 'signed', retry: true },
  issueSourceRegister: { method: 'POST', path: '/issue-sources/batch', auth: 'signed', retry: true },
  issueSourceUpdate: { method: 'PUT', path: '/issue-sources/{id}', auth: 'admin', retry: true },
  issueSourceDelete: { method: 'DELETE', path: '/issue-sources/{id}', auth: 'admin', retry: true },

  // ── Files (3) ──────────────────────────────────────────────────────
  fileUpload: { method: 'POST', path: '/files', auth: 'signed', retry: false },
  fileDownload: { method: 'GET', path: '/files/{fileId}', auth: 'signed', retry: true },
  fileDelete: { method: 'DELETE', path: '/files/{fileId}', auth: 'admin', retry: true },

  // ── Ops / admin (6) ────────────────────────────────────────────────
  health: { method: 'GET', path: '/health', auth: 'public', retry: true },
  version: { method: 'GET', path: '/version', auth: 'public', retry: true },
  shutdown: { method: 'POST', path: '/admin/shutdown', auth: 'local', retry: true },
  adminAccounts: { method: 'GET', path: '/admin/accounts', auth: 'admin', retry: true },
  adminSetRole: { method: 'PUT', path: '/admin/accounts/{accountId}/role', auth: 'admin', retry: true },
  adminResetPassword: { method: 'POST', path: '/admin/accounts/{accountId}/password', auth: 'admin', retry: false },
} as const satisfies Record<string, CastboardEndpoint>

export type CastboardEndpointName = keyof typeof CASTBOARD_ENDPOINTS

/** Protocol prefix (overridable via `options.prefix`) */
export const CASTBOARD_DEFAULT_PREFIX = '/dsh-teamwork/v1'

/** Endpoint → group (guard against table/implementation drift; tests assert both key sets are identical) */
export const CASTBOARD_ENDPOINT_OWNER = {
  auth: ['authToken', 'authRegister', 'authLogin', 'authMe', 'authLogout', 'authPassword', 'authAccountLookup'],
  project: ['projectList', 'projectMembers'],
  teamworkProject: [
    'teamworkProjectList',
    'teamworkProjectMine',
    'teamworkProjectDetail',
    'teamworkProjectAccounts',
    'teamworkProjectCreate',
    'teamworkProjectUpdate',
    'teamworkProjectDelete',
    'teamworkProjectMemberAdd',
    'teamworkProjectMemberRemove',
    'teamworkProjectTransferOwner',
  ],
  teamworkDevice: ['teamworkDeviceMine', 'teamworkDeviceDelete'],
  device: ['deviceSync', 'deviceList'],
  issue: [
    'issueSubmit',
    'issueList',
    'issueGet',
    'issueReplace',
    'issueAbandon',
    'issueUpdateStatuses',
  ],
  issueAttachment: ['issueAttachmentAdd', 'issueAttachmentList', 'issueAttachmentListByTarget'],
  issueComment: [
    'issueCommentListSince',
    'issueCommentCursor',
    'issueCommentAdd',
    'issueCommentList',
  ],
  issueSource: [
    'issueSourceList',
    'issueSourceRegister',
    'issueSourceUpdate',
    'issueSourceDelete',
  ],
  issueWorkspace: ['workspaceUpsert', 'workspaceList'],
  file: ['fileUpload', 'fileDownload', 'fileDelete'],
  ops: ['health', 'version'],
  admin: ['shutdown', 'adminAccounts', 'adminSetRole', 'adminResetPassword'],
} as const satisfies Record<string, readonly CastboardEndpointName[]>

/** Capability key: `{id}` → `:id` (the server's `ENDPOINTS` use Express-style placeholders) */
export function capabilityKey(endpoint: CastboardEndpoint): string {
  return `${endpoint.method} ${endpoint.path.replace(/\{([^}]+)\}/g, ':$1')}`
}

/** Get the capability key from an endpoint name (used to compare `/version.endpoints[]`) */
export function endpointCapabilityKey(name: CastboardEndpointName): string {
  return capabilityKey(CASTBOARD_ENDPOINTS[name])
}
