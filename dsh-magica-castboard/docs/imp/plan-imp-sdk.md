# dsh-magica-imp：IM 助手 SDK 设计与实施计划

> 状态：**计划 + 部分实现**。P0–P9 的核心代码与单测已落地（`src/host/**`，132 个单测，
> `node scripts/typecheck.mjs` 与 `node scripts/build.mjs` 均通过）；真实 DSH 端到端冒烟尚未做。
> 本文按本仓现有代码（spellbook / teamwork / castboard / agent-dsh）逐项核对过接口，
> 不是凭空设计稿；所有"参考实现"都指本仓已有文件。
>
> 脱敏约定：全文不出现任何具体 IM 平台的 account ID、姓名、访问密钥、群号。示例值一律虚构，标识符统一写成
> `<appId>` / `<botAccount>` / `<ownerAccount>` / `<trackId>` / `<issueId>`。
>
> 目标读者：后续实现者（自己）与拍板人（用户）。第 9 节列出**必须由人决定**的分歧点，未拍板前不进入实现。

---

## 0. 一句话

**imp 是一个"抽象 IM 助手"插件**：它不接任何具体 IM 平台，只提供

1. **助手模板**（声明式 JSON，全局唯一落盘，跨进程安全）；
2. **助手应用**（模板 + 账号 + 每个助手自己的一套库目录）；
3. **频道 ⇄ 主 issue 绑定**（direct + `source=im` 的 issue，由 castboard 直通成 task 并拉起会话）；
4. **上下文注入**（imp persona + imp protocol + 用户自定义 before/after）；
5. **消息协议**（接入插件 ↔ imp：入向消息/附件、出向结论/附件）；
6. **三库一体的记忆体系**（人格库 / 技能库 / 记忆体）；
7. **默认蒸馏通道**（常驻馆长消费三个默认 `queue/<channel>.jsonl` + 自定义通道）；
8. **可注册的自定义蒸馏通道**（工具描述与 protocol 都跟着扩）。

具体 IM 平台由**接入插件**（例如 QQ 助手、legacy IM platform 助手）实现：它持有连接、凭据与收发，调用 imp 的 SDK 完成其余全部。
imp 自己**不为助手频道建会话、不驱动 agent**——助手会话由 castboard 拉起，imp 只建 issue、发现会话、投上下文、转发消息；
唯一的例外是**馆长**（临时会话，见 §8.3），它不产生 issue、不进会话列表。

```
IM 平台消息
  → 接入插件（连接/凭据/收发）
  → imp.send()                             建/复用 issue + 写评论 + 附件
  → castboard：direct 直通 → task → 执行会话 S
  → imp：从 castboard-link.json 发现 S，注入 persona/guidance/custom
  → agent 干活，调 imp_response
  → imp：exec.agent.id → sessionId → issueId → (appId, trackId)
  → 接入插件注册的 onResponse 回调 → 发回 IM
```

---

## 1. 依赖边界与包形态

### 1.1 依赖关系

| 依赖 | 用途 | 方向 |
|---|---|---|
| `@meiyukichan/dsh-magica-spellbook` | 日志 / home 解析 / 原子写 / 上下文注入原语 / **agent 契约与执行器注册表** | 硬依赖 |
| `@meiyukichan/dsh-magica-teamwork` | 共享 issue 库客户端：提交 issue、写评论、上传附件、注册 source | 硬依赖 |
| 执行器（`dsh`，由 agent-dsh 注册） | **运行时解析，不是包依赖**：`ensureAgentExecutor(ctx,'dsh')`，与 castboard 同一套 | 缺了馆长不跑，记 `agent-unavailable` |
| `dsh-magica-castboard` | **运行时协作者，不是代码依赖**：imp 不 import castboard，只依赖它"读 `castboard-link.json`、把评论投进会话、下载附件"的既有行为 | 只读契约 |
| 接入插件（qq / legacy-im 等） | 用 imp SDK，`inject: ['imp']` | 反向依赖 |

**imp 不 import 任何具体频道包，也不 import castboard，更不 import 任何 agent 包。** 频道包通过 Cordis 服务 `imp` 拿 API；
castboard 通过共享库与关系表协作；馆长会话通过 spellbook 的 `agent` 契约**在运行时解析执行器**
（`ensureAgentExecutor(ctx, 'dsh')`），与 castboard 的 `host/exec/agent-sessions.ts` 是同一套写法。

### 1.2 包形态

```jsonc
// dsh-magica-imp/package.json (key points)
{
  "name": "@meiyukichan/dsh-magica-imp",
  "main": "./lib/index.js",
  "types": "./lib/types/index.d.ts",
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "import": "./lib/index.js" },
    "./sdk": { "types": "./lib/types/sdk/index.d.ts", "import": "./lib/sdk.js" },
    "./package.json": "./package.json"
  },
  "files": ["lib", "resources", "cordis.patch.yml", "README.md"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dependencies": {
    "@meiyukichan/dsh-magica-spellbook": "link:../dsh-magica-spellbook",
    "@meiyukichan/dsh-magica-teamwork": "link:../dsh-magica-teamwork"
  },
  "peerDependencies": {
    "@deepseek-ai/cordis": ">=4.0.0",
    "@deepseek-ai/dsh-tools": ">=0.2.0-rc.2 <0.3.0-0 || >=0.2.1-rc.5 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0"
  }
}
```

- **host-only，第一期不做 client bundle**：模板/助手的创建由接入插件自己的设置页完成（它本来就有 UI），
  imp 只提供 service（可选 HTTP）。等出现"跨频道的助手总览"需求时再加 `client.js`。
- 产物守本仓纪律：`lib/index.js` + `lib/types/`，压缩源码，无 `dist/`；**不写 `engines.dsh`**，
  让兼容校验落到每个 `@deepseek-ai/dsh*` peer。
- `resources/scaffold/` 随包发布（`files` 必须包含），是运行时模板的唯一来源。

### 1.3 对外暴露的两条面

```ts
// 1. Cordis service (access plugins get it via ctx.get('imp') inside apply)
export interface ImpService {
  readonly templates: TemplateRegistry
  readonly apps: AppRegistry
  readonly tracks: TrackRegistry
  readonly contexts: ContextRegistry
  readonly personaBlocks: PersonaBlockRegistry
  readonly distillChannels: DistillChannelRegistry
  readonly messages: MessageRouter
  readonly interactions: InteractionBridge
  status(): ImpStatus
}
export const inject = ['imp']   // access-plugin side
```

```ts
// 2. Pure types + constants (`./sdk` subpath, for import type and pure functions only)
export type { ImpTemplate, ImpApp, ImpTrack, ImpRemoteAttachment, ImpLocalAttachment, ImpAttachmentDownloader, ImpPlatformCapabilities, ImpDeliver, ImpXmlNode, ... }
export { IMP_RESPONSE_TOOL, IMP_NOTE_TOOL, DEFAULT_CHANNELS, TEMPLATE_VERSION, APP_VERSION }
```

> 规则：接入插件**只允许** `import type` 加运行时 `ctx.get('imp')`；不得从 imp 里 import 实现函数。
> 这与 AGENTS.md 的跨插件纪律一致，也让 imp 的依赖图保持单向。

---

## 2. 落盘布局（唯一真源）

全部在 `$DSH_HOME/storages/imp/`（`resolveDshHome()` 解析，`DSH_HOME` 可覆盖；**永不返回相对路径**）。

```
<storages>/imp/
├── imp.pid                        # directory lease: only for global maintenance (migration / cleanup), not every write
├── templates/                     # assistant templates: one file per id
│   └── <templateId>.json
├── imp-apps.json                  # assistant apps table (metadata: id / name / template / account)
├── imp-tracks.json                # assistant channel ledger (trackId → issueId / previousIssueIds / timestamps)
├── imp.settings.json              # runtime settings (only explicit keys are stored; defaults are layered in)
├── curator.json                   # distillation ledger (sessions + per-queue cursors)
├── scaffold/                      # document templates (shipped with the package, written once at startup; owned by no assistant)
│   ├── .version                   # plugin version; if unchanged, skip the whole scaffold
│   ├── index.md  skills.json
│   ├── persona/…                  # includes relationships/_template.md
│   └── memory/…                   # includes _template.md files for topics / projects / events
└── partner/                       # assistant library root: one directory per assistant
    └── <appId>/                   # = main session cwd (two assistants created from the same template each get their own, no sharing)
        ├── index.md               # index rebuilt by distillation
        ├── persona/               # person / character / discipline / goals / places / relationships
        ├── skills.json            # skill library (single file)
        ├── memory/                # events / topics / projects / lessons / errors / archive
        ├── issues.json            # host-maintained issue projection (§4.9)
        └── queue/<channel>.jsonl   # queue awaiting distillation (tools append only)
```

**三个注册表各一个文件、各一把短锁**：`imp-apps.json`、`imp-tracks.json`、`curator.json` 都是
"读 → 改 → 原子写"的短临界区，用 `mkdir` 锁保护；**没有长期租约**——DSH 保证同一个助手的会话只有一个进程在跑。
`imp.pid` 只用于跨注册表的维护动作（迁移、清孤儿）。

**库目录按助手隔离**：无论 QQ、legacy IM platform 还是将来的第三个平台，三库都落在 `storages/imp/partner/<appId>/`，
**不放在接入插件自己的 `storages/<plugin>/` 下**。理由：① 换实现时记忆不丢；② 备份只需拷 `storages/imp`；
③ 蒸馏会话的 cwd 恒定为 `storages/imp/partner`，一条会话服务所有助手——沙箱只能写这一层，
**写不到 `templates/`、`scaffold/`、`imp-apps.json`、`imp-tracks.json`、`curator.json`**。

**`scaffold/` 是共享资源，不复制进助手目录**：它随包发布、启动时按版本落盘一次（§8.1.2）；
助手创建时只从它复制**内容骨架**（`index.md`、`persona/*.md`、`memory/lessons.md`、`memory/errors.md`、`skills.json`），
`_template.md` 留在 scaffold，蒸馏时按绝对路径读取。

---

## 3. 点 1：助手模板（全局唯一读写）

### 3.1 模板是什么

模板是**可分享的助手定义**：元数据 + 一个内容包引用。它**不含行为语义、不含密钥、不含机器人身份**；
接入插件在自己的 `apply` 里把它发布到全局目录（"插件内部静态硬编码属性"，不是运行时生成）。

```jsonc
// templates/<templateId>.json
{
  "version": 1,                                    // format version (bump only on breaking changes)
  "rev": 1,                                        // content revision (incremented on every overwrite)
  "templateId": "qq-knowledge-butler",             // statically hardcoded inside the plugin; globally unique
  "label": "qq",                                   // lowercase ASCII, globally unique; used in context and section names
  "name": { "zh": "知识管家", "en": "Knowledge Butler" },
  "description": "擅长整理群里的资料并归档",
  "plugin": "@acme/dsh-im-qq",                     // which plugin recognizes it (needed to interpret custom libraries)
  "persona": "你是一个……",                          // default persona (overridable at creation)
  "package": {                                     // optional = metadata-only template
    "fileId": "<teamwork-file-id>",
    "sha256": "…",
    "bytes": 123456
  },
  "channels": {                                    // optional: **document templates** for custom channels (content, not behavior)
    "docs": {
      "templates": { "index.md": "…", "item/_template.md": "…" }
    }
  },
  "createdAt": 0,
  "updatedAt": 0
}
```

**模板里没有任何行为语义**。下面这些**明确不进来**，各自有归属：

| 不进来 | 归属 | 原因 |
|---|---|---|
| `session`（cwd / permission / urgency / source） | imp 全局策略 | 一份可分享文件不该能改沙箱权限 |
| `guidance` | 接入插件代码 | 协作规则是插件行为，不是助手属性 |
| 通道**行为**（guidance / renderContext / toolHint） | 接入插件代码 | 是行为，不是数据 |
| 通道**文档模板**（`channels.<id>.templates`） | 模板 JSON | 是内容，随模板分享 |
| `capabilities`（群/图片/文件） | 接入插件 | 是平台能力，同插件下所有助手一样 |
| 凭据、机器人账号、对话 id | 接入插件 / 助手 | 与模板无关 |

**人格设定的两个来源**：模板里的 `persona` 是"从这个模板创建助手时的**默认值**"（插件页面上预填那段）；
创建参数再给 `persona` 就覆盖它。谁决定用哪个、用户能不能改，是模板插件的行为；imp 只在创建时取一次，
写进 `persona/person.md`，之后不再碰。

**纪律跟着模板走**，但它放在内容包根目录的 `discipline.md`，初始化时落到 `persona/discipline.md`——
既随模板分享，又不让 JSON 承载长文本。

### 3.2 全局唯一与并发：一个 id 一个文件

`templates/<templateId>.json`，一个 id 只维护一个文件（不留历史版本）。发布 = 创建或覆盖：

| 场景 | 做法 |
|---|---|
| 首次发布 | `open(path,'wx')`：两个进程同时首发，只有一个能落盘，另一个 `EEXIST` → 读回既有那份 |
| 再次发布（同插件、同 id） | 原子覆盖：`tmp + fsync + rename`，`rev` 自增；读到的永远是完整文件 |
| 两个进程同时覆盖 | 最后落盘的赢；后写者发现 `rev` 跳变就记 `template-rev-overwritten` warn（内容通常一致，因为 id 是插件硬编码的） |
| 读 | 无锁；rename 原子，不存在读到半个文件 |
| 删 | 有助手引用就拒绝（读 `imp-apps.json` 的 `templateId`） |

**为什么不加锁**：模板 id 是插件**硬编码**的，同一插件在不同进程里发布的是同一份内容；真出现并发覆盖，
最坏是短暂不一致，而 `rev` 与 `updatedAt` 会把痕迹留下来。加锁（stale 接管、崩溃残留、网络盘不可靠）
的代价远大于收益。

**两种"版本"不要混**：`version` 是**格式**版本（不兼容才升），`rev` 是**内容**修订号。
读到不认识的 `version` → 只读不写（`incompatible`），避免老版本把新格式写坏。

### 3.3 TemplateRegistry API

```ts
export interface TemplateRegistry {
  /** Returns only the latest version for each id; invalid files are skipped and counted in status.invalid. */
  list(): Promise<readonly ImpTemplate[]>
  get(templateId: string): Promise<ImpTemplate | undefined>
  /**
   * Publish / update: create with `wx` if absent, otherwise overwrite atomically and bump `rev`.
   * Called by access plugins in their own apply ("static constant inside the plugin").
   * Publishing the same draft repeatedly is idempotent: unchanged content does not bump `rev` or write to disk.
   */
  publish(draft: ImpTemplateDraft): Promise<PublishTemplateResult>
  /** Delete; refused while an assistant references it. */
  remove(templateId: string): Promise<
    { removed: boolean } | { error: 'template-in-use'; apps: readonly string[] }
  >
  /** Validation only, no disk writes; publish runs the same checks internally. */
  validate(draft: ImpTemplateDraft): readonly ImpProblem[]
}
```

**返回形状**（不抛异常：接入插件据此决定"复用 / 改名 / 报错给用户"）：

```ts
type PublishTemplateResult =
  | { ok: true; template: ImpTemplate; created: boolean; unchanged: boolean }
  | { ok: false; error: 'template-id-taken'; owner: string }   // same id already taken by another plugin
  | { ok: false; error: 'label-taken'; owner: string }         // same label already taken by another template
  | { ok: false; error: 'invalid'; problems: readonly ImpProblem[] }

interface ImpProblem { field: string; code: string; message: string }
```

### 3.4 字段校验（publish 与读取两侧都跑）

| 字段 | 必填 | 规则 | 错误码 |
|---|---|---|---|
| `version` | ✓ | 整数且 `=== 1` | `unsupported-version` |
| `rev` |  | 读取侧要求正整数；写入侧由 imp 维护（首次 1，每次覆盖 +1） | `invalid-rev` |
| `templateId` | ✓ | 小写字母/数字/连字符：`^[a-z0-9][a-z0-9-]{0,47}$`，无 `--`、不以 `-` 结尾 | `invalid-template-id` |
| `label` | ✓ | 全小写英文标识：`^[a-z][a-z0-9_]{1,23}$`；**全局唯一**；直接进 XML 元素名与 section 名 | `invalid-label` / `label-taken` |
| `name.zh` | ✓ | 去空白后 1..40 字符，无控制字符 | `invalid-name` |
| `name.en` |  | 可选；给了就同规则 | `invalid-name` |
| `description` | ✓ | 1..500 字符，**单行**（不许换行，避免列表被撑爆） | `invalid-description` |
| `plugin` | ✓ | npm 包名：`^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$`，≤214 | `invalid-plugin` |
| `persona` |  | 可选；≤2048 字符，允许换行、禁控制字符 | `invalid-persona` |
| `package` |  | 可选；给了就必须有 `fileId` | `invalid-package` |
| `package.fileId` |  | `^[A-Za-z0-9_-]{1,128}$` | `invalid-file-id` |
| `package.sha256` |  | 64 位小写 hex；有就强校验，没有只记录 | `invalid-package-hash` |
| `package.bytes` |  | 正整数且 ≤ 512MB | `invalid-package-size` |
| `channels` |  | 可选；键为通道 id（`^[a-z0-9-]{1,32}$`），每个通道只允许 `templates` 一个键 | `invalid-channels` |
| `channels.<id>.templates` |  | ≤16 个文件；键为相对路径（禁 `..`、禁绝对路径、禁 `_template.md` 以外的下划线规则冲突）；单文件 ≤32KB，合计 ≤512KB | `invalid-channel-templates` |
| `createdAt` / `updatedAt` | ✓ | 有限数；`updatedAt ≥ createdAt` | `invalid-timestamp` |
| **未知顶层键** |  | **拒绝**（严格） | `unknown-field` |

严格拒绝未知键，是为了让"加字段"必须配 `version` 升级——否则老版本会静默丢掉新字段再写回去，
两个进程对同一模板的理解就分叉了。

`templateId` 是插件**硬编码**的常量（不是运行时生成），所以撞名只会发生在"两个插件都用了 `qq`"这种情形：
`publish` 返回 `template-id-taken` 并带上 `owner`，由后来者改名——**绝不自动改名**，因为 id 一变，
助手与助手库目录就跟着变，用户会以为记忆丢了。

---

## 4. 点 2 + 点 3：助手应用与"频道 ⇄ 主 issue"绑定

