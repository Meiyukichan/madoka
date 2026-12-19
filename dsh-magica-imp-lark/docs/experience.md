# 飞书助手接入 · 踩坑与根因复盘

按「现象 → 根因 → 证据 → 解决」记录，所有条目都来自真机联调（测1 / 测2，DSH 0.2.1-rc.5）。
排查顺序建议从上往下：**先看是链路没到、还是到了但渲染坏**，两者症状很像但改的地方完全不同。

---

## 一、快速判定：消息到哪一步断的

| 现象 | 先看哪条日志 | 含义 |
|---|---|---|
| 飞书没收到任何东西 | lark `message-ingested` / `attachments-received` | 是没收到消息，还是收到了没处理 |
| 收到消息但助手没反应 | imp `message-ingested` / `message-ingest-failed` | issue 没建出来、评论没写进去 |
| 助手回复了但飞书没收到 | imp `response-delivered` / `delivery-failed` | 出向投递失败（chat 绑定丢了） |
| 有卡片但点不动 | lark `card-answered` | 回调没到，或响应格式不对 |
| 上下文没注入 | imp `context-reinjected` / castboard `task-sections-contributed` | 两条腿分别排查 |

---

## 二、交互卡片（坑最多的一块）

> 结论先行：**这个应用支持卡片 JSON 2.0**（客户端够新），所以单选 / 多选 / 审批 / 回执统一用 2.0
> （`schema:'2.0'` + `config` + `header` + `body.elements`），与 `send-card-buttons.mjs`、
> `send-card-checks.mjs` 这两份「当年真机验证通过」的脚本保持同构。

### 1. 点击后卡片没反应（按钮不消失、不显示选择）

- **根因**：卡片回调必须返回 **`{ toast, card: { type: 'raw', data } }`**。直接把卡片本体当响应返回，飞书会忽略。
- **解决**：`src/service.ts` 的 `handleCardAction` 一律经 `cardResponse()` 包装：

  ```ts
  return { toast: { type: 'success', content: '已收到' },
           card: { type: 'raw', data: answeredCard({ title, lines }) } }
  ```

- **别用 PATCH 更新卡片**（客户端会按原卡重建，症状是按钮不消失或出现「请升级客户端」）。

### 2. 卡片只有标题 + 一串文字，没有按钮

- **根因**：`imp` 把问题选项**拼进了 `body`**，事件的 `interaction.options` 是空的；`lark` 的 `questionCard` 拿不到选项自然不生成按钮。
- **证据**：卡片正文正好是选项列表，与 `interactionBody()` 旧实现一致。
- **解决**（`imp/src/host/interactions/bridge.ts`）：
  - payload 单独带 `options: [{ label, description? }]` 与 `multiSelect`；
  - `interactionBody()` 只返回 `questions[0].question`，不再拼选项。

### 3. 标题和正文重复

- **根因**：imp 的 `title` 取自 `questions[0].question`，`body` 也是同一句，header 与正文各渲染一遍。
- **解决**：`bodyText = question.trim() === title.trim() ? '' : question`，相同时只留 header；不同时（如标题「请选择」+ 正文具体问题）照常两段。

### 4. 多选：勾选框正常，但点「提交」没反应 / 回「卡片过期」

- **根因链条（三段）**：
  1. 1.0 结构的 `form` 提交回调**只有 `name` + `form_value`，没有 `value`**（原始回调实测），拿不到 `interaction_id`；
  2. 我们试图用 `message_id` 反查，但映射没命中 → 走「卡片过期」；
  3. 1.0 客户端也**没有 `checker` 组件**（`checker` 是 2.0 的），强塞进 1.0 外壳会被丢弃/降级。
- **解决**：多选改用**卡片 2.0**（与 `tools/send-card-checks.mjs` 同构）：

  ```json
  { "schema": "2.0", "body": { "elements": [
    { "tag": "form", "name": "checks_form", "elements": [
      { "tag": "checker", "name": "chk_0", "text": { "tag": "plain_text", "content": "A" } },
      { "tag": "button", "name": "submit", "form_action_type": "submit",
        "behaviors": [{ "type": "callback",
                        "value": { "action": "imp_pick", "interaction_id": "…", "submit": true } }] } ] } ] } }
  ```

  提交回调里同时有 `action.value`（拿 interaction id）和 `form_value.chk_N`（拿勾选值）；
  服务端按发送时记住的题面把 `chk_<index>` 翻译回选项文字，再 `interactions.answer({ interactionId, selected })`。
