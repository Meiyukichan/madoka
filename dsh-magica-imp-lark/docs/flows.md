# 飞书机器人：六条关键链路的实现细节

本文只讲「怎么做」，对应 `plan.md` 的落地细节。所有接口路径均来自官方文档实抓（`research/raw/`），
卡片结构来自 `dsh-im/src/channels/feishu/feishu-cards.mjs` 的实测代码。

---

## 1. 创建机器人（应用）

1. 开发者后台 → 创建**企业自建应用**（不是商店应用），拿到 `app_id` / `app_secret`。
2. **添加应用能力 → 机器人**（不添加能力时，消息接口会报「机器人能力未开启」）。
3. 权限（最小集）：
   | 权限 | 用途 |
   |---|---|
   | `im:message` | 接收消息事件 |
   | `im:message:send_as_bot` | 以机器人身份发消息 |
   | `im:resource` | 下载消息里的图片/文件 |
   | `im:chat:readonly` | 读群信息（群名、成员数） |
   | `im:message.group_msg` | **接收群里未 @ 机器人的消息**（敏感权限，需申请） |
   | `im:message:readonly` | 读取用户消息里的图片/文件 |
4. 事件与回调 → 请求地址填 `https://<域名>/plugins/dsh-magica-imp-lark/event`；
   订阅事件 `im.message.receive_v1`、`im.chat.member.bot.added_v1`；
   订阅回调 `card.action.trigger`。
5. 发布版本 → 设置可用范围（全员/部分成员）→ 管理员审核通过后机器人可被搜索到。
6. 插件侧：`apps.create()` 里填 `appId` / `appSecret`；**secret 存凭据，不写模板**。

> 未发布也能收消息：把开发者自己加进「可用范围」即可先测单聊。

## 2. 与机器人单聊

- 用户在飞书搜索机器人名 → 进入会话 → 发消息。
- 收到的事件同样是 `im.message.receive_v1`，关键字段：
  ```jsonc
  {
    "message": {
      "chat_id": "oc_xxx",        // 单聊也有 chat_id
      "chat_type": "p2p",
      "message_type": "text",
      "content": "{\"text\":\"你好\"}"
    },
    "sender": { "sender_id": { "open_id": "ou_xxx" }, "sender_type": "user" }
  }
  ```
- 回复：`POST /open-apis/im/v1/messages/:message_id/reply` 或
  `POST /im/v1/messages?receive_id_type=chat_id`（`receive_id = chat_id`）。
- imp 映射：第一次见到 `chat_id` 时 `tracks.createTrack({ label: <对方名> })`，
  之后所有消息投到该 track；「一个单聊 = 一个 track」。

## 3. 把机器人拉进群

- 事件：`im.chat.member.bot.added_v1`（v2.0 envelope）：
  ```jsonc
  {
    "schema": "2.0",
    "header": { "event_type": "im.chat.member.bot.added_v1", "event_id": "…", "token": "…" },
    "event": {
      "chat_id": "oc_413871888e0d5492e25b173f0812efb7",
      "operator_id": { "open_id": "ou_…", "user_id": "…", "union_id": "…" },
      "external": false,
      "operator_tenant_key": "…",
      "name": "群名称测试"
    }
  }
  ```
- 处理：建 track（label 用 `chat.md` 或事件里的 `name`），可 `GET /im/v1/chats/:chat_id`
  补 `member_count`；给群发一条欢迎语（可选）。
- 另有 `im.chat.member.bot.deleted_v1`（被移出群）→ 归档 track，停止投递。
- 权限：机器人能力 + `im:chat:readonly`；事件本身不需要额外权限。

## 4. 实时监听群消息

- **推送方式**：本插件走 Webhook（`ctx.webServer.register`），不用长连接（见 `plan.md` §0）。
- **能收到什么**：
  - 群里 **@ 机器人** 的消息：默认会推；
  - 群里 **未 @** 的消息：需要 `im:message.group_msg` 权限，否则平台不推；
  - 单聊：全部推。
- **@ 的表示**：`content.text` 里是 `<at user_id="ou_xxx">名字</at>`，
  同时 `message.mentions` 有：
  ```jsonc
  [{ "key": "@_user_1", "id": { "open_id": "ou_…" }, "name": "名字", "tenant_key": "…" }]
  ```
  规范化时把 `<at>` 换成 `@名字`，并从 `mentions` 里取被 @ 的 open_id。
- **去重**：事件会重推，`event_id` 会变；官方明确用 `message_id` 去重。
  插件侧再用 `event_id` 做 10 分钟短缓存，挡住同一推送的重复投递。
- **时限**：3 秒内返回 200；耗时的库操作交给 imp 的后台队列。
- **排序**：事件不保证严格顺序；按 `message.create_time` 排序，`message_id` 兜底。

## 5. 文件 / 图片 / 链接

### 5.1 收到

| 消息类型 | `message_type` | `content` 形状 |
|---|---|---|
| 文本 | `text` | `{"text":"…"}` |
| 图片 | `image` | `{"image_key":"img_…"}` |
| 文件 | `file` | `{"file_key":"file_…","file_name":"报告.pdf"}` |
| 富文本 | `post` | `{"title":"…","content":[[{"tag":"text","text":"…"},{"tag":"a","href":"…","text":"…"},{"tag":"img","image_key":"img_…"}]]}` |
| 音频/视频 | `audio` / `media` | `{"file_key":"file_…","duration":…}` |

下载（必须 `file_key` 与 `message_id` 匹配）：

```
GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file
Authorization: Bearer <tenant_access_token>
→ 二进制；类型看 Content-Type
```

