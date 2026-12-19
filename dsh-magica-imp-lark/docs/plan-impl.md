# dsh-magica-imp-lark 实现计划（基于 imp 抽象）

> 日期：2026-12-02。目标：用 `dsh-magica-imp` 的抽象助手 SDK，实现飞书助手模板插件，覆盖**单聊 + 群聊**。
> 参考：`dsh-magica-imp/docs/raw/{a,b,c,d}.md`（旧 IM 平台逻辑）、`dsh-magica-imp/src`（imp 抽象）、
> `docs/dm-assistant-report.md`、`docs/group-assistant-report.md`（联调结论）。

---

## 1. 调研结论

### 1.1 旧 IM 平台逻辑的可复用点

| 旧 IM 平台做法 | 对 lark 的映射 |
|---|---|
| 会话 ↔ issue 一对活跃绑定（`legacy-im-sessions.json`） | 会话 ↔ imp track 一对绑定（`lark-sessions.json`） |
| 换 workspace 后 issue 退役、旧 issue 事件不串台 | 换助手/换 bot 后 track 重建；旧 chat 绑定标记 retired |
| 消息进 issue 评论，带发言人 id + 名字 | `imp.send({ author: { account, displayName } })` |
| 附件先落盘再上传共享库 | 下载到 `~/.dsh/storages/lark/attachments/<chatId>/`，再交给 imp |
| 主会话注入 persona + guidance 两个具名上下文，压缩后重投 | imp 已负责 persona/protocol；lark 只注入自己的 `after` 上下文 |
| 蒸馏会话静态指导 + 每轮目标 | lark **不做蒸馏通道**，交给 imp 馆长 |

### 1.2 imp 现有能力（已核实）

- 服务：`templates` / `apps` / `tracks` / `messages` / `channels` / `personaBlocks` / `distillChannels`
- 入向：`imp.messages.send({ appId, trackId, author, text, attachments, msgId })`
- 出向：`imp.messages.onResponse(label, deliver)` / `deliverTo`
- 上下文：persona（含自定义块）、protocol（含扩展节点）；`SECTION_ORDER.after = 140`、
  `customContextSectionOf(label, id)` 已定义
- 缺口：**没有对外暴露的「自定义上下文」注册 API**，需要补一个 `contexts` 注册表

### 1.3 需要给 imp 加的 API（小改动）

```ts
export interface ImpContextExtension {
  id: string                       // e.g. 'lark-dm' / 'lark-group'
  labels: readonly string[]        // which labels this applies to (lark DM/group)
  order?: 'after'                  // only 'after' (140) is supported for now
  render(ctx: ImpContextRenderContext): readonly ImpXmlNode[]
}
imp.contexts.register(ext): () => void
```

`ImpContextRenderContext` 只给 **imp 自己知道的**通用信息：`appId`、`trackId`、`label`、`libraryDir`。
**不给 `chatId` / `chatType`**——那些是平台侧数据，由接入方自己在渲染回调里查自己的表
（lark 用 `trackId` 反查 `lark-sessions.json`）。
装配层在 persona/protocol 之后追加 `imp-<label>-context-<id>` 具名上下文，压缩后随 persona/protocol 重投。

### 1.4 imp 作为「总入口」：接入方注册能力 + 设置页

按你的要求，imp 不只提供 SDK，还要有**统一设置页**（参考 `dsh-im` 的 IM 机器人设置页），
平台插件把自己的 client 注册进来：

```ts
export interface ImpIntegration {
  readonly id: string                    // 'lark'
  readonly label: LocalizedText          // display name (zh/en)
  readonly description: LocalizedText
  readonly icon?: string                 // relative image path
  readonly capabilities: readonly string[]   // 'p2p' | 'group' | 'attachments' | 'cards' …
  status(): Promise<{ state: 'ready' | 'degraded' | 'error'; detail?: string }>
  listAccounts(): Promise<readonly ImpIntegrationAccount[]>
  addAccount?(input: unknown): Promise<void>       // QR scan / credential entry (implemented by the integration)
  removeAccount?(accountId: string): Promise<void>
  openSettings?(accountId: string): Promise<void>  // optional: jump to the integration's own settings
}

export interface ImpIntegrationAccount {
  readonly id: string                    // appId
  readonly label: string                 // assistant name
  readonly detail?: string               // status summary (computed by the integration; imp does not parse it)
}

imp.integrations.register(integration): () => void
```

