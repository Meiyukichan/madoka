/**
 * `CastboardClient`: **the main entry**. One instance = one session + one outbound handle + one concurrency gate.
 *
 * Three layers (do not mix):
 *  - **atomic layer** (8 groups, 1:1 with the protocol): `auth` / `project` / `issue` / `teamwork` / `device` / `file` / `ops` / `admin`
 *  - **composite layer** (24 + E1): attached directly to the client (`client.issueClaim(...)`) — this is the layer plugins actually call
 *  - **escape hatch**: `client.request()` / `client.raw()`
 *
 * Construction is **synchronous, no I/O** (protocol address resolution only reads env and config.json, at most one stat).
 *
 * Docs: `docs/design/castboard-sdk-design.zh.md` §0 / §9 / §10
 */

import { CastboardAdminApi } from './admin.js'
import { CastboardAuth, type CastboardAuthDevice, type CastboardAuthGrant } from './auth.js'
import { CastboardAuthApi } from './auth-api.js'
import { CastboardDeviceApi } from './device.js'
import { mineInstance, teamworkBaseUrl, type BaseUrlOptions } from './env.js'
import { CastboardFileApi } from './file.js'
import { CastboardIssueApi } from './issue/index.js'
import { CastboardOpsApi } from './ops.js'
import { CastboardProjectApi } from './project.js'
import { castboardFail, castboardOk, type CastboardResult } from './result.js'
import { CastboardTeamworkApi } from './teamwork/index.js'
import {
  CASTBOARD_DEFAULT_MAX_CONCURRENCY,
  CASTBOARD_DEFAULT_RETRIES,
  CASTBOARD_DEFAULT_TIMEOUT_MS,
  CastboardTransport,
  type CastboardRawOptions,
  type CastboardRequestOptions,
} from './transport.js'
import type { CastboardEventLoggerLike } from './log.js'
import { setCastboardLogger } from './log.js'
import type { CastboardFetch, CastboardFetchOptions } from './net.js'
import type { CastboardGlobalRole, CastboardOs } from './types.js'
import * as composite from './sdk.js'
import type {
  CastboardIssueAbandonResult,
  CastboardIssueAddCommentsResult,
  CastboardIssueAttachmentDownloadOptions,
  CastboardIssueAttachmentDownloadResult,
  CastboardIssueClaimResult,
  CastboardIssueCommentInput,
  CastboardIssueCreateInput,
  CastboardIssueCreateManyResult,
  CastboardIssueCreateResult,
  CastboardIssueFinalizeInput,
  CastboardIssueFinalizeResult,
  CastboardIssueRoutedInput,
  CastboardIssueRoutingResult,
  CastboardIssueStatuses,
  CastboardIssueStatusesQuery,
  CastboardIssueUpdateStatusInput,
  CastboardMyInstanceIssues,
  CastboardMyInstanceIssuesOptions,
  CastboardProjectMemberQuery,
  CastboardWorkspaceIndexInput,
  CastboardWorkspacePortalInput,
  CastboardWorkspacePortalQuery,
} from './sdk.js'
import type {
  CastboardComment,
  CastboardCommentIncrement,
  CastboardCommentIncrementQuery,
  CastboardDevice,
  CastboardDeviceWorkspace,
  CastboardIssue,
  CastboardProject,
  CastboardProjectMember,
  CastboardSource,
  CastboardSourceInput,
} from './types.js'

export interface CastboardClientOptions extends BaseUrlOptions {
  // ── Session ───────────────────────────────────────────────────────────
  /** Credential directory; defaults to `~/.dsh/storages/teamwork` (always persisted) */
  home?: string
  /** Inject the session directly (CI / tests); takes precedence over `tokenProvider` */
  credentials?: { accountId: string; accountToken: string; ttlSeconds?: number; displayName?: string | null; globalRole?: CastboardGlobalRole }
  /** Asynchronously resolve a session (custom credential source) */
  tokenProvider?: () => Promise<{ accountId: string; accountToken: string; ttlSeconds?: number } | null>
  /** Optional device info for `/auth/token`; function form gets the latest value on each refresh. */
  authDevice?: CastboardAuthDevice | (() => CastboardAuthDevice | undefined)
  /** Notify the caller to clear its own cache on 401 */
  onTokenInvalid?: () => void
  // ── Identity fallback (for the composite layer) ───────────────────────
  userId?: string
  instance?: string
  os?: CastboardOs
  // ── Transport ─────────────────────────────────────────────────────────
  timeoutMs?: number
  maxConcurrency?: number
  retries?: number
  fetchImpl?: CastboardFetch
  /** TLS / proxy (TLS verifies strictly by default) */
  tls?: CastboardFetchOptions
  onRequest?: (info: { method: string; path: string; status: number; ms: number }) => void
  // ── Capability ────────────────────────────────────────────────────────
  /** Probe `/version` at startup (default false: call `ops.probe()` explicitly or probe before the first business request) */
  probe?: boolean
  strictProtocol?: boolean
  /** Diagnostic logging (the host creates one with the published `createEventLogger` and passes it in) */
  logger?: CastboardEventLoggerLike | null
}

