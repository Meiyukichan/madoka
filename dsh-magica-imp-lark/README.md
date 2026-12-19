# @meiyukichan/dsh-magica-imp-lark

把飞书变成 DSH 的前台：**一个飞书机器人 = 一个助手**。在单聊或群聊里跟它说话，
它会自己查资料、记笔记，需要动手时派子任务出去，把结论回给你。

支持文本、图片、文件、富文本、语音、视频和交互卡片。

---

## 安装

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-imp-lark
```

装好后重启 `dsh web`。设置里会出现 **飞书助手** 页。

插件依赖 `@meiyukichan/dsh-magica-imp`（契约）与 `@meiyukichan/dsh-magica-spellbook`（SDK），
会自动装上。**助手宿主**由 `@meiyukichan/dsh-magica-castboard` 提供——只装本插件而没有宿主时，
插件能启动但无法建助手，日志里会出现 `imp-sdk-mismatch` 或直接跳过。

---

## 创建助手

### 走向导（推荐）

设置 → **飞书助手** → 「创建助手」：

1. **填名字**，可选地填人格、勾选要用到的技能；
2. **选谁可以使用**（这一步就是要紧的那一次选择，见下）；
3. 点生成 → 插件调用飞书的应用注册接口，页面出现**二维码**；
4. 用飞书扫码，在手机上确认创建；
5. 页面轮询到 `success` 后自动收尾：
   - 把应用凭据加密存进 `lark-sessions.json`；
   - 回调地址指向本机的插件路由；
   - 在 imp 里建好对应的助手（库目录 + persona + 模板）。

二维码有有效期，过期或失败（`expired` / `failed`）页面会提示，重新生成即可。

### 「谁可以使用」这一项

创建时必须选一次，因为它决定了谁能驱动本机 Agent：

| 选项 | 行为 |
|---|---|
| **所有人可用**（默认） | 白名单为空 = 不限制。任意飞书用户都能给它发消息，群成员都可以直接对话。点「生成二维码」就等于确认了这一点。 |
| **仅白名单** | 只响应白名单里的人。创建后到菜单的「白名单设置」填 union_id；**没填之前不接收任何消息**。 |

选了「仅白名单」却忘了填名单时，助手不会静默地什么都不做：设置页卡片上会出现警告条，写明「未确认前任意飞书用户的消息都会被拒绝」，并提供一键改成所有人可用的按钮。

手工接入的应用（配置里填 `appId` / `appSecret`，没走向导）没有这一步选择，因此同样按「未确认」对待，等你显式确认一次。

> 早于这个选项存在的助手（升级上来的）保持原来的开放行为，不会被自己的默认值锁死。

### 接已有应用

如果你已经有一个飞书应用，直接在配置里填 `appId` / `appSecret`。前提是那个应用：

- 开了下面的**权限**并**发布了版本**；
- 订阅了 `im.message.receive_v1`（以及两个 bot 进出群事件）。

### 建好之后

在飞书里搜索这个机器人开一个单聊，或者把它拉进群，就能开始说话。
第一轮对话时插件会把「主人」绑到第一个说话的人身上，之后只有主人能下达需要权限的指令。

---

## 权限与事件

扫码建应用时自动申请；手工建应用时请照抄。

| 权限 | 用途 |
|---|---|
| `im:message.p2p_msg:readonly` | 收单聊消息 |
| `im:message.group_at_msg:readonly` | 收群里 @ 机器人的消息 |
| `im:message.group_at_msg.include_bot:readonly` | 群内**其他机器人** @ 它的消息 |
| `im:message.group_msg.include_bot:read` | 群里所有用户**和其他机器人**的消息（不含自己发的） |
| `im:message.group_msg` | 群里所有用户消息 |
| `im:message:readonly` | 读消息内容 |
| `im:message:send_as_bot` | 以机器人身份发言 |
| `im:resource` | 上传 / 下载附件 |
| `im:chat:readonly` | 读群名、群成员 |
| `cardkit:card:write` | 发 / 更新交互卡片 |

事件订阅：

| 事件 | 用途 |
|---|---|
| `im.message.receive_v1` | 收消息 |
| `im.chat.member.bot.added_v1` | 机器人被拉进群：绑定频道 |
| `im.chat.member.bot.deleted_v1` | 机器人被移出群：解绑 |
| `card.action.trigger`（回调） | 卡片按钮 |

> 权限和事件变更**必须发布应用版本**才生效。改完记得在开放平台点一次「创建版本并发布」，
> 否则线上还是旧配置。

---

## 能收什么

| 类型 | 记成什么 | 附件 |
|---|---|---|
| `text` | 原文；`@某人` 还原成 `@名字`，超链接保留 `文本(url)` | — |
| `image` | 空文本 | 图片（`image_key`） |
| `file` | 空文本 | 文件（`file_key` + 原文件名） |
| `post`（富文本） | 标题 + 各行文本、链接 | 行内图片、文件 |
| `audio`（语音） | `[语音 3 秒]` | `voice.opus` |
| `media`（视频） | `[视频 8 秒]` | 视频（原名或 `video.mp4`）+ **封面图** |
| `sticker` / `todo` / `vote` / `location` … | 目前忽略 | — |

消息内容结构（飞书侧字段）：

```jsonc
// audio
{ "file_key": "file_v2_xxx", "duration": 3200 }          // duration is in milliseconds