> **边界**：imp 只感知「接入方 → 账号 → 状态」这一层抽象；**不感知**平台的聊天 id、
> 会话表、附件路径等。平台私有的对话数据由接入方自己维护（lark 就是 `lark-sessions.json`），
> imp 只拿 `trackId` 做通用标识。

设置页（client 半侧）：
- 入口：`settings.section` 新增「IM 助手」整页；
- 内容：接入方列表（图标 + 名称 + 状态点）、每个接入方的账号列表、绑定对话数、
  「添加账号 / 移除账号 / 打开设置」动作；
- 数据：通过 Typert remote 调 host 侧 `integrations.list()` / `accounts()` / `actions()`；
- 实现按 0.2 规范：`@deepseek-ai/dsh-client-ui-primitives` 组件、CSS Modules、`ctx.locale` 中英双语。

> 参考 `dsh-im/plugin-src/client/` 的交互与信息层级（`ds-bot-settings.js`、`bot-settings-tabs.js`、
> `channel-card-meta.js`），但**不照抄**其纯 JS/`h()` 写法，按 AGENTS 的 0.2 组件规范重写。

因此 imp 的改动扩为三块：
1. `contexts` 注册（after 注入）；
2. `integrations` 注册 + remote 查询；
3. client 设置页 + `lib/client.js` 构建产物。

## 2. 总体架构

```
飞书事件 ──POST /plugins/dsh-magica-imp-lark/event──> 验签/解密
                                                      │
                               normalize（sender、chat、附件）
                                                      │
                    lark-sessions.json: chatId ↔ { impAppId, impTrackId, label, chatType }
                                                      │
                                   imp.messages.send({ author: {account, displayName}, ... })
                                                      │
                                               imp track / issue / 会话
                                                      │
                                   imp.messages.onResponse(label, deliver)
                                                      │
                                            发飞书（文本/图片/文件/@）
```

- 一个 `chat_id`（单聊或群）= 一个 imp **track** = 一个「对话频道」；
- 助手（bot）本身 = 一个 imp **app**（凭据 + 库目录）；
- 模板只有一个：`templateId: 'lark-assistant'`、`label: 'lark'`；
- 卡片交互走 imp 的交互桥（问题/审批），不自定义蒸馏通道。

## 3. 数据与存储

根：`~/.dsh/storages/lark/`

```
storages/lark/
├─ lark-apps.json                 # local assistant instances: appId → { appSecretRef, label, impAppId, createdAt }
├─ lark-sessions.json             # conversation table (core)
├─ attachments/<chatId>/<fileKey>/<filename>   # inbound attachments on disk
└─ logs/                          # event and error logs (logEvent)
```

### 3.1 `lark-sessions.json`

```jsonc
{
  "version": 1,
  "chats": {
    "<appId>/<chatId>": {
      "appId": "cli_…",              // Feishu app
      "chatId": "oc_…",              // DM or group chat
      "chatType": "p2p | group",     // chat type
      "label": "群名",                // group name / counterpart name
      "impAppId": "app-…",           // imp assistant id
      "impTrackId": "track-…",       // imp conversation channel id
      "currentIssueId": "issue-…",   // current primary issue (nullable)
      "recentIssueIds": ["…"],       // most recent 5
      "userId": "ou_…",              // DM counterpart open_id (nullable for groups)
      "userName": "example-user",    // display name
      "retired": false,              // set to true after rebinding or leaving the group
      "createdAt": 0, "updatedAt": 0
    }
  }
}
```

铁律：
1. 一个 `chatId` 只有一个活跃 `impTrackId`；
2. 出向只认当前活跃绑定；旧 issue 的迟到事件查不到绑定；
3. 读表前先 `await store.ready()`（异步加载，重启后第一条消息可能先到）。

## 4. 目录结构

### 4.1 imp 侧新增（总入口 + 注册能力）

```
dsh-magica-imp/
├─ src/host/context/extensions.ts        # ImpContextExtension registry (after)
├─ src/host/integrations/{schema,registry}.ts   # integration registry
├─ src/host/remote/integrations.ts      # Typert remote: list / accounts / actions
├─ src/client/
│  ├─ index.tsx                         # client apply: locale + settings.section
│  ├─ settings/section.tsx              # "IM assistants" full page
│  ├─ settings/integration-card.tsx     # single integration card
│  ├─ settings/account-list.tsx         # account/conversation list
│  ├─ styles/*.module.css
│  └─ locale/{zh.ts,en.ts}
├─ locale/{zh.json,en.json}             # plugin metadata
└─ scripts/build.mjs                    # add client bundle (lib/client.js)
```

