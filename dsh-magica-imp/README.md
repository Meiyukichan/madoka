# @meiyukichan/dsh-magica-imp

IM 接入插件与**助手宿主**之间的契约。**只有类型，没有实现**。

宿主是 [`@meiyukichan/dsh-magica-castboard`](../dsh-magica-castboard)：它同时提供任务看板与助手能力，
通过 `ctx.provide('imp', …)` 把能力面暴露出来。接入方（如
[`@meiyukichan/dsh-magica-imp-lark`](../dsh-magica-imp-lark)）只依赖本包的类型。

---

## 一分钟接入

```ts
import type { ImpService } from '@meiyukichan/dsh-magica-imp'

export function apply(ctx: Context): void {
  const imp = ctx.get('imp') as ImpService | undefined
  if (imp === undefined) return          // 宿主没装：降级，不要抛错

  // ① 模板：一个平台一个 label，出向消息按 label 投递
  void imp.templates?.publish({
    templateId: 'my-assistant',
    label: 'my',
    name: { zh: '我的助手', en: 'My Assistant' },
    description: '……',
    plugin: '@example/dsh-magica-my',
  })

  // ② 入向：平台消息 → imp（去重、落评论、唤起会话）
  await imp.messages.send({ appId, trackId, author: { account: senderId }, text })

  // ③ 出向：会话里 `imp_response` 发出的内容送回平台
  ctx.effect(() => imp.messages.onResponse('my', async payload => {
    await sendToPlatform(payload.trackId, payload.text)
  }))
}
```

`ctx.effect` 的返回值是注销函数——**所有 `onXxx` 注册都必须走它**，否则插件卸载后监听器还在。

---

## 能力面

### `apps` — 助手本身

一个助手 = 一个库目录（`partner/<appId>/`，存 persona / skills / memory）+ 平台侧的身份。

| 方法 | 说明 |
|---|---|
| `create(input)` | 建助手：复制骨架、写 persona、登记。`account.bot` / `account.owner` 是**平台侧 id**，写进 `<assistant bot/owner>` |
| `list()` / `get(appId)` / `byName(name)` | 查询 |
| `onChange(listener)` | 助手表变化（增删改设定），返回注销函数 |
| `setBot` / `setOwner` | 补写平台身份（早期助手没有这一栏） |
| `readProfile` / `updateProfile` / `reinitialize` | 设置面板读写；改完磁盘上的 persona/skills 后调 `reinitialize` 重新落盘 |

`create` 是幂等的：同一个 `templateId` + 名字重复调用不会建出两份。

### `tracks` — 对话频道

一个 `chat_id`（单聊或群）= 一个 track，绑定到一条 issue。

| 方法 | 说明 |
|---|---|
| `createTrack(appId, { label })` | 建频道 |
| `getTrack` / `tracksOf` / `trackOfIssue` | 查询；`trackOfIssue` 用于出向时反查频道 |
| `hasSeen` / `markSeen` | **去重游标**：平台推送可能重复，按 `msgId` 去重 |
| `touchTurn` / `relabel` / `retitle` | 活跃时间、频道标签、issue 标题（`助手名 - 频道标签`） |
| `allIssueIds()` | 当前所有助手 issue |
| `removeApp(appId)` | 删助手时一并清频道 |

### `messages` — 收发

```ts
await imp.messages.send({
  appId, trackId,
  author: { account: senderId, displayName: '张三' },  // account 是身份键，displayName 只给人看
  text,
  attachments: [{ kind: 'image', path: '/abs/path.png' }],
  msgId: platformMessageId,     // 去重靠它
  at: platformTimestamp,        // 历史回填的游标
})
```

`attachments` 的两种给法：

- `path`：**频道已经下载好**，直接给绝对路径（推荐）；
- `url` + `kind`：交给宿主下载，但需要事先通过 `onDownload(label, …)` 登记下载器。

出向订阅：

```ts
imp.messages.onResponse(label, async payload => { … })
imp.messages.onDownload?.(label, async input => ({ path }))
imp.messages.setCapabilities?.(label, { group: true, image: true, file: true })
```

`label` 必须与模板的 `label` 一致——它是出向路由的键。

### `interactions` — 提问与审批

宿主把待决交互渲染成卡片推给平台，平台的应答回到这里：