export class CastboardClient {
  readonly baseUrl: string
  readonly timeoutMs: number
  readonly maxConcurrency: number
  readonly maxRetries: number
  readonly userId: string | undefined
  readonly instance: string | undefined
  readonly os: CastboardOs | undefined

  readonly auth: CastboardAuthApi
  readonly project: CastboardProjectApi
  readonly issue: CastboardIssueApi
  readonly teamwork: CastboardTeamworkApi
  readonly device: CastboardDeviceApi
  readonly file: CastboardFileApi
  readonly ops: CastboardOpsApi
  readonly admin: CastboardAdminApi

  private readonly authSession: CastboardAuth
  private readonly transport: CastboardTransport
  private readonly options: CastboardClientOptions
  private readonly initFailure: CastboardResult<never> | null
  private disposed = false

  constructor(options: CastboardClientOptions = {}) {
    this.options = options
    if (options.logger !== undefined) setCastboardLogger(options.logger)

    this.timeoutMs = options.timeoutMs ?? CASTBOARD_DEFAULT_TIMEOUT_MS
    this.maxConcurrency = options.maxConcurrency ?? CASTBOARD_DEFAULT_MAX_CONCURRENCY
    this.maxRetries = options.retries ?? CASTBOARD_DEFAULT_RETRIES
    this.userId = options.userId
    this.instance = options.instance
    this.os = options.os

    const resolved = teamworkBaseUrl(options)
    // On resolution failure, do no I/O: all methods return the same invalid_host envelope
    this.baseUrl = resolved.ok ? resolved.value : ''
    this.initFailure = resolved.ok
      ? null
      : castboardFail({ status: 0, code: 'invalid_host', reason: resolved.reason, value: resolved.value })

    let transportRef: CastboardTransport | undefined
    this.authSession = new CastboardAuth({
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.credentials === undefined
        ? {}
        : {
            credentials: {
              accountId: options.credentials.accountId,
              accountToken: options.credentials.accountToken,
              ttlSeconds: options.credentials.ttlSeconds ?? 259_200,
              displayName: options.credentials.displayName ?? null,
              ...(options.credentials.globalRole === undefined ? {} : { globalRole: options.credentials.globalRole }),
            },
          }),
      ...(options.tokenProvider === undefined
        ? {}
        : {
            tokenProvider: async () => {
              const found = await options.tokenProvider!()
              return found === null
                ? null
                : { accountId: found.accountId, accountToken: found.accountToken, ttlSeconds: found.ttlSeconds ?? 259_200 }
            },
          }),
      authExchange: async (input) => {
        const transport = transportRef
        if (transport === undefined) throw new Error('auth transport is not ready')
        const result = await transport.call<CastboardAuthGrant>('authToken', {}, { body: input })
        if (!result.ok) {
          throw Object.assign(new Error(result.reason), { status: result.status, code: result.code })
        }
        if (result.data === null || typeof result.data !== 'object') {
          throw new Error('/auth/token 响应不是对象')
        }
        return result.data
      },
      ...(options.authDevice === undefined ? {} : { device: options.authDevice }),
      ...(options.onTokenInvalid === undefined ? {} : { onTokenInvalid: options.onTokenInvalid }),
      serverKey: this.baseUrl,
    })

