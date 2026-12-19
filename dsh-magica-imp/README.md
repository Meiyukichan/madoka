# @meiyukichan/dsh-magica-imp

> **一个只有类型的包，决定了「助手」能长成什么样。**

`imp` 是 IM 接入插件与**助手宿主**之间的契约。它不实现任何东西：`lib/index.js` 是一个空模块
（`export {}`），契约的全部内容在 `lib/types/index.d.ts` 里，唯一的运行时导出是握手号
`IMP_SDK_VERSION`。

```
你的场景插件 ──import type──▶ imp ◀──implements── castboard（宿主）
     │                          │                        │
     └──── ctx.get('imp') ──────┴────────────────────────┘
```

宿主是 [`@meiyukichan/dsh-magica-castboard`](../dsh-magica-castboard)：它同时提供任务看板与助手能力，
通过 `ctx.provide('imp', …)` 把能力面暴露出来。接入方（如
[`@meiyukichan/dsh-magica-imp-lark`](../dsh-magica-imp-lark)）只依赖本包的类型。

---

## 为什么是「只有类型」

这不是偷懒，是三层设计决定：

1. **编译期就能发现宿主签名变了**。宿主给 `messages.send` 加一个必填字段，你的插件在你自己的
   `tsc` 里立刻报错，而不是等线上某条消息悄悄丢掉。
2. **运行时零成本、零状态**。跨插件 `import` 一个带实现的模块，会得到第二份模块实例、第二份状态；
   这里根本不存在那个模块，能力只能通过 `ctx.get('imp')` 拿。
3. **契约与宿主可以各自演进**。宿主换实现（castboard 之外也可以有别的宿主）、接入方换平台，
   双方唯一的共同点就是这份 `.d.ts`。

它**不是** SDK 运行时、**不是** HTTP 客户端、**不是**插件——没有 `apply(ctx)`、没有 `inject`、
没有 `dsh.bundle`、没有 `cordis.patch.yml`。

---

## 一个助手是什么

**一个助手 = 一个库目录 + 平台侧身份。** 库就是它的全部记忆：

```
$DSH_HOME/storages/imp/partner/<appId>/
├─ persona/
│  ├─ person.md          # 人格底座：建助手时写一次，之后只有人能改
│  ├─ character.md       # 性格：一行一个持久特质
│  ├─ discipline.md      # 纪律：什么必须做、什么绝对不做
│  ├─ goals.md
│  ├─ places.md
│  └─ relationships/
├─ memory/
│  ├─ index.md           # 目录：先读它才知道去哪儿找
│  ├─ lessons.md · errors.md
│  ├─ topics/ · projects/
│  └─ events/<月>/<日>.md
├─ skills.json           # 会什么（名字 + 一句描述）
├─ docs/ …               # 自定义通道（接入插件声明，可选）
└─ attachments/          # 平台下载下来的图片、文件
```

一个 IM 频道（单聊或群）对应一条 **track**，track 绑定到一条 **issue**——那就是「跟助手说话」的容器。
一条 issue 上累积的，就是那段对话的全部上下文与产物。

---

## 一张图看懂生命周期

```
① 建助手                 ② 入向                    ③ 会话                 ④ 出向
templates.publish   →   messages.send          →   issue 上跑任务     →   messages.onResponse
apps.create             （去重 hasSeen/markSeen）    （Agent 执行）         （按 label 路由回平台）
        │                     │                        │                       │
        └─ 库目录落盘          └─ 评论落盘               └─ 结论写回 issue        └─ 用户看到回复

⑤ 交互（可选）            ⑥ 蒸馏（后台）
interactions.answer  →   imp_note → queue/<channel>.jsonl → 馆长 → persona/ · memory/ · docs/ …
```

每一步都落在共享库上，所以**任何一步断了都能续**：消息去重靠 `msgId`，出向路由靠 `label`，
蒸馏进度靠游标，交互待决状态由宿主维护、你不用存。

