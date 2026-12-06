# @meiyukichan/dsh-magica-imp-lark

飞书单聊 / 群聊助手，基于 `@meiyukichan/dsh-magica-imp` 的抽象助手 SDK。

## 形态

- 一个飞书 bot = 一个 imp app；
- 一个 `chat_id`（单聊或群）= 一个 imp track（对话频道）；
- 只注册一个模板 `lark-assistant`，label 固定 `lark`；
- 事件走 **WebSocket 长连接**（实时；生命周期挂 `ctx.effect`，卸载即关闭）；
- 不注册蒸馏通道；自定义上下文用 `after`（单聊 `lark_dm` / 群聊 `lark_group`）。

## 目录

```
src/
├─ index.ts            # apply：配置、client、WS、模板发布、provide('imp-lark')
├─ config.ts           # appId/appSecret/domain/label/eventPath/附件上限
├─ service.ts          # 绑定、入向 imp.send、出向、卡片回调
├─ store/
│  ├─ paths.ts         # ~/.dsh/storages/lark 布局
│  ├─ sessions.ts      # lark-sessions.json（先读后改、原子写、按 trackId 反查）
│  ├─ attachments.ts   # 下载到 attachments/<chatId>/<fileKey>/<文件名>
│  └─ atomic.ts
├─ lark/
│  ├─ client.ts        # tenant_access_token 缓存
│  ├─ normalize.ts     # 事件 → 消息（文本/图片/文件/富文本/@）
│  ├─ outbound.ts      # 发文本/图片/文件、切分、@
│  ├─ ws.ts            # 长连接传输
│  └─ cards.ts         # 问题/审批/结果卡片
└─ imp/
   ├─ template.ts      # lark-assistant 模板
   ├─ context.ts       # lark_dm / lark_group 渲染
   ├─ inject.ts        # after 上下文的 section 名与消息体
   └─ interactions.ts  # card.action.trigger 解析
```

## 配置

```jsonc
{
  "appId": "cli_…",
  "appSecret": "…",
  "domain": "feishu",      // 或 lark
  "label": "lark",
  "eventPath": "/plugins/dsh-magica-imp-lark"
}
```

存储根：`$DSH_HOME/storages/lark`。

## 数据

- `lark-sessions.json`：`chatId → { appId, chatType, label, impAppId, impTrackId, userId, userName, currentIssueId, recentIssueIds }`
- `attachments/<chatId>/<fileKey>/<filename>`

## 开发

```sh
node scripts/typecheck.mjs
node --test --test-isolation=none "tests/*.test.ts"
node scripts/build.mjs
```

## 状态

已接入的能力：

- 飞书应用（扫码创建、加密存储凭据、多应用并存）与局域网/内网域名选择；
- 长连接收发（文本、图片、文件、卡片回调）、@ 前缀分片、附件下载与上传；
- 单聊 / 群聊上下文（`imp-lark-context-dm` / `imp-lark-context-group`）；
- 交互卡片：提问（含无选项时的自由输入）与审批回执，并入 castboard 待决表；
- 会话标题跟随群名、延迟消息补历史。

已知限制：

- 长连接断线后不补收断线期间的消息（只有明确的延时消息会触发历史补拉）；
- 一次提问含多个问题时，卡片只呈现第一题。
