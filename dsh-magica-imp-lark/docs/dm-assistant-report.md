# 飞书单聊助手：测试报告与实现指南

> 日期：2026-12-02。范围：`dsh-magica-imp-lark` 的单聊（p2p）场景，从建应用、收消息、发消息、附件到卡片交互。
> 结论先说：单聊链路已全部打通；卡片更新必须用**回调返回值**而不是 PATCH；多选要在**提交时**反馈一次，别用下拉或整卡刷新。

---

## 1. 应用与权限（实测清单）

### 1.1 创建

用官方 SDK 的扫码建应用（OAuth 2.0 Device Authorization Grant）：

```js
import * as Lark from '@larksuiteoapi/node-sdk'
await Lark.registerApp({
  addons: { preset: false, scopes: { tenant: [...] }, events: { items: { tenant: [...] } }, callbacks: { items: ['card.action.trigger'] } },
  appPreset: { name: 'DSH 助手', desc: '…' },
  onQRCodeReady: info => { /* QR code: info.url, info.expireIn */ },
  onStatusChange: info => { /* polling / slow_down / … */ },
})
```

- 返回 `client_id` / `client_secret`；
- 二维码 1 小时有效；
- `addons.preset: false` 表示只建机器人底座，再增量加权限。

### 1.2 权限（缺一不可）

| 能力 | 权限 |
|---|---|
| 单聊收消息 | `im:message.p2p_msg:readonly` |
| 群 @ 机器人 | `im:message.group_at_msg:readonly` |
| 其他机器人 @ 它 | `im:message.group_at_msg.include_bot:readonly` |
| 群全部消息（敏感） | `im:message.group_msg` |
| 读消息里的图片/文件 | `im:message:readonly`、`im:resource` |
| 发消息 | `im:message:send_as_bot` |
| 读群信息 | `im:chat:readonly` |
| 卡片实体（可选） | `cardkit:card:write` |

### 1.3 事件与回调

- 事件：`im.message.receive_v1`、`im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1`
- 回调：`card.action.trigger`
- 订阅方式：本地开发用「长连接」（开发者后台 → 事件与回调 → 订阅方式）

---

## 2. 单聊测试矩阵（全部实际跑过）

| 场景 | 操作 | 结果 |
|---|---|---|
| 收文本 | 单聊发「你好」 | `chat_type=p2p`，`content={"text":"你好"}` |
| 收图片 | 发一张 JPEG | `message_type=image`，`image_key` 下载成功（81,940 字节） |
| 收文件 | 富文本 + 附件 `.md` | `post.files[0].file_key`，下载 130,311 字节 |
| 发文本 | API 发送 | 成功，`message_id` 返回 |
| 回复消息 | API reply | 成功，线程内回复 |
| 发图片 | 上传图 → 发 image | 成功（`image_key` + `message_id`） |
| 发文件 | 上传 file → 发 file | 成功（`file_type=stream`） |
| 下载资源 | `GET /messages/:id/resources/:key?type=file` | HTTP 200，内容完整 |
| 发单选卡（下拉） | `select_static` + `input` + submit | 回调 `form_value {choice, custom}` |
| 发按钮卡 | 两个 `button` | 回调 `action.value {choice}` |
| 发多选卡（下拉） | `multi_select_static` | 回调 `form_value {choices:[...], custom}` |
| 发勾选框卡 | 三个 `checker` + `input` | 回调 `form_value {chk_a,chk_b,chk_c,custom}` |
| 卡片原地更新 | 回调返回新卡 | 绿底「✅ 已收到」，按钮消失 |
| 重复提交 | 连续点击 | `event_id` 去重 + 10 分钟 TTL |
| 长文本 | 1,300+ 字摘要 | 正常发送 |
| 历史补拉 | `GET /im/v1/messages?container_id_type=chat` | 能补回等待期漏掉的消息（按 `create_time` 游标 + `message_id` 去重） |
| 空表单提交 | 选「自定义」但不填内容 | 回调 `form_value.custom=""`，卡片显示「已收到提交（未填写内容）」 |
| 权限增量更新 | `registerApp({ appId })` 二次扫码 | 确认页展示新增权限差异，确认后生效 |
| 发送者过滤 | 只接受 owner 的 `open_id` | 非 owner 的消息记为 `ignored`，不进入处理 |
| 重复扫码幂等 | 对同一 app 重复扫码 | 只是再次确认权限，不会重复建应用 |