### 4.1 两层：助手应用（app）与它的多个助手频道（track）

| 概念 | 唯一性 / 生命周期 | 说明 |
|---|---|---|
| **模板** `templateId` | 全局唯一 | 只做**初始化种子**：提供默认人设、内容包、蒸馏通道；不持有任何运行时状态 |
| **助手应用** `appId` | UUID v4，创建后不变 | 一个机器人账号一条；与助手名 1:1；**库属于它** |
| **助手名** `name` | 全局唯一（忽略大小写） | 改名不换 id |
| **应用标签** `label` | 每应用一个 | 模板插件传入；作为频道标签的缺省值 |
| **助手频道** `trackId` | **创建后永不变** | 一个单聊 / 一个群一条；IM 侧的对话标识 |
| **主 issue** | **每个助手频道一个，可换代** | 存在 `imp-tracks.json`；坏了就换新的 |

**库按助手（app）独享**：cwd = `partner/<appId>/`，三库与自定义 channel 都属于这个目录。
用同一个模板创建两个助手，得到的是**两套完全独立的库**——模板只是出生时的种子，之后互不相干。

**工作区按助手命名**：castboard 按 cwd 注册工作区，默认标题是目录名；imp 创建后改成**助手名**。

**助手频道按应用分**：单聊一个人一条、一个群一条。每个助手频道有自己的 issue 与会话，
但都跑在同一个工作区、读同一套库——**一个脑子，多个对话**。

**会话按助手频道命名**：`助手名 - <频道标签>`（群名 / account ID）。issue 标题用同一个串，
castboard 建会话时取 `task.title`，自然带上。

**imp 不感知群聊**：入向消息里没有 `isGroup`，imp 只负责搬运与路由；群相关行为由接入插件
通过自定义上下文注入。

```jsonc
// storages/imp/imp-apps.json        ← assistant metadata (single source of truth)
{
  "version": 1,
  "updatedAt": 0,
  "apps": {
    "3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f": {     // key = appId (UUID v4)
      "appId": "3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f",
      "name": "知识管家",                           // globally unique
      "label": "测试群",                            // default label; assistant channels may override it
      "plugin": "@acme/dsh-im-qq",                 // creator/maintainer (used to identify orphans)
      "templateId": "qq-knowledge-butler",          // id only: where initialization came from
      "account": { "bot": "bot-u1001", "owner": "r1001" },   // bot = bot account; owner = owner account

      "createdAt": 0,
      "updatedAt": 0
    }
  }
}
```

**命名**：文件叫 `imp-apps.json`、表键叫 `apps`（对齐"一个助手就是一个应用"的习惯）；每条的 `appId`
仍是 UUID。文档里“助手”与“助手应用”指同一件事，SDK 面是 `imp.apps.*`。

**为什么一个文件**：助手数量是个位数到几十，整表只有几十 KB；一个文件 = 一次原子写 = 不会有"两个文件
互相引用不一致"的状态。改名的唯一性校验也只需要一次读全表。

**为什么不沿用 `instances/<id>.json`**：那会引入"目录即索引"的额外对账（文件与目录谁为准、删一半怎么办），
而这里没有按文件分摊的收益——数量小、写频率低（只在创建/改名/换会话时写）。

#### 4.1.1 主 issue 存在哪：`imp-tracks.json`

主 issue 是**助手频道的运行期状态**，不放 `imp-apps.json`（元数据），而是放助手频道账本：

```
tracks[appId][trackId].issueId = "<uuid>"      // created and written on this assistant channel's first message
```

定位规则（每条消息一次，详见 §4.4）：

| 情况 | 动作 |
|---|---|
| `issueId` 为空 | 新建 UUID，`submit`（客户端 id 就是幂等键），写回账本 |
| 非终态（含 `success`） | 直接用它，继续投评论 |
| 404 / 终态 / 会话唤不醒或报错 | 新建一条，旧的压进 `previousIssueIds` |
| 查询瞬时失败 | 复用当前 `issueId` |

> 为什么 `success` 不算终态：castboard 的评论投递会在会话不在内存时 `resume` 它，
> 卡片"做完了"不等于这条 issue 不能再收消息。

**助手频道标识不落这里以外的任何地方**：`trackId` 由接入插件在每条入向消息里带上来，imp 不感知它是不是群。

#### 4.1.2 `appId`、助手名与 `label`

- `appId`：**UUID v4**，创建时生成一次，永不变；**参与路径**：库目录就是 `partner/<appId>/`。
- `name`：**全局唯一**，用户可见；改名只改 `name`，id 与目录都不动。
- `label`：模板插件传入的自由文本，用于会话标题（`name - label`），不参与唯一性。

**name 校验**：去首尾空白后 1..40 字符，禁控制字符，禁路径分隔符（`/ \ : * ? " < > |`）；
唯一性**不区分大小写**（`LiHua` 与 `lihua` 视为同名，否则在 Windows 上看起来就是两个一样的助手）。

**label 校验**：≤40 字符，禁控制字符与换行（它进会话标题，单行才好看）；缺省用模板名。

**`trackId` 生成**：UUID v4，由 imp 在 `create()` 时生成并返回；接入插件用自己的映射把平台对话 id 绑上去，
imp 不保存外部 id。同一个 `(appId, label)` 重复 `create()` 会**新建**一条 track——所以插件必须先查
`list(appId)` 再决定是否创建，或者在本地记住映射。

**`lastTurnAt`**：每次 `send()` 成功写完评论后更新；不随出向消息更新（出向不代表有人在跟我说话）。
它只用于运维观察与“这条频道多久没动静”，不参与任何判定。

**消息去重（跨重启）**：每个 track 记 `lastMsgId` 与 `recentMsgIds`（环形，≤200 条）：

```jsonc
"tracks": { "<appId>": { "<trackId>": {
  "trackId": "…", "label": "…", "issueId": "…", "previousIssueIds": [],
  "lastMsgId": "100000000000000001",
  "recentMsgIds": ["100000000000000001", "…"],
  "createdAt": 0, "updatedAt": 0, "lastTurnAt": 0
} } }
```

- 判定：18 位数字 id 用 `BigInt` 比较，`≤ lastMsgId` 或命中 `recentMsgIds` → 丢弃；
- 平台没有 msgId 时不启用去重，只按“评论是否写成功”保证至少一次；
- 环形满了丢最旧的；`lastMsgId` 保证重启后不会重放旧消息。

**为什么 appId 就是路径**：库按助手独享，cwd 是 `partner/<appId>/`，一个助手一个目录——
名字怎么改、换不换机器人，目录都不动，记忆不会搬家。

**代价**：目录名是 UUID（不可读）；排障时先查 `imp-apps.json` 就知道 appId 对应哪个助手。

**幂等**：`create()` 按 `name` 查重（同名 → `name-taken` 并返回已有 id），同一名字永远不会生成第二个应用。

#### 4.1.3 模板只是种子，不是共享单元

| 场景 | 规则 |
|---|---|
| 用一个模板创建第一个助手 | 初始化：脚手架 + 解包 + 写 `persona/person.md`（`persona` 参数或模板默认） |
| 用同一个模板创建第二个助手 | **另起一套库**（新 appId → 新目录），从同一份种子重新解包；两边此后互不影响 |
| 两个人用同一个模板 | 同上：两套库、两份记忆，谁也不污染谁 |
| 删除某个应用 | 删 `imp-apps.json` 记录 + `imp-tracks.json` 里它的频道 + **它的库目录**（需要 `keepLibrary: true` 才保留） |
| 蒸馏 | 按**应用目录**处理（`partner/<appId>/queue/<channel>.jsonl`） |

> 一句话：**模板 = 安装包，应用 = 装出来的那个助手**。同一个安装包装两次就是两个助手，
> 各有各的记忆；共享模板不会共享记忆。

### 4.2 三条铁律

1. **`trackId` 永不变，`issueId` 可换代**：助手频道是身份，issue 是消耗品。换单时旧 id 进 `previousIssueIds`（≤5）。
2. **会话不落盘**：`sessionId` 是外部状态，运行时从 castboard 关系表 `links[issueId].assigneeSessionId` 解析；
   能连上就复用，连不上（或这一轮报错）就**换 issue**，让新卡带走新会话。
3. **读表前必须 `await ready()`**：`imp-apps.json` 是异步加载；重启后第一条消息可能比读盘先到，
   否则会误判"没有助手"→ 重复建应用（legacy IM platform 在这个点上踩过重复建 issue）。

### 4.3 并发写：单文件 + 短锁

`imp-apps.json` 是唯一真源，多个进程/插件都可能写。写路径：

```
mkdir .imp-apps.lock/       ← 原子；失败则读 owner.json，30s 无心跳视为陈旧 → rename 成 .stale-<ts> 再抢
  读 imp-apps.json（缺失/损坏 → 空表 + .corrupt 备份）
  改内存 → 写 tmp + fsync → rename → 读回校验
删 .imp-apps.lock/
```

- **读无锁**：rename 原子，读到的永远是完整文件；`ready()` 只加载一次，之后按 mtime 失效重读。
- **没有长期租约**：DSH 保证同一个助手的会话只有一个进程在跑（session 自身有 liveness），所以不需要
  `<appId>.pid`。`imp-apps.json` 的短锁只保护"这一次读改写"，不是长期租约。
- **锁在 `storages/imp/` 根下**，不在 `partner/` 里——蒸馏会话的 cwd 是 `partner/`，它不该看到也不该碰这个锁。

### 4.4 主 issue：每个助手频道一条，复用优先、坏了才换

```
ensureIssue(appId, trackId):
  0. await ready()
  1. track = tracks[appId][trackId]（没有就建一条，issueId 为空）
  2. 有 issueId → 查状态；同时按需确认会话是否还能唤醒
       可复用                        → 直接返回
       404 / 终态 / 会话打不开或报错  → 走 3
  3. 新建 issue：
       issueId = randomUUID()
       cwd = partnerDir(appId)（已存在；直通会校验绝对路径 + 存在）
       assignee = account.owner；assigneeInstance = 本机设备实例
       urgency = 'direct'；permission = 'read-only'；source = 'im'
       assignerMeta.title = `${name} - ${channel.label ?? app.label}`   ← castboard 建会话时取它当标题
       teamwork.issue.submit([...])   ← 写成功但读回失败**不算失败**
  4. 换单时：previousIssueIds.unshift(旧 id) 截断 5；写回 imp-tracks.json
```

| 情况 | 判据 | 处置 |
|---|---|---|
| 助手频道还没有 `issueId` | — | 新建 |
| issue 404 | `get` | 新建 |
| 终态 | `abandoned` / `failed` | 新建 |
| 会话唤不醒 / 上一轮报错 | 关系表无会话，或结算失败 | **也新建**（这是你要的语义：issue 和会话任一坏了就换单） |
| 查询瞬时失败 | 网络抖动 | **复用当前 `issueId`**（一次抖动就换单会丢上下文 + 看板堆重复单） |
| 状态正常（含 `success`） | 查到 status | 复用 |

**标题**：`助手名 - 频道标签`。**imp 不会自动改标题**——标题是快照，学到真群名或改名之后
要不要重写，由接入插件决定（调用 `retitle()`）。

### 4.5 AppRegistry API

```ts
export interface AppRegistry {
  ready(): Promise<void>
  list(): Promise<readonly ImpAppView[]>
  get(appId: string): Promise<ImpAppView | undefined>
  /** Assistant name -> assistant (unique index, case-insensitive). */
  byName(name: string): Promise<ImpAppView | undefined>

  /**
   * Initialize an assistant from template resources + creation parameters:
   * atomically publish the whole directory -> write imp-apps.json.
   * Idempotent: an assistant with the same name already exists -> { created:false, app }, no re-initialization.
   */
  create(input: CreateAppInput): Promise<CreateAppResult>
  /** Rename: only changes name, validates uniqueness; id and directory stay unchanged. */
  rename(appId: string, name: string): Promise<RenameResult>
  /** Switch template: only changes templateId, leaves the library alone; library upgrades go through reinitialize. */
  retemplate(appId: string, templateId: string): Promise<ImpApp>
  /** Explicit reinstall: only fills missing files, never overwrites existing content. */
  reinitialize(appId: string, input?: Partial<CreateAppInput>): Promise<ReinitializeResult>

  /**
   * Resolve the currently effective session for an assistant channel: read `issueId` from the channel ledger -> castboard relation table
   * `links[issueId].assigneeSessionId` -> confirm with the agent registry that it is alive. **Not persisted.**
   */
  resolveSession(appId: string, trackId: string): Promise<{ sessionId: string; alive: boolean } | undefined>

  /**
   * Create an assistant channel (trackId generated by imp).
   * **The access plugin owns the IM conversation <-> trackId mapping**: imp stores no external ids,
   * so "do not create two tracks for the same IM conversation" is the plugin's responsibility (it keeps externalId -> trackId).
   * Returns enough information for the plugin to write the mapping and build the title immediately, without querying again.
   */
  createTrack(appId: string, input: { label?: string }): Promise<CreateTrackResult>
  getTrack(appId: string, trackId: string): Promise<ImpTrack | undefined>
  /** Main issue for an assistant channel: reuse when possible; create a new one and rotate `previousIssueIds` when broken. */
  ensureIssue(appId: string, trackId: string): Promise<EnsureIssueResult>
  /** issue -> assistant channel (one issue belongs to exactly one assistant channel). */
  trackOfIssue(issueId: string): Promise<{ app: ImpApp; track: ImpTrack } | undefined>
  /** List all assistant channels of an app. */
  tracks(appId: string): Promise<readonly ImpTrack[]>
  /** Update only the assistant channel's readable label (touches neither issue nor title). */
  relabel(appId: string, trackId: string, label: string): Promise<void>
  /**
   * Rewrite the issue title using the current `assistant name - channel label`.
   * **Whether and when to call it is the access plugin's decision** -- imp does not change the title after creating the issue.
   */
  retitle(appId: string, trackId: string): Promise<RetitleResult>

  /** Delete an app: remove the apps record, all its assistant channels, and its library directory. `keepLibrary: true` deletes only the record, keeping the library. */
  remove(appId: string, options?: { keepLibrary?: boolean }): Promise<RemoveResult>
  /** Assistants whose plugin is unloaded and that no longer receive messages (for settings page hints). */
  listOrphans(): Promise<readonly ImpApp[]>
}
```

**几个刻意的取舍**：

| 取舍 | 理由 |
|---|---|
| 没有 `setCurrentIssue(appId, trackId, …)` | 助手频道的 issue 由 `ensureIssue` 统一管，换单只有一个入口 |
| 没有 `touchConversation` | 助手频道在 `ensureIssue` 时按需建档；入向消息自带 `trackId` / `label` |
| `rename` 与 `retemplate` 分开 | 改名不该有副作用；换模板也不该触发重装（重装是显式动作） |
| 会话不落盘 | 关系表是权威；写进 JSON 的副本在重启后必然与真实状态不一致 |
| `remove` 默认连库一起删、`keepLibrary` 才保留 | 库属于这个助手；删助手就是删它，留库只是给"重装"用的逃生口 |

#### 4.5.1 创建参数（接入插件页面上那些弹窗要填的东西）

```ts
/** list / get / create / rename all return this view: metadata + absolute path of the library root. */
export interface ImpAppView extends ImpApp {
  /** = `partner/<appId>/`, absolute path; use it directly when the plugin reads the library or displays its location. */
  readonly libraryDir: string
}

export interface CreateTrackResult {
  readonly appId: string
  readonly trackId: string               // UUID generated by imp, never changes
  readonly label: string                 // actual stored label (default = template name)
  readonly createdAt: number
  /** Included when the channel already has a main issue (usually absent in lazy-create mode). */
  readonly issueId?: string
}

export interface EnsureIssueResult {
  readonly issueId: string
  readonly created: boolean              // true = a new issue was created this round
  /** Old issues still in use (<=5), so replacement history is visible at a glance while debugging. */
  readonly previousIssueIds: readonly string[]
}

export interface CreateAppInput {
  /** Assistant name: globally unique (case-insensitive), user-visible; use rename() to change it. */
  name: string
  /** Default channel label: session title = `assistant name - channel label`; defaults to the template name. */
  label?: string
  /** Template id statically hardcoded inside the plugin. */
  templateId: string

  /** bot = bot account on the platform; owner = owner account (assignee/assigner when creating issues). */
  account: { bot: string; owner: string }

  /**
   * Persona base text -> `partner/<appId>/persona/person.md`.
   * **Only takes effect when this template's library is first created**: passing it for a second app of the same template is ignored (logged as `persona-ignored`).
   * Defaults to the template's `persona`; if neither is given, an empty file is created.
   */
  persona?: string

  /**
   * Extra resources outside the template package, **unpacked only when the library is first created**; later apps pass values that are ignored (logged as `resources-ignored`).
   * This is what "configure knowledge / skills / memory libraries on the page" passes.
   */
  resources?: {
    knowledge?: readonly ResourceSource[]
    skills?: readonly ResourceSource[]
    memory?: readonly ResourceSource[]
  }

  /** Usually unnecessary: specify a UUID explicitly only for importDirectory()/migrating old data. */
  appId?: string
}

export type ResourceSource =
  | { kind: 'file'; fileId: string; sha256?: string }   // teamwork file (zip or single file)
  | { kind: 'path'; path: string }                      // local absolute path (file or directory)

export type CreateAppResult =
  | { ok: true; created: true; app: ImpAppView; report: InitReport }   // created successfully
  | { ok: true; created: false; app: ImpAppView }                      // same name already exists; idempotent return
  | { ok: false; error: CreateError; detail?: string }

type CreateError =
  | 'name-taken'                                        // same name (case-insensitive) already exists
  | 'invalid-name'
  | 'invalid-label'
  | 'template-not-found'
  | 'template-invalid'
  | 'persona-invalid'
  | 'resource-invalid'
  | 'package-download-failed'
  | 'package-invalid'

export type RenameResult =
  | { ok: true; app: ImpApp }
  | { ok: false; error: 'name-taken' | 'invalid-name' }

export type RetitleResult =
  | { ok: true; title: string }
  | { ok: false; error: 'not-found' | 'issue-gone' | 'rejected'; detail?: string }

export type RemoveResult =
  | { removed: true; libraryRemoved: boolean }
  | { removed: false; error: 'not-found' }
```