### 4.2 lark 插件

```
dsh-magica-imp-lark/
├─ package.json                     # host-only; dsh.bundle.patch
├─ cordis.patch.yml
├─ tsconfig.json / tsconfig.dts.json
├─ scripts/
│  ├─ build.mjs / typecheck.mjs / clean.mjs
├─ src/
│  ├─ index.ts                      # name/inject/apply: parse config, sync scaffold, wire up with ctx.effect
│  ├─ config.ts                     # appId, appSecret(secret), domain, label, eventPath, sessionRoot
│  ├─ service.ts                    # LarkService: sessions table, inbound/outbound, lifecycle
│  ├─ store/
│  │  ├─ sessions.ts               # lark-sessions.json read/write (read-modify-write, atomic write, ready())
│  │  └─ attachments.ts            # download inbound attachments to attachments/<chatId>/<fileKey>/
│  ├─ lark/
│  │  ├─ client.ts                 # tenant_access_token cache + generic API calls + rate-limit retry
│  │  ├─ webhook.ts                # /event route: challenge, signature, decrypt, 200 within 3s
│  │  ├─ normalize.ts              # event → { chatId, chatType, senderId, senderName, text, attachments }
│  │  ├─ outbound.ts               # send text/image/file, <at> mentions, long-text splitting
│  │  └─ cards.ts                  # question/approval cards JSON 2.0
│  ├─ imp/
│  │  ├─ integration.ts            # register ImpIntegration (status/accounts/conversation count/actions)
│  │  ├─ template.ts               # templates.publish (lark-assistant)
│  │  ├─ binding.ts                # chatId → imp app/track/issue binding and rebinding
│  │  ├─ inbound.ts                # imp.messages.send (with author.id/name)
│  │  ├─ outbound.ts               # imp.messages.onResponse → send to Feishu
│  │  ├─ context.ts                # register two after contexts (dm / group)
│  │  └─ interactions.ts           # card callbacks ↔ imp.interactions
│  └─ http/
│     └─ route.ts                  # ctx.webServer.register(kind:'prefix')
├─ tests/
│  ├─ config.test.ts
│  ├─ sessions.test.ts             # bind/rebind/retired/concurrency
│  ├─ normalize.test.ts            # text/image/file/rich-text/@/mention mapping
│  ├─ webhook.test.ts              # challenge, signature, decrypt, 3s
│  ├─ attachments.test.ts          # path sanitization, disk writes, limits
│  ├─ outbound.test.ts             # long-text splitting, at, image/file
│  ├─ context.test.ts              # after context nodes
│  └─ integration.test.ts          # registration description/status/accounts
├─ docs/
│  ├─ plan-impl.md                 # this file
│  ├─ dm-assistant-report.md       # DM integration report
│  └─ group-assistant-report.md    # group integration report
└─ tools/                          # integration scripts (kept, not shipped with the plugin)
```

## 5. 关键实现点

### 5.1 入向（飞书 → imp）

1. `webhook.ts` 校验：`url_verification` 原样回 `challenge`；签名 `X-Lark-Signature`；加密体解密；
2. 3 秒内返回 200，重活（下载附件、写 issue）放后台队列；
3. `normalize.ts`：
   - `text`：取 `content.text`，`<at>`/`@_user_N` 用 `mentions` 映射成 `@名字`；
   - `post`：标题 + 段落 `text`/`a`；`files` 作为附件；
   - `image/file`：`image_key` / `file_key` + `file_name`；
   - 发送者：`sender_id.open_id`；名字从群成员表或 `mentions` 取，取不到用 open_id 后 6 位；
4. `attachments.ts`：下载到 `attachments/<chatId>/<fileKey>/<清洗后的文件名>`；
5. `binding.ts`：首次见到 `chatId` → 建 imp track（label = 群名/对方名），写 `lark-sessions.json`；
6. `inbound.ts`：`imp.messages.send({ appId, trackId, author:{ account: openId, displayName }, text, attachments, msgId })`。

### 5.2 出向（imp → 飞书）