---

## 3. 问题与解决（按踩坑顺序）

| # | 现象 | 根因 | 解决 |
|---|---|---|---|
| 1 | 扫码建好应用，发消息收不到 | 只申请了 `im:message`，缺 `im:message.p2p_msg:readonly` 等收消息权限 | 用 `registerApp({ appId })` 增量更新权限，重新扫码确认 |
| 2 | 长连接显示 ready 但无事件 | 订阅方式仍是 Webhook | 开发者后台改为「使用长连接接收事件/回调」 |
| 3 | 卡片回调偶发「目标回调函数未响应」 | 消息处理器里**同步等待附件下载**（最多 30s），堵住回调队列 | 下载改后台异步，回调只做同步入库 + 返回 |
| 4 | 点卡片后一直可重复提交 | 用 `PATCH /im/v1/messages/:id` 更新，返回 200 但客户端按原卡重建 | 改为在 `card.action.trigger` 处理器**返回** `{toast, card:{type:'raw',data}}` |
| 5 | PATCH 后卡片变成「请升级客户端」 | 卡片缺少 `config.update_multi: true`（共享卡片） | 所有可更新卡片显式声明 `config.update_multi`；PATCH 仍不推荐 |
| 6 | 单选下拉「选项没展开」 | `select_static` 默认收起，必须点开 | 属于组件默认行为；需要常显就换按钮/勾选框 |
| 7 | 多选下拉同样折叠 | `multi_select_static` 默认收起 | 改用三个 `checker` 勾选框（可见、点选无回调） |
| 8 | 勾选状态偶发错乱（点 C 显示 A,B） | 测试中重启监听，内存态丢失 | 状态别只放内存；进程重启后应重建或从卡片提交值兜底 |
| 9 | 回复脚本偶发崩溃 | PowerShell 传参遇到特殊标点 | `reply-lark.mjs --file <文本文件>` |
| 10 | 会话里出现 `probe …` 卡片 | 测试组件语法时误发到真实会话 | 探针与正式消息隔离（发到测试群或直接删） |
| 11 | 点击后转圈 1~2 秒 | 回调返回新卡 → 客户端重新渲染 | 多选改为提交时一次性反馈；单选可接受或同样改轻反馈 |

---

## 4. 怎么写一个单聊助手（实现指南）

### 4.1 收消息

```ts
'': async (data) => {
  const sender = data.sender.sender_id.open_id
  const msg = data.message
  // 1) verify sender (owner / allowlist only)
  // 2) dedupe by message_id (events are redelivered; event_id changes)
  // 3) parse content: text / image / file / post
  // 4) return within 3s; run slow work (downloads, library writes) in the background
}
```

要点：

- **只处理 `chat_type=p2p`**（群聊另开策略）；
- 文本从 `content.text` 取；富文本取 `content.content[][]` 里的 `text`/`a`；文件在 `content.files`；
- 图片/文件用 `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file` 下载；
- 附件下载**不要 await 在回调里**。

### 4.2 回消息

```ts
POST /open-apis/im/v1/messages?receive_id_type=chat_id
{ "receive_id": chatId, "msg_type": "text", "content": "{\"text\":\"...\"}" }
```

- 想跟在某条消息下：`POST /im/v1/messages/:message_id/reply`；
- 发图片：先 `POST /im/v1/images`（`image_type=message`）拿 `image_key`；
- 发文件：先 `POST /im/v1/files`（`file_type` 按后缀、`file_name`、`file`）拿 `file_key`。

### 4.3 卡片

- 骨架：`{ schema:'2.0', config:{update_multi:true}, header:{title}, body:{elements} }`；
- 单选：`select_static`（会折叠）或一组 `button`（可见）；
- 多选：三个 `checker` + `form` 提交（可见、点选无回调）；
- 自定义输入：`input` 放进 `form`，提交时读 `form_value.custom`；
- **更新卡片**：回调返回 `{ toast:{...}, card:{ type:'raw', data:newCard } }`；
- 不要在点击时整卡刷新（会转圈），多选统一在提交时反馈一次。