### 4.6 创建事务：一个助手一套库，整目录原子发布

```
① 校验模板与创建参数（含 name 唯一）
② 取包：packages/<sha256>.zip 缓存；下载 → 验哈希 → 复用（同模板多次创建只下载一次）
③ 建 staging：partner/.staging/<appId>-<pid>-<rand>/
④ 在 staging 内完整组装：
     persona/person.md ← input.persona ?? template.persona ?? ''
     persona/ skills/ memory/ queue/ + index.md + issues.json
     解模板包（白名单）→ 解 resources（冲突 = 报错，不覆盖）
⑤ rename(staging → partner/<appId>)   ← 同一卷上原子；目标已存在则失败
⑥ 读改写 imp-apps.json：插入一条 apps[<appId>]
⑦ finally：删掉 staging
```

每个助手都走同一条路径——不存在“库已存在就跳过”的分支，因为**库从不共享**。
同一个模板创建十个助手，就是十次原子发布，各自独立。

两条路径都不写 `imp-tracks.json`——助手频道账本要等第一条消息。

**两个进程同时建同一个模板的库**：各自建 staging → 先 rename 的赢 → 输的一方 `EEXIST` → 删自己的 staging，
按"库已存在"继续登记应用。竞态只有这一处，且天然安全。

**两个进程同时建同名助手**：`imp-apps.json` 的短锁 + 名字唯一校验让后写者拿到 `name-taken`。

**崩溃恢复（启动时扫一次）**：

| 现象 | 处置 |
|---|---|
| `partner/.staging/*` 残留 | 全删（都是没发布成功的半成品） |
| 目录存在、但没有任何应用引用它 | 保留（可能是别的应用在建，或用户手工放的），日志 info；`removeLibrary()` 可清 |
| 应用引用的模板目录不存在 | 该应用标 `broken`，日志 warn；不自动重建（库可能被用户移走了） |

`imp-apps.json` 是**应用的唯一真源**；库目录以 `templateId` 为准，是**模板级资产**，不随应用增删移动。
损坏时备份 `.corrupt-*` 并降级为空表——库文件本身不动，重新登记应用即可继续用。

**关于 persona 的边界**：取值优先级是 `创建参数 > 模板的 persona > 空`，**且只在该模板库首次创建时生效**；
之后 `persona/person.md` 是共享的用户文件。模板插件怎么预填、允不允许用户改、改完要不要回写模板，
都是**助手模板插件自己的行为**，imp 不参与，也不提供 `setPersona()` 之类的接口。

`trackOfIssue` 用一张内存反查表（`issueId → { appId, trackId }`），启动时由 `imp-tracks.json` 建一次，
`ensureIssue` 换单时更新；不在磁盘另存一份。

### 4.7 `imp-tracks.json` — 助手频道账本

记"每个助手频道当前用哪条 issue、换过几条"。**会话不在这张表里**：`sessionId` 由 castboard 关系表
`links[issueId].assigneeSessionId` 按 issue 反查（§5）。它**在第一条消息到来时才出现**，`create()` 不写。

```jsonc
// storages/imp/imp-tracks.json
{
  "version": 1,
  "updatedAt": 0,
  "tracks": {
    "<appId>": {
      "<trackId>": {
        "trackId": "…",               // UUID generated by imp; never changes after creation
        "label": "测试群",              // group name / account ID; used to build the title
        "issueId": "<uuid>",           // current main issue
        "previousIssueIds": ["…"],     // replaced issues, newest first, <=5
        "lastMsgId": "1000000…",       // see §4.1.2, deduplication cursor
        "recentMsgIds": ["…"],          // ring buffer, <=200
        "createdAt": 0,                // first message on this assistant channel
        "updatedAt": 0,                // last write to this record
        "lastTurnAt": 0                // last successful send()
      }
    }
  }
}
```

写规则（`.imp-tracks.lock` 短锁 + 原子写，与 apps 表同一套纪律）：

| 时机 | 写什么 |
|---|---|
| 助手频道第一条消息 | 建一条：`issueId: null` → 建单后写入，`createdAt = now` |
| 换 issue | `previousIssueIds.unshift(旧 issueId)` 并截断到 5；`issueId = 新 uuid` |
| 每批消息写出成功 | `lastTurnAt` |
| 助手频道标签变更（插件调用 `relabel()`） | 只写 `label`；标题要不要跟着改，由插件再调 `retitle()` |

**换 issue 的三个触发条件**（任一命中就换，和 legacy IM platform 一致）：

1. `issue.get(issueId)` 返回 404 / not_found；
2. issue 处于终态：`abandoned` / `failed`；
3. 会话无法唤醒或这一轮报错（`links[issueId].assigneeSessionId` 打不开、或 turn 结算失败）。

网络抖动**不算**：查状态失败时沿用当前 issue，换单会丢上下文、看板还会堆重复卡。

**不存 `sessionId` / `state` / `isGroup`**：

- `sessionId` 随时会变，落盘必然过期 → 每次按 issue 查关系表；
- `state` 可以由"能不能查到会话 + 关系表是否有 id"推出来，不必存；
- 是否群聊 imp 不需要知道，群相关规则由接入插件注入。

**损坏**：`.corrupt-*` 备份 + 助手频道状态归零（`issueId: null`）。下一条消息按 §4.4 重新建单，
旧 issue 留在看板上——不丢库、不丢历史，只是换了张卡。

### 4.8 工作区与会话的命名

| 对象 | 名字 | 谁改 | 时机 |
|---|---|---|---|
| DSH 工作区 | **助手名** | imp → workspace 服务 `setTitle` | 库里首次创建后；`rename()` 后下一次对账 |
| issue 标题 | `助手名 - 频道标签` | imp | **只在建 issue 时写一次** |
| DSH 会话 | 取 `task.title`（= 上面的 issue 标题） | castboard | 建会话时自然带上 |

- **工作区用助手名**：cwd 按 appId 唯一，一个助手一个工作区，所以标题就该是它自己的名字。
- **issue 标题只在建单时定**：imp 之后不会再改。学到真群名、助手改名、想要别的格式——
  都由接入插件决定，调 `relabel()` 改标签、再调 `retitle()` 重写标题；不调就保持原样。
- **会话标题跟 issue 走**：castboard 建会话时取 `task.title`，所以不需要 imp 单独去改会话名。

### 4.9 `issues.json` —— 宿主维护的 issue 投影

放在助手目录里（`partner/<appId>/issues.json`），但**不是助手写的、也不是蒸馏写的**，而是 imp host 每 5 秒
从 castboard 同步出来的只读投影。

```jsonc
{
  "version": 1,
  "updatedAt": 0,
  "main": [
    { "trackId": "…", "issueId": "…", "title": "知识管家 - 测试群", "status": "running", "createdAt": 0 }
  ],
  "children": [
    { "issueId": "…", "parentIssueId": "…", "title": "给插件补群消息引导", "status": "running", "cwd": "D:\\…", "updatedAt": 0 }
  ]
}
```

| 项 | 规则 |
|---|---|
| 数据源 | castboard 的 issues + `castboard-link.json` |
| 主 issue | `imp-tracks.json` 里的全部 `issueId` + `previousIssueIds`，逐个查状态 |
| 子 issue | `link` 里 `assignerSessionId === 主 issue 的 assigneeSessionId` 的那些 |
| 保留 | `main` 全留；`children` 只留 running + 最近 50 条 |
| 写 | 有变化才写；原子写 + 短锁 |

三条纪律：

1. **只投影、不路由**：消息发到哪由 `imp-tracks.json` 决定；`issues.json` 删了也能重建，绝不反向读它。
2. **主会话只读它**：模型靠它回答“我派过哪些活、现在怎么样”；不能改。
3. **蒸馏不得碰它**：蒸馏的写域理论上是整个 `partner/<appId>/`，所以蒸馏指导里必须明写“绝不修改 `issues.json`”；
   真被改了，宿主 5 秒内会重写回来。

---

## 5. 会话发现：imp 怎么知道"哪个 session 是哪个助手"

imp **不为助手频道建会话**，所以 `sessionId` 是外生的。唯一权威来源是 castboard 的关系表
`<DSH_HOME>/storages/castboard/castboard-link.json`：

```jsonc
{
  "schemaVersion": 1, "revision": 78,
  "links": {
    "<issueId>": {
      "assigneeTaskId": "t-…",
      "assigneeSessionId": "session-…",     // <- this is the field we need
      "assignerSessionId": "…",
      "lastSeenAt": 0, "lastCommentAt": 0
    }
  }
}
```

**只读纪律**（照抄 legacy IM platform `IssueLinkWatcher`，castboard 已有同款可直接对照）：

| 纪律 | 为什么 |
|---|---|
| 只索引自己 watch 过的 issue | 别人的会话一律不可见 |
| 每次重建从零开始 | 会话会换（重跑/重派），旧 sessionId 必须自动消失 |
| 解析失败保留旧状态 + warn | 一张表读坏不该让插件停工；版本对不上不许瞎猜 |
| 轮询：未解析 1s / 全解析 10s | 1s 是"`assigneeSessionId` 即将写入"的窗口，不能调大 |
| `revision` 没变不重算 | 原子写（tmp+fsync+rename），任何时刻读都完整，不需要锁 |

**白名单护栏**：全局 `session/event` 监听是"每个会话的每条事件"都会进来，**必须先查 `Set<sessionId>` 再做事**，
未命中才重建一次。legacy IM platform 在这踩过：14 秒 893 行日志。

---

## 6. 点 4 + 点 5：上下文注入

### 6.1 现状：三段现成能力，一条未验证的路

| 来源 | 有什么 | 结论 |
|---|---|---|
| spellbook `agent` 契约 | `AgentStartOptions.context/sections/setup`、`followupNamedContext`、`injectContext` | 用它 |
| castboard `work-session.ts` | 两条腿注入、每轮补挂 section、压缩监听、quiescence | **照抄这套写法** |
| agent-dsh `sessions/core.ts` | `buildPluginMessage` / `installContextDelivery`（未导出） | 不用（见下） |
| 未验证 | `assemble` 时的 `AssembleContext.scope` 是否等于 sessionId | **P1 必须先验**，见 §6.2 |

### 6.2 结论：persona/protocol 走“具名上下文注入”（已按源码验证）

persona / protocol 要进**助手会话**，但那个会话是 castboard 拉起的，imp 拿不到它的 agent scope：

- `ctx.get('agents').get(sessionId)` 只返回裸 `Agent`（`id` + `followup/steer/inject/status`），**没有 `.get('systemPrompt')`**；
- `AssembleContext.scope` 的类型是 `ScopeKey = object`（不透明对象），**映射不回 sessionId**；
- `systemPrompt` 的分层按 Cordis scope 走，imp 在自己 scope 注册的 section 会作用于**全部会话**。

所以放弃“系统提示词 section”，改用**宿主级事件 + 注入**（全部是 0.2 公开面）：

| 事件 | 级别 | 用途 |
|---|---|---|
| `agent/created` | 宿主级 serial | 会话一建立就把 persona+protocol 注入，早于第一轮 |
| `session/event` | 宿主级 emit | 看到自己的会话 `compaction/end` → 重新注入（压缩不改会话、不改 issue） |
| `agent/status` | 宿主级 emit | 兜底：会话重新进 `running` 且注入记账过期时补一次 |

注入用 `agents.get(sessionId)?.inject(message)`：它把上下文排进 next-step，**不唤醒**会话；
会话不在线时跳过并记 `persona-inject-skipped`，等它下次上线由 `agent/created` 补。

**必带的白名单**：宿主级监听是“每个会话的每条事件”，必须先查 `Set<sessionId>`（我们自己的会话）再做事，
否则就是本仓踩过的“14 秒 893 行日志”。

**装配成一条常量**：`imp-curator-protocol` / `imp-<label>-persona` 这些 section 名不再表示“系统提示词 section”，
而是**具名上下文的 name**（GUI 上下文行显示的就是它）。

### 6.3 四层注入：都是系统提示词 section

这四段**都注册成 system prompt section**（`systemPrompt.section`），跟随系统提示词，不占对话历史；
系统提示词重建后必须重新挂回去。

| order | section 名 | 内容 |
|---|---|---|
| 110 | `imp-<label>-context-<id>`（`position: before`） | 接入插件注册的自定义上下文 |
| 120 | `imp-<label>-persona` | 身份 + 人设 + 三库索引 |
| 130 | `imp-<label>-protocol` | 协作规则 + 当前 track / issue |
| 140 | `imp-<label>-context-<id>`（默认） | 自定义上下文 |

- 自定义项默认 `after`；要 `before` 必须显式声明；
- 自定义项是 `render()` 回调，返回数据节点，**注入时求值一次**，不每轮重算；
- 同一 order 内按注册顺序稳定排序；
- 蒸馏会话用同一套原语，名字是 `imp-curator-protocol` / `imp-curator-context`。

#### 6.3.1 `imp_<label>_persona`（定稿，示例 label = `qq`）

```xml
<imp_qq_persona source="template:qq-knowledge-butler">
<assistant name="Knowledge Butler" template="Knowledge Butler" bot="bot-u1001" owner="r1001" cwd="C:\…\storages\imp\partner\3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f" />
<persona>You are Knowledge Butler. Keep replies short: conclusion first, no preamble.</persona>
<character>
## Habits
- [observed] State the conclusion first, then at most two sentences of reasoning
## Triggers
- Expand only when explicitly asked to go into detail
</character>
<discipline source="persona\discipline.md" desc="Discipline: built-in safety rules plus rules extracted from conversations; check before acting, read the full file on demand">
<rule>Never delete files under the user's home directory or on the C: drive.</rule>
<rule>Ask before deleting anything in a sensitive directory; prefer the recycle bin.</rule>
<rule>When dispatching a child issue, copy the safety section of this file into its detail.</rule>
<rule>Never answer private questions from anyone other than the owner: decline and point the asker to the owner.</rule>
</discipline>
<libraries>
<index path="index.md">Index of all memory: last 7 days, open questions, knowledge pages, project pages, methods, archive (rebuilt by distillation, may lag — trust the files over the index). Read it first when unsure where to look.</index>
<library name="persona" path="persona\" hint="Read here to recall goals, identify a place or group, or deal with someone unfamiliar; if unsure what exists, read index.md first.">
<doc path="goals.md">Goals: active / recently completed / stalled / abandoned</doc>
<doc path="places.md">Places: workspaces, machines, and groups you visit often</doc>
<doc path="relationships\">Relationships: one file per person or assistant</doc>
</library>
<skills path="skills.json" hint="Before starting work, check whether something here fits; if it does, use it.">
- web-search: open the link with playwright and read the page; never guess from the URL
- pdf-extract: convert the PDF to text with pdftotext, then read it
</skills>
<library name="memory" path="memory\" hint="Read here to recall how you did something last time, what a thing is, what a repository contains, or to check past mistakes before acting; if unsure where to look, read index.md first.">
<doc path="events\">Events: last 90 days, year-month\day.md — what was done, outcome, key points, follow-ups</doc>
<doc path="topics\">Knowledge pages: one file per topic — conclusions, reasons, open questions</doc>
<doc path="projects\">Project pages: per repository or machine — environment, commands, caveats, history</doc>
<doc path="lessons.md">Methods: how to do this kind of work, grouped by trigger</doc>
<doc path="errors.md">Mistakes: what went wrong, why, and how to avoid it</doc>
<doc path="archive\">Archive: monthly summaries of older events</doc>
</library>
<channel name="docs" path="docs\" hint="Look here for documentation conventions or prior designs.">
- api-conventions: naming, error codes, and paging rules for APIs
- release-notes: what changed in each version
</channel>
</libraries>
</imp_qq_persona>
```

**渲染约定**：

| 项 | 约定 |
|---|---|
| 绝对路径 | 只有 `<assistant cwd>`；`<discipline source>`、`<index path>`、`<library path>` 相对它，`<doc path>` 相对所属库 |
| 缺失内容 | 文件/目录不存在就整块不渲染，不输出空标签 |
| 预算 | persona ≤700 字、character ≤350 字、libraries ≤260 字（memory 块 ≤120 字）；自定义通道摘要合计 ≤200 字（单通道 ≤8 条）；超了截断并标 `truncated="true"` |
| 转义 | 文本转 `& < >`，属性再加 `"`；换行保留，内容左顶格不缩进 |
| 生成时机 | 会话建立时生成一次；同一助手的多个频道共用同一份（persona 不含 track/issue） |
| 修订时机 | 改名、改人设、换模板、会话重建 |

#### 6.3.1.1 persona 扩展块（插件注册的额外子 XML）

persona 末尾留一块**扩展区**，接入插件可以往里加自己的子 XML。插件只返回数据，imp 负责转义、排序、截断。

```ts
/** Everything the plugin can see; deliberately excludes track / issue / session (persona is per-assistant and shared across channels). */
export interface ImpPersonaBlockContext {
  readonly appId: string
  readonly appName: string
  readonly label: string
  readonly libraryDir: string
}

/** The callback returns this shape: tag, attributes, body lines; no XML string. */
export interface ImpPersonaBlockContent {
  tag: string                                    // ^[a-z][a-z0-9_]*$
  attrs?: Readonly<Record<string, string>>       // <=4
  hint?: string                                  // becomes the hint attribute
  lines: readonly string[]                       // <=8 lines, one line each
}

export interface ImpPersonaBlock {
  id: string                                     // globally unique; duplicates raise persona-block-taken
  labels: readonly string[]
  order?: number                                 // defaults to 100
  render: (ctx: ImpPersonaBlockContext) => ImpPersonaBlockContent | undefined
}

export interface PersonaBlockRegistry {
  register(block: ImpPersonaBlock): () => void   // returns a disposer
  list(): readonly ImpPersonaBlock[]
}
```

用法（**生命周期用 `ctx.effect`，内容用 `render`**）：

```ts
ctx.effect(() => imp.personaBlocks.register({
  id: 'api-rules',
  labels: ['qq'],
  render: ({ appName }) => ({
    tag: 'rules',
    hint: `API 相关的硬规矩，动手前先看。（${appName}）`,
    lines: ['接口一律走 /api/v1 前缀', '分页参数用 page/pageSize'],
  }),
}))
```

渲染成：

```xml
<rules hint="API 相关的硬规矩，动手前先看。（Knowledge Butler）">
- 接口一律走 /api/v1 前缀
- 分页参数用 page/pageSize
</rules>
```

