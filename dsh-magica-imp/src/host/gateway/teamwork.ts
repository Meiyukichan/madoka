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
export function createTeamworkGateway(options: TeamworkGatewayOptions = {}): MessageGateway {
  const client = options.client ?? new CastboardClient()
  const log = options.log

  return {
    async submit(input) {
      const result = await client.issueCreate({
        issueId: input.issueId,
        title: input.title,
        detail: input.detail,
        assignerMeta: { title: input.assignerMetaTitle },
        assignee: input.assignee,
        assigneeInstance: input.assigneeInstance,
        cwd: input.cwd,
        source: input.source,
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

    async addComment(input) {
      const result = await client.castboardAddIssueComments(input.issueId, [{
        commentId: randomUUID(),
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
      return { ok: true, commentId: randomUUID() }
    },

    async uploadAttachment(input) {
      log?.('warn', 'gateway-attachment-unsupported', `${input.issueId}/${input.commentId}: ${input.path}`)
      return { ok: false, error: 'attachment-upload-unsupported' }
    },
  }
}