- **踩坑记录**：中途为了兼容「1.0 客户端」写过「form 包按钮」「把 id 拼进按钮 name」「服务端维护选中态重绘」，
  全都不如直接用 2.0 干净——**客户端支持 2.0 时不要绕**。

### 5. `230099 Failed to create card content`

- **根因**：把**单选**按钮包进 `form`（`form_action_type:'submit'`）。`form` 只适合多选勾选与自定义输入。
- **解决**：单选就是「一组裸按钮 + `behaviors[].value`」，不包 `form`。

### 6. 卡片显示「请升级至最新版本客户端」

- **根因**：客户端 < 7.20 时不支持卡片 2.0（[官方文档](https://open.feishu.cn/document/feishu-cards/card-json-v2-structure?lang=zh-CN)：低版本只显示兜底升级文案）。
- **判断**：用 `tools/probe-card-variants.mjs` 在同一会话各发一张 1.0 / 2.0 探针，看客户端真实渲染。**本应用客户端支持 2.0**，不需要 1.0 兜底。

### 7. 提问「被打断」

- **根因**：卡片发送失败（如 230099）时异常抛到投递层，交互长时间送不达，助手会自行降级成文字提问。
- **建议**：`sendCard` 失败时在 lark 侧降级发一条文本（「请在 DSH 会话里回答」），而不是让提问被中断。

---

## 三、评论附件

### 6. 评论里出现「发送了 1 个附件」，但 `<issue_comments>` 里没有附件元素

- **根因 A（id 错位）**：`addComment` 写评论用 `commentId = A`，却把 `randomUUID()`（另一个 id）返回给上传用，附件挂到了不存在的评论上。
- **根因 B（字段取错）**：castboard 的 `listSince` 映射用了 `String(item.id)`（自增行号）而不是 `item.commentId`（UUID）。服务端同时返回两者，附件按 UUID 挂载。
- **证据**：

  ```
  服务端行：{"id":1025,"commentId":"8b115708-…"}
  castboard 投递：comment id "1027"（数字）
  deliver.attachments-after-sync: ready=0
  ```

- **解决**：
  - `imp` 的 `addComment` 只生成一次 `commentId`，写评论与挂附件共用；
  - `castboard/src/host/pipeline/sdk-face.ts` 改为 `String(item.commentId ?? item.id)`。

### 7. 附件挂上了，但投递时还没就绪

- **根因**：评论先落库、附件后挂上；castboard 的 inbox/投递一发现评论就同步附件，赶在绑定之前 → 只会同步到空列表。
- **解决**（照 castboard 评论工具的顺序）：**先挂附件、再写评论**。服务端允许先给一个还不存在的 `commentId` 挂附件（实测 200）：

  ```
  file.upload → issue.attachment.add({ targetType:'comment', targetId: commentId })
  → castboardAddIssueComments([{ commentId, content }])
  ```

- **接口选择**：用 SDK 的 `client.issue.attachment.add([...])`；`client.issueAttachmentAdd` 运行时并不存在，`client.raw('/issues/attachments/batch')` 容易二次编码，不要用。

---

## 四、上下文注入（persona / protocol / context-*）

### 8. 冷续跑后具名上下文丢失

- **根因**：重启后会话是「冷续跑」，系统提示词被重建（sections 在），但具名上下文是历史消息，不会自动回来。
- **解决**（照旧 IM 平台的做法，在 imp 侧）：拿 `agents.get(sessionId).ctx`，在 **`agent/pre-step`** 上 `prepend: true` 注册监听，`await next()` 后把消息追加到末尾：

  ```ts
  const decision = await next()
  if (decision.kind === 'reject' || batch.length === 0) return decision
  return { ...decision, messages: [...decision.messages, ...batch] }
  ```

- **时机**：`agent/created`（每会话每进程一次）+ `compaction/end`（每次压缩一次）。
- **不要在 resume 选项里塞上下文**：会变成 N 条各唤醒一轮的排队消息（症状是「等了三批」）。
- **不要用 `injectContext` 抢在轮未 running 时投**：那一刻它返回 false、`pushNamedContext({wake:'idle'})` 返回 `skipped`，注入静默丢失。

### 9. 三条上下文只有一条显示

- **根因**：手搓的消息对象**缺 `id`**，被当成重复消息吞掉；`source.kind` 必须各不相同，否则 `form:'snapshot'` 语义互相作废。
- **解决**：

  ```ts
  { id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
    source: { kind: entry.name, form: 'snapshot', sections: [{ name: entry.name, text }] } }
  ```

### 10. 重投内容陈旧

- **根因**：provider 缓存了渲染结果。
- **解决**：每次 `collect()` 都重新渲染，动态读取 `cwd` / `bot` / `owner` / 当前 `issueId` / 群名 / 人格文件。

---

## 五、会话、issue 与工作区

### 11. 重启后换了 issue / 会话

- **根因**：旧规则是「关系表里查不到会话就换单」，但重启后会话是懒启动的（关系表有 ≤3s 延迟），每次重启都白换。
- **解决**：铁律「重启不换 issue」。只有 **castboard 完全不认识这条 issue 且已过 2 分钟宽限** 才换；另外 **会话被归档**（`workspaceRegistry.archivedSessionIds`）要立刻换单——归档=关掉，恢复不了。
- 换单前把旧 issue 置 `abandoned`（`gateway.abandon`），否则它会一直被当成待办再拉起会话。

### 12. 会话标题带 chat_id 尾号

- **解决**：频道标签规则——单聊固定 `单聊`，群聊用真实群名；每次加载 WS 就绪时重新查群名并 `relabel + retitle`（用户可能在飞书里改名）。

### 13. 工作区标题是 UUID

- **根因**：DSH 的工作区在**会话第一次运行**时才登记，比助手表晚，启动那拍必然扑空。
- **解决**：加载时立刻试一次，再补 4 拍（15s 间隔）重试，抓到即停；用 `chainId` 保证同一时刻只有一条重试链。

### 14. `<assistant owner>` 一直是本机账号（`<local-account>`）

- **根因**：`setOwner` 只在建单分支跑；已绑定的老会话走复用分支，永远补不上。且 owner 不该随「谁最后发言」变化。
- **解决**：
  - 事件移到每条消息都补一次；
  - owner 是**助手主人，一个人**：`bot` 用 `/bot/v3/info` 的 `open_id`（无需权限），`owner` 用应用所有者（需 `application:application:self_manage`），拿不到退回首条消息发送者；
  - `setOwner` 只在 owner 还是裸账号（不含 `(`）时允许覆盖一次，之后锁定。

---

## 六、人格与协议文本

### 15. 路径反斜杠

- **解决**：`persona/discipline.md`、`persona/`、`events/` 等统一用 `/`；`cwd` 也输出正斜杠。

### 16. persona 缺 `source`

- **解决**：根元素写成 `<imp_<label>_persona source="template:<templateId>">`。

### 17. 上下文里的 `user=` 只有 id

- **解决**：`user="<open_id> <名字>"`，正文只写名字；名字来源：通讯录（需 `contact:contact.base:readonly`）→ 会话成员（`im/v1/chats/:id/members`）→ 退 open_id。

### 18. 评论 `author` 永远是共享库账号

- **根因**：共享库 API 不接受自定义 `author`，服务端按登录账号写。
- **解决**：渲染 `<comment author="…">` 时从正文前缀 `[id name HH:mm]` 解析名字（`castboard/src/host/context/speaker.ts`），解析不到才回退账号。

---

## 七、需要开通的权限（踩过的）

| 能力 | 权限 | 缺失时的报错 |
|---|---|---|
| 读通讯录姓名 | `contact:contact.base:readonly` | `99991672` |
| 读应用所有者 | `application:application:self_manage` | `99991672` |
| 收消息事件 | `im:message.p2p_msg:readonly` 等 | 长连接 ready 但无事件 |
| 会话成员列表 | 机器人必须在会话里 | `232011` / `232010`（跨租户） |
| 发卡片 | 无需额外权限 | `230099`（卡片内容非法） |

---

## 八、工具脚本速查

| 脚本 | 用途 |
|---|---|
| `tools/probe-card-variants.mjs` | 四种卡片结构对照（1.0/2.0、按钮/下拉），打印服务端保存的 JSON |
| `tools/send-card-buttons.mjs` / `send-card.mjs` | 老脚本（**2.0 + 另一个应用凭据**，测1 用不了，改用上面的探针） |
| `tools/probe-names.mjs` | 姓名解析三条路线的完整返回体 |
| `tools/render-persona.mjs` / `render-protocol.mjs` | 渲染真实 persona / protocol，对照设计文档 |
| `tools/inject.mjs` / `drive.mjs` / `capture-event.mjs` | 开发注入、助手/频道管理、卡片回调抓取 |