**通道摘要走同一条渲染路径**：`<channel name="docs" path="docs\">` 就是内部注册的一个块
（`tag: 'channel'` + `attrs` + `lines`），所以转义、排序、预算、截断只有一份实现。

| 规则 | 值 |
|---|---|
| 扩展区位置 | `</libraries>` 之后、根闭合之前；按 `order`，同 order 按注册顺序 |
| 合计字数 | **≤200 字**（含通道摘要），超了从后往前截，标 `truncated="true"` |
| `tag` / `attrs` 键 | `^[a-z][a-z0-9_]*$` |
| `lines` | ≤8 条、每条单行；`attrs` ≤4 个 |
| `render` 抛错 | 跳过该块，**记 `persona-block-failed`**（带 block id / appId / 错误摘要） |
| 注册/注销时机 | 立即重建 persona 并重投当前会话，记 `persona-rebuilt` |

**为什么生命周期必须用 `ctx.effect`**：`register` 返回 disposer，`ctx.effect` 负责在插件卸载、重载、HMR 时调用它；
直接调用 `register` 而不绑定，重载后旧注册还在，同一个 `id` 会撞 `persona-block-taken`。
`render` 是内容回调，构建时求值一次，和生命周期无关——两者不要混用。

### 6.4 自定义上下文接口（点 5 的对外面）

和 persona 扩展块、蒸馏通道一致：**插件只返回数据节点，imp 负责拼 XML、转义、截断**。
不允许传 XML 字符串，也不允许传一段不受约束的纯文本——否则一个写坏的自定义上下文就能污染整段系统提示词。

```ts
export interface ImpContextRegistration {
  /** Globally unique, `[a-z0-9][a-z0-9-]{0,31}`. */
  id: string
  position?: 'before' | 'after'     // defaults to after; before places it ahead of persona
  order?: number                    // defaults to 100
  /** Section name for the named context (shown as this row in the GUI); defaults to `imp-<label>-context-<id>`. */
  name?: string
  /** Scope: all assistants by default; with template ids, only assistants of those templates. */
  templates?: readonly string[]
  /**
   * Return the **child nodes** of this named context; imp wraps them in `<imp_<label>_context_<id>>`.
   * Returning undefined / an empty array means not rendered this round.
   */
  render: (input: ImpContextInput) => readonly ImpXmlNode[] | undefined
}

export interface ImpContextInput {
  readonly app: ImpApp
  readonly track: ImpTrack
  readonly issueId: string
  readonly now: number
}

export interface ContextRegistry {
  register(registration: ImpContextRegistration): () => void   // returns an unregister function; register inside ctx.effect
  list(): readonly ImpContextRegistration[]
}
```

**渲染结果**（插件写的是数据，结构由 imp 决定）：

```xml
<imp_qq_context_group_chat>
<group size="12" at_me="true">…</group>
<rules>
- 群里只在被 @ 时回复
- 长内容给链接，不刷屏
</rules>
</imp_qq_context_group_chat>
```

`ImpXmlNode` 与蒸馏通道共用（定义见 §8.5）；persona 扩展块用形状相同的 `ImpPersonaBlockContent`（§6.3.1.1）。
标签与属性名走 `^[a-z][a-z0-9_]*$`，imp 统一转义。

| 约束 | 值 |
|---|---|
| 顶层节点数 | ≤8 |
| 节点深度 | ≤2 |
| 单节点文本 | ≤200 字 |
| 单条上下文合计 | **≤800 字**，超了截断并标 `truncated="true"` |
| `render` 抛错 | 该条跳过，**记 `context-render-failed`**（带 context id / appId / 错误摘要），不影响其他上下文 |
| `id` 冲突 | 后注册覆盖前一个，记 `context-overridden`（同名 section 只保留一个） |

**为什么不允许纯文本**：纯文本没有边界，模型看到它时无法判断归属；包一层 `<imp_<label>_context_<id>>`
后，模型能明确“这是接入插件给的情境”，也方便 imp 做整体截断。需要散文式说明时用
`{ tag: 'note', text: '…' }`，一样是数据。

### 6.5 重注入：压缩不改 issue、不改会话

用户要求："压缩后不改 issue + 会话，只是重新注入这些上下文"。按 §6.2 的结论，实现是：

```
ctx.on('agent/created')      → 命中我们的 sessionId → inject(persona+protocol)
ctx.on('session/event')      → session.id 命中 且 type==='compaction/end' → inject(同一份)
ctx.on('agent/status')       → 命中且进入 running、且上次注入超过 1 条消息 → inject
```

三条都走 `agents.get(sessionId)?.inject(...)`，**不唤醒、不换会话、不换 issue**；
会话不在线时跳过并记 `persona-inject-skipped`，等 `agent/created` 补。

**为什么在压缩后重推**：具名上下文是历史消息，压缩会把它摘要掉；section 才不会，
但 section 这条路对“别人的会话”不成立（§6.2）。所以接受“压缩后一次重推”，代价是一个消息位。

### 6.6 `imp_<label>_protocol`（定稿，示例 label = `qq`）

```xml
<imp_qq_protocol reply_tool="imp_response" track_id="b2c4d1e0-8f1a-4c2b-9d3e-5a6b7c8d9e0f" label="Test Group">
<incoming format="issue_comment" per_message="true" has_speaker_and_time="true">User messages arrive as issue comments, one comment per message, each with a speaker and a timestamp.</incoming>
<conclusion tool="imp_response" required="true" hint="You may call this several times in one turn; only what you send here reaches the user — any other text is never shown.">
<arg name="text" required="true">the reply body sent to the user</arg>
<arg name="attachments" required="false">absolute paths of images or files — anywhere on this machine that you can read; send them only when the recipient is the owner, and refuse otherwise</arg>
<arg name="silent" required="false">true = send nothing this time</arg>
</conclusion>
<before_work>Before working or dispatching a child issue, check the three libraries for related material: lessons / errors / topics in memory, the skills list, and discipline / goals in persona; if unsure where to look, read index.md first. Follow what you find instead of reinventing it.</before_work>
<issues path="issues.json" main="c657e05f-8c7a-4323-99fc-ee904d4913ab">main is your main issue: the whole conversation with the user lives on it. The child issues you dispatched are recorded in the file at path; read it to see where a task stands. Your main issue is a resident channel: never change its status with castboard_task, to done or to any other column.</issues>
<permission>You have read-only access: no file writes, no commands. To remember something use imp_note; to write files or run operations, dispatch a child issue. Sending attachments is outbound: only to the owner.</permission>
<remember>Record only what is worth keeping: how to do things, mistakes you hit, goal changes, durable impressions of people. Use imp_note; channel decides which library it lands in (see the tool description). Do not record one-off chatter or transient state.</remember>
<dispatch tool="castboard_issue" capability="create">
<rules>
- Call castboard_issue capability=help first; take fields and flow from it, never fill from memory.
- Chain related work with ref / dependsOn (up to 20 per call); anything used as a dependency must have acceptance strategies, or the dependent task waits forever.
- After dispatching, use imp_response to tell the user who got the work and the child issue id.
</rules>
<detail_must_include field="detail" applies_to="child issue">
- Do not use ask_user_question: comment on its own issue instead, and the scheduler will deliver it to you.
- Copy the safety section of persona\discipline.md verbatim.
- Report progress in stages with comments: plan settled, first core change landed, verification finished; comment immediately when blocked.
- When done, comment the conclusion back to the main issue.
</detail_must_include>
<field_notes>
<note field="detail">Must include the four items above; add background, goal, and acceptance criteria as needed.</note>
<note field="permission">Fixed at workspace-write; danger-full-access is forbidden. If it needs more, the child issue will ask you.</note>
<note field="urgency">Choose by urgency: use direct when the user needs a result immediately (it skips planning and runs right away); otherwise normal.</note>
</field_notes>
</dispatch>
<relay>
<incoming>Questions and conclusions from child issues are commented back to your main issue automatically.</incoming>
<answer>When a child issue asks a question or requests permission: decide it yourself and reply on its issue — read the request carefully first, and for permission requests weigh the risk against the task. Only when you truly cannot decide, ask the user with ask_user_question and forward the answer back.</answer>
<report>When a child issue reports a conclusion, relay it with imp_response; do not redo the work yourself.</report>
</relay>
<safety source="persona\discipline.md">
<rules>
- Spawn at most three subagents at a time; wait for the first batch before starting the next.
</rules>
</safety>
</imp_qq_protocol>
```

**结构（九段）**：

| 段 | 作用 |
|---|---|
| `<incoming>` | 消息形态：评论到达、每条带发言人和时间 |
| `<conclusion>` | 唯一送达用户的工具；**只有这里的内容一定会显示** |
| `<before_work>` | 动手或派活前先查三库，别重复造 |
| `<issues>` | 主 issue 是什么、子 issue 账本在哪 |
| `<permission>` | 只读、用 `imp_note` 记事、写操作派子 issue |
| `<remember>` | 何时记、记什么、不记什么（“怎么调”交给工具描述） |
| `<dispatch>` | 怎么派活（`rules` / `detail_must_include` / `field_notes`） |
| `<relay>` | 子 issue 的提问、权限申请、结论怎么来往 |
| `<safety>` | 子代理并发上限 |

**刻意不写的**：

- 单聊 / 群聊、平台名、@ 规则、谁看得到 → 接入插件的自定义上下文（§6.4）；
- 附件与链接怎么读 → 评论里自带附件元素和路径说明；
- 群消息频率、该不该回 → 平台语义，同上；
- `imp_note` 的参数与 channel 取值 → 工具描述，避免和 schema 漂移；
- `permission` / `source` 等通用字段的全量清单 → `castboard_issue capability=help`。

imp 只产出这一份平台中立的 guidance，换一个 IM 平台不需要改它。

### 6.7 实现结构：上下文单独管理，每个子 XML 一个函数

**对齐 castboard 的 `host/context/`**：一个文件管一类上下文，文件里**每个子 XML 一个导出函数**
（对比 `router-context.ts` 的 `routerCustomFilesXml` / `routerWorkspaceCatalogXml` / `routerPreparationXml` /
`routerAgentXml` / `castboardIssueRouterXml`）。builder 是纯函数（无 ctx、无 IO），注入与重投是另一层。

```
src/host/context/
├── sections.ts            # section names and order constants
├── xml.ts                 # escapeXml / escapeXmlAttr / truncate
├── persona-context.ts     # persona context
│     buildPersonaXml(input)   → <imp_qq_persona>
│     assistantXml(input)      → <assistant>
│     personaTextXml(input)    → <persona>
│     characterXml(input)      → <character>
│     disciplineXml(input)     → <discipline>
│     librariesXml(input)      → <libraries>
│       └─ indexXml / libraryXml / skillsXml / channelXml（内部）
├── guidance-context.ts    # collaboration rules
│     buildGuidanceXml(input)  → <imp_qq_protocol>
│     incomingXml / conclusionXml / beforeWorkXml / issuesXml /
│     permissionXml / rememberXml / dispatchXml / relayXml / safetyXml
├── custom-context.ts      # custom context registered by access plugins: nodes -> <imp_qq_context_<id>>
└── index.ts               # barrel
```

**每个子 XML 函数的统一签名**：

```ts
type PartXml<T> = (input: T) => string | undefined
```

- 返回 `undefined` = 这一段本轮不渲染（文件不存在、字段为空、条件不成立）；
- 父函数只做**固定顺序拼接**，用 `\n` 连接、不产生空行；
- 所有文本经 `xml.ts` 的 `escapeXml` / `escapeXmlAttr`，**子函数内部不手写转义**；
- 每个子函数有单测：断言标签名、属性、转义、缺省不渲染。

**注入层单独一个文件**（`src/host/context/delivery.ts`）：

```ts
attachAgentContext(agentCtx, {
  sections: [ { name: sectionNameOf(label,'persona'), order:120, text: buildPersonaXml(input) }, … ],
  rebuild: () => buildAll(input),
})
```

它只负责：挂 `systemPrompt.section`、监听 `systemPrompt/assemble` 补挂、`compaction/end` 时用 `rebuild()` 重新生成并替换。
**不包含任何 XML 拼装**。

**为什么这么拆**：

| 好处 | 说明 |
|---|---|
| 文案与机制解耦 | 改一句话只动一个子 XML 函数，注入逻辑零改动 |
| 可测 | 每个子函数的输入输出是纯数据，断言成本低 |
| 可省略 | 文件缺失/字段为空时子函数返回 `undefined`，父级自动跳过 |
| 与 castboard 一致 | 那边也是 `router-context.ts` 里一子 XML 一函数，维护时肌肉记忆一致 |

---

## 7. 点 6：消息协议 SDK

### 7.1 接入插件注册什么

三个回调**都挂在 `imp.messages` 上、都以 label 为键**（一个 label 一套），
每个 `register` 返回 disposer，必须用 `ctx.effect` 绑定：

```ts
export interface ImpMessageCallbacks {
  /** Outbound: register a deliverer per template label, one per label; duplicate registration throws. */
  onResponse(label: string, deliver: ImpDeliver): () => void

  /** Optional: materialize inbound attachments (the channel downloads/decrypts/signs -> local absolute path); one per label. */
  onDownload(label: string, download: ImpAttachmentDownloader): () => void

  /** Optional: platform capability probe (groups, images, files, links). */
  setCapabilities(label: string, capabilities: ImpPlatformCapabilities): () => void
}

/** Downloader signature: imp only understands "remote descriptor -> local path"; it does not understand platform handles. */
export type ImpAttachmentDownloader = (attachment: ImpRemoteAttachment) => Promise<ImpLocalAttachment>

export interface ImpLocalAttachment {
  readonly path: string          // absolute path, the only required field
  readonly name?: string
  readonly size?: number
  readonly mime?: string
}

export interface ImpPlatformCapabilities {
  readonly group?: boolean
  readonly image?: boolean
  readonly file?: boolean
  readonly link?: boolean
}
```

> `ImpRemoteAttachment` 除了 `kind/name/url/path/size/mime` 还有 `ref?: string`：
> 平台的私有句柄（文件 key、消息 id 之类）由接入插件自己编码、自己解码，imp 只透传。
> 附件已经在本机落盘时直接给 `path`，此时下载器不会被调用。

### 7.2 出向（`imp_response`）

```jsonc
{
  "text": "要发出去的正文",
  "attachments": ["C:\\…\\a.png", "D:\\…\\report.pdf"],   // optional, absolute paths
  "silent": false
}
```

路由（**参数里没有任何 IM 标识**）：

```
exec.agent.id (sessionId)
  → castboard 关系表：issueOf(sessionId)   → issueId
  → imp-tracks.json：trackOfIssue(issueId) → { appId, trackId }
  → 接入插件 onResponse 回调
```

**回复回哪个对话是确定的**：每个助手频道有自己的 issue，所以 `issueId → trackId` 一步到位，
不需要队列、也不需要"最近一条"这种猜测。

失败方式是明确错误，绝不发错地方：

| 情况 | 行为 |
|---|---|
| 取不到 `exec.agent.id` | `{ ok:false, error }`，不发 |
| issue 不属于任何助手频道（别的 agent 误调） | 报错，不发 |
| 助手频道的 issue 已换代（`previousIssueIds` 里的旧单） | 报错，不发（旧卡不再接收回复） |
| 接入插件没注册 onResponse | 报错，不发（不静默吞） |

### 7.3 入向：文本 + 附件一条评论

```ts
export interface ImpInboundMessage {
  appId: string
  /** IM-side conversation identifier: one per direct chat, one per group; imp does not care what it contains. */
  trackId: string
  /** Human-readable assistant channel label (group name / account ID); used to build the title, defaults to app.label. */
  channelLabel?: string
  text?: string
  author: { account: string; displayName?: string }
  atMe?: boolean
  attachments?: readonly ImpRemoteAttachment[]   // image | file | link
  msgId?: string                                  // deduplication key (bounded set + persisted cursor)
  at?: number
}

export interface ImpRemoteAttachment {
  kind: 'image' | 'file' | 'link'
  name?: string
  url?: string
  /** Supply the absolute path directly when the channel has already downloaded the file. */
  path?: string
  size?: number
  mime?: string
}
```

处理管线：

```
imp.send(input)
  ├─ ① await apps.ready()                      ← 防止"重启后误判没有助手"
  ├─ ② 按 appId 找应用；助手频道不存在就让 ensureIssue 建档
  ├─ ③ ensureIssue(appId, trackId)（复用优先，见 §4.4）
  ├─ ④ 附件：link → 只留 URL + 一句"用 playwright 打开看"
  │           image/file → 有 path 就直接用；没有就调频道 downloadAttachment → 本地路径
  │           → teamwork.file.upload({name,data}) 拿 fileId
  │           → POST /issues/attachments/batch [{targetType:'comment', targetId:commentId, fileId, role:'assigner'}]
  ├─ ⑤ 正文：`[发言人 HH:mm] 正文`；正文为空但有附件 → `<发言人> 发送了 N 个附件`
  ├─ ⑥ teamwork.issue.comment.add({
  │        commentId: randomUUID(), commentRole: 'assigner',
  │        commentAuthorType: 'agent', content })
  └─ ⑦ castboard：拉取 → 下载附件 → 以 <issue_comments> 注入该助手频道的会话
```

> `commentId` 就是云侧评论 id（幂等键）：castboard 的 `CommentPublisher` 直接把它发给共享库，
> 云端按它去重；因此附件绑定用的 `(issueId, commentId)` 里，`commentId` 取本地生成值即可，无需回读。

**为什么把附件挂在评论上而不是直接给 agent 路径**：评论是跨进程、跨重启的落点；
castboard 的 `attachment-sync` 会按 `(issueId, commentId)` 把附件落到 `<issue>/comments/<commentId>/`，
然后把绝对路径写进 `<issue_comments>`。imp 不自己维护"哪个文件对应哪条消息"的第二份账。

#### 7.3.1 三条硬约束（照 castboard 的投递机制）

castboard 有两条投递路径：本地工具写完评论立刻调 `deliverer.deliver('local', …)`；
**别处写的评论**（比如 imp）由它的 `inbox` 轮询 teamwork 拉到、落本地、再 `deliver('remote', …)`。
所以 imp **只负责写评论，不实现任何投递**。