```ts
imp.interactions?.answer({ interactionId, approved: true })
imp.interactions?.cancel(interactionId)
```

事件侧用 `ImpInteractionEvent`（`requested` / `closed`）驱动卡片更新。

### `templates` — 模板

| 方法 | 说明 |
|---|---|
| `publish(draft)` | 发布或更新；`label` 全局唯一，`templateId` 也唯一 |
| `list()` / `get(id)` | 查询 |
| `validate(draft)` | 只校验不写盘，返回问题清单 |

`persona` 字段**只在新建助手时使用**。如果你希望用户自己写人格，就别填它——宿主会把
`persona/person.md` 建成空文件，而不是塞一段默认人格进去。

### `distillChannels` — 自定义蒸馏通道

给你的库声明一个「通道」：蒸馏时写哪些路径、库里有什么、模板文件放哪。

```ts
ctx.effect(() => imp.distillChannels!.register({
  id: 'docs',                                    // 小写字母数字连字符，全局唯一
  label: { zh: '文档', en: 'Docs' },
  labels: ['my'],                                // 只对哪些模板生效（至少一个）
  targets: ['docs'],                             // 写哪些路径（相对助手库）
  guidance: 'Write docs/ pages.',                // 蒸馏指引
  summary: { hint: '查文档规范时看这里。', entries: [{ name: 'a', description: 'b' }] },
  templates: { 'index.md': '# Docs\n', 'item/_template.md': '# item\n' },
  renderContext: ({ app }) => [{ tag: 'docs_scope', text: app.name }],
  toolHint: '文档规范',
}))
```

**四处联动**，都是自动的：

| 位置 | 效果 |
|---|---|
| `imp_note` 工具 | 描述里多一行 `- docs (文档): <toolHint 或 guidance>` |
| persona 摘要 | 渲染成 `<channel name="docs" path="docs/" hint="…">` + 条目 |
| 蒸馏上下文 | `<writes>` 用 `targets`；`templates` 落到 `scaffold/docs/`，`<templates>` 里按文件名推导元素名 |
| 助手 protocol | `renderProtocol` 的节点插在 `</relay>` 之后 |

**几个约定**：

- `templates` 的键是**相对路径**（禁 `..`、禁绝对路径、禁 `\`），最多 16 个文件、单个 ≤32KB；
- 落到 `scaffold/<id>/`，建助手时复制进库；`_template.md` 这类以下划线开头的不复制（它们是模板，不是内容）；
- `<templates>` 的元素名从文件名推导，与内置通道同构：`index.md → <index>`、`item/_template.md → <new_item>`。
  两个文件推导出同一个名字会在**注册时**被拒绝；
- `renderContext` 只在蒸馏时调用，输入是 `{ app }`；抛错只跳过这一块，不影响整轮；
- 注销时**不删除**已经落盘的文件（和 scaffold 既有策略一致）。

---

## 契约约束

1. **只 `import type`，不要 import 运行时的值**（`IMP_SDK_VERSION` 除外）。接入插件与宿主必须共用
   同一份模块实例；再引一份实现就会有两份状态。
2. **不要在契约里加实现**。需要新能力就在 `ImpService` 上加方法，由宿主实现；不要暴露注册表类、
   不要 `new` 宿主的对象。
3. **`ctx.get('imp')` 可能返回 `undefined`**（宿主没装或被禁用）。缺了就降级，不要抛错。
4. **全部注册都要可回收**：`onChange` / `onResponse` / `onDownload` / `register` 都返回注销函数，
   用 `ctx.effect` 绑定。
5. **版本不要另设整型握手常量**。要判断兼容性，读 `IMP_SDK_VERSION` 或 `package.json` 的 `version`。

`IMP_SDK_VERSION` 是宿主与接入方之间的握手号：宿主把当前版本挂在服务上（`imp.sdkVersion`），
接入方比对不一致就记一条 warn。它**只用于告警**，不阻断——接口的破坏性变更仍然靠类型检查发现。

---

## 为什么单独成包

- **契约单一来源**：以前每个接入插件手抄一份接口，宿主改了签名也没有编译错误，只能等运行时静默降级；
- **零实现**：这里没有运行时代码（只有一个握手常量），不会被 Node 解析出第二份实例；
- **可版本对齐**：接入方依赖本包的版本号即可表达「我需要哪一代契约」。

## 许可

[MIT](../LICENSE)