落盘：`<DSH_HOME>/storages/imp-lark/downloads/<message_id>/<清洗后的文件名>`，
文件名禁 `..`、控制字符、路径分隔符。

### 5.2 发出

1. 图片：`POST /im/v1/images`（multipart：`image_type=message` + `image`）→ `image_key`
   → 发 `{"msg_type":"image","content":"{\"image_key\":\"img_…\"}"}`。
2. 文件：`POST /im/v1/files`（multipart：`file_type` + `file_name` + `file`）→ `file_key`
   → 发 `{"msg_type":"file","content":"{\"file_key\":\"file_…\"}"}`。
3. `file_type` 取值：`opus`、`mp4`、`pdf`、`doc`、`xls`、`ppt`、`stream`（未知后缀用 `stream`）。
4. 视频：`msg_type=media`，content `{"file_key":"…","image_key":"<封面>"}`。

### 5.3 链接

- **收到**：文本里的 URL 原样保留；`post` 里是 `{"tag":"a","href":"…","text":"…"}`；
  插件只提取 URL（正则 `https?://`），**不下载、不预览**。
- **发出**：文本里直接写 URL（飞书自动出预览卡）；
  需要富文本时发 `post`，`a` 标签带 `href`。
- 链接卡片（可选）：把 URL 放进卡片的 `markdown` 元素，飞书会渲染成可点链接。

## 6. 问题选择卡片（弹窗式交互）

### 6.1 卡片骨架（JSON 2.0，实测）

```jsonc
{
  "schema": "2.0",
  "header": { "title": { "tag": "plain_text", "content": "请选择" }, "template": "blue" },
  "body": {
    "elements": [
      { "tag": "div", "text": { "tag": "lark_md", "content": "**部署到哪个环境？**" } },
      { "tag": "button", "text": { "tag": "plain_text", "content": "A 环境" }, "type": "primary",
        "width": "fill", "behaviors": [{ "type": "callback", "value": { "action": "pick", "choice": "A" } }] },
      { "tag": "button", "text": { "tag": "plain_text", "content": "B 环境" }, "type": "default",
        "width": "fill", "behaviors": [{ "type": "callback", "value": { "action": "pick", "choice": "B" } }] }
    ]
  }
}
```

### 6.2 单选下拉（`select_static`）

```jsonc
{
  "tag": "select_static",
  "name": "session_pick",
  "placeholder": { "tag": "plain_text", "content": "选择会话" },
  "options": [
    { "text": { "tag": "plain_text", "content": "选项 A" }, "value": "A" }
  ],
  "behaviors": [{ "type": "callback", "value": { "action": "session_pick" } }]
}
```

### 6.3 多选 + 提交（`multi_select_static` 放进 `form`）

```jsonc
{
  "tag": "form",
  "name": "pick_form",
  "elements": [
    {
      "tag": "multi_select_static",
      "name": "choices",
      "placeholder": { "tag": "plain_text", "content": "可多选" },
      "options": [{ "text": { "tag": "plain_text", "content": "A" }, "value": "A" }]
    },
    {
      "tag": "button", "name": "submit", "text": { "tag": "plain_text", "content": "提交" },
      "type": "primary", "form_action_type": "submit",
      "behaviors": [{ "type": "callback", "value": { "action": "pick", "source": "form" } }]
    }
  ]
}
```

### 6.4 回调

- 类型：`card.action.trigger`。
- 关键字段（v2）：`operator.open_id`、`action.value`、`action.form_value`、`action.option`、
  `action.options`（多选值官方当前是**逗号分隔字符串**，旧版是数组——三种形态都要兼容）。
- **更新卡片（2026-12-02 实测）**：不要用 `PATCH /im/v1/messages/:message_id`——它虽然返回
  `code=0`，但回调结束后客户端会按消息里存的原始卡片重建，看起来就是更新被「刷新覆盖」。
  正确做法是在回调处理器的**返回值**里带新卡片：
  ```ts
  return {
    toast: { type: 'success', content: '已收到' },
    card: { type: 'raw', data: answeredCard },   // 整张新卡
  }
  ```
  长连接（WSClient）与 Webhook 两种回调方式都支持；卡片发送时需带
  `config: { update_multi: true }`（共享卡片），否则 PATCH/更新都会被降级。
- 交互结果展示：按钮点击后整卡替换为「✅ 已收到 + 所选值」，按钮消失，自然阻止重复提交；
  如需保留原卡，就改为补发一条结果消息（旧的兼容方案）。
- 去重：`message_id + action + operator.open_id`，TTL 10 分钟，挡双击与重推。
- 操作人校验：只允许 `account.owner` 或白名单内的 open_id 驱动选择；其余忽略。

### 6.5 与 imp 交互桥的映射

| imp 交互 | 卡片 |
|---|---|
| `question`（单选） | 一组 `button`，`value {action:'answer', id, choice}` |
| `question`（多选） | `form` + `multi_select_static` + 提交按钮 |
| `approval`（工具审批） | 三个 `button`：允许一次 / 本会话允许 / 拒绝 |
| 已处理 | 回调返回新卡片，正文改为结果，按钮移除 |

回调到达后调 `imp.interactions.answer(...)`（问题）或 `answer({approved})`（审批）；
`imp` 的交互桥负责超时（10 分钟）与状态机，插件只做卡片与回调的翻译。

---

## 7. 群里「@ 机器人」与「不 @」的策略建议

- 默认：**只有 @ 机器人或单聊才投递**（省权限、省噪声）；
- 需要「监听全部群消息」时，申请 `im:message.group_msg`，并在模板配置里加开关
  `groupMode: 'mention' | 'all'`；
- 群里回复默认 `reply` 到触发消息（线程化），需要独立消息时用 `create`。
