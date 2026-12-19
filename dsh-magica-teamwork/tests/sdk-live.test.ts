/**
 * **Real-server integration**: start a real server (Fastify + SQLite + real HTTP) and call the protocol endpoints one by one through the transport layer.
 *
 * Division of labor with `sdk-transport.test.ts` (mock fetch):
 *  - That side proves "the pipeline logic is right";
 *  - This side proves "**the real server really talks back**": freshly signed JWTs pass the guard, paths/fields/status codes/error codes all line up,
 *    and idempotency and concurrency arbitration take effect on the real database.
 *
 * Covers: version probe → register → authMe → create project → create issue → claim arbitration → comment idempotency → delta cursor →
 *       file upload/download → attach (type mapping) → workspace → device → pagination → partial overwrite → admin surface → error normalization.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startServer } from '../src/server/main.js'
import {
  CASTBOARD_ENDPOINTS,
  CastboardAuth,
  CastboardTransport,
  type CastboardAccount,
  type CastboardAttachment,
  type CastboardAuthGrant,
  type CastboardAuthSession,
  type CastboardComment,
  type CastboardDevice,
  type CastboardDeviceWorkspace,
  type CastboardFileInfo,
  type CastboardHealth,
  type CastboardIssue,
  type CastboardIssuePage,
  type CastboardProject,
  type CastboardProjectDetail,
  type CastboardStatusBatchResult,
  type CastboardTeamworkPage,
  type CastboardVersion,
} from '../src/sdk/index.js'

const PASSWORD = 'correct horse battery'
const ACCOUNT = 'alice-live'

let server: Awaited<ReturnType<typeof startServer>>
let dataDir = ''
let transport: CastboardTransport
const authHome = mkdtempSync(join(tmpdir(), 'dsh-teamwork-live-auth-'))
const badAuthHome = mkdtempSync(join(tmpdir(), 'dsh-teamwork-live-bad-auth-'))
const auth = new CastboardAuth({
  home: authHome,
  authExchange: async (input) => {
    const result = await transport.call<CastboardAuthGrant>('authToken', {}, { body: input })
    if (!result.ok) throw Object.assign(new Error(result.reason), { status: result.status, code: result.code })
    if (result.data === null || typeof result.data !== 'object') throw new Error('/auth/token 响应不是对象')
    return result.data
  },
})

function b64(plain: string): string {
  return Buffer.from(plain, 'utf8').toString('base64')
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'dsh-teamwork-live-'))
  server = await startServer({ dataDir, port: 0, log: () => {}, rateLimit: false })
  transport = new CastboardTransport({
    baseUrl: `http://127.0.0.1:${server.port}/dsh-teamwork/v1`,
    auth,
  })
})

after(async () => {
  await transport.dispose()
  await server.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(authHome, { recursive: true, force: true })
  rmSync(badAuthHome, { recursive: true, force: true })
})

test('真机联调：一条完整链路（注册→项目→issue→认领→评论→附件→工作区→设备）', async () => {
  // ① Capability probe (public, no session)
  const version = await transport.call<CastboardVersion>('version')
  assert.equal(version.ok, true)
  if (!version.ok) return
  assert.equal(version.data.protocol, 'dsh-teamwork/1')
  assert.equal(version.data.endpoints.length, 50)
  transport.setCapabilities(version.data.endpoints)
  for (const name of Object.keys(CASTBOARD_ENDPOINTS) as (keyof typeof CASTBOARD_ENDPOINTS)[]) {
    assert.equal(transport.supports(name), true, `${name} 未出现在 /version.endpoints[]`)
  }

  // ② Register (public; password as base64) → the first account is automatically administrator
  const registered = await transport.call<CastboardAuthSession>('authRegister', {}, {
    body: { accountId: ACCOUNT, password: b64(PASSWORD), displayName: '联调账号' },
  })
  assert.equal(registered.ok, true, registered.ok ? '' : registered.reason)
  if (!registered.ok) return
  assert.equal(registered.data.account.globalRole, 'administrator')
  assert.equal(typeof registered.data.accountToken, 'string')
  assert.equal(registered.data.accountToken.length, 64)

  auth.acceptSession({
    accountId: registered.data.account.accountId,
    accountToken: registered.data.accountToken,
    ttlSeconds: registered.data.ttlSeconds,
    displayName: registered.data.account.displayName,
    globalRole: registered.data.account.globalRole,
  })
  await auth.refresh()

  // ③ Headers obtained from /auth/token pass the real guard
  const me = await transport.call<{ account: CastboardAccount }>('authMe')
  assert.equal(me.ok, true, me.ok ? '' : `${me.code}: ${me.reason}`)
  if (me.ok) assert.equal(me.data.account.accountId, ACCOUNT)

  // ④ Create a project (201 + ProjectDetailVo; owner = creator)
  const project = await transport.call<CastboardProjectDetail>('teamworkProjectCreate', {}, {
    body: { name: '联调项目', visibility: 'private', description: 'live test' },
  })
  assert.equal(project.ok, true, project.ok ? '' : `${project.code}: ${project.reason}`)
  if (!project.ok) return
  assert.equal(project.data.owner, ACCOUNT)
  assert.equal(project.data.members.length, 1)
  assert.equal(project.data.members[0]!.role, 'owner')
  const projectId = project.data.id

  const mine = await transport.call<CastboardProject[]>('projectList')
  assert.equal(mine.ok, true)
  if (mine.ok) assert.ok(mine.data.some((p) => p.id === projectId))

  const paged = await transport.call<CastboardTeamworkPage<CastboardProject>>('teamworkProjectList', {}, {
    query: { pageNum: 1, pageSize: 10 },
  })
  assert.equal(paged.ok, true)
  if (paged.ok) {
    assert.equal(paged.data.pageNum, 1)
    assert.equal(paged.data.pageSize, 10)
  }

  // ⑤ Create an issue (C1; whole batch is atomic)
  const issueId = `live-${Date.now()}`
  const submitted = await transport.call<string[]>('issueSubmit', {}, {
    body: [
      {
        issueId,
        title: '联调 issue',
        detail: '正文',
        assignee: ACCOUNT,
        projectId,
        urgency: 'urgent',
        dependsOn: JSON.stringify([]),
        source: 'self',
      },
    ],
  })
  assert.equal(submitted.ok, true, submitted.ok ? '' : `${submitted.code}: ${submitted.reason}`)
  if (submitted.ok) assert.deepEqual(submitted.data, [issueId])

  const got = await transport.call<CastboardIssue>('issueGet', { issueId })
  assert.equal(got.ok, true)
  if (!got.ok) return
  assert.equal(got.data.title, '联调 issue')
  assert.equal(got.data.detail, '正文')
  assert.equal(got.data.status, 'pending')
  assert.equal(got.data.projectId, projectId)
  assert.equal(got.data.assigner, ACCOUNT, 'assigner 必须由 token 决定')
  assert.equal(got.data.urgency, 'urgent')

  // ⑥ Claim arbitration: the first wins; the second gets status_conflict (real conditional update)
  const claim = await transport.call<CastboardStatusBatchResult>('issueUpdateStatuses', {}, {
    body: [
      {
        issueId,
        status: 'accepted',
        expectedStatus: 'pending',
        assigneeInstance: '10.1.2.3:3080',
        assignedAt: new Date().toISOString(),
      },
    ],
  })
  assert.equal(claim.ok, true)
  if (claim.ok) {
    assert.equal(claim.data.success, 1)
    assert.deepEqual(claim.data.failed, [])
  }

  const steal = await transport.call<CastboardStatusBatchResult>('issueUpdateStatuses', {}, {
    body: [{ issueId, status: 'accepted', expectedStatus: 'pending' }],
  })
  assert.equal(steal.ok, true, '批量状态更新即使全失败也是 HTTP 200')
  if (steal.ok) {
    assert.equal(steal.data.success, 0)
    assert.equal(steal.data.failed[0]!.reason, 'status_conflict')
  }

  const afterClaim = await transport.call<CastboardIssue>('issueGet', { issueId })
  assert.equal(afterClaim.ok, true)
  if (afterClaim.ok) {
    assert.equal(afterClaim.data.status, 'accepted')
    assert.equal(afterClaim.data.assigneeInstance, '10.1.2.3:3080')
    assert.ok(afterClaim.data.assignedAt !== null)
  }

  // ⑦ Comment idempotency: same commentId twice → same record
  const commentId = `c-${Date.now()}`
  const firstComment = await transport.call<CastboardComment>('issueCommentAdd', { issueId }, {
    body: { content: '第一条评论', commentId, commentRole: 'assignee', commentAuthorType: 'agent' },
  })
  assert.equal(firstComment.ok, true, firstComment.ok ? '' : `${firstComment.code}: ${firstComment.reason}`)
  const secondComment = await transport.call<CastboardComment>('issueCommentAdd', { issueId }, {
    body: { content: '第一条评论', commentId },
  })
  assert.equal(secondComment.ok, true)
  if (firstComment.ok && secondComment.ok) {
    assert.equal(firstComment.data.id, secondComment.data.id, '同 commentId 必须返回已存在的那条')
    assert.equal(secondComment.data.content, '第一条评论')
  }

  const listed = await transport.call<CastboardComment[]>('issueCommentList', { issueId })
  assert.equal(listed.ok, true)
  if (listed.ok) assert.equal(listed.data.length, 1)

  // ⑧ Comment delta cursor (global)
  // Note: the protocol returns `{ maxId }` as-is; folding it into a `number` is the composite layer's `castboardCommentCursor()` job (M2)
  const cursor = await transport.call<{ maxId: number }>('issueCommentCursor')
  assert.equal(cursor.ok, true)
  if (cursor.ok) assert.ok(cursor.data.maxId > 0)

  const increment = await transport.call<{ items: CastboardComment[]; nextSinceId: number; hasMore: boolean }>(
    'issueCommentListSince',
    {},
    { query: { sinceId: 0, limit: 10 } },
  )
  assert.equal(increment.ok, true)
  if (increment.ok) {
    assert.ok(increment.data.items.length >= 1)
    assert.ok(increment.data.nextSinceId >= increment.data.items.at(-1)!.id)
    assert.equal(typeof increment.data.hasMore, 'boolean')
  }

  // ⑨ Files: raw upload → attach (output → wire assignee) → list maps back → downloaded bytes match
  const bytes = Buffer.from('hello castboard', 'utf8')
  const uploaded = await transport.callRaw('fileUpload', {}, {
    body: bytes,
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-name': encodeURIComponent('联调 产物.txt'),
    },
  })
  assert.equal(uploaded.ok, true, uploaded.ok ? '' : `${uploaded.code}: ${uploaded.reason}`)
  if (!uploaded.ok) return
  const file = (await uploaded.data.json()) as CastboardFileInfo
  assert.equal(file.size, bytes.length)
  assert.match(file.fileId, /^[0-9a-f-]{36}$/)

  // The transport layer sees the same wire field names: targetType / targetId / role
  const attached = await transport.call<{ count: number }>('issueAttachmentAdd', {}, {
    body: [{ targetType: 'issue', targetId: issueId, fileId: file.fileId, role: 'assignee', fileName: '联调 产物.txt' }],
  })
  assert.equal(attached.ok, true, attached.ok ? '' : `${attached.code}: ${attached.reason}`)

  const attachments = await transport.call<CastboardAttachment[]>('issueAttachmentListByTarget', {}, {
    query: { targetType: 'issue', targetId: issueId },
  })
  assert.equal(attachments.ok, true)
  if (attachments.ok) {
    assert.equal(attachments.data.length, 1)
    assert.equal(attachments.data[0]!.role, 'assignee', '线上值就是 assigner/assignee（无门面翻译）')
    assert.equal(attachments.data[0]!.targetType, 'issue')
  }

  const downloaded = await transport.callRaw('fileDownload', { fileId: file.fileId })
  assert.equal(downloaded.ok, true)
  if (downloaded.ok) {
    const buffer = Buffer.from(await downloaded.data.arrayBuffer())
    assert.deepEqual(buffer, bytes)
  }

  // ⑩ Two workspace granularities (strict shape validation for index)
  const indexRow = await transport.call<CastboardDeviceWorkspace>('workspaceUpsert', {}, {
    body: { instance: '10.1.2.3:3080', type: 'index', detail: '# 项目索引' },
  })
  assert.equal(indexRow.ok, true, indexRow.ok ? '' : `${indexRow.code}: ${indexRow.reason}`)
  if (indexRow.ok) {
    assert.equal(indexRow.data.type, 'index')
    assert.equal(indexRow.data.workspaceId, null)
  }

  const badShape = await transport.call('workspaceUpsert', {}, {
    body: { instance: '10.1.2.3:3080', type: 'index', detail: 'x', workspaceId: 'ws-1' },
  })
  assert.equal(badShape.ok, false)
  if (!badShape.ok) assert.equal(badShape.code, 'invalid_workspace_shape')

  const workspaces = await transport.call<CastboardDeviceWorkspace[]>('workspaceList', {}, {
    query: { type: 'index' },
  })
  assert.equal(workspaces.ok, true)
  if (workspaces.ok) assert.ok(workspaces.data.some((w) => w.instance === '10.1.2.3:3080'))

  // ⑪ Full device sync + active list
  const synced = await transport.call<{ synced: number; deactivated: number }>('deviceSync', {}, {
    body: { devices: [{ host: '10.1.2.3', port: 3080, os: 'linux' }] },
  })
  assert.equal(synced.ok, true, synced.ok ? '' : `${synced.code}: ${synced.reason}`)
  if (synced.ok) assert.ok(synced.data.synced >= 1)

  const devices = await transport.call<CastboardDevice[]>('deviceList')
  assert.equal(devices.ok, true)
  if (devices.ok) {
    assert.ok(devices.data.some((d) => d.host === '10.1.2.3' && d.port === 3080))
    assert.ok(devices.data.every((d) => d.status === 'active'))
  }

  // ⑫ Pagination: page matches pageNum (issue list)
  const page = await transport.call<CastboardIssuePage>('issueList', {}, {
    query: { status: 'accepted', pageNum: 1, pageSize: 5 },
  })
  assert.equal(page.ok, true)
  if (page.ok) {
    assert.ok(page.data.total >= 1)
    assert.equal(page.data.pageNum, 1)
    assert.equal(page.data.pageSize, 5)
  }

  // ⑬ Partial overwrite: change only urgency; other fields must not be cleared
  const patched = await transport.call<CastboardIssue>('issueReplace', { issueId }, {
    body: { urgency: 'relaxed' },
  })
  assert.equal(patched.ok, true, patched.ok ? '' : `${patched.code}: ${patched.reason}`)
  if (patched.ok) {
    assert.equal(patched.data.urgency, 'relaxed')
    assert.equal(patched.data.title, '联调 issue', '未传字段必须保留原值')
    assert.equal(patched.data.status, 'accepted', '未传 status 不许被重置')
    assert.equal(patched.data.assigneeInstance, '10.1.2.3:3080')
  }

  // ⑭ Admin surface (administrator): account list
  const accounts = await transport.call<CastboardTeamworkPage<CastboardAccount>>('adminAccounts', {}, {
    query: { pageNum: 1, pageSize: 10 },
  })
  assert.equal(accounts.ok, true)
  if (accounts.ok) assert.ok(accounts.data.items.some((a) => a.accountId === ACCOUNT))

  // ⑮ Health check (public)
  const health = await transport.call<CastboardHealth>('health')
  assert.equal(health.ok, true)
  if (health.ok) {
    assert.equal(health.data.ok, true)
    assert.ok(Number.isFinite(Date.parse(health.data.serverTime)))
  }
})

test('真机联调：错误归一（404 / unknown_field / 401 → login_required / 能力闸）', async () => {
  const missing = await transport.call<CastboardIssue>('issueGet', { issueId: 'not-exist-live' })
  assert.equal(missing.ok, false)
  if (!missing.ok) {
    assert.equal(missing.status, 404)
    assert.equal(missing.code, 'issue_not_found')
  }

  const unknownField = await transport.call('issueSubmit', {}, {
    body: [{ title: 'x', assignee: ACCOUNT, bogusField: 1 }],
  })
  assert.equal(unknownField.ok, false)
  if (!unknownField.ok) {
    assert.equal(unknownField.status, 400)
    assert.equal(unknownField.code, 'unknown_field')
  }

  // Wrong accountToken → /auth/token 401 invalid_credentials → transport folds it into login_required and clears headers
  let badTransport!: CastboardTransport
  const badAuth = new CastboardAuth({
    home: badAuthHome,
    authExchange: async (input) => {
      const result = await badTransport.call<CastboardAuthGrant>('authToken', {}, { body: input })
      if (!result.ok) throw Object.assign(new Error(result.reason), { status: result.status, code: result.code })
      if (result.data === null || typeof result.data !== 'object') throw new Error('/auth/token 响应不是对象')
      return result.data
    },
  })
  badAuth.acceptSession({ accountId: ACCOUNT, accountToken: 'f'.repeat(64), ttlSeconds: 3600 })
  badTransport = new CastboardTransport({
    baseUrl: `http://127.0.0.1:${server.port}/dsh-teamwork/v1`,
    auth: badAuth,
  })
  try {
    const denied = await badTransport.call<{ account: CastboardAccount }>('authMe')
    assert.equal(denied.ok, false)
    if (!denied.ok) {
      assert.equal(denied.status, 401)
      assert.equal(denied.code, 'login_required')
    }
    assert.equal(await badAuth.headers(), null, '认证失败后 headers 必须清空')
  } finally {
    await badTransport.dispose()
  }

  // Capability gate: an endpoint the server did not declare → unsupported, zero requests
  const gated = new CastboardTransport({
    baseUrl: `http://127.0.0.1:${server.port}/dsh-teamwork/v1`,
    auth,
    capabilities: ['GET /projects/mine'],
  })
  try {
    const unsupported = await gated.call('issueGet', { issueId: 'x' })
    assert.equal(unsupported.ok, false)
    if (!unsupported.ok) assert.equal(unsupported.code, 'unsupported')

    const allowed = await gated.call<CastboardProject[]>('projectList')
    assert.equal(allowed.ok, true, allowed.ok ? '' : allowed.reason)
  } finally {
    await gated.dispose()
  }
})