| 约束 | 原因 |
|---|---|
| `commentRole` 必须是 `'assigner'` | 投递按角色选目标：`assigner` 写的评论投给 `assigneeSessionId`；写错方向就到不了助手会话 |
| **绝不设置 `threadId`** | castboard 用 `comment.threadId !== sessionId` 过滤"会话自己说的话"；imp 若带上执行会话 id，这条用户消息会被当成回声丢掉 |
| 不轮询、不调 `agent.followup` / `steer` | 会话处于 `running` 时 `followup` 会被驱动静默丢弃；三档投递（idle→followup / running→steer / 已释放→一次性唤醒）全在 castboard 里 |

**去重**：同一条平台消息可能经两条路径到达（实时推送 / 历史轮询），按 `msgId` 去重：
每个 track（助手频道）记 `lastMsgId` 游标 + `recentMsgIds` 环形集合（≤200，见 §4.1.2）；
18 位 id 用 `BigInt` 比较，字符串比较会错。

### 7.4 出向附件：谁处理、怎么处理

用户要求："助手传递附件响应，就是 imp_response 工具带有附件，怎么处理附件，由助手实现插件自定获取到路径后处理"。

因此 imp 只做三件事，**不传文件**：

1. 校验每个路径是**绝对路径**、存在、在允许根下（默认助手库目录，即该模板的 cwd；其他要显式 `allowRoots`）；
2. 归一成 `{ path, name, size, mime? }`；
3. 交给接入插件的 `onResponse`，由它决定"发图片 / 发文件 / 上传云盘换链接 / 忽略"。

超限与越界一律 `{ ok:false, error }`（不静默截断），因为"发错文件"比"发不出去"更糟。

### 7.5 MessageRouter API

```ts
/** "Deliverer" provided by the access plugin: sends a message to the platform. */
export type ImpDeliver = (message: ImpOutboundMessage) => Promise<ImpDeliveryResult> | ImpDeliveryResult

export interface ImpDeliveryResult {
  ok: boolean
  /** Platform message id, used only in logs and tool output, never in the system prompt. */
  deliveredTo?: string
  error?: string
}

export interface MessageRouter {
  /** Inbound: the access plugin hands an IM message to the assistant. Internally handles deduplication, issue creation, attachment upload, comment writing. */
  ingest(input: ImpInboundMessage): Promise<SendResult>
  /** Outbound: register a deliverer per template label; at most one per label, returns an unregister function. */
  onResponse(label: string, deliver: ImpDeliver): () => void
  /** For tool calls: sessionId -> routing target (explicit error when unavailable). */
  resolveSession(sessionId: string): Promise<ImpRoute | undefined>
  status(): MessageRouterStatus
}
```

### 7.6 交互：审批与提问

助手的执行会话是 `read-only`，所以**提权没有正当场景，一律拒绝**；但**提问是允许的**，要转给用户。
待决项的读取与答复**优先走 castboard 暴露的 Cordis 服务**（`ctx.get('castboard').interactions`）：
同进程调用，没有 host、端口与浏览器凭据问题；HTTP 端点只作为兜底（castboard 未提供该服务时）。
两条路都不 import magica 的函数（模块级 `bridges` Map 多副本读不到），
也**不装 answerer**（同 session 重复安装会把旧 bridge 结算成 `cancelled`，等于抢看板）。

#### 服务面（首选）

```ts
// castboard side: provide during apply; once runtime is up, its own InteractionService supplies the data
ctx.provide('castboard', {
  interactions: {
    list(): Promise<readonly CastboardInteraction[]>          // { id, kind, sessionId, title, body, options?, multiSelect?, createdAt }
    answerApproval(id, approved, note?): Promise<boolean>
    answerQuestion(id, answer?, selected?): Promise<boolean>
    cancelQuestion(id): Promise<boolean>
  },
})
```

imp 侧每次派发时**重新取一次服务**（castboard 的 runtime 懒创建，装配阶段未必已就位），
拿不到才退回下面的 HTTP 端点；切源时记 `interaction-source`（`service` / `http`）。

#### HTTP 端点（兜底）

```ts
GET  /magica/interactions                    // { interactions: PendingInteraction[] }
POST /magica/interactions/approval/answer    // { id, approved: boolean, note? }
POST /magica/interactions/question/answer    // { id, answer?: string, selected?: string[] }
POST /magica/interactions/question/cancel    // { id }
```

一个待决项只对应一个问题或一个审批；多选靠 `selected` 数组。

#### 轮询

- 5s 一拍，一拍**一次 HTTP** 拿全量，单次超时 4s，失败只 warn 下一拍重试；
- 单飞：上一拍没结束就跳过；
- 本地按 `sessionId` 分组，再用
  `sessionId → issueOf → issueId → trackOfIssue → { appId, trackId }` 过滤出“自己的”待决项。

#### 三类处理

| 类型 | 判定 | 动作 |
|---|---|---|
| **提权审批** | `approval.reason` 命中 `/^escalate\s+sandbox\s+to\s+(workspace-write\|danger-full-access)\b/` | 立即 `POST approval/answer { approved:false, note }`，**不推卡片**，记 `escalation-denied` |
| **其它审批** | `kind === 'approval'` 且未命中 | 推给用户（允许 / 拒绝），答复回填 |
| **提问** | `kind === 'question'` | 推给用户，答复回填 |

提权的 `note` 必须说明原因：

```
Rejected: assistant sessions are read-only. Dispatch a child issue to write files or run commands.
```

正则**行首锚定 + 固定词**，不做关键词包含——否则工具自己的说明文字会误命中。

#### 接口

```ts
/** "Question/approval deliverer" provided by the access plugin. */
export type ImpInteractionDeliver = (event: ImpInteractionEvent) => Promise<void> | void

export interface ImpInteractionEvent {
  event: 'requested' | 'closed'
  appId: string
  trackId: string
  label?: string
  interaction: {
    id: string
    kind: 'approval' | 'question'
    title: string
    body: string
    options?: readonly { label: string; description?: string }[]
    multiSelect?: boolean
    createdAt: number
  }
  /** closed only: answered / rejected / cancelled / expired */
  outcome?: string
}

export interface InteractionBridge {
  /** Register per template label; at most one per label, returns an unregister function. */
  onInteraction(label: string, deliver: ImpInteractionDeliver): () => void
  /** User answer: approval gets approved, question gets answer or selected. */
  answer(input: {
    interactionId: string
    approved?: boolean
    answer?: string
    selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'>
  /** User ignores / closes the card. */
  cancel(interactionId: string): Promise<'cancelled' | 'not-found'>
}
```

注册方式与出向消息一致，绑在插件生命周期上：

```ts
ctx.effect(() => imp.interactions.onInteraction('qq', deliver))
```

`ctx.effect(fn)` 会**立即调用 `fn()` 并把返回值当清理函数**，所以 `fn` 不接收参数；
`onInteraction` 返回 disposer，正好被它接住。若某个 API 不返回 disposer，才需要包一层
`ctx.effect(() => { const off = register(); return () => off() })`。

#### 隔离与送达

| 维度 | 保证方式 |
|---|---|
| 模板隔离 | `label` 全局唯一，一个 label 一个投递器；`qq` 的提问只会交给 `qq` |
| 助手隔离 | 事件带 `appId` + `trackId`，插件按自己的映射定位 |
| 频道准确 | imp 不碰平台；插件用自己维护的 `trackId → externalId` 映射发送 |
| 不污染全局 | 回调存在 imp 自己的注册表里，`ctx.effect` 只作用于调用方插件的作用域 |

#### 失败与超时

| 情况 | 行为 |
|---|---|
| 该 label 没注册投递器 | 跳过不推，记 `interaction-unbound`；待决项留下，等插件上线或超时 |
| 投递器抛错 | 记 `interaction-deliver-failed`，**不写 known**，下一拍重试（卡片 id 稳定，插件可去重） |
| 提问挂起超过 10 分钟 | `POST question/cancel`，发 `closed + expired`，避免会话一直挂着 |
| 其它审批挂起超过 10 分钟 | `POST approval/answer { approved:false, note:'timeout' }`，发 `closed + expired` |
| 用户在别处（看板/会话页）答了 | 下一拍列表里消失 → 发 `closed + answered` |
| 插件主动取消 | `cancel()` → `POST question/cancel`，发 `closed + cancelled` |

同一待决项只能被答一次：`answer()` 在服务端返回 404 时如实返回 `'not-found'`，由插件提示“已在别处处理”。

#### 日志事件

| 事件 | 含义 |
|---|---|
| `interaction-poll-failed` | HTTP 失败 |
| `interaction-requested` | 已投递给插件 |
| `interaction-closed` | 已通知关闭（带 outcome） |
| `interaction-answered` | 用户答复已回填 |
| `escalation-denied` | 提权被自动拒绝（带工具名与 reason） |
| `interaction-timeout` | 超时取消 / 拒绝 |

### 7.7 对外 SDK 总表

接入插件只碰这些入口（`ctx.get('imp')`）：

```ts
export interface ImpService {
  // templates: published once when the plugin applies
  readonly templates: TemplateRegistry
  //   list() / get(id) / publish(draft) / remove(id) / validate(draft)

  // assistants: one per bot / persona
  readonly apps: AppRegistry
  //   create(input) -> { ok, created, app: ImpAppView, report }  returns libraryDir too
  //   get(id) / list() / byName(name) / rename(id,name) / retemplate(id,templateId)
  //   readProfile(id) -> { appId, name, persona, skills }        read settings here only
  //   updateProfile(id,{name?,persona?,skills?}) -> { ok, profile? }  write settings here only
  //   reinitialize(id) / remove(id,{keepLibrary})

  // channels: one per access-plugin conversation scope (direct chat / group)
  readonly tracks: TrackRegistry
  //   createTrack(appId,{label}) -> { appId, trackId, label, createdAt, issueId? }
  //   tracks(appId) / trackOfIssue(issueId) / resolveSession(appId,trackId)

  // inbound / outbound
  readonly messages: MessageRouter
  //   send(input) / resolveSession(sessionId) / status()
  //   onResponse(label,deliver) / onDownload(label,download) / setCapabilities(label,caps)

  // interactions: approvals and questions
  readonly interactions: InteractionBridge
  //   onInteraction(label,deliver) / answer(input) / cancel(id)

  // context extensions
  readonly contexts: ContextRegistry            // register(item)
  readonly personaBlocks: PersonaBlockRegistry  // register(block)

  // distillation channels
  readonly distillChannels: DistillChannelRegistry   // register(channel) / list()

  status(): ImpStatus
}
```

**约定**：

| 约定 | 说明 |
|---|---|
| 每个 `register` / `onX` | 返回 disposer，必须用 `ctx.effect` 绑定 |
| 助手设定（名字 / 人格 / 技能） | **只经 `apps.readProfile` / `apps.updateProfile`**：接入插件不得自己存一份，也不得直接改库里的人的文件 |
| 所有 Promise | 失败返回 `{ ok:false, error }`，不抛异常给插件 |
| 事件回调（`onResponse` / `onInteraction`） | 一个 label 一个；抛错只影响该条消息 |
| 同步读 | `status()` 是同步快照，用于设置页显示，不阻塞 |

---

## 8. 点 7 + 点 8：三库、默认蒸馏、自定义通道

### 8.1 三库布局

```
storages/imp/partner/<appId>/
├── index.md                 # global index (rebuilt by distillation, covers persona and memory)
├── persona/                 # persona library: who I am, what I hold to, whom I know
│   ├── person.md            #   persona base (written from creation parameters; only a human can edit it)
│   ├── character.md         #   character (injected as body text)
│   ├── discipline.md        #   discipline (built-in safety section + extracted rules)
│   ├── goals.md             #   goals ledger
│   ├── places.md            #   spatial awareness: workspaces / machines / groups visited often
│   └── relationships/       #   relationships: one file per person / assistant
├── skills.json              # skill library: single-file k/v list (name + how to use), records user-preferred skills / MCP / workflows
├── memory/                  # memory: structured document tree (§8.1.1)
├── issues.json              # host-maintained issue projection (§4.9)
└── queue/<channel>.jsonl    # queue awaiting distillation (tools append only)
```

**三库的边界（谁写什么，必须硬）**：

| 库 | 写者 | 内容 | 上限 |
|---|---|---|---|
| `persona/` | `person.md` 只有人改；其余由蒸馏（`persona` 通道）写 | 自我认知、纪律、目标、关系、空间 | **文件不设上限**（注入另有预算） |
| `skills.json` | 人 / 接入插件配置；蒸馏（`skill` 通道）可追加 | 用户偏好使用的技能 / MCP / 工作流，以及怎么调 | ≤15 条 |
| `memory/` | 蒸馏（`memory` 通道） | 干过什么、学到什么、错过什么 | 见 §8.1.1 |

> **业务知识不在助手这里**：它属于某一个技能的查询能力（用户自己装知识库、提供查询工具），
> 助手只需要在 `skills.json` 里知道“我有这个能力、怎么调”。所以没有 knowledge 库。

> `person.md` 是唯一“蒸馏永不碰”的文件：它只来自创建参数，之后归人。
> `discipline.md` 例外——它随模板包分享而来，蒸馏只能追加、不能删除内置段。

#### 8.1.1 记忆体：三层 + 归档

```
memory/
├── events/                  # L2 event stream: last 90 days, append-only
│   └── 2026-12/2026-12-01.md
├── topics/                  # L1 knowledge pages: what / conclusion / why
│   └── client-bundle.md
├── projects/                # L1 space pages: repositories / machines / long-running tasks
│   └── furina.md
├── lessons.md               # L1 method pages: how to do this kind of work
├── errors.md                # L1 error pages: what not to do
└── archive/                 # older material: monthly summaries
    └── 2026-11.md
```

三层各司其职：**索引（`index.md`）→ 页面（topics/projects/lessons/errors）→ 事件（events）**。
索引是唯一入口；事件会老化，页面不会——所以增长压力全在事件层，用“90 天压成月摘要”压平。

**所有文件的第一行是机器可读头**，索引只扫这一行，不解析正文：

```markdown
<!-- mem kind=event date=2026-12-01 project=furina track=测试群 issue=c657e05f -->
<!-- mem kind=topic updated=2026-12-01 status=active project=furina -->
<!-- mem kind=project updated=2026-12-01 -->
<!-- mem kind=lessons updated=2026-12-01 -->
<!-- mem kind=errors updated=2026-12-01 -->
<!-- mem kind=archive month=2026-11 -->
```

**四类页面模板**：

```markdown
<!-- mem kind=topic updated=2026-12-01 status=active -->
# client bundle 契约

## 一句话
预设不在已发布包里，要自己复刻。

## 结论（可直接引用）
- 产物必须是 CJS 闭包工厂，banner/intro/footer 三段齐全

## 为什么
- 官方 `tsdown.client.ts` 未随包发布

## 待验证
- chunk 的 `require.async` 命名规则

## 来源
- events/2026-12/2026-12-01.md · projects/furina.md
```

```markdown
<!-- mem kind=project updated=2026-12-01 -->
# furina

## 是什么
DSH 本体仓库，插件源码在这。

## 位置与入口
- 路径 `D:\…\furina` · 关键目录 `packages/client`、`packages/core`

## 怎么跑
- `pnpm install` → `pnpm build` → `pnpm test`

## 注意事项
- `node_modules` 不要做 junction

## 我在这做过
- 2026-12-01 修 client bundle（events/2026-12/2026-12-01.md）

## 来源
- events/…
```

```markdown
<!-- mem kind=lessons updated=2026-12-01 -->
# 方法

## 改插件
> 触发：要改本仓任意插件时
1. `tsc` → `test` → `build` → 比对装机哈希
2. 原因：跳过 typecheck 会在 build 才炸，白跑一轮
```

```markdown
<!-- mem kind=errors updated=2026-12-01 -->
# 错误账本

| 日期 | 场景（什么时候会再犯） | 错误 | 原因 | 避免 |
|---|---|---|---|---|
| 2026-11-15 | 起临时会话 | 没传 model | 门面不补默认值 | 显式传 model |
```

**事件模板**：

```markdown
<!-- mem kind=event date=2026-12-01 -->
# 2026-12-01

## 10:20 · furina · 测试群 · issue c657e05f
- 做了什么：把 persona 上下文改成系统提示词分段
- 结果：成功
- 要点：section 重复注册会抛 `already registered`，可当探针
- 去向：topics/imp-context.md
```

**索引模板（`index.md`，唯一入口）**：

```markdown
# 记忆索引
> 更新 2026-12-01 21:10 · 事件 90 天 · 归档 6 个月 · 知识 12 · 空间 5
> 用法：先看最近 7 天；找知识看「知识页」；找做法看「方法页」；动手前扫「已过时」。

## 最近 7 天
| 日期 | 文件 | 摘要 |

## 待验证
- client-bundle.md：chunk 的 `require.async` 命名规则

## 已过时（勿直接引用）
- （空）

## 知识页（12）
| 主题 | 一句话 | 文件 |

## 空间页（5）
| 项目 | 文件 |

## 方法 / 错误
- lessons.md（4 条）· errors.md（7 条）

## 归档
- 2026-11.md
```

上限：最近 7 天固定 7 行；知识页最多列 50、空间页 20，超了只写“共 N 个，用 glob 找”。

**增长与归档**：

| 文件 | 上限（字） | 归档 |
|---|---|---|
| `events/` | **不设上限** | 90 天后压成 `archive/<月>.md`，原文件删 |
| `topics/` | **不设上限** | 过时标 `status=stale`，不删 |
| `projects/` | **不设上限** | 项目消失标 `stale` |
| `lessons.md` / `errors.md` | **不设上限** | 只增删条目 |
| `index.md` | 自动重建 | — |

**不要记**：密钥、token、别人的隐私细节、一次性闲聊、issue 评论里已经有的事实。

#### 8.1.2 脚手架资源：`scaffold/`

三库的初始文件与**各类文档模板**是 imp 的关键资源，随包发布、启动时落盘一次：

```
包内（只读）：resources/scaffold/
运行期：<storages>/imp/scaffold/
```