---

## 能力面总览

| 能力面 | 干什么 | 必需性 |
|---|---|---|
| `apps` | 助手本身：建、列、改设定、绑主人 | 必需 |
| `tracks` | 对话频道 ↔ issue 的绑定、去重游标、活跃时间 | 必需 |
| `messages` | 入向消息、出向回复、附件下载器、平台能力声明 | 必需 |
| `templates` | 平台模板：一个平台一个 `label`，出向路由的键 | 可选（旧宿主可能没有） |
| `interactions` | 提问 / 审批的应答与事件 | 可选 |
| `distillChannels` | 自定义蒸馏通道：这类助手额外维护哪些库路径 | 可选 |

> 可选面的调用一律用 `?.`：不同宿主版本里它们可能缺席。

---

## 一分钟接入

```ts
import type { ImpService, ImpSendInput } from '@meiyukichan/dsh-magica-imp'

export const inject = ['imp']          // Hard dependency: do not start if the host is not installed

export function apply(ctx: Context): void {
  const imp = ctx.get('imp') as ImpService

  // ① Template: one label per platform; outbound messages route by label
  void imp.templates?.publish({
    templateId: 'my-assistant',
    label: 'my',
    name: { zh: '我的助手', en: 'My Assistant' },
    description: '接在某平台上的 DSH 助手',
    plugin: '@example/dsh-magica-my',
  })

  // ② Inbound: platform message → imp (dedupe, post comment, wake session)
  const send = async (input: ImpSendInput): Promise<void> => {
    const result = await imp.messages.send(input)
    if (!result.ok) log.warn(result.error)
  }

  // ③ Outbound: content sent with imp_response in a session goes back to the platform
  ctx.effect(() => imp.messages.onResponse('my', async (message, route) => {
    if (route === undefined) return { ok: false, error: 'no-route' }
    await sendToPlatform(route.trackId, message.text, message.attachments)
    return { ok: true, deliveredTo: route.trackId }
  }))
}
```

宿主可选时（插件没装 castboard 也要能启动）：

```ts
const imp = ctx.get('imp') as ImpService | undefined
if (imp === undefined) return          // Degrade; do not throw
```

---

## `apps` — 助手本身

| 方法 | 签名 | 说明 |
|---|---|---|
| `create` | `(input: ImpCreateAppInput) => Promise<ImpCreateAppResult>` | 建助手。返回 `{ ok: true, app }` 或 `{ ok: false, error }` |
| `list` | `() => readonly ImpAppSummary[]` | 全部助手 |
| `get` | `(appId) => ImpAppSummary \| undefined` | 按 id 取 |
| `byName` | `(name) => ImpAppSummary \| undefined` | 按名字取（重名取第一个） |
| `onChange` | `(listener) => () => void` | 助手表变化，返回注销函数 |
| `setBot?` | `(appId, bot) => Promise<void>` | 补 `<assistant bot>` |
| `setOwner?` | `(appId, owner, { overwrite? }) => Promise<void>` | 绑定主人；`overwrite` 纠正旧的账号名 |
| `readProfile?` | `(appId) => ImpAppProfile \| undefined` | 读设定，设置面板回填用 |
| `updateProfile?` | `(appId, patch) => Promise<{ ok, error? }>` | 改设定（只传要改的字段） |
| `reinitialize?` | `(appId) => readonly string[]` | 按磁盘上的 persona/skills 重新落盘 |

建助手的入参：

```ts
await imp.apps.create({
  name: '知识管家',
  templateId: 'my-assistant',          // Must be a published template
  persona: '……',                       // Optional; omit to leave an empty file for the user
  account: { bot: 'ou_xxx', owner: 'on_xxx' },   // Platform-side ids
})
```

- `account.bot` / `account.owner` 会写进 `<assistant bot="…" owner="…">`，是**平台侧身份键**，
  不是 imp 内部的 id；
