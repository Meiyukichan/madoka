# madoka

> **让多个人、多台实例、多个系统、多个助手，围着同一份「事件台账」协同干活。**

madoka 是围绕 [DSH](https://github.com/deepseek-ai)（DeepSeek Harness）构建的一套协同插件集合。
它要解决的问题不是「再做一个看板」，而是：

- **事件从哪来** —— 工单、IM、CI、监控、人、Agent，各自是独立事件源；
- **谁来干** —— 本机、另一台机器、另一套 CLI Agent，甚至只是一次远程命令；
- **干完怎么回** —— 结论、产物、审批记录回到源头系统能消费的地方；
- **怎么越干越强** —— 助手把每次协作沉淀成自己的库，下一轮自动带着走。

所有 0.2 包统一以 **DSH `0.2.1-rc.5`** 为编译/测试基线，peer 范围覆盖 **0.2.0 ~ 0.2.2**。

---

## 四个「多」

| 维度 | 含义 | 承载 |
|---|---|---|
| **多系统** | 每个外部系统都是一个事件源，事件统一成 issue，结果回写到源系统 | [`teamwork`](dsh-magica-teamwork/) + `source` 字典 |
| **多实例** | 多台机器 / 多个工作区 / 多个 DSH 进程共享一份台账，可互相派活 | `teamwork` 设备表 + [`castboard`](dsh-magica-castboard/) 租约与 runtime |
| **多人** | 账号、项目、成员、可见性、验收归属；谁派的活、谁答的审批都可追溯 | `teamwork` 账号与项目模型 |
| **多助手** | 抽象助手 + 场景助手插件；用 issue 串起「干活 → 沉淀 → 下一轮更强」 | [`imp`](dsh-magica-imp/) 契约 + `castboard` 宿主 + 蒸馏馆长 |

它们不是四套东西，而是**同一份台账的四个视角**：一张 issue 上同时写着「来自哪个系统、在哪台机器上跑、
谁验收、哪个助手在跟这段对话」。

---

## 架构总览

```
       人（浏览器/IM）        外部系统（工单/CI/监控）       其它 DSH 实例
             │                        │                        │
             │                        │ teamwork SDK            │ teamwork SDK
             ▼                        ▼                        ▼
      ┌──────────────────────────────────────────────────────────────┐
      │  事件面  teamwork：项目 / 成员 / 设备 / issue / 评论 / 附件    │
      │  —— 唯一事实来源，append-only，跨实例共享                      │
      └───────────────────────────┬──────────────────────────────────┘
                                  │ issue 事件流
                                  ▼
      ┌──────────────────────────────────────────────────────────────┐
      │  控制面  castboard                                            │
      │  router（协议转换）/ 租约 / 调度 / 重试 / 验收策略             │
      └───────┬───────────────────────────────┬──────────────────────┘
              │ 建卡或直连                     │ 助手宿主（ctx.provide('imp')）
              ▼                               ▼
      ┌───────────────────────┐      ┌───────────────────────────────┐
      │ 执行面                 │      │ 智能面  imp                    │
      │ agent-dsh / 其它执行者 │      │ 助手库 persona/memory/skills   │
      │ （spellbook 契约）     │      │ ×N 个助手 × 蒸馏馆长           │
      └───────────────────────┘      └───────────────────────────────┘
```

| 平面 | 负责 | 包 |
|---|---|---|
| 事件面 | 「发生了什么、谁该看到」 | `teamwork` |
| 控制面 | 「谁执行、何时执行、失败了怎么办」 | `castboard` |
| 执行面 | 「真的跑起来」 | `agent-dsh`（+ `spellbook` 的 `AgentExecutor` 契约） |
| 智能面 | 「记住、学会、下次更好」 | `imp`（契约）+ `castboard`（宿主与馆长） |

外围还有两个包：`imp-lark` 把飞书接成助手入口，`rune` 按工作区开关工具与技能（能力的闸门）。

---

## 多系统：每个系统都是事件源

「多系统协同」不是把几个服务拼起来，而是：

> **每个系统都是独立事件源；issue 是跨系统流转的事件；执行结果和产物回到源系统能消费的事件流。**

```
系统 A（工单 / IM / CI / 监控 / 业务后台）
        │ teamwork SDK：创建 issue，source = "jira" / "im" / "ci" ...
        ▼
   teamwork 共享库（issue + source + comments + artifacts）
        │ castboard 认领 / 规划 / 执行
        ▼
   结果评论 + 附件
        │
        ▼
   系统 A 用同一个 SDK 拉取结果（或用自己的集成接回业务）
```

三个约束让它成立：

- **保留事件源身份**：issue 带 `source` 与 `sourceInstance`；`source` 必须先在
  `dsh_teamwork_issue_source` 里注册，不允许凭空编一个来源；
- **统一事件模型**：IM 消息、工单、CI 结果进入共享库后都是同一种 issue / comment / artifact，
  下游不必为每个系统写一套适配；
- **不侵入源系统**：外部系统不需要改造成 DSH 插件，只需要接 teamwork SDK 或它的 HTTP 面。

---

## 多实例：同一份台账，谁在线上谁干活

一台机器就是一个 `device`，注册到同一份共享库；每台机器都有工作区列表与在线状态。

| 执行形态 | 谁在动 | 典型场景 |
|---|---|---|
| **本机执行** | 当前实例的 Agent 会话 | 本机开发、修 bug、写文档 |
| **跨机派活** | 目标实例的 Agent 会话 | 让另一台机器（或另一个人）执行 |
| **Runtime 直连** | 目标实例的 shell | 只读检查、临时命令、探活 |

三种形态共享同一套事实：issue、评论、状态、产物都在共享库里，差别只是「谁来执行、是否建卡、是否起会话」。
`runtime` 尤其值得说明：它**不建 task、不起会话、不过 router**，把「远程执行一次命令」做成了
共享库里的一个可审计事件，而不是一条黑色 RPC（带 cwd / permission / sandbox 三道闸门）。

---

## 多人：账号、项目与归属

- `teamwork` 自带账号体系：第一个注册的账号成为 `administrator`，其余按项目成员管理；
- 项目有可见性（`private` / 团队）与成员上限，issue 归属到人；
- 审批与提问的归属是**人**，不是进程：答案可以来自另一个会话、另一台实例、另一个账号；
- 服务默认只绑回环——它是「指导性服务」而不是访问控制网关，跨机请走 SSH 隧道或反向代理。

---

## 多助手：抽象助手 + 场景助手插件

这是 madoka 里最特别的一层。它不是「接一个 IM 机器人」，而是**把「助手」抽象出来**，
让每个业务场景都能长出自己的一只。

### 1. 抽象助手：一个契约 + 一个宿主

```
你的场景插件 ──import type──▶ imp（契约，只有类型与常量）
      │                              ▲
      └── ctx.get('imp') ────────────┘ implements：castboard（宿主）
```

- [`imp`](dsh-magica-imp/) **没有任何运行时实现**：`lib/index.js` 是空模块，
  契约全在类型里，唯一的运行时导出是握手号 `IMP_SDK_VERSION`；
- [`castboard`](dsh-magica-castboard/) 通过 `ctx.provide('imp', …)` 提供能力面：
  `apps` / `tracks` / `messages` / `interactions` / `templates` / `distillChannels`；
- 接入方（`imp-lark`，或你自己写的 QQ / 微信 / 钉钉 / 内部工单桥）只依赖类型，
  宿主不在就降级，绝不抛错。

**一个助手 = 一个库目录 + 平台侧身份**。库就是它的全部记忆：

```
$DSH_HOME/storages/imp/partner/<appId>/
├─ persona/
│  ├─ person.md          # Base persona: set at creation, then human-owned
│  ├─ character.md       # Traits: one durable trait per line
│  ├─ discipline.md      # Rules: required and forbidden behavior
│  ├─ goals.md
│  ├─ places.md
│  └─ relationships/
├─ memory/
│  ├─ index.md           # Directory: read this first to find your way
│  ├─ lessons.md · errors.md
│  ├─ topics/ · projects/
│  └─ events/<月>/<日>.md
├─ skills.json           # Skills: name plus a one-line description
├─ docs/ …               # Custom channels declared by the plugin (optional)
└─ attachments/
```

### 2. 场景助手 = 模板 + 人格骨架 + 自定义通道 + 工具面

要造一只「业务场景助手」，插件作者只需要四样东西：

| 要素 | 做什么 | 用到的契约 |
|---|---|---|
| **模板** | 一个平台一个 `label`，定义名字、描述、默认人格 | `templates.publish({ templateId, label, name, persona, channels })` |
| **人格骨架** | 建助手时落 `persona/*.md`；不填就留**空文件**给用户自己写 | `apps.create({ persona })` |
| **自定义通道** | 声明这类助手额外维护哪些库路径、模板文件、蒸馏指引 | `distillChannels.register({ id, targets, guidance, templates, summary, renderContext, renderProtocol, toolHint })` |
| **工具面** | 它该有哪些工具/技能（可按工作区开关） | [`rune`](dsh-magica-rune/) |

举例，三种场景助手可以共存于一个宿主：

```
文档助手   通道 docs/     → 蒸馏去写 docs/ 下的规范、索引
运维助手   通道 runbooks/ → 蒸馏去写故障处置手册、常见错误
需求助手   通道 briefs/   → 蒸馏去写需求澄清模板、验收口径
```

它们共用同一个蒸馏机制、同一套台账、同一个「谁派的活」链路，但**各自的库互不串味**。

### 3. issue 是助手的工作单元

助手不是在真空中聊天——它派活走的就是看板链路：

```
用户在飞书说「帮我把登录超时修了」
  → 助手用 castboard_issue 建一张 issue（带 source / 工作区 / 验收策略）
  → router 规划 → 执行者会话干活 → 验收
  → 结论写回 issue 评论，助手用 imp_response 复述给用户
```

于是「聊天里说的」和「看板上跑的」是**同一批东西**：看板上的「待办 / 进行中 / 待验收」，
就是他跟你聊出来的任务。

### 4. 自学习 ↔ 自蒸馏：一次闭环

这是多助手协同真正有意思的地方——助手每干一件事，都会让自己下一轮更强：

```
      ┌──────────────────────── 一次协作 ────────────────────────┐
      │  issue → 执行（Agent 会话 / 跨机 / runtime）              │
      │      → 结论与产物写回 issue 评论                          │
      │      → 助手顺手 imp_note 记一条（task/reflection/person/  │
      │        trait/skill）                                     │
      └───────────────────────────┬──────────────────────────────┘
                                  │ 追加写入
                                  ▼
              partner/<appId>/queue/<channel>.jsonl（只追加）
                                  │
                                  ▼  馆长每小时一拍（首拍 +15s）
                     ┌──────────────────────────┐
                     │ 馆长会话：一个通道一批    │
                     │ 失败退避 30s，连错 3 次停 │
                     └────────────┬─────────────┘
                                  │ 按通道的 writes 落盘
                                  ▼
        persona/ · memory/ · skills.json · docs/ …（下一轮作为上下文注入）
```

几个别误解的点：

- **蒸馏不是「聊天记录归档」**：它按通道重写结构化文档（性格、纪律、经验、主题、技能），
  下一轮注入的是提炼后的摘要，不是原始对话；
- **`person.md` 永不蒸馏**：它不在任何通道的 `writes` 里，只来自创建参数，之后归人；
- **没积压就不开会话**：队列是游标消费，空拍直接返回，不会为了「跑一下」白烧一次会话；
- **多助手互不干扰**：每个助手自己的库、自己的队列、自己的馆长进度（`curator.json`）。

### 5. 助手之间怎么协同

- **同一份台账**：A 助手建的 issue，B 助手能看到（取决于项目可见性），也能接着干；
- **能力可以分工**：文档助手只拿文档类工具、运维助手只拿终端类工具（`rune` 按工作区开关）；
- **人是最终权威**：人格底座、验收结论、审批答案都归人；助手只能往库里写它被允许写的路径。

---

## 设想：让项目自己长出一支助手团队（未实现，欢迎 fork）

> **下面全部是设想，当前没有任何实现。** 写在这里是为了把方向讲清楚，给愿意 fork 的人一张地图。

### 出发点：人是信息流里最慢的一环

模型一次能产出几千字，人读不过来。现在的协作里真正的瓶颈是：

```
模型输出 → 人读 → 人判断 → 人转发 → 下一个模型
              ▲
              └── 卡在这里
```

设想中的形态反过来：**助手负责过滤、拆解、对齐、自决策；人只接收被判定为重要的少数问题**
（验收、预算、权限、跨团队冲突，或助手自评置信度不够时）。

### 场景：一条 issue 的旅程

一个需求事件进来，归属到团队但**没分到人**——系统不急着找人，而是把这条 issue 变成一个"讨论组"，
由**超级助手**接管：

```
事件（issue：归属团队，未分人）
   │
   ▼
超级助手（挂在某个人的某个实例上）
   │
   ├─① 派给「需求调研设计助手」
   │      ├─ 处理中需要与开发对齐 ──▶ 评论 @超级助手 ──▶ 中转发给开发助手
   │      └─ 产出：设计文档 + 交付件 ──▶ report 回评论
   │
   ├─② 超级助手读设计 → 拆分 → 建子 issue → 分发给 N 个「开发助手」
   │      ├─ 开发助手提问 ──▶ 超级助手自答；答不了才升级给人
   │      ├─ 需要设计澄清 ──▶ 超级助手中转给设计助手
   │      └─ 各自完成 ──▶ report 回各自子 issue
   │
   ├─③ 汇总 → 派给「测试助手」
   │      └─ 缺陷 ──▶ 回流给对应开发助手（带原始复现与产物）
   │
   └─④ 全绿 → 交人验收 ←── 整条链路上唯一必须打扰人的一步
```

### 三个机制要点

**1）超级助手只做两件事：分发与中转。**

它建 issue / 建子 issue / 读评论 / 回评论，**不写业务代码**。这不是限制，而是它能一直"在场"的原因：
上下文不被大量代码与日志挤爆，才能同时盯住 N 条子任务。

**2）子助手的交互，全部通过评论回传。**

每个子助手都有提问与审批能力，但答案**不必直接找人**：问题落成评论，超级助手读评论、
或者自己答、或者转给另一只助手、或者升级给人。**评论即总线**——这是已有机制，
所以这套编排不需要新通道、不需要新的 RPC，断线、重启、跨机器都不会丢上下文。

**3）升级阈值：只把重要的事捅给人。**

判定"重要"的候选条件：需要验收签收、要动预算/权限、跨团队冲突、子助手之间两轮对不齐、
助手自评置信度低。其余一律自决策并留痕（评论里能回溯它为什么这么决定）。

### 为什么这套东西现在就能想

| 需要的能力 | 已有的东西 |
|---|---|
| 工作单元与拆分 | issue / 子 issue / 依赖 / 状态机（`castboard`） |
| 助手之间的通信 | 评论作为上下文总线（append-only、跨会话、跨实例） |
| 角色化（设计 / 开发 / 测试） | 每个助手一套独立库：persona / memory / skills（`imp`） |
| 提问与审批 | `interactions` + 评论控制协议（`requested` / `answered`） |
| 权限隔离 | `rune` 按助手工作区开关工具：设计助手拿不到终端，开发助手拿不到发布权限 |
| 多实例 | `teamwork` 设备表 + 跨机派活 + runtime 直连 |

也就是说，这不需要发明新协议，需要的是**编排**。

### 还缺什么（fork 的人从这里开始）

- **编排层**：谁决定"下一个该谁"——固定状态机？规划器？还是显式 DAG？
- **升级策略**：置信度从哪来（自评？交叉验证？历史成功率？），阈值谁定、怎么调；
- **讨论组形态**：评论已经是总线，但还没有"组"的概念——多人 + 多助手同场时，谁看得见谁；
- **成本与限流**：N 个助手各开一个会话，token 是真金白银，需要预算与并发上限；
- **可观测**：一条 issue 上要能一眼看出"谁在等谁、卡在哪一步"；
- **人的位置**：验收之外，人是否还需要一个"随时插话"的入口（现在的答案是需要）。

### 欢迎 fork

这一节**不附带实现，也不在近期计划内**。如果你在做类似的东西，欢迎开 issue 讨论，
或者直接实现后提 PR——上面「还缺什么」的每一条都可以独立做。

---

## 包地图

| 包 | 作用 | 形态 | 版本 |
|---|---|---|---|
| [`dsh-magica-spellbook`](dsh-magica-spellbook/) | 0.2 插件 SDK：`AgentExecutor` 契约与注册表、事件日志、核心工具层 | 纯库 | `0.2.1-alpha.1` |
| [`dsh-magica-teamwork`](dsh-magica-teamwork/) | 事件面：本地协作服务（issue / 项目 / 设备 / 文件）+ 客户端 SDK | 服务 | `0.2.1-alpha.1` |
| [`dsh-magica-imp`](dsh-magica-imp/) | 助手契约：IM 接入与助手宿主之间的类型面，**只有类型** | 纯库 | `0.2.1-alpha.1` |
| [`dsh-magica-agent-dsh`](dsh-magica-agent-dsh/) | 执行面：把 DSH 会话实现成 `AgentExecutor` | 插件 | `0.2.1-alpha.2` |
| [`dsh-magica-castboard`](dsh-magica-castboard/) | 控制面 + 助手宿主：看板、router、runtime、persona/memory 库、蒸馏馆长 | 插件 | `0.2.1-alpha.2` |
| [`dsh-magica-imp-lark`](dsh-magica-imp-lark/) | 飞书接入：单聊/群聊、图片文件语音视频、卡片交互 | 插件 | `0.2.1-alpha.3` |
| [`dsh-magica-rune`](dsh-magica-rune/) | 能力管理：按全局/工作区启用或禁用工具与技能 | 插件 | `0.2.0-alpha.9` |
| [`dsh-magica-index`](dsh-magica-index/) | **0.1.2 线**（旧版跨会话通信 SDK），只维护 | 纯库 | `0.1.2-rc.1` |

### 依赖方向

箭头指向「被依赖」：

```
                    spellbook
                 ↑     ↑      ↑
        teamwork   agent-dsh   imp-lark
                 ↑        ↑        ↑
                 └──── castboard ──┘
                          ↑
                         imp
```

- `castboard` → `agent-dsh` / `imp` / `spellbook` / `teamwork`（装它等于装齐看板与助手宿主）
- `imp-lark` → `imp` / `spellbook`
- `teamwork` / `agent-dsh` → `spellbook`
- `imp`、`rune`、`index` 无内部依赖

发布顺序按这张图从底层往上：`spellbook` → `imp` / `teamwork` / `agent-dsh` → `imp-lark` / `castboard`。

---

## 安装

### 只要任务看板（含跨机派活）

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-castboard
```

会带上 `agent-dsh`、`teamwork`、`imp`、`spellbook`。重启 `dsh web` 后从侧栏进看板。

### 在飞书里跟助手说话

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-castboard   # Host (board + assistant capabilities)
dsh plugin --profile web add @meiyukichan/dsh-magica-imp-lark    # Lark integration
```

重启后：设置 → **飞书助手** → 创建助手（填名字、扫码）→ 在飞书里搜到机器人开单聊或拉进群。
细节见[飞书接入文档](dsh-magica-imp-lark/README.md)。

### 只要能力管理

```bash
dsh plugin --profile web add @meiyukichan/dsh-magica-rune
```

设置 → **能力管理**，按全局或单个工作区开关工具与技能；被禁用的项会同时从模型的工具清单与
系统提示词里消失，运行期还有兜底拦截。

---

## 各包一句话

- **castboard** — 看板 + 助手宿主。五个机制：issue 是事件源、router 是协议转换器、
  评论是上下文总线、interaction 是非阻塞事件、runtime 是跨实例直连 RPC。
  [说明](dsh-magica-castboard/README.md) · [设计](dsh-magica-castboard/docs/technical/overall-design.md) · [决策](dsh-magica-castboard/docs/decisions.md)
- **imp** — 助手契约，只有类型。五个能力面 + 自定义蒸馏通道。
  [契约文档](dsh-magica-imp/README.md)
- **imp-lark** — 飞书接入。[使用文档](dsh-magica-imp-lark/README.md)
- **teamwork** — 事件面服务与 SDK：50 个端点、9 张表、`dsh-teamwork/1` 协议。
  [服务说明](dsh-magica-teamwork/README.md)
- **agent-dsh** — 执行面：把一张卡片变成一次 DSH 会话，写执行报告、回传结论。
- **spellbook** — SDK：`AgentExecutor` 契约与进程级注册表、统一事件日志、核心工具层。**不是插件**。
- **rune** — 能力管理：按工作区开关工具与技能，改动即时生效。

---

## 版本策略

- 主版本 `0.2` 跟随 DSH 的 `0.2.x`；
- 预发布号 `alpha.N` 递增，**0.2 包同版本发布**（`rune` 单独走，`index` 属于 0.1.2 线）；
- peer 区间覆盖三条线：
  `>=0.2.0-rc.2 <0.3.0-0 || >=0.2.1-rc.5 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0`；
- 内部依赖开发期用 `link:../dsh-magica-xxx`，发布前改成 `^<版本>`；
- 不写 `engines.dsh`：那会让兼容闸只校验这一条、跳过逐包 peer。

---

## 开发

每个包都是**独立工程**（各自的 `package.json` / `pnpm-lock.yaml` / `node_modules`），不是 monorepo：

```bash
cd dsh-magica-<包名>
pnpm install
pnpm build         # or node scripts/build.mjs
pnpm test          # or node --test --test-isolation=none "tests/**/*.ts"
pnpm typecheck
```

构建产物约定：`lib/` 下只有 `index.js` / `client.js`（压缩）+ 类型声明，**不产出 `*.js.map`**；
client bundle 是 lazy-CJS 闭包（`window.__ModuleLoader__.load(...)`）。

跨包联调时内部依赖用 `link:`；发布前改成 `^<版本>`，否则消费者装不上。

## 许可

[MIT](LICENSE)