```
scaffold/
├── .version                     # plugin version; if unchanged, skip the whole scaffold
├── index.md                     # index skeleton: usage line + section headers + caps
├── skills.json                  # [] (empty array)
├── persona/
│   ├── person.md                # empty (written from parameters at creation)
│   ├── character.md             # sections only: ## Habits / ## Triggers / ## Preferences
│   ├── discipline.md            # full built-in safety section
│   ├── goals.md                 # headers: active / recently completed / stalled / abandoned
│   ├── places.md                # headers: name / location / what it is
│   └── relationships/
│       └── _template.md         # skeleton for one person / one assistant file
└── memory/
    ├── lessons.md               # only "# Methods"
    ├── errors.md                # headers: date / trigger / mistake / cause / avoid
    ├── topics/_template.md      # one line / conclusion / why / to verify / sources
    ├── projects/_template.md    # what it is / location and entry points / how to run / caveats / what I did here
    └── events/_template.md      # per event: ## HH:MM · place · source + four sections
```

**启动时落盘一次（多进程安全）**：

| 步骤 | 做法 |
|---|---|
| ① 读版本 | 读 `<storages>/imp/scaffold/.version`；等于包内版本 → 整份跳过，一次写都不做 |
| ② 逐文件原子写 | `tmp + fsync + rename`；内容相同则跳过（先比对长度 + 内容 hash） |
| ③ 不删多余文件 | 只增改，不清理用户可能放进去的东西 |
| ④ 不用锁 | 两个进程写的是**同一版本、同一内容**，重复写是幂等的；只有版本不同才会互相覆盖，记 `scaffold-version-conflict` warn 即可 |

`_template.md` 约定：**下划线开头的文件是模板，不是内容**——索引不列、蒸馏不改、`glob` 时可排除。

| 时机 | 动作 |
|---|---|
| 插件启动 | 按上表刷新 `storages/imp/scaffold/` |
| 创建助手 | 从 `scaffold/` 复制**内容骨架**到 `partner/<appId>/`（`index.md`、`persona/*.md`、`memory/lessons.md`、`memory/errors.md`、`skills.json`），**只补缺失文件、不覆盖已有内容**；`_template.md` **不复制**，模板只留在 scaffold |
| 插件升级 | `scaffold/` 刷新；已有助手的库**不自动重写**（避免覆盖记忆），需要时调 `reinitialize()` |
| 蒸馏 | 按**每个文档自己的模板**写：已存在的文件只改内容、不动标题；新建 `topics/<slug>.md`、`projects/<slug>.md`、`relationships/<x>.md`、`events/<月>/<日>.md` 时照同目录 `_template.md` |

于是蒸馏的提示词**不需要再重复一遍标题结构**——模板就在库里，指引只说“照模板/照现有结构”。
这也避免文档模板改了、提示词忘了改的漂移。

命名用 `scaffold/` 而不是 `template-docs/`：目录里已经有 `templates/`（助手模板），两个 `template*`
并列会让人分不清“模板”和“文档模板”。

**文件语言**：模板正文跟随助手对用户使用的语言；内置安全段用英文，与 persona 注入的那三条逐字一致。
各文件的具体标题与表头见 §8.1.1——**只有一份定义**，避免模板与提示词各写一遍。

### 8.2 注入映射（主会话能看到什么）

| 注入段 | 来源 | 预算 |
|---|---|---|
| `<persona>` | `persona/person.md` 全文 | ≤700 字 |
| `<character>` | `persona/character.md` | ≤350 字 |
| `<discipline>` | 内置三条 + `persona/discipline.md` 路径 | 固定 |
| `<skills>` | `skills.json` 内联（`- name: 描述`） | ≤450 字 / 15 条 |
| `<libraries>` | 两个库的路径 + 子文档清单 | ≤260 字（memory 块 ≤120 字） |
| 自定义通道摘要 | 每通道一个块 | 合计 ≤200 字（单通道 ≤8 条） |

预算按 `persona → character → discipline → libraries → skills → 自定义通道摘要` 的顺序挤占；
超限时**从后往前**截断（先截自定义通道），并标 `truncated="true"`。persona 整段硬上限 2400 字。

三条硬规矩写进 XML：**不得在回复里转述印象**；`inferred` 不当结论；群聊绝不全量注入。

### 8.3 默认蒸馏：会话、调度、成功判定

**叫「馆长」（curator）**：三库是馆藏，`imp_note` 是读者投进来的稿件，馆长每小时收一次、整理归档。
全局只有一个馆长——一个馆不需要两个馆长，也是为什么它是一条常驻临时会话而不是每轮新建。

**会话形态**：常驻临时会话，照 castboard 的 `host/pipeline/work-session.ts`：
通过 spellbook 的 `agent` 契约**在运行时**解析执行器，不 import 任何 agent 包。

```ts
import { ensureAgentExecutor } from '@meiyukichan/dsh-magica-spellbook/agent'

const resolution = ensureAgentExecutor(ctx, 'dsh')     // no executor -> curator does not run; log agent-unavailable
const handle = await resolution.executor.start({
  sessionId: savedSessionId,                           // undefined = create new
  cwd: join(impRoot, 'partner'),
  title: '我的助手馆长',
  ttlMs: 2 * 60 * 60_000,
  prompt: IDLE_PROMPT,
  contextPlugin: '@meiyukichan/dsh-magica-imp',
  agentOptions: { permission: 'workspace-write', model },
  context: [{ name: 'imp-curator-protocol', text: buildCuratorProtocol() }],
  setup: async agentCtx => {
    const prompt = agentCtx.get('systemPrompt')
    // same as castboard: an existing section throws "already registered", so use it to probe whether it is still there
    try { prompt?.section({ name: 'imp-curator-protocol', order: 120, text: buildCuratorProtocol() }) } catch { /* already attached */ }
    agentCtx.on?.('session/event', (_s, event) => {
      if ((event as { type?: string } | undefined)?.type === 'compaction/end') compacted = true
    })
  },
})
```

每轮（照 castboard 的 `run()`）：

```ts
const settlement = await handle.followupNamedContext([
  { name: 'imp-curator-context', text: instruction + '\n\n' + buildCuratorContext(target) },
])
if (settlement.completed) await handle.waitForQuiescence?.()
```

要点（全部来自 castboard，不是自创）：

| 点 | 做法 |
|---|---|
| 静态 protocol 两条腿 | 建会话时作具名上下文投一次 + `setup` 里挂成 `systemPrompt.section`（重建后自动回来） |
| 每轮补挂 | 调 `run()` 前先试挂 section，抛 `already registered` 视为还在 |
| 指令 + 目标 | 合成**一条**具名上下文（`followupNamedContext`），不是两条消息 |
| 压缩 | `session/event` 里看到 `compaction/end` 只置标志，下一拍换会话 |
| 单轮结束 | `completed` 后再 `waitForQuiescence?.()`，避免子代理还在跑就判完成 |

**压缩**：`setup` 里挂在**本会话 agent scope** 上的 `session/event` 收到 `compaction/end` → 只置标志，
下一拍 `handle.dispose()` 后新建（与 castboard 的 `onCompacted` 完全一致：不在回调里 dispose）。

**cwd = `storages/imp/partner`**：沙箱 `workspace-write` 把写权限钉在这一层，蒸馏会话写不到
`templates/`、`imp-apps.json`、`imp-tracks.json`、`curator.json`——注册表与台账天然免疫。

**会话台账 `curator.json`**（全局一份）：

```jsonc
{
  "version": 1,
  "sessionId": "…",                  // empty string = previous tick discarded the session; create a new one next tick
  "queues": { "<appId>": { "persona": { "consumed": 12 }, "memory": { "consumed": 40 }, "skill": { "consumed": 0 } } },
  "lastDrainAt": 0,
  "lastDrainOk": true,
  "failureCount": 0,
  "lastError": null
}
```

**会话生命周期**（照 portrait）：

| 情况 | 动作 |
|---|---|
| 台账有 `sessionId` | 续跑；`!resumed` → 存新 id 并 warn |
| 打开失败 | 30s 退避；若失败的是台账里的 id，清空并**立即重试一次** |
| 压缩结束 | 置标志，**下一拍丢弃并新建会话**（照 portrait：不在 `compaction/end` 回调里 dispose） |
| 连续 2 轮异常 | `dropSession()`，下一拍新建 |
| 上一拍未结束 | 单飞，跳过这一拍 |

**调度：一轮只处理一个 (app, channel)**

```
tick:
  ① 扫 partner/<appId>/queue/<channel>.jsonl，按游标算积压
  ② 全部为 0 → 结束，不唤醒会话
  ③ 有待处理的 (app, channel) 排成队列，顺序处理；一拍最多 20 轮
  ④ 对每一项：
       物化 batch：queue/<channel>.batch-<ts>.jsonl（游标 → EOF）
       快照该通道目标（§8.3.1）
       run(instruction, [drainTarget])   ← 只注入这一个通道的指引
       结算：见 §8.3.1
  ⑤ 队列已全消费且文件 > 512KB → 截断为空、游标归零
```

一轮一通道的理由：**写入目录不同**（`memory/` / `persona/` / `skills.json`），拆开就不会串写；
失败也彼此隔离；每轮上下文短，判断更准。会话常驻复用，多轮的代价只是一次 `followup`。

#### 8.3.1 成功判定（看文件，不看自报）

每轮开始前对**该通道的目标集合**做快照，结算时比对：

| 通道 | 目标 |
|---|---|
| `persona` | `persona/` 递归 |
| `skill` | `skills.json` |
| `memory` | `memory/` 递归 **+ `index.md`** |

```ts
type Snapshot = Map<string, { mtimeMs: number; size: number }>
// written = added || mtimeMs/size changed || deleted
```

- 用 `mtimeMs` 而非 `mtime`，避免同秒内两次写被判成“没变”；
- `index.md` 在库根、不在 `memory/` 下，**必须并进 memory 的目标**，否则“只重建索引”会被误判为没写；
- `issues.json` 在库根但不属于任何通道，不会被误判。

**成功 = `settlement.completed === true && written`**。两者缺一都算失败：

| 情况 | 处理 |
|---|---|
| `completed` 但没有文件变化 | 失败，记 `distill-noop`，游标不动 |
| `completed === false`（超时/异常/外部 dispose） | 失败，游标不动 |
| 这一批确实没东西可写 | 模型按指导往 `memory/events/<今天>.md` 追加 `<!-- noop -->`，于是有变化、判定通过 |

**失败重试有上限**：同一批连续失败 3 次 →

- 批次改名 `queue/<channel>.failed-<ts>.jsonl`（**保留数据**供人工看）；
- 游标推进到该批末行；
- 记 `distill-parked`（warn），原因写进 `lastError`。

否则一条坏批会让这个通道每小时重试、永远不推进。

**越界写入**：结算时额外扫其他通道的目标，发现改动记 `distill-out-of-scope`（带路径），
但**不计入**本通道的成功判定。

**队列清理**：处理成功**不删 queue 文件**，只推进游标——蒸馏一轮要几分钟，期间 `imp_note` 可能追加新条目，
按 batch 删会把它们一起删掉。

只有三个条件同时满足才压缩一次：

| 条件 | 原因 |
|---|---|
| `consumed === 总行数` | 没有未处理的 |
| 文件 > 512KB | 小了没必要折腾 |
| 距最后一次写入 > 5 分钟 | 避开正在追加的窗口 |

压缩 = 原子重写为空（`tmp + fsync + rename`），游标归零。清理与写入共用 `queue/<channel>.lock/`（`mkdir` 锁）：
`imp_note` 追加前也拿这把锁，清理拿到锁后再确认一次“无新行、mtime 仍旧”，然后重写；拿不到锁就跳过这一拍。

备选（零锁）：只把文件改名归档成 `queue/<channel>.<ts>.jsonl`、不删，7 天后由维护任务清理——
即使有并发追加，数据也还在旧文件里。

**失败与停车**：单批失败 → queue 与游标都不动、删 batch；同一批连续失败 3 次 → batch 改名
`queue/<channel>.failed-<ts>.jsonl` 保留、游标推进到该批末行、queue 仍不动。

**环境变量**：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_IMP_DISTILL_INTERVAL` | `1h` | 支持 `30s` / `10m` / `2h`，下限 1 分钟 |
| `DSH_IMP_DISTILL_FIRST` | `15s` | 首拍延迟，避开启动装配 |
| `DSH_IMP_DISTILL_MODEL` | 默认模型 | `provider/model`，钉死蒸馏会话的模型 |

### 8.4 蒸馏的上下文：静态指导 + 每轮通道指引

**静态指导**（会话建立时一次，两条腿：具名上下文 + systemPrompt section）：

```xml
<imp_curator_protocol>
<role>You distill queued notes into one assistant's libraries. You handle exactly one channel per turn.</role>
<language>
<rules>
- Write in the language the assistant uses with its users; do not mix languages inside one file.
- Keep names, paths, commands, versions, and identifiers verbatim.
</rules>
</language>
<purpose>These files are reference material the assistant reads while working, not a conversation log. Write conclusions and methods, not narration.</purpose>
<boundary>
<rules>
- Write only to the paths given in this turn's target; never touch anything else.
- Never modify persona/person.md: it belongs to the human.
- Never modify issues.json: the host maintains it and will overwrite your edit.
- Never delete the built-in section of persona/discipline.md.
- Never ask the user anything. If you cannot decide, do not write.
</rules>
</boundary>
<method>Use exactly one subagent to read the batch and the existing documents; you do the summarizing. Re-read your own output before finishing.</method>
<update_rules>
<rules>
- Update existing documents in place: add new, drop stale, fix wrong; never rewrite from scratch.
- Create new documents from the matching _template.md.
- Read index.md before editing it; change only the entries this turn touches, leave every other row as it is.
</rules>
</update_rules>
<format><rules>
- Markdown; no large verbatim quotes, no code dumps, no "I read ..." narration.
- Never delete what the human wrote; a document may grow without limit — merge only exact duplicates.
- Keep each file's machine-readable header line intact.
</rules></format>
</imp_curator_protocol>
```

**每轮目标**（动态注入，只带一个通道）：

```xml
<imp_curator_context>
<app_id>3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f</app_id>
<app_name>Knowledge Butler</app_name>
<channel>memory</channel>
<cwd>C:\…\storages\imp\partner\3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f</cwd>
<batch_file>C:\…\storages\imp\partner\3f9c2d1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f\queue\memory.batch-1794648000000.jsonl</batch_file>
<writes>C:\…\storages\imp\partner\3f9c…\memory\ and C:\…\storages\imp\partner\3f9c…\index.md</writes>
<templates>
<index>C:\…\storages\imp\scaffold\index.md</index>
<new_topic>C:\…\storages\imp\scaffold\memory\topics\_template.md</new_topic>
<new_project>C:\…\storages\imp\scaffold\memory\projects\_template.md</new_project>
<new_event>C:\…\storages\imp\scaffold\memory\events\_template.md</new_event>
</templates>
<channel_guidance>Rebuild index.md last. If nothing in this batch is worth keeping, append a single &lt;!-- noop --&gt; line to today's event file.</channel_guidance>
<pending>7</pending>
</imp_curator_context>
```

**模板路径全部指向 `scaffold/`**（不复制进助手目录）：`_template.md` 是共享资源，所有助手同一版本；
助手目录里只有内容骨架，已存在文档的标题与表头就是它的结构，指引只需说“保持标题与顺序”。

persona 与 skill 两轮的 `<templates>`：

```xml
<templates>
<character>C:\…\storages\imp\scaffold\persona\character.md</character>
<discipline>C:\…\storages\imp\scaffold\persona\discipline.md</discipline>
<goals>C:\…\storages\imp\scaffold\persona\goals.md</goals>
<places>C:\…\storages\imp\scaffold\persona\places.md</places>
<new_relationship>C:\…\storages\imp\scaffold\persona\relationships\_template.md</new_relationship>
</templates>
```

```xml
<templates>
<skills>C:\…\storages\imp\scaffold\skills.json</skills>
</templates>
```

三个通道的 `<channel_guidance>` 只写**模板里表达不了的事**，标题结构一律交给模板：

| 通道 | `channel_guidance` |
|---|---|
| `persona` | `Only durable facts. In discipline.md extract rules only from explicit must/never statements and tag each with [observed YYYY-MM-DD]. Never touch person.md.` |
| `skill` | `Only skills, MCP servers, and workflows the user actually prefers. Update the description of an existing entry instead of adding a duplicate. Skip anything you cannot describe how to invoke.` |
| `memory` | `Rebuild index.md last. If nothing in this batch is worth keeping, append a single <!-- noop --> line to today's event file.` |

`index.md` 的列与上限写在它的模板里，指引不复述——模板改了，指引不用跟着改。

**每轮指令**（用户消息，三句按通道）：

```
memory:  Write the documents under memory/ first, then rebuild index.md. Stop when both are done.

persona: Write the documents under persona/ only. Stop when done; do not touch index.md.

skill:   Update skills.json only. Stop when done.
```

**warm-up / idle prompt**：

```
You are ready. No batch is waiting; do nothing and wait for the next wake-up.
```

**每轮投递**（照 castboard 的 `run()`）：指令与目标合成**一条**具名上下文，一次 `followupNamedContext` 送进去，
不拆成两条消息——GUI 里显示一行，模型也同时拿到指令与引用。

**为什么把路径注入进去**：蒸馏会话不知道 `DSH_HOME` 在哪，也不该猜。宿主一次给全 `cwd` / `batch` / `writes`，
模型只做三件事：读批次、写目标目录、重建索引。`batch` 相对 `cwd`，避免长绝对路径刷满上下文。

### 8.5 自定义蒸馏通道（点 9）

自定义通道由**接入插件在自己的代码里注册**（不在模板里声明——模板是数据，不该携带行为语义）：

