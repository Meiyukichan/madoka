/**
 * imp 的默认共享库网关：直接用 teamwork SDK 建 issue / 写评论 / 查状态。
 *
 * 设计（docs/plan-imp-sdk.md §共享库客户端）：核心机制在 imp 内；
 * 接入插件不需要知道 teamwork。`useGateway` 仍可覆盖（测试或换库）。
 *
 * @module dsh-magica-castboard/host/imp/gateway/teamwork
 */
import { randomUUID } from 'node:crypto'

import { CastboardClient } from '@meiyukichan/dsh-magica-teamwork'

import type { MessageGateway } from '../messages/types.ts'

export interface TeamworkGatewayOptions {
  /** 直接给一个客户端（测试用）。运行时优先用 `clientOf` 懒取。 */
  readonly client?: CastboardClient
  /**
   * 懒取主 SDK 客户端。
   *
   * 为什么懒取：宿主（castboard）的 SDK 客户端要等 `ready()` 之后才有，而网关在装配期就建好了。
   * 另外自建客户端没有鉴权，`client.accountId` 为空 → 建单直接 `owner-account-missing`。
   */
  readonly clientOf?: () => CastboardClient | undefined
  /** 本机实例标识（身份文件优先，见 `resolveSelfDevice`）。 */
  readonly instanceOf?: () => string | undefined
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
  // 每次调用时取一次：宿主客户端可能比网关晚就绪；都没有才自建（自建仅供离线/测试）。
  const clientOf = (): CastboardClient => options.client ?? options.clientOf?.() ?? new CastboardClient()
  const log = options.log

  return {
    async submit(input) {
      const result = await clientOf().issueCreate({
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
      const result = await clientOf().issue.get(issueId)
      if (result.ok) return { status: result.data.status }
      if (result.code === 'not_found') return null
      throw new Error(`${result.code}: ${result.reason}`)
    },

    /** 共享库当前登录账号就是 issue 的 assignee/assigner。 */
    ownerAccount() {
      return clientOf().accountId ?? undefined
    },

    /** 本机实例（`ip:port`）：shared library 按它决定派给哪台机器。 */
    ownerInstance() {
      // 宿主解析出来的实例优先（身份文件 → 网卡地址，见 `resolveSelfDevice`）：
      // SDK 客户端自己的 `mineInstance` 只是网卡 IP，远端实例在外部不可达。
      return options.instanceOf?.() ?? clientOf().mineInstance
    },

    async retitle(issueId, title) {      // PUT 是全字段覆盖但「未传字段保留原值」，所以只给 title 就只改标题。
      try {
        const result = await clientOf().issue.replace(issueId, { title })
        if (result.ok) return { ok: true }
        if (result.code === 'not_found') return { ok: false, error: 'issue-gone' }
        log?.('warn', 'gateway-retitle-failed', `${issueId}: ${result.code}: ${result.reason}`)
        return { ok: false, error: 'rejected', detail: `${result.code}: ${result.reason}` }
      } catch (error) {
        // 接口抛错（网络/参数）不能变成静默失败：上面的调用方会吞掉 promise 异常。
        log?.('warn', 'gateway-retitle-failed', `${issueId}: ${error instanceof Error ? error.message : String(error)}`)
        return { ok: false, error: 'rejected', detail: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 换单后把旧 issue 收口成终态：留着它调度器会当成待办再拉一次会话。 */
    async abandon(issueId) {
      const result = await clientOf().issue.replace(issueId, { status: 'abandoned' })
      if (result.ok) return { ok: true }
      // 已经不存在（或已被别人收口）不算失败：目标是「它不再是待办」。
      if (result.code === 'not_found') return { ok: true }
      log?.('warn', 'gateway-abandon-failed', `${issueId}: ${result.code}: ${result.reason}`)
      return { ok: false, error: `${result.code}: ${result.reason}` }
    },

    async addComment(input) {
      // commentId 优先用调用方预分配的（附注要先于发布挂好）；没有就自己生成。
      const commentId = input.commentId ?? randomUUID()
      // 顺序与 castboard 的评论工具一致：**附件先就绪，评论后可见**。
      // 服务端允许先给一个还不存在的 commentId 挂附件（实测 200），
      // 这样 castboard 的 inbox 一发现评论就能同步到附件；反过来就会漏（真机踩过）。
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

    /** 单独挂附件（正文分段等场景仍走这条）；写评论时优先用 `addComment({ attachments })`。 */
    async uploadAttachment(input) {
      return await attachFile(clientOf(), log, input.commentId, input.path)
    },
  }
}

/**
 * 两步挂附件，照抄 castboard 的 `attachArtifact`（`src/index.ts`）：
 * ① `file.upload` 拿 fileId；② `issue.attachment.add([{ targetType:'comment', … }])`。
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