- `persona` **只在创建时使用**。想让用户自己写人格就别填——宿主会把 `persona/person.md`
  建成**空文件**（而不是塞一段默认人格），之后归人。

`ImpAppSummary` 的字段：`appId` / `name` / `templateId` / `libraryDir`。
`ImpAppProfile`：`name` / `persona` / `skills`。

---

## `tracks` — 对话频道

| 方法 | 签名 | 说明 |
|---|---|---|
| `createTrack` | `(appId, { label? }) => { trackId }` | 建频道 |
| `getTrack` | `(appId, trackId) => ImpTrackView \| undefined` | 读频道（含 `lastMsgAt` 游标） |
| `tracksOf` | `(appId) => readonly ImpTrackView[]` | 一个助手的全部频道 |
| `trackOfIssue` | `(issueId) => { appId, track } \| undefined` | 出向反查 |
| `allIssueIds` | `() => readonly string[]` | 所有助手 issue（含历史） |
| `hasSeen` | `(appId, trackId, msgId, at?) => boolean` | 去重：这条消息处理过吗 |
| `markSeen` | `(appId, trackId, msgId, at?) => boolean` | 记下一条已处理的消息 |
| `touchTurn` | `(appId, trackId) => void` | 一轮结束，更新活跃时间 |
| `relabel` | `(appId, trackId, label) => void` | 只改频道标签 |
| `retitle` | `(appId, trackId) => Promise<{ ok, error? }>` | 用 `助手名 - 频道标签` 重写 issue 标题 |
| `removeApp` | `(appId) => void` | 删助手时清频道 |

**去重必须用 `hasSeen` / `markSeen`**：平台推送可能重复，靠 `msgId` 挡。
顺序是先 `hasSeen`、处理成功后再 `markSeen`——反了会丢消息。

---

## `messages` — 收发

### 入向

```ts
const result = await imp.messages.send({
  appId,
  trackId,
  author: { account: 'ou_sender', displayName: '张三' },
  text: '你好',
  attachments: [{ kind: 'image', path: '/abs/path.png' }],
  msgId: 'om_xxx',        // Dedupe key
  at: 1735689600000,      // Platform timestamp (ms), the cursor for history backfill
})
// result: { ok: boolean; duplicate?: boolean; warnings?: readonly string[] }
```

- `author.account` 是**身份键**（去重、owner 判定都靠它），`displayName` 只给人看；
- `attachments` 两种给法：
  - `path`：**频道已经下载好**，直接给绝对路径（推荐，快）；
  - `url` + `kind`：交给宿主下载，但必须先用 `onDownload(label, …)` 登记下载器；
- `msgId` 挡重复推送；`at` 让历史回填知道从哪儿接上。

`ImpRemoteAttachment` 完整字段：`kind`（`image` / `file` / `link`）、`name`、`url`、`path`、
`size`、`mime`。

### 出向

```ts
ctx.effect(() => imp.messages.onResponse('my', async (message, route) => {
  // message: { text: string; attachments?: readonly string[] }
  // route:   { label, appId, trackId } | undefined
  await deliver(route!.trackId, message)
  return { ok: true, deliveredTo: route!.trackId }
}))
```

返回 `{ ok, deliveredTo?, error? }`；`ok` 为 false 时宿主会把 `error` 记进日志。

### 附件能力与下载器

```ts
imp.messages.setCapabilities?.('my', { group: true, image: true, file: true, link: true })
imp.messages.onDownload?.('my', async input => ({ path: await download(input.url!) }))
```

`onDownload` / `setCapabilities` / `capabilitiesOf` 都是**可选**的（旧宿主可能没有），用 `?.` 调用。
声明了能力就等于告诉宿主「我能收这些」，宿主据此决定要不要下载或转成链接。

---

## `interactions` — 提问与审批

宿主把待决交互渲染成卡片推给平台，平台的应答回到这里：