```ts
/** Render unit: exactly one of text / lines / children; imp escapes and truncates, plugins never write XML. */
export interface ImpXmlNode {
  tag: string                                    // ^[a-z][a-z0-9_]*$
  attrs?: Readonly<Record<string, string>>       // <=4; keys follow the same rule
  text?: string                                  // <=200 chars, single line
  lines?: readonly string[]                      // <=16 lines, one line each
  children?: readonly ImpXmlNode[]               // <=2 levels
}

export interface ImpDistillChannel {
  /** Globally unique: `[a-z0-9-]{1,32}`; must not collide with the three default channels (persona / skill / memory). */
  id: string
  /** Applies only to assistants of these template labels, e.g. `['qq']`. */
  labels: readonly string[]
  label: { zh: string; en: string }

  /** Write targets (relative to the assistant root), used for success checks and out-of-scope detection; **at least one**. */
  targets: readonly string[]

  /** Per-round channel guidance: what to write, where to write it, what counts as done. */
  guidance: string | ((input: ImpChannelGuidanceInput) => string)

  /**
   * Protocol extension: returns data nodes; imp escapes and truncates uniformly; inserted after `</relay>`.
   */
  renderProtocol?: (input: ImpProtocolContext) => readonly ImpXmlNode[] | undefined

  /** 1. Summary block in persona: tells the assistant what this channel contains and when to look. */
  summary?: {
    /** One line: when to come here. */
    hint: string
    /** Entries: name + one line; <=8 entries per channel, <=200 chars across all channels. */
    entries: readonly { name: string; description: string }[]
  }

  /** 2. Document templates for this channel: merged into the template JSON at registration, written to `scaffold/<channelId>/` on load. */
  templates?: Readonly<Record<string, string>>   // relative path -> content; <=16 files, <=32KB per file

  /** 3. Per-round context extension: returns data nodes only; standard fields (app_id / cwd / batch, etc.) are assembled by imp. */
  renderContext?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined

  /** One line appended to the imp_note tool description. */
  toolHint?: string
}

export interface DistillChannelRegistry {
  register(channel: ImpDistillChannel): () => void   // disposer; register inside ctx.effect
  list(): readonly ImpDistillChannel[]
}
```

`ImpChannelGuidanceInput` / `ImpProtocolContext` / `ImpChannelContext` 都带 `{ app, track?, issue? }`，
**构建时求值一次**，不每轮重算。

注册同样走 `ctx.effect(() => imp.distillChannels.register({ ... }))`：`register` 返回 disposer，
由 effect 绑定到插件生命周期；`render*` 是内容回调，构建时求值，和生命周期无关。

**注册冲突**：`id` 重复 → 报错 `channel-id-taken`（附已有注册者），不覆盖；`targets` 为空 → 拒绝注册
（没有目标就无法判定“写没写”，这个通道会永远成功或永远失败）。

**四处联动**：

| 位置 | 行为 |
|---|---|
| 提取工具 | `imp_note` 的 `channel` 枚举 = 三个默认 + 已注册 id；每个通道追加 `toolHint` 一行；注册/注销后**重建工具**（dispose + register），记 `imp-note-rebuilt` |
| persona 摘要 | 每个通道渲染一个 `<channel name path hint>` 块，条目来自 `summary`；合计 ≤200 字（单通道 ≤8 条） |
| 每轮目标 | 标准字段由 imp 组装，`renderContext` 的节点按数组顺序插在 `</templates>` 之后；`<writes>` 用 `targets`，batch 为 `queue/<id>.jsonl` |
| 助手 protocol | 构建 `<imp_<label>_protocol>` 时，遍历 `labels` 含该 label 的通道，调 `renderProtocol`，节点固定插在 `</relay>` 之后 |

**① persona 摘要块**（长这样）：

```xml
<channel name="docs" path="docs/" hint="查文档规范或既有设计时先看这里。">
- api-conventions: 接口命名、错误码、分页的约定
- release-notes: 每个版本改了什么
</channel>
```

**② 模板的落盘**：

```
注册时：把 templates 写进 templates/<templateId>.json 的
        channels.<channelId>.templates，rev 递增
加载后：把该通道的模板原子写到 scaffold/<channelId>/**
        （先比对内容 hash，相同不写；单文件 >32KB 拒绝注册）
```

蒸馏时 `<templates>` 指向 `scaffold/<channelId>/...`，与默认通道的 `scaffold/memory/...` 同构。

**③ 每轮上下文**：标准字段由 imp 写，回调只补额外块：

```xml
<imp_curator_context>
<app_id>3f9c…</app_id>
<app_name>Knowledge Butler</app_name>
<channel>docs</channel>
<cwd>…\partner\3f9c…</cwd>
<batch_file>…\queue\docs.batch-….jsonl</batch_file>
<writes>…\docs\ and …\docs\index.md</writes>
<templates>
<index>…\scaffold\docs\index.md</index>
<new_item>…\scaffold\docs\item\_template.md</new_item>
</templates>
<!-- Nodes returned by renderContext are inserted here -->
</imp_curator_context>
```

**节点校验与失败**：

| 项 | 限制 / 行为 |
|---|---|
| `tag` / `attrs` 键 | `^[a-z][a-z0-9_]*$` |
| 深度 | ≤2 层 |
| 单节点文本 | ≤200 字 |
| 顶层节点 | ≤8 |
| 扩展合计 | ≤600 字，超了截断并标 `truncated="true"` |
| `renderContext` / `renderProtocol` 抛错 | 跳过该通道本轮，**记 `channel-context-failed`**（带 `channel` / `appId` / 错误摘要），其他通道不受影响 |

**运行时校验**：工具枚举是全局的，但通道只对特定 label 生效。助手若调用了不属于自己模板的通道，
返回错误并列出“你当前可用的通道”，不让条目落进一个永远不会被蒸馏的队列。

**成功判定**：自定义通道与默认通道同一套——结算时比对该通道 `targets` 的 mtime 快照；
索引（`index.md`）归 memory 通道，自定义通道默认不碰它，除非把 `index.md` 写进自己的 `targets`。

### 8.6 提取工具 `imp_note`

```jsonc
{
  "name": "imp_note",
  "description": "Record a note into the assistant's libraries; a resident curator distills the queue into documents later. One channel per call: persona (character, discipline, goals, places, relationships), skill (skills, MCP servers, workflows and tools the user prefers, and how to invoke them), memory (what happened, outcome, mistakes, lessons). Call it only when the imp persona context has been injected into this session.",
  "parameters": {
    "channel": { "enum": ["persona", "skill", "memory", "…custom ids"] },
    "kind":    { "enum": ["task", "reflection", "person", "trait", "skill"] },
    "outcome": { "enum": ["done", "partial", "failed"] },
    "who": {}, "what_done": {}, "errors": {}, "reflection": {}, "self_note": {},
    "people": {}, "goal": {},
    "skill": { "action": { "enum": ["add", "update", "remove"] }, "id": {}, "label": {}, "path": {}, "summary": {} }
  }
}
```

- 工具跑在**宿主进程**里，写盘不过沙箱、不产生审批——这是"只读大脑也能记事"的唯一通道。
- 只 append 一行 JSON 到 `queue/<channel>.jsonl`，**不写任何库文档**。
- `channel` 决定落到哪个队列；`kind` 决定条目形状；两者不一致时拒绝（例如 `channel=skill` 但缺 `skill` 字段）。
- `channel` 枚举是全局的，但**运行时按助手模板过滤**：不属于该模板的通道 → 报错并列出可用值（§8.5）。

#### 8.6.1 条目形状（JSONL 一行）

```jsonc
{
  "at": "2026-12-02T10:20:00+08:00",   // ISO 8601 with timezone; the curator uses it to assign dates
  "channel": "memory",
  "kind": "task",
  "outcome": "done",                    // done / partial / failed
  "appId": "3f9c2d1e-…",
  "trackId": "b2c4d1e0-…",              // optional
  "issueId": "c657e05f-…",              // optional
  "who": "r1001",
  "what_done": "…",
  "errors": "…",
  "reflection": "…",
  "self_note": "…",
  "people": "…",
  "goal": "…",
  "skill": { "action": "update", "id": "web-search", "label": "…", "path": "…", "summary": "…" }
}
```

| 规则 | 说明 |
|---|---|
| 一行一个 JSON | 不许换行；换行会破坏按行游标 |
| 只追加 | 从不修改、从不删除 |
| 字段裁剪 | 空字段不写，不写 `null` |
| 上限 | 单行 ≤8KB，超了拒绝并报 `note-too-large` |
| 编码 | UTF-8，`\n` 结尾 |

### 8.7 两个工具的完整定义

DSH 0.2 的 `defineTool` 要求 **output schema + render** 齐全，缺了注册直接抛错。两个工具都不提平台、
不提“频道”、不提 IM——它们只认“用户”和“当前对话”，平台差异由接入插件的投递器负责。

```ts
export const IMP_RESPONSE_TOOL = defineTool({
  name: 'imp_response',
  description: [
    'Send the final reply to the user in the current IMP conversation.',
    'Call it only when the imp persona context has been injected into this session; outside an IMP conversation the tool has no meaning.',
    'Keep it short; you may call it several times in one turn (e.g. acknowledge first, then the result).',
    'Use silent:true when this turn needs no reply at all.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Reply body, sent verbatim as plain text.' },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: 'Absolute paths of images or files to send, at most 10; must stay inside your library directory.',
      },
      silent: { type: 'boolean', description: 'true = send nothing this turn.' },
    },
    required: ['text'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        deliveredTo: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ok'],
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.ok === true
        ? `Sent to the user${value.deliveredTo === undefined ? '' : ` (receipt ${value.deliveredTo})`}.`
        : `Send failed: ${value.error ?? 'unknown reason'}`,
    }],
  },
  timeoutMs: 30_000,
  execute: async (args, exec) => { /* resolve → validate → hand to the platform deliverer */ },
})

export const IMP_NOTE_TOOL = defineTool({
  name: 'imp_note',
  // base description + one toolHint line per channel (each of the three default channels has one too)
  description: [
    'Record a note into the assistant\'s libraries; a resident curator distills the queue into documents later.',
    'Call it only when the imp persona context has been injected into this session.',
    'One channel per call:',
    '- persona: durable self — character, discipline, goals, places, relationships',
    '- skill: skills, MCP servers, workflows, and tools the user prefers you to use, and how to invoke them',
    '- memory: what happened, the outcome, mistakes, and lessons for next time',
    '(custom channels add their own lines below)',
  ].join('\n'),
  parameters: {
    type: 'object',
    properties: {
      channel: { type: 'string', enum: [...DEFAULT_CHANNELS, ...registeredIds] },
      kind: { type: 'string', enum: ['task', 'reflection', 'person', 'trait', 'skill'] },
      outcome: { type: 'string', enum: ['done', 'partial', 'failed'] },
      who: { type: 'string', description: 'People involved, as "name/account".' },
      what_done: { type: 'string', description: 'What was done, one or two sentences.' },
      errors: { type: 'string', description: 'What went wrong, if anything.' },
      reflection: { type: 'string', description: 'What to do differently next time.' },
      self_note: { type: 'string', description: 'Durable trait or habit worth keeping about yourself.' },
      people: { type: 'string', description: 'Durable impression of a person or group.' },
      goal: { type: 'string', description: 'Goal change: started / progressed / done / dropped.' },
      skill: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'remove'] },
          id: { type: 'string' },
          label: { type: 'string' },
          path: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['action'],
      },
    },
    required: ['channel', 'kind'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        channel: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['ok'],
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.ok === true
        ? `Queued for ${value.channel}; it will be distilled into the library later.`
        : `Recording failed: ${value.error ?? 'unknown reason'}`,
    }],
  },
  timeoutMs: 5_000,
  execute: async (args, exec) => { /* validate channel for this app → append the queue */ },
})
```

**共享约束**：

| 项 | 规则 |
|---|---|
| 注册 | `ctx.tools.register(...)`，随插件卸载回收 |
| `imp_note` 动态描述 | 通道注册/注销后 dispose + 重新 register，记 `imp-note-rebuilt` |
| 会话要求 | 两个工具都靠 `exec.agent.id` 反查；拿不到就返回 `{ ok:false, error }`，不抛异常 |
| 超时 | `imp_response` 30s（含平台发送），`imp_note` 5s（只 append） |
| 错误形态 | 一律 `{ ok:false, error }`，让模型看见并自行决定下一步 |

---

## 9. 决策记录

### 9.1 已定

| # | 点 | 结论 |
|---|---|---|
| 1 | 模板内容 | 只有元数据 + `package.fileId`，不含任何行为语义 |
| 2 | 模板 id / label | 插件硬编码、全局唯一；冲突返回 `owner`，不自动改名 |
| 3 | 模板存储 | 一个 id 一个文件；`wx` 首发 + 原子覆盖，`rev` 记录修订 |
| 4 | 库位置 | `partner/<appId>/`，每助手一套；三库 `persona/`、`skills.json`、`memory/` |
| 5 | persona | `person.md` 创建时写一次、只归人；`character.md` 内联注入；其余给路径 |
| 6 | 纪律 | 随模板包分享：包根 `discipline.md` → `persona/discipline.md` |
| 7 | 应用与频道 | `appId` = UUID；`trackId` 永不变；一个频道一条 issue |
| 8 | 台账 | `imp-apps.json` + `imp-tracks.json` + `curator.json`；短锁 + 原子写，无长期租约 |
| 9 | 会话 | 不落盘；按 issue 查 `castboard-link.json` |
| 10 | 命名 | 工作区 = 助手名；issue 与会话 = `助手名 - 频道标签` |
| 11 | 失效 | 404 / 终态 / 会话唤不醒或报错 → 换 issue，旧 id 进 `previousIssueIds` |
| 12 | 上下文 | 全部走 systemPrompt section，order 110 / 120 / 130 / 140，重建后补挂 |
| 13 | 上下文命名 | `imp-<label>-persona` / `-protocol` / `-context-<id>`；蒸馏为 `imp-curator-protocol` / `-context` / `-idle` |
| 14 | 实现结构 | 一个文件一类上下文，**一个子 XML 一个函数**；注入层独立 |
| 15 | 交互 | 提权一律 `rejected` + 说明原因、不推卡；其它审批与提问推给用户；5s 轮询 |
| 16 | 馆长 | 一条常驻临时会话，cwd = `partner`，默认 1h；**一轮一通道** |
| 17 | 成功判定 | `completed && 该通道目标有 mtime/size 变化`；无内容可写时追加 `<!-- noop -->` |
| 18 | 队列 | 成功只推进游标，**不删 queue**；全消费且 >512KB 才加锁清空 |
| 19 | 停车 | 同批连续失败 3 次 → 批次改名 `.failed`，游标推进 |
| 20 | 配置 | `imp.settings.json` 存盘，只存显式键；`root` 只认 `DSH_HOME` |
| 21 | 恢复 | 结构可重建（scaffold）、内容不可重建（只有备份） |
| 22 | 工具 | `imp_response` / `imp_note`，英文描述，**注明仅注入 imp persona 后可用** |
| 23 | 自定义通道 | 按 `labels` 隔离；`targets` 必填；`renderProtocol` / `renderContext` 返回数据节点，imp 转义 |
| 24 | 日志 | 只记 id 与计数，warn 必须可行动 |
| 25 | 生命周期 | 所有 register 返回 disposer，插件用 `ctx.effect` 绑定；内容用回调，构建时求值一次 |
| 26 | 扩展数据 | 插件只返回数据对象（`ImpPersonaBlockContent` / `ImpXmlNode`），**不返回 XML 字符串** |
| 27 | 字数预算 | 全部按字数计：persona 700 / character 350 / libraries 260（memory 120）/ skills 450 / 自定义通道 ≤200 |
| 28 | 去重 | 每个 track 记 `lastMsgId` + `recentMsgIds`（≤200），18 位 id 用 `BigInt` 比较 |
| 29 | 通道模板 | 通道的**文档模板**进模板 JSON（`channels.<id>.templates`），加载后落 `scaffold/<id>/`；通道行为仍留在插件代码 |

### 9.2 已决（原待定项）

| # | 点 | 结论 |
|---|---|---|
| A | 全局 | **不做** HTTP 管理面；接入插件自己的设置页足够 |
| B | 6 | 出向附件只允许助手库目录内；其他目录要显式 `allowRoots` |
| C | P7 | 示例接入插件只进 `tests/fixtures`，不随包发布 |

---

## 10. 实施阶段（每阶段都有可验证产物）

| 阶段 | 内容 | 可验证产物 |
|---|---|---|
| **P0** | 依赖：spellbook 的 `atomic` / `home` / agent 契约 / context delivery | 投递顺序、压缩重投、section 补挂 |
| **P1** | 骨架：`root` 解析、`imp.settings.json`、scaffold 落盘、日志 | 改设置重启生效；版本一致跳过；两进程并写无半截文件 |
| **P2** | 模板：`publish` / 校验 / `rev` / 冲突 | 并发发布安全；id/label 冲突返回 owner；非法字段逐条命中 |
| **P3** | 应用：staging → rename、库脚手架、改名、换模板 | 失败无残留；库只补缺失；换模板不动库 |
| **P4** | 频道：`createTrack`、`ensureIssue`、换代、会话解析 | 404/终态触发换代；`previousIssueIds` 有界；解析不到报错 |
| **P5** | 注入：persona / protocol builder（一子 XML 一函数）、自定义上下文、重投 | XML 结构、字节上限、压缩后重投一次、section 不重复 |
| **P6** | 消息：`send()`、`onResponse`、附件两步上传、`imp_response` | 同 msgId 去重；附件失败进 warnings；无投递器报错 |
| **P7** | 记事与馆长：`imp_note`、队列、游标、一轮一通道、判定、停车 | 成功推游标；noop 判失败；3 次改名 `.failed`；越界 warn |
| **P8** | 交互：轮询、提权拒绝、提问转发、超时 | 提权 auto-reject 不推卡；答案回填；404 返回 not-found |
| **P9** | 自定义通道：注册/注销、工具重建、protocol 子块 | 注册后枚举出现；注销复原；片段插在 `</relay>` 之后 |

### 每阶段的测试重点

| 阶段 | 单测 | 集成 |
|---|---|---|
| P2 | 校验表逐条 | 两个 store 实例同目录并发 publish |
| P3 | staging 回滚 | 创建 → 改名 → 换模板 |
| P5 | 每个子 XML 函数 | 压缩后重投 |
| P7 | 游标 / 判定 / 停车 | 真实小批量蒸馏一次 |
| P8 | 提权正则 | 提问往返 |

**测试纪律**：每个阶段必须有单测；并发用“两个 store 实例指向同一临时目录”模拟，不起两个 dsh；
`DSH_HOME` 一律用临时目录，**不许**写真实 `~/.dsh`。

### 测试夹具

```
tests/fixtures/
├── home/                      # template for the temporary DSH_HOME (copied once per test case)
├── link/castboard-link.json   # fake relation table: issueId -> assigneeSessionId
├── teamwork/                  # fake shared store: in-memory implementation of issue / comment / file
├── platform/                  # fake access plugin: records deliveries, supports controlled failures
└── templates/                 # sample template JSON (valid / various invalid cases)
```

