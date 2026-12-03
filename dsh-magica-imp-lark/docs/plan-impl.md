# dsh-magica-imp-lark 实现计划（基于 imp 抽象）

> 日期：2026-12-02。目标：用 `dsh-magica-imp` 的抽象助手 SDK，实现飞书助手模板插件，覆盖**单聊 + 群聊**。
> 参考：`dsh-magica-imp/docs/raw/{a,b,c,d}.md`（WeLink 旧逻辑）、`dsh-magica-imp/src`（imp 抽象）、
> `docs/dm-assistant-report.md`、`docs/group-assistant-report.md`（联调结论）。

---

## 1. 调研结论

### 1.1 WeLink 旧逻辑的可复用点

| WeLink 做法 | 对 lark 的映射 |
|---|---|
| 会话 ↔ issue 一对活跃绑定（`welink-sessions.json`） | 会话 ↔ imp track 一对绑定（`lark-sessions.json`） |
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
  id: string                       // 如 'lark-dm' / 'lark-group'
  labels: readonly string[]        // 只对哪些 label 生效（lark 单聊/群聊两个）
  order?: 'after'                  // 目前只支持 after（140）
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
  readonly label: LocalizedText          // 显示名（zh/en）
  readonly description: LocalizedText
  readonly icon?: string                 // 相对路径图片
  readonly capabilities: readonly string[]   // 'p2p' | 'group' | 'attachments' | 'cards' …
  status(): Promise<{ state: 'ready' | 'degraded' | 'error'; detail?: string }>
  listAccounts(): Promise<readonly ImpIntegrationAccount[]>
  addAccount?(input: unknown): Promise<void>       // 扫码/填凭据（由接入方自己实现）
  removeAccount?(accountId: string): Promise<void>
  openSettings?(accountId: string): Promise<void>  // 可选：跳到接入方自己的设置
}

export interface ImpIntegrationAccount {
  readonly id: string                    // appId
  readonly label: string                 // 助手名
  readonly detail?: string               // 状态摘要（由接入方自己算，imp 不解析）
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
├─ lark-apps.json                 # 本机助手实例：appId → { appSecretRef, label, impAppId, createdAt }
├─ lark-sessions.json             # 对话表（核心）
├─ attachments/<chatId>/<fileKey>/<filename>   # 入向附件落盘
└─ logs/                          # 事件与错误日志（logEvent）
```

### 3.1 `lark-sessions.json`

```jsonc
{
  "version": 1,
  "chats": {
    "<appId>/<chatId>": {
      "appId": "cli_…",              // 飞书应用
      "chatId": "oc_…",              // 单聊或群聊
      "chatType": "p2p | group",     // 对话类型
      "label": "冉汆",                // 群名 / 对方名字
      "impAppId": "app-…",           // imp 助手 id
      "impTrackId": "track-…",       // imp 对话频道 id
      "currentIssueId": "issue-…",   // 当前主 issue（可空）
      "recentIssueIds": ["…"],       // 最近 5 个
      "userId": "ou_…",              // 单聊对方 open_id（群聊可空）
      "userName": "snowMiku",        // 显示名
      "retired": false,              // 换绑/退群后置 true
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
├─ src/host/context/extensions.ts        # ImpContextExtension 注册表（after）
├─ src/host/integrations/{schema,registry}.ts   # 接入方注册表
├─ src/host/remote/integrations.ts      # Typert remote：list / accounts / actions
├─ src/client/
│  ├─ index.tsx                         # client apply：locale + settings.section
│  ├─ settings/section.tsx              # 「IM 助手」整页
│  ├─ settings/integration-card.tsx     # 单个接入方卡片
│  ├─ settings/account-list.tsx         # 账号/对话列表
│  ├─ styles/*.module.css
│  └─ locale/{zh.ts,en.ts}
├─ locale/{zh.json,en.json}             # 插件元信息
└─ scripts/build.mjs                    # 增加 client bundle（lib/client.js）
```

### 4.2 lark 插件

```
dsh-magica-imp-lark/
├─ package.json                     # host-only；dsh.bundle.patch
├─ cordis.patch.yml
├─ tsconfig.json / tsconfig.dts.json
├─ scripts/
│  ├─ build.mjs / typecheck.mjs / clean.mjs
├─ src/
│  ├─ index.ts                      # name/inject/apply：解析配置、同步 scaffold、装配与 ctx.effect
│  ├─ config.ts                     # appId、appSecret(secret)、domain、label、eventPath、sessionRoot
│  ├─ service.ts                    # LarkService：sessions 表、入向/出向、生命周期
│  ├─ store/
│  │  ├─ sessions.ts               # lark-sessions.json 读写（先读后改、原子写、ready()）
│  │  └─ attachments.ts            # 下载入向附件到 attachments/<chatId>/<fileKey>/
│  ├─ lark/
│  │  ├─ client.ts                 # tenant_access_token 缓存 + 通用 API 调用 + 限流重试
│  │  ├─ webhook.ts                # /event 路由：challenge、签名、解密、3 秒内 200
│  │  ├─ normalize.ts              # 事件 → { chatId, chatType, senderId, senderName, text, attachments }
│  │  ├─ outbound.ts               # 发文本/图片/文件、<at> 提醒、长文本切分
│  │  └─ cards.ts                  # 问题/审批卡片 JSON 2.0
│  ├─ imp/
│  │  ├─ integration.ts            # 注册 ImpIntegration（状态/账号/对话数/actions）
│  │  ├─ template.ts               # templates.publish（lark-assistant）
│  │  ├─ binding.ts                # chatId → imp app/track/issue 的绑定与换绑
│  │  ├─ inbound.ts                # imp.messages.send（带 author.id/name）
│  │  ├─ outbound.ts               # imp.messages.onResponse → 飞书发送
│  │  ├─ context.ts                # 注册两个 after 上下文（dm / group）
│  │  └─ interactions.ts           # 卡片回调 ↔ imp.interactions
│  └─ http/
│     └─ route.ts                  # ctx.webServer.register(kind:'prefix')
├─ tests/
│  ├─ config.test.ts
│  ├─ sessions.test.ts             # 绑定/换绑/retired/并发
│  ├─ normalize.test.ts            # 文本/图片/文件/富文本/@/mention 映射
│  ├─ webhook.test.ts              # challenge、签名、解密、3s
│  ├─ attachments.test.ts          # 路径清洗、落盘、上限
│  ├─ outbound.test.ts             # 长文本切分、at、图片/文件
│  ├─ context.test.ts              # after 上下文节点
│  └─ integration.test.ts          # 注册描述/状态/账号
├─ docs/
│  ├─ plan-impl.md                 # 本文
│  ├─ dm-assistant-report.md       # 单聊联调报告
│  └─ group-assistant-report.md    # 群聊联调报告
└─ tools/                          # 联调脚本（保留，不随插件发布）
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