```ts
const outcome = await imp.interactions?.answer({
  interactionId,
  approved: true,            // Approval
  // Or answer: 'free text' / selected: ['Option A']   — question
})
// → 'answered' | 'not-found' | 'invalid'

await imp.interactions?.cancel(interactionId)
// → 'cancelled' | 'not-found'
```

事件侧（驱动卡片更新与清理）：

```ts
type ImpInteractionEvent = {
  event: 'requested' | 'closed'
  sessionId?: string; appId?: string; trackId?: string; label?: string
  interaction: {
    id: string
    kind: 'approval' | 'question'
    title: string; body: string
    options?: readonly { label: string; description?: string }[]
    multiSelect?: boolean
    createdAt: number
  }
  outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}
```

`interactions` 整体是**可选**的：宿主没接交互面时它就是 `undefined`，调用方要判空。
待决状态由宿主维护，接入方**不需要自己存**。

---

## `templates` — 让同一个宿主长出面向上百个平台的助手

| 方法 | 签名 | 说明 |
|---|---|---|
| `publish` | `(draft) => Promise<ImpPublishTemplateResult>` | 发布或更新 |
| `list` | `() => readonly ImpTemplate[]` | 全部 |
| `get` | `(templateId) => ImpTemplate \| undefined` | 按 id |
| `validate` | `(draft) => readonly { field, code }[]` | 只校验不写盘 |

草稿字段：`templateId`、`label`、`name`（`{ zh, en? }`）、`description`、`plugin`、`persona?`、
`channels?`。

发布结果：

| 结果 | 含义 |
|---|---|
| `{ ok: true, template, created, unchanged }` | 成功；`unchanged` 表示内容没变，rev 没动 |
| `{ ok: false, error: 'template-id-taken', owner }` | id 被别的插件占了 |
| `{ ok: false, error: 'label-taken', owner }` | label 被占了（一个平台一个） |
| `{ ok: false, error: 'invalid', problems }` | 校验不过，`problems` 给出字段与错误码 |

**`label` 是出向路由的键**，必须与你 `onResponse(label, …)` 注册的一致。
一个宿主可以同时挂着飞书、QQ、微信、内部工单桥——它们各有自己的 `label`，互不打架。

---

## `distillChannels` — 让「业务场景助手」成为一个插件

这是本契约最有表达力的部分：**接入插件可以给助手加一条自己的记忆通道**，
于是「文档助手」「运维助手」「需求助手」不再是三份复制粘贴的代码，而是同一套机制的三种参数。

```ts
ctx.effect(() => imp.distillChannels!.register({
  id: 'docs',
  label: { zh: '文档', en: 'Docs' },
  labels: ['my'],                                  // Which templates it applies to (at least one)
  targets: ['docs'],                               // Which paths to write (relative to the assistant library)
  guidance: 'Write docs/ pages.',                  // Distillation guidance
  summary: {
    hint: '查文档规范或既有设计时先看这里。',
    entries: [{ name: 'api-conventions', description: '接口命名与错误码约定' }],
  },
  templates: {
    'index.md': '# Docs\n',
    'item/_template.md': '# item\n',
  },
  renderContext: ({ app }) => [{ tag: 'docs_scope', text: app.name }],
  renderProtocol: ({ app }) => [{ tag: 'docs_rules', text: app.name }],
  toolHint: '文档规范',
}))
```

### 字段与约束