### 4.4 安全

- `app_secret` 只存本地凭据文件，不进模板、不进日志；
- 只响应 `owner open_id`，其它操作人忽略；
- 回调去重：`event_id` 10 分钟 TTL；
- 下载文件名清洗（禁 `..`、控制字符）。

### 4.5 与 imp 的对接（最终形态）

单聊助手最终应作为 `dsh-magica-imp-lark` 插件运行：

| imp 能力 | 飞书实现 |
|---|---|
| `templates.publish` | 插件 `apply` 时发布 `label: 'lark'` 模板 |
| `apps.create` | 填 `appId/appSecret` |
| `tracks.createTrack` | 首次收到 `chat_id` 时创建 |
| `imp.send` | 事件规范化后投递 |
| `onResponse` | 按 `trackId → chat_id` 发送 |
| 交互卡片 | 问题/审批卡片 + 回调转 `imp.interactions` |

当前 `tools/listen-lark.mjs` 是**临时联调桥**（长连接 + inbox 文件），正式插件按 `docs/plan.md` 走 Webhook。

---

## 5. 接口实测结果

```
[PASS] reachability          HTTP 200
[PASS] tenant_access_token   expire=7200s
[PASS] bot_info              name=DSH 助手
[PASS] message_create        文本发送
[PASS] message_reply         回复
[PASS] image_upload          上传图片
[PASS] message_image         发图片消息
[PASS] resource_download     HTTP 200
[PASS] card_send             问题选择卡片
[PASS] card callbacks        card.action.trigger（含 form_value）
```

---

## 6. 未覆盖范围（本次没测，写实现时别当成已验证）

| 项 | 说明 |
|---|---|
| 群聊 | @ 机器人、群全部消息、入群/退群事件都**未实测**（权限已申请，待验证） |
| 语音 / 视频 / 表情 / 位置 | 只测了 text / image / file / post |
| 卡片实体（cardkit） | 只有权限，没有实测 `card_id` 创建与更新 |
| 审批类回调 | 只测了 `card.action.trigger`，没测审批定义回调 |
| 多客户端并发 | 同一应用开多个长连接时事件只投一个客户端，未测状态一致性 |
| 大文件 | 未测断点续传、限速、超时重试 |
| 卡片转发/分享后的交互 | `enable_forward_interaction` 未验证 |
| 群内多机器人互相 @ | `im:message.group_at_msg.include_bot:readonly` 未实测 |

## 7. 已知限制

1. 卡片更新后客户端渲染有 1~2 秒延迟（换卡往返），无法消除；
2. 长连接同应用多客户端时事件**只投一个随机客户端**，不能广播；
3. 长连接不支持「回调订阅」的传统 webhook 语义，但新版 `card.action.trigger` 可以走长连接；
4. PATCH 更新 2.0 卡片不可靠，官方推荐回调响应携带新卡；
5. 附件下载没有断点续传，大文件要自己控超时与并发。

---

## 8. 工具脚本（本仓 `tools/`）

| 脚本 | 用途 |
|---|---|
| `create-lark-app.mjs` | 扫码建应用 / 增量更新权限 |
| `probe-lark.mjs` | 接口探针（token、bot、收发、上传下载、发卡） |
| `listen-lark.mjs` | 临时联调桥：长连接收消息 + 卡片回调 + 附件下载 + inbox |
| `reply-lark.mjs` | 发文本（支持 `--file`） |
| `send-image.mjs` / `send-file.mjs` | 发图片 / 文件 |
| `send-card.mjs` / `send-card-buttons.mjs` / `send-card-multi.mjs` / `send-card-toggle.mjs` / `send-card-checks.mjs` | 各类问题卡片 |
| `poll-messages.mjs` | 历史兜底（按 create_time 补拉） |
| `inbox.mjs` | 先读后提交的收件箱 |
| `wait-inbox.mjs` | 阻塞等待新消息 |
