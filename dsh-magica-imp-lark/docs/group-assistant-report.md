# 飞书群聊助手：测试报告与实现指南

> 日期：2026-12-02。范围：`dsh-magica-imp-lark` 的群聊（group）场景，从入群、@ 消息、不 @ 的普通消息、图片/文件、卡片到群信息查询。
> 结论先说：群聊主链路已全部打通；外部群受限需开「对外共享」；群 @ 的名字要用 mentions 映射；消息重复是本地发送目标写错，不是平台问题。

---

## 1. 群聊与单聊的差异

| 项 | 单聊（p2p） | 群聊（group） |
|---|---|---|
| `chat_type` | `p2p` | `group` |
| 收消息条件 | 单聊读取权限 | @ 机器人（group_at_msg）或群全部消息（group_msg） |
| 入群/出群 | 无 | `im.chat.member.bot.added_v1` / `deleted_v1` |
| @ 表示 | 无 | 文本里是 `@_user_1` 占位，靠 `mentions` 映射名字 |
| 发送 | `chat_id` 直接发 | 同样 `chat_id`，可用 `<at user_id="ou_…">` 提醒成员 |
| 群信息 | 无 | 群名、头像、成员数、历史消息 |

## 2. 权限

| 能力 | 权限 |
|---|---|
| 群里 @ 机器人 | `im:message.group_at_msg:readonly` |
| 其他机器人 @ 它 | `im:message.group_at_msg.include_bot:readonly` |
| 群全部消息（不发 @ 也收） | `im:message.group_msg`（敏感，需管理员审批） |
| 读消息里的图片/文件 | `im:message:readonly`、`im:resource` |
| 群信息 / 群成员 | `im:chat:readonly` |
| 群历史消息 | `im:message` 读权限 |
| 发消息 | `im:message:send_as_bot` |

## 3. 事件

```jsonc
// bot added
{ "schema": "2.0", "header": { "event_type": "im.chat.member.bot.added_v1" },
  "event": { "chat_id": "oc_…", "operator_id": { "open_id": "ou_…" }, "name": "群名" } }

// bot removed
{ "header": { "event_type": "im.chat.member.bot.deleted_v1" }, "event": { "chat_id": "oc_…" } }

// group messages (@-mention and plain messages both use this)
{ "header": { "event_type": "im.message.receive_v1" },
  "event": { "message": { "chat_type": "group", "chat_id": "oc_…",
    "content": "{\"text\":\"@_user_1 你好\"}",
    "mentions": [{ "key": "@_user_1", "name": "DSH 助手", "id": "ou_…" }] } } }
```

**关键**：`content.text` 里的 `@_user_1` 是占位 key，必须用 `mentions` 数组映射成真实名字，否则历史/日志里全是 `@_user_1`。

## 4. 群聊测试矩阵（全部实际跑过）

| 场景 | 操作 | 结果 |
|---|---|---|
| 入群事件 | 把机器人拉进群 | 收到 `bot-added`，`chatId=oc_example`，群名正确 |
| **出群事件** | 把机器人移出群 | 收到 `bot-deleted`（`chatId=oc_example`，13:09:56）；随后本地群 `chat_id` 记录被删除，不再监听/发送该群 |
| 群 @ 消息 | 群里 @ 机器人 说「晚上好」 | 收到，`chat_type=group`，mention 映射为「DSH 助手」 |
| 不 @ 的普通消息 | 群里直接发文字 | 收到（`im:message.group_msg` 已生效） |
| 群图片 | 群里发一张 JPEG | 下载成功，1,280×798 |
| 群文件 | 群里发 `.md` 文件 | 下载成功，130,311 字节 |
| 群内发文本 | API 发送 | 成功 |
| 群内发图片 | 上传后发 image | 成功 |
| 群内发文件 | 上传后发 file | 成功 |
| 群内 @ 成员 | `<at user_id="ou_…">` | 成功，成员收到提醒 |
| 群单选卡 | A/B 按钮 + 自定义输入 | 点击后原地变绿，回调值正确 |
| 群多选卡 | 三个 `checker` 勾选框 + 自定义 | 提交 `chk_a=true,chk_b=true,chk_c=false,custom="as"`，结果「A、B、as」 |
| 群信息 | `GET /im/v1/chats/:id` | 返回群名、头像 URL、`external=false`、`bot_count=1` |
| 群成员 | `GET /im/v1/chats/:id/members` | 返回成员 open_id/名字；机器人自身不在列表 |
| 群历史 | `GET /im/v1/messages?container_id_type=chat` | 拉到最近消息，含用户文本、系统消息、机器人消息 |

## 5. 问题与解决