| 字段 | 必填 | 约束 |
|---|---|---|
| `id` | ✓ | `^[a-z0-9][a-z0-9-]{0,31}$`，全局唯一（不能与 `persona` / `skill` / `memory` 重名） |
| `label` | ✓ | 展示名：`{ zh, en }`，`zh` 用于 `imp_note` 描述 |
| `labels` | ✓ | 至少一个；只对这些模板生效 |
| `targets` | ✓ | 至少一个，相对助手库；禁 `..`、禁绝对路径、禁 `\` |
| `guidance` | ✓ | 非空；蒸馏时注入 `<channel_guidance>` |
| `summary` | | `entries` 最多 8 条；与其它通道合计 ≤200 字 |
| `templates` | | 最多 16 个文件、单文件 ≤32KB；键是相对路径 |
| `renderContext` | | 每轮蒸馏上下文的扩展节点，插在 `</templates>` 之后 |
| `renderProtocol` | | 助手 protocol 的扩展节点，插在 `</relay>` 之后 |
| `toolHint` | | `imp_note` 描述里那行的说明（缺省用 `guidance` 前 80 字） |

### 注册后自动接入四处

| 位置 | 效果 |
|---|---|
| `imp_note` 工具 | 描述里多一行 `- docs (文档): <toolHint 或 guidance>`；注册/注销后重建工具 |
| persona 摘要 | 渲染成 `<channel name="docs" path="docs/" hint="…">` + 条目 |
| 蒸馏上下文 | `<writes>` 用 `targets`；`templates` 落到 `scaffold/docs/<id>/` |
| 助手 protocol | `renderProtocol` 的节点插在 `</relay>` 之后 |

### 模板文件的约定

- 落到 `scaffold/<id>/`，**建助手时复制进库**；
- 以下划线开头的（`_template.md` 等）**不复制**——它们是模板而不是内容，蒸馏时按绝对路径读；
- `<templates>` 的元素名从文件名推导，与内置通道同构：
  `index.md → <index>`、`item/_template.md → <new_item>`（目录名单数化）、`character.md → <character>`；
- **两个文件推导出同一个元素名会在注册时被拒绝**（`invalid-channel-templates`），
  因为那会让两个文件抢同一个标签。

### 注册失败会抛错

不是返回错误对象——这样插件在启动时就能发现问题：

| 情况 | 错误 |
|---|---|
| id 重复 / 保留 | `channel-id-taken` |
| `labels` 为空 | `invalid-channel-labels` |
| `targets` 为空 | `channel-targets-empty` |
| `targets` 路径不安全 | `invalid-channel-target` |
| `guidance` 为空 | `invalid-channel-guidance` |
| 模板超限 / 路径不安全 / 元素名冲突 | `invalid-channel-templates` |
| `summary.entries` 超 8 条 | `invalid-channel-summary` |

**注销**：`register` 返回注销函数，只移除注册；**已经落盘的文件不删**（与 scaffold 既有策略一致）。

---

## 契约约束（务必遵守）

### 1. 只 `import type`

```ts
import type { ImpService } from '@meiyukichan/dsh-magica-imp'   // ✓
import { IMP_SDK_VERSION } from '@meiyukichan/dsh-magica-imp'   // ✓ (the only exception)
```

运行时的值不能用——跨插件 import 会产生第二份模块实例、两份状态。需要能力就通过
`ctx.get('imp')` 拿。

### 2. 不要在契约里加实现

要新能力就在 `ImpService` 上加方法，由宿主实现。**不要**暴露注册表类、**不要**让接入方
`new` 宿主的对象——那等于把状态泄漏出去。

### 3. 宿主可能不在

```ts
const imp = ctx.get('imp') as ImpService | undefined
if (imp === undefined) return
```

宿主没装、被禁用、或版本不匹配时都会是 `undefined`。缺了就降级，不要抛错。
可选能力（`interactions`、`templates`、`distillChannels`、`onDownload` 等）用 `?.`。

### 4. 注册必须可回收

所有注册都返回注销函数：`onChange`、`onResponse`、`onDownload`、`setCapabilities`、
`distillChannels.register`。用 `ctx.effect(() => …, 'label')` 绑定，否则插件卸载后监听器还在。

### 5. 不要另设版本握手常量

`IMP_SDK_VERSION` 是宿主与接入方之间的握手号：宿主把它挂在服务上（`imp.sdkVersion`），
接入方比对不一致就记一条 warn。

它**只用于告警，不阻断**——接口的破坏性变更仍然靠类型检查发现。要判断兼容性，读
`IMP_SDK_VERSION` 或 `package.json` 的 `version`，不要自己再造一个。

---

## 反模式

| 写法 | 为什么不行 | 正确做法 |
|---|---|---|
| `import { createImpService } from '…/imp'` | 运行时要一份实现 | `ctx.get('imp')` |
| 自己 `Map` 存待决交互 | 宿主已经存了，两处会打架 | `interactions.answer` + 事件 |
| 先 `markSeen` 再处理消息 | 处理失败就永久丢消息 | 先 `hasSeen`，成功后 `markSeen` |
| `onResponse` 里抛错 | 一张卡片失败会污染整轮 | 返回 `{ ok: false, error }` |
| 监听器不用 `ctx.effect` | 插件卸载后仍在收消息 | `ctx.effect(() => imp.…(…))` |
| 用 `label` 拼平台名 | `label` 是路由键，一个平台一个 | 固定字面量，与 `onResponse` 一致 |

---

## 常见集成模式

### 纯推送平台（无交互、无自定义库）

```ts
await imp.templates?.publish({ templateId: 'push-only', label: 'push', … })
await imp.messages.send({ appId, trackId, author: { account }, text })
ctx.effect(() => imp.messages.onResponse('push', async (msg, route) => {
  await send(route!.trackId, msg.text)
  return { ok: true }
}))
```

### 带交互（审批 / 提问）

额外做两件事：把 `ImpInteractionEvent` 渲染成平台卡片，把卡片上的选择送回 `interactions.answer`。
宿主负责维护待决状态，你不用存。

### 带自定义库（场景助手）

注册一个 `distillChannels`，提供 `targets` + `templates`。助手建好后库里就有你的骨架文件，
用户往里写的内容会被蒸馏进这些文件——这就是「抽象助手 → 场景助手插件」的全部机制。

再往上一步（设计/开发/测试多角色互相派活、子助手交互经评论回传）属于**设想，尚未实现**，
地图见[根 README 的「设想」章节](../README.md#设想让项目自己长出一支助手团队未实现欢迎-fork)。

---

## 接入手册

1. `import type { ImpService }`，`export const inject = ['imp']`（或降级判空）；
2. `templates.publish` 一个模板，记住它的 `label` 与 `templateId`；
3. `messages.onResponse(label, …)` 出向；注册进 `ctx.effect`；
4. 入向：`hasSeen` → `messages.send` → 成功后 `markSeen`；
5. 有交互就渲染 `ImpInteractionEvent`，把答案送回 `interactions.answer`；
6. 有专属记忆就 `distillChannels.register`，给 `targets` + `templates` + `guidance`；
7. 在设置面板里把 `apps.create` / `readProfile` / `updateProfile` 接上；
8. 断线重连后从 `getTrack().lastMsgAt` / `at` 游标回补历史。

---

## 版本策略

| 项 | 值 |
|---|---|
| 当前版本 | `0.2.1-alpha.1` |
| 主版本 | 跟随 DSH `0.2.x` |
| 预发布 | `alpha.N`，0.2 包同版本发布 |
| peer 范围 | `>=0.2.0-rc.2 <0.3.0-0 \|\| >=0.2.1-rc.5 <0.3.0-0 \|\| >=0.2.2-rc.1 <0.3.0-0` |

## 开发

```sh
node scripts/typecheck.mjs
node --test --test-isolation=none "tests/**/*.ts"
node scripts/build.mjs      # lib/index.js (empty module) + lib/types/**
```

`lib/index.js` 是**空模块**（`export {}`）：这个包没有运行时导出。不要因为它「几乎是空的」
就把源码放进 `files`——`main` 指向它、`import type` 不看它，但删了会让模块解析失败。

## 许可

[MIT](../LICENSE)