    this.transport = new CastboardTransport({
      baseUrl: this.baseUrl === '' ? 'http://127.0.0.1:3939/dsh-teamwork/v1' : this.baseUrl,
      timeoutMs: this.timeoutMs,
      maxConcurrency: this.maxConcurrency,
      retries: this.maxRetries,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.tls === undefined ? {} : { fetchOptions: options.tls }),
      ...(options.onRequest === undefined ? {} : { onRequest: options.onRequest }),
      auth: this.authSession,
    })
    transportRef = this.transport

    this.auth = new CastboardAuthApi(this.transport, this.authSession)
    this.project = new CastboardProjectApi(this.transport)
    this.issue = new CastboardIssueApi(this.transport)
    this.teamwork = new CastboardTeamworkApi(this.transport)
    this.device = new CastboardDeviceApi(this.transport)
    this.file = new CastboardFileApi(this.transport)
    this.ops = new CastboardOpsApi(this.transport, {
      ...(options.strictProtocol === undefined ? {} : { strictProtocol: options.strictProtocol }),
    })
    this.admin = new CastboardAdminApi(this.transport)

    if (options.probe === true && this.initFailure === null) {
      // Construction stays synchronous: probing goes into a microtask, and failures are only logged (the capability gate does not block by default)
      void Promise.resolve().then(() => this.ops.probe())
    }
  }

  // ── Session state ─────────────────────────────────────────────────────────

  get state(): 'authenticated' | 'login_required' | 'anonymous' {
    return this.authSession.state
  }

  get accountId(): string | null {
    return this.authSession.accountId
  }

  /** Current device instance (local IPv4:3080). */
  get mineInstance(): string {
    return mineInstance()
  }

  get accountToken(): string | null {
    return this.authSession.accountToken
  }

  get globalRole(): CastboardGlobalRole | undefined {
    return this.authSession.globalRole()
  }

  /** Clear the in-memory session (keep the credential file) */
  clearSession(): void {
    this.authSession.clearMemory()
  }

  /** Clear the credential file (`alsoKey` deletes the key too) */
  resetCredentials(alsoKey = false): void {
    this.authSession.clearStored(alsoKey)
  }

  // ── Escape hatch ──────────────────────────────────────────────────────────

  /** Send JSON to a bare path (outside the endpoint table, same host; same pipeline) */
  async request<T>(path: string, options: CastboardRequestOptions = {}): Promise<CastboardResult<T>> {
    if (this.initFailure !== null) return this.initFailure
    return this.transport.request<T>(path, options)
  }

  /** Send a raw request to a bare path */
  async raw(path: string, options: CastboardRawOptions = {}): Promise<CastboardResult<Response>> {
    if (this.initFailure !== null) return this.initFailure
    return this.transport.raw(path, options)
  }

  /** Capability probe (loads `/version.endpoints[]` into the gate) */
  async probe(): Promise<CastboardResult<{ protocol: string; endpoints: string[] }>> {
    if (this.initFailure !== null) return this.initFailure
    return this.ops.probe()
  }

  /**
   * Set the capability list directly (`null` = disable the capability gate).
   *
   * Normal use is `probe()`; this explicit entry point is for **acceptance scripts / gradual degradation**:
   * to verify "how the SDK behaves when the server lacks an endpoint", set it to include only some endpoints.
   */
  setCapabilities(endpoints: readonly string[] | null): void {
    this.transport.setCapabilities(endpoints)
  }

  // ── Composite layer (24 + E1) ──────────────────────────────────────────────

  /** 1: projects I participate in (bare array) */
  castboardMyProjects(): Promise<CastboardResult<CastboardProject[]>> {
    return this.withReady(() => composite.queryMyProjects(this))
  }

  /** 2: project members (`manager:true` keeps only roles that can dispatch work) */
  castboardProjectMembers(projectId: number | string, options?: CastboardProjectMemberQuery): Promise<CastboardResult<CastboardProjectMember[]>> {
    return this.withReady(() => composite.queryProjectMembers(this, projectId, options))
  }

  /** 3: online devices of the given user */
  castboardUserDevices(userId: string): Promise<CastboardResult<CastboardDevice[]>> {
    return this.withReady(() => composite.queryUserDevices(this, userId))
  }

  /** 4: issues under the local instance (pagination + local criteria) */
  castboardMyInstanceIssues(options?: CastboardMyInstanceIssuesOptions): Promise<CastboardResult<CastboardMyInstanceIssues>> {
    return this.withReady(() => composite.queryMyInstanceIssues(this, options))
  }

  /** 5a: create one */
  issueCreate(input: CastboardIssueCreateInput): Promise<CastboardResult<CastboardIssueCreateResult>> {
    return this.withReady(() => composite.issueCreate(this, input))
  }

  /** 5b: batch create */
  issueCreateMany(inputs: readonly CastboardIssueCreateInput[]): Promise<CastboardResult<CastboardIssueCreateManyResult>> {
    return this.withReady(() => composite.issueCreateMany(this, inputs))
  }

  /** 6: single status update */
  issueUpdateStatus(input: CastboardIssueUpdateStatusInput): Promise<CastboardResult<CastboardIssue>> {
    return this.withReady(() => composite.issueUpdateStatus(this, input))
  }

  /** 7: claim (`expectedStatus:'pending'` CAS; do not retry on `status_conflict`) */
  issueClaim(issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueClaimResult>> {
    return this.withReady(() => composite.issueClaim(this, issueIds))
  }

  /** 8: batch abandon */
  issueAbandon(issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueAbandonResult>> {
    return this.withReady(() => composite.issueAbandon(this, issueIds))
  }

  /** 8b: batch route into planning */
  issueRouting(issueIds: readonly string[]): Promise<CastboardResult<CastboardIssueRoutingResult>> {
    return this.withReady(() => composite.issueRouting(this, issueIds))
  }

  /** 8c: start running */
  issueRunning(issueId: string): Promise<CastboardResult<CastboardIssue>> {
    return this.withReady(() => composite.issueRunning(this, issueId))
  }

  /** 8d: finalize + attach artifacts (upload first, then change status) */
  issueFinalize(issueId: string, input: CastboardIssueFinalizeInput): Promise<CastboardResult<CastboardIssueFinalizeResult>> {
    return this.withReady(() => composite.issueFinalize(this, issueId, input))
  }

  /** 9: routing backfill (only accepted / routing allowed) */
  issueRouted(issueId: string, input: CastboardIssueRoutedInput): Promise<CastboardResult<CastboardIssue>> {
    return this.withReady(() => composite.issueRouted(this, issueId, input))
  }

  /** 10a: query source dictionary */
  castboardIssueSources(code?: string): Promise<CastboardResult<CastboardSource[]>> {
    return this.withReady(() => composite.castboardIssueSources(this, code))
  }

  /** 10b: register / update source */
  castboardAddIssueSource(input: CastboardSourceInput): Promise<CastboardResult<CastboardSource>> {
    return this.withReady(() => composite.castboardAddIssueSource(this, input))
  }

  /** 11: download attachments to a local directory (`options.role` omitted = both assigner / assignee roles) */
  castboardDownloadIssueAttachments(
    issueId: string,
    outputDir: string,
    options?: CastboardIssueAttachmentDownloadOptions,
  ): Promise<CastboardResult<CastboardIssueAttachmentDownloadResult>> {
    return this.withReady(() => composite.castboardDownloadIssueAttachments(this, issueId, outputDir, options))
  }

  /** 12a: comments of one issue */
  castboardIssueComments(issueId: string): Promise<CastboardResult<CastboardComment[]>> {
    return this.withReady(() => composite.castboardIssueComments(this, issueId))
  }

  /** 12b: batch append comments (idempotent per `commentId`) */
  castboardAddIssueComments(issueId: string, comments: readonly CastboardIssueCommentInput[]): Promise<CastboardResult<CastboardIssueAddCommentsResult>> {
    return this.withReady(() => composite.castboardAddIssueComments(this, issueId, comments))
  }

  /** 12c: global incremental comments */
  castboardCommentsSince(query?: CastboardCommentIncrementQuery): Promise<CastboardResult<CastboardCommentIncrement>> {
    return this.withReady(() => composite.castboardCommentsSince(this, query))
  }

  /** 12d: comment cursor */
  castboardCommentCursor(): Promise<CastboardResult<number>> {
    return this.withReady(() => composite.castboardCommentCursor(this))
  }

  /** 13a: project index of each instance */
  castboardWorkspaceIndexes(userId?: string): Promise<CastboardResult<CastboardDeviceWorkspace[]>> {
    return this.withReady(() => composite.castboardWorkspaceIndexes(this, userId))
  }

  /** 13b: single workspace portal */
  castboardWorkspacePortal(query: CastboardWorkspacePortalQuery): Promise<CastboardResult<CastboardDeviceWorkspace | null>> {
    return this.withReady(() => composite.castboardWorkspacePortal(this, query))
  }

  /** 13c: report local index */
  castboardUpsertWorkspaceIndex(input: CastboardWorkspaceIndexInput): Promise<CastboardResult<CastboardDeviceWorkspace>> {
    return this.withReady(() => composite.castboardUpsertWorkspaceIndex(this, input))
  }

  /** 13d: report workspace portal */
  castboardUpsertWorkspacePortal(input: CastboardWorkspacePortalInput): Promise<CastboardResult<CastboardDeviceWorkspace>> {
    return this.withReady(() => composite.castboardUpsertWorkspacePortal(this, input))
  }

  /** **E1 (extension)**: batch status lookup, `not_found` folded to `null` (for dependency gating) */
  castboardIssueStatuses(query: CastboardIssueStatusesQuery): Promise<CastboardResult<CastboardIssueStatuses>> {
    return this.withReady(() => composite.castboardIssueStatuses(this, query))
  }

  /** Release the outbound handle (idempotent, never throws); does not delete the credential file */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      await this.transport.dispose()
    } catch {
      /* best-effort */
    }
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  /** When address resolution fails, all methods return the same envelope (zero requests) */
  private withReady<T>(fn: () => Promise<CastboardResult<T>>): Promise<CastboardResult<T>> {
    if (this.initFailure !== null) return Promise.resolve(this.initFailure)
    if (this.disposed) {
      return Promise.resolve(castboardFail({ status: 0, code: 'internal_error', reason: 'client 已 dispose，不能再发请求' }))
    }
    return fn()
  }

  /** Let the composite layer get the current session account (without exposing the session object) */
  get currentUserId(): string | null {
    return this.authSession.accountId
  }

  /** Composite-layer internal: wrap 200 + data into an envelope (keeps the type uniform) */
  static ok<T>(data: T): CastboardResult<T> {
    return castboardOk(200, data)
  }
}