| # | 现象 | 根因 | 解决 |
|---|---|---|---|
| 1 | 拉群提示「不支持加入外部群」 | 飞书默认禁止自建应用机器人进外部群 | 开发者后台「版本管理与发布 → 创建版本 → 对外共享」勾选「允许机器人被添加到外部群」；需企业认证；不能与「关联组织应用共享」同开 |
| 2 | 群 @ 消息显示 `@_user_1` | 文本里是 mention 占位 key | 用 `mentions` 数组按 `key` 映射 `name` |
| 3 | 群消息偶发收不到 | `group_msg` 权限未审批 / 只开了 group_at | 申请 `im:message.group_msg` 并由管理员审批 |
| 4 | 同一回复在群里出现两次 | `reply-lark` 把显式群 chat_id 覆盖写进默认单聊目标，后续「单聊回复」实际发到群里 | 显式传 `chat_id` 时不覆盖默认目标 |
| 5 | 请求后几分钟才收到卡片 | 轮次流程先阻塞等 120 秒再处理，已有待办也在等 | 改成「先读收件箱，有消息立即处理；没有才等待」 |
| 6 | 群里机器人被移出后无感知 | 未订阅出群事件 | 订阅 `im.chat.member.bot.deleted_v1`；实测已收到，并清理本地群 `chat_id`（`group-chat.txt`）与追加 `group-cleared` 记录 |
| 7 | 群成员列表里看不到机器人 | 成员接口只列用户 | 用 `bot_count` 字段统计机器人数量 |

## 6. 怎么写一个群聊助手

### 6.1 入群

```ts
'im.chat.member.bot.added_v1': async (data) => {
  const chatId = data.chat_id ?? data.event.chat_id
  // create track / record group name / send welcome message (optional)
}
```

### 6.2 收消息与 @ 判定

```ts
const text = content.text.replace(/@_user_\d+/g, key => `@${nameOf(key)}`)
const mentionedMe = mentions.some(m => m.id === botOpenId)
const isGroup = message.chat_type === 'group'
```

策略建议：

- 默认只响应 **@ 机器人** 的消息（省权限、省噪声）；
- 需要监听全部群消息时申请 `group_msg`，并在配置里加开关 `groupMode: 'mention' | 'all'`；
- @ 所有人（`@_all`）默认不响应，避免刷屏。

### 6.3 回复

- 回到同一个 `chat_id`：`POST /im/v1/messages?receive_id_type=chat_id`；
- 想挂在某条消息下：`POST /im/v1/messages/:message_id/reply`；
- 需要提醒某人：文本里加 `<at user_id="ou_…">名字</at>`（`all` 表示 @所有人）。

### 6.4 群信息与历史

```ts
GET /open-apis/im/v1/chats/:chat_id             // group name, avatar, member count, external
GET /open-apis/im/v1/chats/:chat_id/members     // member open_id / name (bot excluded)
GET /open-apis/im/v1/messages?container_id_type=chat&container_id=:chat_id  // history
```

历史拉取要**加上限**：单次最多 N 条 + 时间窗（例如最近 7 天），游标按 `create_time` 推进。

### 6.5 卡片

- 单选：`select_static`（折叠）或按钮（可见）；
- 多选：三个 `checker` + `form` 提交（可见、点选无回调、提交一次性反馈）；
- 更新：回调返回 `{ toast, card:{type:'raw',data} }`，不要用 PATCH；
- 群里的卡片与单聊同一套 JSON，只是发送目标是群 `chat_id`。

### 6.6 安全

- 只响应 owner / 白名单；
- 群里避免泄露私密信息（群成员可能包含外部用户）；
- 外部群需先开「对外共享」，并注意 OpenAPI 在外部群下的限制。

## 7. 未覆盖

| 项 | 说明 |
|---|---|
| @所有人 | 未测（默认应忽略） |
| 其他机器人 @ 当前机器人 | 权限已申请，未实测 |
| 出群事件 | 已实测：收到 `bot-deleted` 并清理本地群 `chat_id` |
| 语音/视频/表情/位置 | 只测 text/image/file/post |
| 审批类回调 | 只测 `card.action.trigger` |
| 卡片实体（cardkit） | 只有权限，未实测 |
| 多客户端并发 | 未测事件只投一个客户端时的一致性 |
| 大文件 | 未测断点续传与限流 |
| 外部群 | 需先开对外共享 |

## 8. 接口实测结果

```
[PASS] bot added event         入群事件
[PASS] group mention message   群 @ 消息 + mention 映射
[PASS] group all messages      不 @ 的普通消息
[PASS] group image / file      群图片、群文件下载
[PASS] group send text/image/file
[PASS] group card single/multi
[PASS] chat info / members / history
```

## 9. 工具脚本（群聊相关）

| 脚本 | 用途 |
|---|---|
| `probe-group.mjs` | 群信息 / 成员 / 历史一键探测 |
| `send-at.mjs` | 群内带 @ 的文本 |
| `send-card-checks.mjs` | 多选勾选卡 |
| `send-card-buttons.mjs` | 单选按钮卡 |
| `reply-lark.mjs` | 发文本（支持 `--file`，显式 chat_id 不覆盖单聊目标） |