// media
{ "file_key": "file_v2_xxx", "image_key": "img_xxx",
  "file_name": "demo.mp4", "duration": 8000 }

// file
{ "file_key": "file_v2_xxx", "file_name": "报告.pdf" }
```

### 语音和视频不会自动变成文字

飞书的语音识别接口只收 **pcm**（而飞书语音是 opus，要先转码）、**限 60 秒**、需要单独的付费权限；
视频没有理解接口。

所以插件把文件原样交下去：

- 语音 → `voice.opus` 附件，正文标注 `[语音 N 秒]`；
- 视频 → 视频文件 + 封面图，正文标注 `[视频 N 秒]`。**封面是图片，模型能直接看**。

需要真正理解内容时，由助手派子任务处理（转写、抽帧、看封面）。

### 附件落盘

```
$DSH_HOME/storages/lark/attachments/<chatId>/<fileKey>/<清洗后的文件名>
```

文件名会去掉路径分隔符和控制字符；缺扩展名时按内容类型补。单个附件上限 **50 MB**，
单条消息最多 **10 个**附件（超出的部分丢弃并记日志）。

---

## 能回什么

| 出向 | 说明 |
|---|---|
| 文本 | 自动分片（长回复不会被平台截断）；`@某人` 用平台语法发 |
| 图片 / 文件 | 从助手库读文件上传 |
| 卡片 | 提问（单选 / 多选 / 无选项时自由输入）、审批（批准 / 拒绝） |

出向走 `imp_response`：会话里只有这个工具发出来的内容会到达用户。
在 issue 上写评论**不会**回到对话（这是设计，协议里也写了）。

---

## 怎么跟它说话

**单聊**：直接发消息。

**群聊**：

- 只 @ 它 → 它才醒（依赖 `group_at_msg`）；
- 拿到 `group_msg` 之后，群里的消息它都能看到，可以像普通群成员一样参与。

**多个助手在同一个群**：

两个助手都申请 `im:message.group_msg.include_bot:read` 之后，它们互相能看见对方的发言
（`group_msg` 单独不含机器人消息，这是飞书的推送规则决定的）。

> ⚠️ **已知行为**：多助手同群时，用户说一句话可能**多个助手都回复**（抢答），
> 而且它们回复对方时会**一直对话下去**。当前没有做限流或发言权判定——这是有意留待后续优化。

---

## 配置

```jsonc
{
  "appId": "cli_…",              // provide directly when reusing an existing app
  "appSecret": "…",
  "domain": "feishu",            // or "lark" (international, open.larksuite.com)
  "wsDomain": "http://127.0.0.1:3999", // optional WS/event-gateway override (e.g. local mock); REST still uses domain
  "label": "lark",               // imp template label; key for outbound routing
  "eventPath": "/plugins/dsh-magica-imp-lark",   // callback route prefix
  "maxAttachments": 10,          // max attachments per message
  "maxAttachmentBytes": 52428800, // max size per attachment (bytes), default 50MB
  "devInject": false,            // dev only: enable /dev/inject to feed messages directly
  "historyBackfill": true        // backfill history by cursor after reconnect
}
```

| 字段 | 默认值 | 备注 |
|---|---|---|
| `root` | `$DSH_HOME/storages/lark` | 存储根，测试时可覆盖 |
| `appId` / `appSecret` | — | 不给就走扫码向导 |
| `domain` | `feishu` | `lark` = 国际版 |
| `wsDomain` | 同 `domain` | 只覆盖 WS/事件网关（例如本地 mock）；REST/出向仍用 `domain` |
| `label` | `lark` | 改它要同步改模板与出向订阅 |
| `eventPath` | `/plugins/dsh-magica-imp-lark` | 必须以 `/` 开头 |
| `maxAttachments` | `10` | 非正数回落默认 |
| `maxAttachmentBytes` | `50 MiB` | 同上 |
| `devInject` | `false` | 也可用 `DSH_LARK_DEV_INJECT=1` 打开 |
| `historyBackfill` | `true` | 关闭后断线期间的消息不会补 |

---

## 数据文件

```
$DSH_HOME/storages/lark/
├─ lark-sessions.json      # chatId → binding info
└─ attachments/<chatId>/<fileKey>/<文件名>
```

`lark-sessions.json` 的每条记录：

```jsonc
{
  "appId": "cli_…",
  "chatType": "p2p" | "group",
  "label": "单聊" | "群名",
  "impAppId": "…",          // corresponding assistant
  "impTrackId": "…",        // corresponding channel
  "userId": "…",            // owner
  "userName": "…",
  "currentIssueId": "…",
  "recentIssueIds": ["…"]
}
```

写入是「先读后改 + 原子写」，多个助手并行不会互相覆盖。

---

## 故障排查

| 日志事件 | 含义 / 怎么办 |
|---|---|
| `lark-not-configured` | 没有 `appId`/`appSecret` 也没建过应用。走向导或填配置 |
| `lark-disabled` | 配置被显式关掉了 |
| `imp-sdk-mismatch` | 装载的宿主契约版本与插件期望不一致，升级或降级到同一批 |
| `lark-template-failed` | 模板发布失败（label 被别的插件占了？） |
| `lark-assistant-create-failed` | 应用建好了但 imp 建助手失败，看 detail |
| `lark-contexts-unavailable` | 宿主没提供上下文注册面（版本太旧） |
| `lark-message-delayed` | 消息比发出时间晚到很多，已按「延迟」处理并触发回补 |
| `lark-backfill-failed` / `lark-backfill-fetch-failed` | 补历史失败（网络 / 权限） |
| `lark-arrival-backfill-failed` | 延迟消息触发的补拉失败 |
| `lark-labels-refresh-failed` | 群名同步失败（`im:chat:readonly` 没开？） |
| `lark-response-no-chat` / `lark-response-no-client` | 出向时找不到频道或客户端（会话状态丢了） |
| `lark-interaction-unroutable` | 交互卡片回调找不到对应的待决项（已过期？） |
| `message-blocked` | 白名单拦截 |
| `allowlist-unconfirmed` | 白名单为空且没确认过开放：入站被拒，去设置页确认或填白名单 |
| `message-self-skipped` | 收到自己发的消息，已跳过（正常） |

日志文件：`$DSH_HOME/logs/dsh-magica-imp-lark/log-<周>.ndjson`。

---

## 已知限制

- **长连接断线期间的消息不补收**：只有被判定为「明显延迟」的消息才触发历史回拉；
- **一次提问含多个问题时，卡片只呈现第一题**；
- 语音 / 视频不转写、不抽帧（见上文）；
- 群里多个助手存在抢答与互相追问，未做限流；
- 群名、成员列表依赖 `im:chat:readonly`，没开时标题会用 `chatId`。

---

## 开发

```sh
node scripts/typecheck.mjs
node --test --test-isolation=none "tests/**/*.ts"
node scripts/build.mjs        # lib/index.js + lib/client.js
```

打开 `devInject` 后可以用 `POST /lark-api/dev/inject` 直接喂一条入向消息，
走与真实推送完全相同的链路（省掉扫码和真机）。

## 许可

[MIT](../LICENSE)
