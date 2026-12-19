/**
 * imp's default shared-library gateway: creates issues / writes comments / queries status directly with the teamwork SDK.
 *
 * Design (docs/plan-imp-sdk.md §shared-library client): core mechanics live in imp; integration
 * plugins do not need to know teamwork. `useGateway` can still override (tests or a different library).
 *
 * @module dsh-magica-castboard/host/imp/gateway/teamwork
 */
import { randomUUID } from 'node:crypto'

import { CastboardClient } from '@meiyukichan/dsh-magica-teamwork'

import type { MessageGateway } from '../messages/types.ts'

export interface TeamworkGatewayOptions {
  /** Supply a client directly (for tests). At runtime `clientOf` is preferred for lazy access. */
  readonly client?: CastboardClient
  /**
   * Lazily obtain the main SDK client.
   *
   * Why lazy: the host's (castboard's) SDK client only exists after `ready()`, while the gateway is
   * built at assembly time. Also a self-made client has no auth and `client.accountId` is empty →
   * issue creation fails with `owner-account-missing`.
   */
  readonly clientOf?: () => CastboardClient | undefined
  /** Local instance identifier (identity file takes priority; see `resolveSelfDevice`). */
  readonly instanceOf?: () => string | undefined
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** Implement imp's message gateway with the teamwork client. */
/**
 * client.raw serializes the body to JSON by itself at runtime, but the SDK's body type only says
 * string | Uint8Array; passing an array is the right way (a JSON string gets double-encoded and the
 * server reports "attachments must be a JSON array"). Keep this single type widening in one place
 * so call sites do not write `as unknown as string`.
 */
function jsonBody(value: unknown): string {
  return value as unknown as string
}

export function createTeamworkGateway(options: TeamworkGatewayOptions = {}): MessageGateway {
  // Fetch once per call: the host client may become ready later than the gateway; build one only if both are absent (offline/tests only).
  const clientOf = (): CastboardClient => options.client ?? options.clientOf?.() ?? new CastboardClient()
  const log = options.log

  return {
    async submit(input) {
      const result = await clientOf().issueCreate({
        issueId: input.issueId,
        title: input.title,
        detail: input.detail,
        // castboard's `remoteInputOf`: assignerMeta is always an object (including copies of title and body).
        assignerMeta: { title: input.assignerMetaTitle, detail: input.detail },
        assignee: input.assignee,
        assigneeInstance: input.assigneeInstance,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        source: input.source,
        sourceInstance: input.sourceInstance,
        urgency: input.urgency,
        permission: input.permission,
        onExist: 'skip',
      })
      if (!result.ok) {
        // Design §4.4: a successful write with a failed read-back is not a failure; issueId is the idempotency key.
        if (result.code === 'read_back_failed') return { ok: true, issueId: input.issueId }
        log?.('warn', 'gateway-submit-failed', `${result.code}: ${result.reason}`)
        return { ok: false, error: `${result.code}: ${result.reason}` }
      }
      return { ok: true, issueId: result.data.issue.issueId }
    },

    async status(issueId) {
      const result = await clientOf().issue.get(issueId)
      if (result.ok) return { status: result.data.status }
      if (result.code === 'not_found') return null
      throw new Error(`${result.code}: ${result.reason}`)
    },

    /** The shared library's current login account is the issue's assignee/assigner. */
    ownerAccount() {
      return clientOf().accountId ?? undefined
    },

    /** Local instance (`ip:port`): the shared library uses it to decide which machine receives the work. */
    ownerInstance() {
      // The host-resolved instance takes priority (identity file → NIC address, see `resolveSelfDevice`):
      // the SDK client's own `mineInstance` is only a NIC IP, and remote instances are unreachable from outside.
      return options.instanceOf?.() ?? clientOf().mineInstance
    },

    async retitle(issueId, title) {      // PUT overwrites all fields but "fields not passed keep their old values", so supplying only title changes only the title.
      try {
        const result = await clientOf().issue.replace(issueId, { title })
        if (result.ok) return { ok: true }
        if (result.code === 'not_found') return { ok: false, error: 'issue-gone' }
        log?.('warn', 'gateway-retitle-failed', `${issueId}: ${result.code}: ${result.reason}`)
        return { ok: false, error: 'rejected', detail: `${result.code}: ${result.reason}` }
      } catch (error) {
        // An API throw (network/params) must not become a silent failure: callers above swallow promise rejections.
        log?.('warn', 'gateway-retitle-failed', `${issueId}: ${error instanceof Error ? error.message : String(error)}`)
        return { ok: false, error: 'rejected', detail: error instanceof Error ? error.message : String(error) }
      }
    },

    /** After replacing the issue, finalize the old one: keeping it would make the scheduler pull it again as pending. */
    async abandon(issueId) {
      const result = await clientOf().issue.replace(issueId, { status: 'abandoned' })
      if (result.ok) return { ok: true }
      // Already gone (or finalized by someone else) is not a failure: the goal is "it is no longer pending".
      if (result.code === 'not_found') return { ok: true }
      log?.('warn', 'gateway-abandon-failed', `${issueId}: ${result.code}: ${result.reason}`)
      return { ok: false, error: `${result.code}: ${result.reason}` }
    },

    async addComment(input) {
      // Prefer the caller-preallocated commentId (annotations must be attached before publishing); generate one otherwise.
      const commentId = input.commentId ?? randomUUID()
      // Order matches castboard's comment tool: **attachments ready first, comment visible after**.
      // The server allows attaching to a commentId that does not exist yet (observed 200),
      // so castboard's inbox can sync attachments as soon as it discovers the comment; the reverse would miss them (hit in production).
      for (const path of input.attachments ?? []) {
        const bound = await attachFile(clientOf(), log, commentId, path)
        if (!bound.ok) return { ok: false, error: bound.error }
      }
      const result = await clientOf().castboardAddIssueComments(input.issueId, [{
        commentId,
        content: input.body,
        commentRole: 'assigner',
        commentAuthorType: 'agent',
      }])
      if (!result.ok) {
        log?.('warn', 'gateway-comment-failed', `${result.code}: ${result.reason}`)
        return { ok: false, error: `${result.code}: ${result.reason}` }
      }
      const failed = result.data.failed[0]
      if (failed !== undefined) return { ok: false, error: `${failed.code}: ${failed.reason}` }
      return { ok: true, commentId }
    },

    /** Attach files separately (still used for split-body scenarios); use `addComment({ attachments })` when writing comments. */
    async uploadAttachment(input) {
      return await attachFile(clientOf(), log, input.commentId, input.path)
    },
  }
}

/**
 * Two-step attach, copied from castboard's `attachArtifact` (`src/index.ts`):
 * ① `file.upload` gets fileId; ② `issue.attachment.add([{ targetType:'comment', … }])`.
 */
async function attachFile(
  client: CastboardClient,
  log: ((level: 'info' | 'warn', event: string, detail: string) => void) | undefined,
  commentId: string,
  path: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [{ readFileSync }, { basename }] = await Promise.all([import('node:fs'), import('node:path')])
  let data: Buffer
  try {
    data = readFileSync(path)
  } catch (error) {
    return { ok: false, error: `read-failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  const name = basename(path)
  const uploaded = await client.file.upload({ name, data })
  if (!uploaded.ok) {
    log?.('warn', 'gateway-file-upload-failed', `${uploaded.code}: ${uploaded.reason}`)
    return { ok: false, error: `${uploaded.code}: ${uploaded.reason}` }
  }
  const attached = await client.issue.attachment.add([{
    targetType: 'comment',
    targetId: commentId,
    fileId: uploaded.data.fileId,
    fileName: name,
    role: 'assigner',
  }])
  if (!attached.ok) {
    log?.('warn', 'gateway-attachment-bind-failed', `${commentId}: ${attached.code}: ${attached.reason}`)
    return { ok: false, error: `${attached.code}: ${attached.reason}` }
  }
  log?.('info', 'gateway-attachment-bound', `${commentId}: file=${String(uploaded.data.fileId)}`)
  return { ok: true }
}