| 夹具 | 用途 |
|---|---|
| `FakeTeamwork` | 断言 issue 创建、评论形状、附件两步上传；可注入失败阶段 |
| `FakePlatform` | 接收 `onResponse` / `onInteraction`，记录投递内容；可抛错 |
| `FakeLink` | 可写 `castboard-link.json`，驱动会话解析与换代 |
| `FakeClock` | 固定时间，测 `lastTurnAt`、超时、蒸馏间隔 |

---

## 11. 观测与日志

统一走 spellbook 的 `logEvent`，事件名 `kebab-case`，字段只放 id 与计数——**正文、路径里的用户名、token 一律不进日志**。

### 启动与装配

| 事件 | 级别 | 说明 |
|---|---|---|
| `imp-ready` | info | 服务就绪，带模板数 / 助手数 |
| `scaffold-written` | info | 落盘了 scaffold（版本 + 文件数） |
| `scaffold-skipped` | info | 版本一致，整份跳过 |
| `scaffold-version-conflict` | warn | 两个进程版本不同 |
| `imp-degraded` | warn | 缺可选服务（agents / workspace / 模型） |

### 模板

| 事件 | 级别 |
|---|---|
| `template-published` / `template-unchanged` | info |
| `template-id-taken` / `template-label-taken` | warn |
| `template-invalid` | warn（带 problems） |
| `template-in-use` | warn（删除被拒） |

### 助手应用

| 事件 | 级别 |
|---|---|
| `app-created` | info（appId / templateId / name） |
| `app-create-failed` | warn（阶段：staging / unpack / registry） |
| `app-renamed` / `app-retemplated` / `app-removed` | info |
| `library-scaffolded` | info（复制了哪些文件） |

### 助手频道与 issue

| 事件 | 级别 |
|---|---|
| `track-created` | info |
| `issue-created` / `issue-reused` | info |
| `issue-rotated` | warn（旧 id → 新 id + 原因） |
| `issue-ensure-failed` | warn |
| `session-resolved` | info（issueId → sessionId，含 alive） |
| `session-missing` | warn |

### 上下文注入

| 事件 | 级别 |
|---|---|
| `context-installed` | info（section 名 + 字节数） |
| `context-reinjected` | info（compaction / prompt-rebuild） |
| `context-render-failed` | warn（哪条上下文、哪个节点） |
| `persona-block-failed` | warn（哪个人格扩展块、哪个 app） |
| `channel-context-failed` | warn（哪个通道、哪个 app） |
| `context-truncated` | info（哪条上下文、截掉多少字） |
| `context-overridden` | info（id 重复，后注册覆盖） |

### 消息收发

| 事件 | 级别 |
|---|---|
| `message-ingested` | info（appId / trackId / commentId） |
| `message-deduped` | info（msgId） |
| `attachment-upload-failed` | warn（path + reason） |
| `message-ingest-failed` | warn（阶段：issue / comment / queue） |
| `response-delivered` | info（trackId + deliveredTo） |
| `response-undeliverable` | warn（no-session / no-handler / timeout） |

### 交互

| 事件 | 级别 |
|---|---|
| `interaction-requested` / `-closed` / `-answered` | info |
| `escalation-denied` | warn（工具 + reason） |
| `interaction-timeout` | warn |
| `interaction-unbound` | warn（没注册投递器） |
| `interaction-poll-failed` | warn |

### 馆长（蒸馏）

| 事件 | 级别 |
|---|---|
| `curator-tick` | info（有待处理的 app / channel 数） |
| `curator-skip` | info（无积压 / 单飞） |
| `curator-turn` | info（app / channel / pending） |
| `curator-done` | info（改了哪些文件） |
| `curator-noop` | warn（completed 但没写） |
| `curator-parked` | warn（连续 3 次失败，批次改名） |
| `curator-out-of-scope` | warn（写到别的通道目录） |
| `curator-session` | info（新建 / 续跑 / 丢弃 + 原因） |
| `curator-session-failed` | warn |
| `curator-queue-compacted` | info（清空 + 游标归零） |
| `curator-backlog` | warn（超过上限，留到下一拍） |

### 排障顺序

```
助手不回话
  ① 有 message-ingested 吗        没有 → 接入插件没调 send 或 send 报错
  ② 有 issue-created/reused 吗    没有 → ensureIssue 失败（看 issue-ensure-failed）
  ③ 有 session-resolved 吗        没有 → castboard 没拉起会话（查关系表）
  ④ 有 response-delivered 吗      没有 → 看 response-undeliverable

蒸馏没动静
  ① curator-tick 的积压是否为 0   是 → 没有新条目
  ② curator-turn 有没有跑         没有 → 单飞 / 会话开不起来
  ③ curator-noop 是否频繁         是 → 模型空转，检查 channel_guidance 与模板
  ④ curator-parked 出现           是 → 某批坏数据，去看 .failed 文件
```

### 四条日志纪律

1. **只记 id 与计数**：正文、路径中的用户名、token 一律不进日志；
2. **一条事件一个含义**：不要 `curator-error` 这种大杂烩，宁可多几个精确事件；
3. **warn 必须可行动**：每条 warn 都要能回答“接下来该看哪个文件或哪一拍”；
4. **跳过必留痕**：扩展点抛错、超限、被截断时，先落一条事件再跳过——
   `persona-block-failed` / `context-render-failed` / `channel-context-failed` / `context-truncated`。
   否则“模型看到的上下文”与“插件以为的上下文”会悄悄分叉，而且没人知道。

---

## 12. 配置、启动与依赖

### 12.1 配置存盘

参照 castboard 的 `castboard.settings.yaml`（SettingsStore）与 teamwork 的 `config.json`：**运行期设置落盘**，
Cordis `Config` 只提供启动初值，优先级 **env > settings 文件 > Config > 默认值**。

```jsonc
// storages/imp/imp.settings.json   <- only explicitly set keys are written
{
  "distillInterval": "1h",
  "distillFirstDelay": "15s",
  "curatorModel": "provider/model",
  "interactionPollMs": 5000,
  "maxAttachments": 10,
  "maxAttachmentBytes": 52428800,
  "maxBatchEntries": 200,
  "device": "127.0.0.1:3939",
  "interactionBaseUrl": "http://127.0.0.1:3080",
  "projectionMs": 5000
}
```

**实现现状（P0–P9 已落地）**：

| 项 | 实现方式 |
|---|---|
| 配置读取 | `src/host/config.ts`：`root` 只认 `DSH_HOME`，其余可被 env（`DSH_IMP_*`）与 `Config` 覆盖；settings 文件写入待 P10 |
| 共享库客户端 | imp **默认**安装 teamwork 网关（`createTeamworkGateway()`，一次设置 tracks / messages / 投影三处）；`imp.useGateway(gateway)` 可覆盖（测试或换共享库），接入插件无需感知共享库 |
| 交互来源 | **首选** `ctx.get('castboard').interactions`（Cordis 服务，同进程，无 host/端口/凭据）；服务缺席时退回 HTTP：`<本机 web origin>/api/castboard/magica/*`，origin 取 `webServer.getOrigin()`（退化 `DSH_WEB_URL`）。`interactionBaseUrl` / `DSH_IMP_INTERACTION_BASE` 仅作覆盖；切源记 `interaction-source`，两条都不可用时才不建桥 |
| 投影间隔 | `projectionMs`，缺省 5s；没有 gateway 时不建投影 |
| 工具重建 | 通道注册/注销触发 `imp-note-rebuilt`：撤旧注册再注册，描述里的通道行随之更新 |

| 规则 | 说明 |
|---|---|
| 只存显式键 | 没设过的键不写盘，读时再叠默认值——以后改默认值能生效 |
| 写 | 原子写 + `imp.settings.lock` 短锁；写前读回比对，内容没变不写 |
| 坏文件 | `.corrupt-*` 备份 + 回落默认值，记 `settings-invalid` |
| `root` | **不走 settings**，只认 `DSH_HOME`，避免迁移后被旧配置指回去 |

### 12.2 启动顺序

```
apply(ctx, config)
 ① 解析 root（DSH_HOME）；读 imp.settings.json（缺省用 config + 默认值）
 ② scaffold：读 .version，不同则原子落盘（多进程安全）
 ③ 读三个注册表（apps / tracks / curator），坏文件降级为 .corrupt 备份 + 空表
 ④ 装配上下文 builder 与两个工具
 ⑤ 起馆长调度器（只 arm，首拍延迟 15s）
 ⑥ 起交互轮询（5s）
 ⑦ 恢复：清 .staging、对账 broken 助手、检查 .failed 批次
```

### 12.3 依赖分级

| 依赖 | 类型 | 缺了怎么办 |
|---|---|---|
| `@meiyukichan/dsh-magica-spellbook` | 硬：日志 / home / 原子写 / 上下文注入原语 / agent 契约 | 抛错 |
| `@meiyukichan/dsh-magica-teamwork` | 硬：issue / 评论 / 文件 | 抛错（没它什么也做不了） |
| 执行器 `dsh`（agent-dsh 注册） | 运行时解析：馆长会话 | 馆长不跑，`imp-degraded`（主流程仍可用） |
| `webServer` | 硬：交互 HTTP | `apply` 抛错，插件不启用 |
| `agents` | 软：会话发现 | 跳过注入，`imp-degraded` |
| `workspace` | 软：工作区标题 | 不改标题，记 info |
| 默认模型服务 | 软：馆长模型 | 馆长不跑，`imp-degraded` |

硬依赖 fail-fast，软依赖降级 + 一条 warn——与 castboard 的装配纪律一致。

**为什么馆长要存盘**：间隔、模型、上限都是运维要调的；放在 profile 的插件配置里改一次要重启宿主，
放到自己的 settings 文件里，馆长下一拍就能用新值。

---

## 13. 失败与恢复

### 13.1 原则：结构可重建，内容不可重建

imp 只存“结构”和“关系”，不存内容的第二份。恢复时先判断数据属于哪一类：

| 数据 | 真源 | 能否重建 | 从哪恢复 |
|---|---|---|---|
| 目录与文件骨架（章节、表头） | `scaffold/` | ✅ | 按 scaffold 补齐**结构**，不补正文 |
| `index.md` | 各文档第一行的机器头 | ✅ | 馆长从头部行重建 |
| `issues.json` | castboard 关系表 + teamwork issues | ✅ | 宿主重新投影（§4.9） |
| `imp-tracks.json` 的 `issueId` | `issues.json` 里有 `trackId` | 🟡 | 反推；`previousIssueIds` 丢失 |
| `imp-apps.json` | 无第二来源 | ❌ | `.corrupt-*` 备份 |
| 三库正文 | 只有它自己 | ❌ | `.corrupt-*` 或用户自己的备份 |
| 会话 | `castboard-link.json` | ✅ | 按 issue 重新解析，解析不到就换 issue |
| 蒸馏游标 | `curator.json` | 🟡 | 丢就重头扫队列（可能重复蒸馏，不丢条目） |
| 模板 | 接入插件代码里的常量 | ✅ | 插件 `apply` 时重新 `publish`（幂等）；插件不在 → 孤儿模板，保留只读 |

### 13.2 什么算损坏

三级，处理方式不同：

| 级别 | 判定 |
|---|---|
| **不可解析** | `JSON.parse` 抛错、文件被截断 |
| **校验失败** | `version` 不认识、必填字段缺失或类型错、id 形状不对 |
| **语义不一致** | 读得出，但引用了不存在的对象 |

**处理原则：能按条目丢弃就不整表清空。**

| 文件 | 损坏判定 | 动作 |
|---|---|---|
| `imp-apps.json` | 不可解析 | `.corrupt-*` 备份 + 空表 |
| `imp-apps.json` | 某条缺 `appId/name/plugin/templateId`，或名字重复 | 只丢那一条 |
| `imp-tracks.json` | 不可解析 | 备份 + 空表，从 `issues.json` 重建 |
| `imp-tracks.json` | 某条 `issueId` 非 UUID / 缺 `trackId` | 只丢那一条 |
| `imp-tracks.json` | `appId` 不在 apps 里 | 标 `orphan`，保留不删 |
| `curator.json` | 游标 > 实际行数 | 夹到行数（队列被截断过就会这样） |
| `curator.json` | `sessionId` 续不上 | 清空，下一拍新建 |
| `imp.settings.json` | 不可解析 / 类型错 | 备份 + 默认值；未知键忽略 |
| `scaffold/.version` | 缺失或不是版本号 | 视为版本不同，整份重写 |
| 库文档 | 读不出（非法 UTF-8） | 注入时跳过，记 `doc-unreadable` |
| 库文档 | 缺第一行机器头 | warn，仍可用；重建索引时补上 |

### 13.3 启动时做一次的恢复动作

```
① 删 partner/.staging/*
② 统计 queue/*.failed-* 并 warn
③ 对账 apps ↔ partner/<appId>/：目录缺 → broken；目录多 → 孤儿
④ imp-tracks.json 缺失时从 issues.json 重建
⑤ 清理过期锁（.lock 目录 mtime > 10 分钟）
⑥ scaffold：版本不同则重写（§8.1.2）
```

### 13.4 不做自动修复

- 自动删条目会掩盖问题（下次照样坏）；
- 自动重建 apps 会造出名字冲突；
- 所以只做三件事：**备份、跳过坏的、保留能读的**，然后记一条可行动的 warn。

**不自动删除任何用户数据**：孤儿库、`.failed` 批次、broken 助手都只标记，由人或显式 API 处理。

---

## 14. 明确不做

- **不接任何具体 IM 平台**：连接、凭据、收发都在接入插件里。
- **不为助手频道建会话**：助手会话由 castboard 的 direct 直通拉起；imp 唯一自己开的会话是**馆长**
  （常驻临时会话，经 spellbook 的 agent 契约解析执行器），它不产生 issue、不进会话列表。
- **不做云端审批流转**：交互仍走 magica 的 HTTP 待决接口（本仓已有）。
- **不提供助手库的编辑接口**：`person.md` 归用户，其余归蒸馏；imp 不改写人的文件，也不给用户看助手私下怎么评价别人。
- **不做孙 issue 递归发现**：只抓助手直接创建的一层。
- **不写 `engines.dsh`**：让兼容校验落到每个 `@deepseek-ai/dsh*` peer。
- **不擅自发布**：版本与 `link:`/semver 切换按发布流程另行处理。

---

## 15. 与四份原始文档的对应关系

| 原始文档 | 本计划吸收了什么 | 改了什么 |
|---|---|---|
| a.md（issue 模型，已实现） | issue 六步、复用优先、评论形状、`@我`、补历史游标、两跳反查、HTTP 交互、日志清单 | 键从“对话”改为“助手 + 频道”；关系表换成 castboard 的 `castboard-link.json` |
| b.md（只读大脑计划） | 只读主会话、提权拒绝、`queue.jsonl` + 游标 + 批次、成功判定、四阶段 | 队列按通道拆分；三库取代单一人格库；一轮一通道 |
| c.md（上下文注入） | 两段具名上下文、两条腿、压缩重投、体积预算、转义与截断 | 增加自定义 before/after；注入原语上提到 spellbook |
| d.md（脱敏全景） | 装配顺序、服务依赖表、身份回调、租约、去重、附件、日志速查 | 模板/应用显式建模；接入插件作为唯一平台接入点 |

`dsh-magica-imp` 与 `dsh-magica-im`（空包）的关系：**本计划落在 `dsh-magica-imp`**；
`dsh-magica-im` 暂不处理，若将来要落地具体平台实现，可作为 `dsh-magica-imp-qq` / `-legacy-im` 的同级包。

---

## 16. 错误码总表

所有 API 失败一律返回 `{ ok: false, code, message, details? }`，不抛异常给插件。`code` 是稳定契约，
`message` 只给人看。

### 模板

| code | 含义 |
|---|---|
| `invalid-template-id` / `invalid-label` / `invalid-name` / `invalid-description` / `invalid-plugin` / `invalid-persona` / `invalid-package` / `invalid-package-hash` / `invalid-package-size` / `invalid-timestamp` | 字段校验失败 |
| `invalid-channels` / `invalid-channel-templates` | 通道模板字段不合法 |
| `unknown-field` | 出现未知顶层键 |
| `template-id-taken` / `label-taken` | 全局冲突（附 `owner`） |
| `template-not-found` | 按 id 查不到 |
| `template-in-use` | 删除时仍有助手引用（附 `apps`） |
| `unsupported-version` | 格式版本不认识（只读） |

### 助手与频道

| code | 含义 |
|---|---|
| `name-taken` | 助手名重复（附已有 `appId`） |
| `app-not-found` / `track-not-found` | 查不到 |
| `template-not-found` | 创建时模板不存在 |
| `package-download-failed` / `package-hash-mismatch` / `package-unpack-failed` | 内容包问题 |
| `staging-failed` | 创建过程失败（目录已清理） |
| `library-broken` | 库目录缺失，需要 `reinitialize()` |

### 消息与出向

| code | 含义 |
|---|---|
| `message-invalid` | 缺 `appId` / `trackId` / 正文与附件都为空 |
| `attachment-too-large` / `attachment-path-rejected` / `attachment-limit` | 附件不合法 |
| `issue-failed` | 建单或写评论失败（可重试） |
| `session-missing` | 解析不到会话（castboard 未拉起） |
| `no-handler` | 该 label 没注册投递器 |
| `delivery-failed` | 投递器抛错 |
| `no-session` | `imp_response` 找不到当前会话 |

### 记事与交互

| code | 含义 |
|---|---|
| `channel-unknown` / `channel-not-for-template` | 通道不存在或不适用于该助手 |
| `note-too-large` | 单行超过 8KB |
| `queue-write-failed` | 追加失败（磁盘 / 权限） |
| `interaction-not-found` | 待决项已被处理或不复存在 |
| `interaction-invalid` | 答复形状不对（`answer` 与 `selected` 都空） |

### 扩展点

| code | 含义 |
|---|---|
| `context-id-taken` / `persona-block-taken` / `channel-id-taken` | 注册 id 冲突 |
| `channel-targets-empty` | `targets` 为空 |
| `settings-invalid` | 配置文件损坏，已回落默认值 |
| `busy` | 锁竞争失败，稍后重试 |

> `context-render-failed` / `persona-block-failed` / `channel-context-failed` / `context-truncated`
> **只记日志，不作为 API 返回值**——它们发生在构建上下文时，调用方（接入插件）此时并不在请求路径上。