- `imp.messages.onResponse('lark', deliver)`：`deliver` 里按 `trackId → chatId` 找到会话，
  文本发 `im/v1/messages`（或 `reply` 到触发消息），附件先上传再发 image/file；
- 长文本按 ~4000 字切分；
- 需要提醒时用 `<at user_id="ou_…">`。

### 5.3 自定义上下文（after）

- 注册两个 `ImpContextExtension`：
  - `lark-dm`：单聊场景；
  - `lark-group`：群聊场景；
- 渲染回调只拿 `{ appId, trackId, label, libraryDir }`；lark 用 `trackId` 反查
  `lark-sessions.json` 得到 `chatId` / `chatType` / 群名等平台数据；
- 两者都 `order: 'after'`，由 imp 在 persona/protocol 之后注入，压缩后随 imp 重投；
- **不注册蒸馏通道**（`distillChannels` 不调用）。

### 5.4 卡片

- 问题卡片：单选 `checker`/按钮、多选勾选、自定义输入；
- 回调：返回 `{ toast, card:{type:'raw',data} }` 原地更新；
- 结果转给 `imp.interactions`（问题/审批）；
- 去重：`event_id` 10 分钟。

## 6. 配置与权限

**配置**：`appId`、`appSecret`（secret）、`domain`、`label`（默认 lark）、`eventPath`、`sessionRoot`（默认 `~/.dsh/storages/lark`）。

**权限**：`im:message`、`im:message:send_as_bot`、`im:resource`、`im:chat:readonly`、
`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message.group_at_msg.include_bot:readonly`、
`im:message.group_msg`、`im:message:readonly`、`cardkit:card:write`。

**事件**：`im.message.receive_v1`、`im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1`。
**回调**：`card.action.trigger`。

## 7. 阶段计划

| 阶段 | 交付 | 验收 |
|---|---|---|
| P0 | imp 改造：`contexts` 注册（after 注入）+ `integrations` 注册 + remote 查询 | imp 单测通过，注册/查询可用 |
| P1 | imp 设置页骨架（client bundle、`settings.section`、接入方列表空态、i18n） | 构建出 `lib/client.js`，设置页可见 |
| P2 | lark 包骨架、config、sessions store、client + token | 单测通过；token 可取 |
| P3 | `/event` webhook（challenge/验签/解密）+ normalize | mock 事件单测；真实 challenge 通过 |
| P4 | 绑定 + inbound → imp.send | 单聊/群聊消息进 imp track |
| P5 | outbound onResponse → 飞书文本 | imp 回复送达 |
| P6 | 附件双向（下载/上传） | 图片/文件跑通 |
| P7 | after 上下文（dm/group） | persona/protocol 之后出现两个上下文 |
| P8 | 卡片 + 交互桥 | 卡片选一次，结果进 interactions |
| P9 | lark 注册到 imp integrations，设置页显示其状态/账号/对话数 | 设置页能看到「飞书」卡片 |
| P10 | 测试、文档、打包 | typecheck/test/build 全绿 |

## 8. 风险与待确认

1. **imp 需新增 `contexts` API**（本文 §1.3），否则 lark 无法用 `after` 注入；
2. Webhook 需要公网可达地址；本地开发仍可用长连接脚本联调；
3. 群成员名字需要 `im:chat:readonly` 拉成员表，或从 `mentions` 取；取不到时用 open_id；
4. 单聊/群聊 label 都用同一个 `lark` 模板，靠上下文区分；
5. 外部群需「对外共享」（已确认，不在本插件范围）。

## 9. 已确认的产品决定

- 单聊和群聊都是**一个对话频道**（`chat_id`）；
- 消息必须带用户 id 和名称（`author.account` + `author.displayName`）；
- 附件落盘路径 `~/.dsh/storages/lark/attachments/<chatId>/<fileKey>/<filename>`；
- 会话表 `lark-sessions.json` 记录 appId、chatId、chatType、label、impAppId、impTrackId；
- **不注册自定义蒸馏 channel**；
- 自定义上下文用 `after` 注入；
- **imp 是总入口**：提供设置页与接入方注册能力，lark 把自己的 client 注册进去；
  设置页只展示「接入方 → 账号 → 状态」，不展示平台聊天细节（imp 不感知 chatId）；
- **平台私有数据归平台**：`lark-sessions.json` 维护 chatId/chatType/label/附件路径等，
  imp 只认 `appId` + `trackId`。
