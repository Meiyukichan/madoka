/**
 * imp 的默认共享库网关：直接用 teamwork SDK 建 issue / 写评论 / 查状态。
 *
 * 设计（docs/plan-imp-sdk.md §共享库客户端）：核心机制在 imp 内；
 * 接入插件不需要知道 teamwork。`useGateway` 仍可覆盖（测试或换库）。
 *
 * @module dsh-magica-imp/host/gateway/teamwork
 */
import { randomUUID } from 'node:crypto'

import { CastboardClient } from '@meiyukichan/dsh-magica-teamwork'

import type { MessageGateway } from '../messages/types.ts'

export interface TeamworkGatewayOptions {
  readonly client?: CastboardClient
  readonly log?: (level: 'info' | 'warn', event: string, detail: string) => void
}

/** 用 teamwork 客户端实现 imp 的消息网关。 */
/**
 * client.raw 在运行时自己把 body JSON 序列化，但 SDK 的 ody 类型只写了 string | Uint8Array；
 * 传数组才是对的（传 JSON 字符串会被二次编码，服务端报 \ttachments 必须是 JSON 数组\）。
 * 把这个唯一的类型放宽收在一处，调用点就不用写 `as unknown as string`。
 */
function jsonBody(value: unknown): string {
  return value as unknown as string
}

export function createTeamworkGateway(options: TeamworkGatewayOptions = {}): MessageGateway {
  const client = options.client ?? new CastboardClient()
  const log = options.log

  return {
    async submit(input) {
      const result = await client.issueCreate({
        issueId: input.issueId,
        title: input.title,
        detail: input.detail,
        // castboard 的 `remoteInputOf`：assignerMeta 始终给对象（含标题与正文副本）。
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
        // 设计 §4.4：写成功但读回失败不算失败，issueId 是幂等键。
        if (result.code === 'read_back_failed') return { ok: true, issueId: input.issueId }
        log?.('warn', 'gateway-submit-failed', `${result.code}: ${result.reason}`)
        return { ok: false, error: `${result.code}: ${result.reason}` }
      }
      return { ok: true, issueId: result.data.issue.issueId }
    },

    async status(issueId) {
      const result = await client.issue.get(issueId)
      if (result.ok) return { status: result.data.status }
      if (result.code === 'not_found') return null
      throw new Error(`${result.code}: ${result.reason}`)
    },

    /** 共享库当前登录账号就是 issue 的 assignee/assigner。 */
    ownerAccount() {
      return client.accountId ?? undefined
    },

    /** 本机实例（`ip:port`）：shared library 按它决定派给哪台机器。 */
    ownerInstance() {
      return client.mineInstance
    },

    async retitle(issueId, title) {      // PUT 是全字段覆盖但「未传字段保留原值」，所以只给 title 就只改标题。
      const result = await client.issue.replace(issueId, { title })
      if (result.ok) return { ok: true }
      if (result.code === 'not_found') return { ok: false, error: 'issue-gone' }
      log?.('warn', 'gateway-retitle-failed', `${issueId}: ${result.code}: ${result.reason}`)
      return { ok: false, error: 'rejected', detail: `${result.code}: ${result.reason}` }
    },

    /** 换单后把旧 issue 收口成终态：留着它调度器会当成待办再拉一次会话。 */
    async abandon(issueId) {
      const result = await client.issue.replace(issueId, { status: 'abandoned' })
      if (result.ok) return { ok: true }
      // 已经不存在（或已被别人收口）不算失败：目标是「它不再是待办」。
      if (result.code === 'not_found') return { ok: true }
      log?.('warn', 'gateway-abandon-failed', `${issueId}: ${result.code}: ${result.reason}`)
      return { ok: false, error: `${result.code}: ${result.reason}` }
    },

    async addComment(input) {
      // commentId 必须是我们自己生成的那一个：附件要挂到「同一条评论」上，
      // 之前这里回的是新 randomUUID()，附件就挂到了一个不存在的评论上（真机踩过）。
      const commentId = randomUUID()
      const result = await client.castboardAddIssueComments(input.issueId, [{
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

    /**
     * 两步挂附件，照抄 castboard 的 `attachArtifact`（`src/index.ts`）：
     * ① `file.upload` 拿 fileId；② `issueAttachmentAdd([{ targetType, targetId, fileId, fileName, role }])`。
     *
     * 不用 `client.raw`：SDK 的批量口就是同一个端点，但会正确处理 body 序列化与错误信封。
     */
    async uploadAttachment(input) {
      const [{ readFileSync }, { basename }] = await Promise.all([import('node:fs'), import('node:path')])
      let data: Buffer
      try {
        data = readFileSync(input.path)
      } catch (error) {
        return { ok: false, error: `read-failed: ${error instanceof Error ? error.message : String(error)}` }
      }
      const name = basename(input.path)
      const uploaded = await client.file.upload({ name, data })
      if (!uploaded.ok) {
        log?.('warn', 'gateway-file-upload-failed', `${uploaded.code}: ${uploaded.reason}`)
        return { ok: false, error: `${uploaded.code}: ${uploaded.reason}` }
      }
      const attached = await client.issue.attachment.add([{
        targetType: 'comment',
        targetId: input.commentId,
        fileId: uploaded.data.fileId,
        fileName: name,
        role: 'assigner',
      }])
      if (!attached.ok) {
        log?.('warn', 'gateway-attachment-bind-failed', `${input.commentId}: ${attached.code}: ${attached.reason}`)
        return { ok: false, error: `${attached.code}: ${attached.reason}` }
      }
      log?.('info', 'gateway-attachment-bound', `${input.commentId}: file=${String(uploaded.data.fileId)}`)
      return { ok: true }
    },
  }
}
