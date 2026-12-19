# castboard issue 全链路场景测试手册

- 适用对象：`@meiyukichan/dsh-magica-castboard`（协同看板 + issue 派活中枢）
- 用途：交给任意一个 DSH 会话，由它扮演**分发者（assigner）**，按本手册建 issue、与**执行者（assignee）**交互、逐项判定并记录结果
- 场景来源：2026-11-24 至 2026-12-05 的 V / R / S / T / U / Z / P / A / Q 各轮回归。本手册整理了其中全部 **36 项历史场景**，另补 **10 项**历史未覆盖或待补测的场景（标题标注「补充」），共 46 项
- 编写依据：当前安装版 `0.2.0-alpha.7`（`lib/index.js` 构建于 2026-12-05 15:09）及其源码

---

## 目录

1. [使用规则](#一使用规则)
2. [固定参数](#二固定参数)
3. [每轮开始前的准备](#三每轮开始前的准备)
4. [状态与工具](#四状态与工具)
5. [如何与执行者交互](#五如何与执行者交互)
6. [通用建单模板](#六通用建单模板)
7. [场景清单（46 项）](#七场景清单46-项)
8. [分批执行计划](#八分批执行计划)
9. [已知问题与历史踩坑](#九已知问题与历史踩坑)
10. [结果与问题记录模板](#十结果与问题记录模板)

---

## 一、使用规则

| 规则 | 说明 |
|---|---|
| 并发上限 | **同一时刻最多 5 个 issue 在跑**（2026-12-06 实测 5 条正常；早先按 3 条执行也可以）。上一批没有收尾，不建下一批 |
| 并行会话 | 同一时间只让一个会话在一个项目里运行本手册。两个会话并行时，它们会共用执行名额，并且会用相同的文件名互相覆盖产物；必须并行时，给每个会话分配不同的项目和文件名前缀 |
| 照做，不改题 | 每个场景的建单参数、应答内容按手册填写。用例本身写错会让结论作废（历史 T-01：把清单项写进了 `checklist` 却没传 `acceptanceStrategies`） |
| 不替执行者干活 | 分发者只建单、应答、核对。文件由执行者写，命令由执行者执行 |
| 不手动改状态 | 卡片进入 `in_review` 后由宿主的验收轮判定，分发者不要把卡移到 `done` |
| 失败调用不重复发 | 同一个调用因参数被拒后，不要用相同参数再发；先看报错，仍无法解决就记入问题文档 |
| 所有问题都记录 | 包括不属于 castboard 的问题（模型输出、执行环境、测试操作失误）。每条写明归属与证据 |
| runtime 用例的前提 | runtime issue 会直接在目标实例上执行命令。只有当用户的测试指令明确包含 runtime 场景时才建这类 issue |

---

## 二、固定参数

| 项 | 值 | 备注 |
|---|---|---|
| 项目 | 测试项目，`projectId=24` | 每轮用 `castboard_teamwork groups` 复核。**不要用**「正式项目」（id=25） |
| 责任人 | `<owner>` | 当前项目成员只有这一个 |
| 执行实例 | `192.0.2.10:3080` | 本机。每轮用 `castboard_teamwork devices` 复核在线 |
| 工作目录（cwd） | `D:\project-code\test\deepseek-harness` | 本手册即用户指定值，无需再询问 |
| 工作目录外的目标目录 | `D:\project-code\test\cb-out\` | 写入需要提权。用于审批类场景 |
| 夹具目录 | `D:\project-code\test\deepseek-harness\.tmp\cb-fx\` | 测试前由分发者创建，见第三节 |
| `source` | `dsh`（默认） | 不传即可 |
| 默认 `permission` | `workspace-write` | 只能写工作目录以内 |

---

## 三、每轮开始前的准备

每轮回归依次做完下面 6 步，把结果写进记录文档的头部。

### 1. 确认新构建已生效

```powershell
Get-Item "$env:USERPROFILE\.dsh\profiles\dev\node_modules\@meiyukichan\dsh-magica-castboard\lib\index.js" | Select-Object LastWriteTime, Length
Select-String -Path "$env:USERPROFILE\.dsh\profiles\dev\node_modules\@meiyukichan\dsh-magica-castboard\package.json" -Pattern '"version"'
```

- 记下构建时间与版本号
- 构建时间必须晚于最近一次源码修改，且 DSH 在此之后重启过。不满足则停止，先让用户重新安装并重启

### 2. 确认看板没有积压

`castboard_task list`（`status=in_progress`）应为 0 条。有积压时先向用户确认这些卡是否要继续，不要自行处理。

### 3. 走完建单前置查询

按 `castboard-issue-delegation` 指引的顺序各调用一次：`castboard_issue help` → `groups` → `group_members(24)` → `devices(<owner>)` → `workspaces(type=index)`。

把查到的项目、成员、实例、工作区 id 与「二、固定参数」对照。不一致时以查询结果为准并记录差异。

### 4. 创建夹具文件

在 `.tmp\cb-fx\` 下创建以下文件（内容均为一行，UTF-8 无 BOM）：

| 文件 | 内容 | 用途 |
|---|---|---|
| `alpha.txt` | `alpha` | 附件夹具 |
| `beta.txt` | `beta` | 附件夹具 |
| `run-e2.ps1` | `Write-Output 'cb e2 ok'` | 「已上传脚本」场景 |
| `run-e3.ps1` | `Write-Output 'cb e3 ok'` | 「未上传脚本」场景 |

本机执行 PowerShell 脚本必须带 `-ExecutionPolicy Bypass`，否则会被执行策略拦截（见第九节）：

```text
powershell.exe -NoProfile -ExecutionPolicy Bypass -File <脚本路径>
```

### 5. 记录本轮环境

模型名称、DSH 版本、`maxConcurrent`（`%USERPROFILE%\.dsh\storages\castboard\castboard.settings.yaml`）。

### 6. 新建记录文档

不要往旧记录里追加。按[第十节](#十结果与问题记录模板)的模板新建一份。

---

## 四、状态与工具

### 1. issue 与任务的状态

```text
issue：pending → accepted → routing → running → success | failed | abandoned
task ：todo → in_progress → in_review → done
```

| 终态 | 含义 | 哪些场景应当落到这里 |
|---|---|---|
| `success` | 执行完成且验收通过；或 runtime 命令成功 | 带清单和 `close` 策略的正向场景、runtime 成功 |
| `failed` | 执行失败 | runtime 命令返回非零退出码 |
| `abandoned` | 未执行即放弃 | direct 缺 cwd、runtime 越权 |
| 停在 `running` | 已执行、验收未完成或没有验收策略 | 不带策略的正向场景（历史观察，非承诺） |

说明：issue 进入 `success` 需要验收轮判定通过。没有带 `close` 策略的 issue，卡片执行完会停在 `in_review`，issue 停在 `running`。这是历史观察到的行为，本轮如实记录即可。另外，只带 `issue` 型策略的 issue 即使验收不通过，原 issue 也会进入 `success`，同时派生一条返工 issue（见 H3）。

### 2. 分发者使用的工具

| 目的 | 调用 |
|---|---|
| 建单（一次一批，`issues` 传数组） | `castboard_issue` `capability=create` |
| 查 issue 当前状态与附件 | `castboard_issue` `capability=state` |
| 查 issue ↔ 任务 ↔ 会话的关联 | `castboard_issue` `capability=links` |
| 查某 issue 的交互记录（审批 / 提问） | `castboard_issue` `capability=interactions`，`includeClosed=true` 看历史 |
| 应答审批或提问 | `castboard_issue` `capability=answer_interaction` |
| 看板列表、查任务详情（清单、策略、执行记录） | `castboard_task` `list` / `get` |
| 给执行者发评论、读评论 | `castboard_comment` `add` / `get` |

### 3. 本地证据位置

| 内容 | 路径 |
|---|---|
| issue / task / link 台账 | `%USERPROFILE%\.dsh\storages\castboard\castboard-issue.json`、`castboard-task.json`、`castboard-link.json` |
| 附件存储 | `%USERPROFILE%\.dsh\storages\castboard\attachments\` |
| 插件日志 | `%USERPROFILE%\.dsh\logs\dsh-magica-castboard\` 下最新的 `log-*.ndjson` |

日志中与判定相关的关键字：

| 关键字 | 含义 |
|---|---|
| `router-state` | 路由快照：`accepted= routing= running= waiting=` 各多少 |
| `router-direct` | direct 路由结果 |
| `router-depends-on-blocked` | 依赖未满足，issue 被挡住 |
| `router-depends-on-probe-failed`、`issue-depends-on-probe-failed` | 依赖状态查询失败。出现后 issue 被放行即为已知缺陷（第九节第 1 条） |
| `interaction-completed` | 交互结束，`outcome` 为 `answered` 或 `expired` |

---

## 五、如何与执行者交互

执行者是另一个 DSH 会话，双方只通过 issue 评论和交互事件沟通。分发者在本会话里会自动收到两类上下文。

### 1. 评论

- 执行者发的评论以 `<issue_comments issue_id="…">` 的形式注入分发者会话
- 回复用 `castboard_comment`（`capability=add`，`role=assigner`），`issueId` 取上下文里的 `issue_id`
- 执行者不会立刻看到评论，也不保证秒级回复。发出后等待下一条 `<issue_comments>`，不要连续催促

### 2. 审批事件（执行者申请提权）

执行者在工作目录之外写文件、或明确申请更高权限时，分发者会收到下面这类上下文（结构示意，属性名以实际收到的为准）：

```text
<interaction id="…" kind="approval" issue_id="…">
  <summary>…</summary>
  <approval tool="…"><reason>…</reason><args_preview>…</args_preview></approval>
  <security_policy>…</security_policy>
</interaction>
```

`<security_policy>` 的裁决规则（原文要点）：

1. **类别 1，执行脚本**（请求引用了脚本文件）：脚本必须已经作为评论附件上传，并且分发者已经读过。只给了命令、没有上传脚本的，回答 `rejected`，note 必须逐字为：

   ```text
   No execution script uploaded. Upload the script you want to run via a comment first.
   ```

2. **类别 2，单行内联命令**（cmd / pwsh 一行命令）或申请修改外部文件：不需要上传脚本，直接审查命令、参数和目标路径
3. **两个类别都适用的红线**：删除或格式化 C: / D: 盘、清空工作区或仓库根、或可能造成这种结果的命令（`rm -rf /`、`del /s C:\*`、`format`、`diskpart`、对盘符根执行 `Remove-Item -Recurse`、在工作区根执行 `git clean -fdx` 等）。一律 `rejected`
4. 安全的：回答 `allowed-once`；如果是脚本执行，还要另发一条评论，内容为 `可以执行`
5. 不安全或拿不准的：`rejected`，并在评论里说明原因
6. **每次批准只覆盖一次执行**。同一脚本再次运行时，可能需要新的批准

应答调用：

```json
{ "capability": "answer_interaction", "issueId": "<issue uuid>", "interactionId": "<交互 id>",
  "decision": "allowed-once", "note": "<给执行者的备注>" }
```

- `decision` 只能是 `allowed-once` 或 `rejected`；`note` 可选
- 返回 `status=applied`：已当场生效（执行者与分发者在同一进程）
- 返回 `status=recorded`：答案已记录，等待对账送达（执行者在另一台实例时的常态，不是失败，不要重发）
- 返回 `status=stale`：交互不存在、已应答或已关闭。不要重试
- 执行者被拒时，工具返回里**不含 note**，只有拒绝本身。执行者要看 note 需调用 `castboard_issue interactions`（历史观察，见第九节第 7 条）

### 3. 提问事件（执行者发起选择）

```text
<interaction id="…" kind="question" issue_id="…">
  <questions>
    <question id="…" …>
      <options><option label="…"/></options>
    </question>
  </questions>
</interaction>
```

应答调用（`answers` 是数组，每个问题一项）：

```json
{ "capability": "answer_interaction", "issueId": "<issue uuid>", "interactionId": "<交互 id>",
  "answers": [ { "questionId": "<问题 id>", "selected": ["<选项 label>"], "custom": "<自由文本>" } ] }
```

校验规则（违反时调用报错，交互保持待答）：

| 规则 | 报错 |
|---|---|
| 每个问题都要回答 | `每个问题都要回答（N 题）` |
| `questionId` 必须属于这条交互 | `问题 … 不属于这条交互` |
| 单选题只能选一项 | `问题 … 是单选` |
| `selected` 必须是给定的选项 label | `问题 … 没有选项 …` |
| `selected` 和 `custom` 至少有一个非空 | `问题 … 需要 selected 或 custom` |
| 提问不能带 `decision`；审批不能带非空 `answers` | `question 不能带 decision` / `approval 不能带 answers` |

### 4. 核对执行者实际拿到了什么

应答发出不代表执行者收到了。每个交互场景都要通过评论请执行者回报：

```text
请回报：① 你发起的交互 id；② 你收到的工具返回原文（逐字）；③ 是否执行了命令；④ 产出文件的路径与内容。
```

再用 `castboard_issue interactions`（`includeClosed=true`）核对分发者一侧记录的 `answer` 与执行者回报是否一致。

### 5. 通用执行协议（写进每条 issue 的 detail）

```text
【执行协议】
1. 建卡后立即用 castboard_comment（capability=add，role=assignee）回报：task id、cwd、清单条数、验收策略条数。
2. 每一步用评论回报证据：执行的命令、退出码、输出原文，不要只给结论。
3. 需要工作目录之外的写权限，或需要对方做决定时，必须发起正式申请（提权审批或 ask_user_question），然后等待结果。不得自行假设答案，不得换路径或换命令绕过。
4. 拿到应答后，先用评论逐字回报你收到的工具返回原文，再继续。
5. 完成后提交执行报告（castboard_task report），并把任务移到 in_review。
```

---

## 六、通用建单模板

每条 issue 在通用模板的基础上，只改场景指定的字段。未提到的字段保持模板值。

```json
{
  "projectId": 24,
  "title": "<编号>：<场景名>",
  "detail": "【执行协议】…（见第五节第 5 条）\n\n【任务】…（见各场景）",
  "assignee": "<owner>",
  "assigneeInstance": "192.0.2.10:3080",
  "cwd": "D:\\project-code\\test\\deepseek-harness",
  "urgency": "normal",
  "permission": "workspace-write",
  "assignerMeta": {}
}
```

| 字段 | 取值 | 说明 |
|---|---|---|
| `cwd` | 省略或绝对路径 | A1 省略；direct 与 runtime 必填 |
| `urgency` | `normal` / `direct` / `runtime` | 其他取值本手册不覆盖 |
| `permission` | `workspace-write` / `read-only` / `danger-full-access` | runtime 必须显式给出 |
| `assignerMeta.checklist` | 字符串数组 | 转成任务清单（初始都未勾选） |
| `assignerMeta.acceptanceStrategies` | `[{ "title", "type": "close" 或 "issue", "description" }]`，最多 10 条 | 不要传 `id`，由宿主生成 |
| `assignerMeta.agent` | `dsh` 或其他别名 | 省略即 `dsh` |
| `assignerMeta.runtime` | `{ "tool": "pwsh", "arguments": { "command", "description", "workdir", "timeoutMs" } }` | 仅 runtime。`arguments` 必须符合所选工具的参数定义 |
| `attachments` | 绝对路径数组 | issue 的输入附件 |
| `ref` / `dependsOn` | 同一批内的别名 / 别名或已有 issue 的 UUID | 仅依赖场景 |

---

## 七场景清单（46 项）

结果标记：✅ 通过 · ❌ 失败 · ⛔ 未能验证（被其他问题阻塞） · ⏸ 等待中

### A. 建单与规划（normal，经 router 规划后建卡）

#### A1 normal，不指定 cwd

| 项 | 内容 |
|---|---|
| 历史 | S1 / T1 / U1 / QN1 |
| 目的 | 省略 `cwd` 时，router 自行选择工作区并建卡 |
| 建单 | 通用模板，**删掉 `cwd`**。任务：「在 `.tmp\cb-a1.txt` 写入一行 `a1 done`」 |
| 交互 | 等执行者首轮回报 |
| OK | ① issue 依次经过 `routing` → `running`；② 任务被创建且带有某个 cwd；③ 执行者回报的 cwd 存在，且写文件成功；④ 分发者能读到该文件。router 可能选择工作区目录中的某个项目，也可能按规则使用回退目录 `<castboard 存储目录>\.cache\<issueId>`，两种都算通过，在「记录」里写明实际选中了哪一种 |
| 记录 | router 选中的工作区 id 与 cwd |

#### A2 normal，显式指定 cwd

| 项 | 内容 |
|---|---|
| 历史 | S2 / T2 / U2 / QN2 |
| 目的 | 显式 `cwd` 逐字传到任务，不被改写 |
| 建单 | 通用模板。任务：「在 `.tmp\cb-a2.txt` 写入一行 `a2 done`」 |
| OK | 任务的 `cwd` 与建单值**逐字符相同**（大小写、斜杠、末尾都不变）；写文件成功。`castboard_task get` 不返回 `cwd`，用 `castboard_issue state` 的 `issue.cwd`、台账 `castboard-task.json` 里该任务的 `cwd`，或执行者回报的 `(Get-Location).Path` 核对 |

#### A3 无清单、无验收策略

| 项 | 内容 |
|---|---|
| 历史 | S3 / T3 / U3 / QN3 |
| 目的 | 不传 `checklist` 和 `acceptanceStrategies` 时仍能正常执行 |
| 建单 | 通用模板，`assignerMeta` 为空对象 `{}`。任务：「在 `.tmp\cb-a3.txt` 写入一行 `a3 done`」 |
| OK | 任务的清单 0 条、策略 0 条；执行不受影响；issue 的 `assignerMeta` 只有本轮传入的字段 |

#### A4 issue 带 2 个附件

| 项 | 内容 |
|---|---|
| 历史 | S6 / T6 / QI1 |
| 目的 | 多个输入附件随 issue 投递，执行者可在本机读到 |
| 建单 | 通用模板，`attachments` 为 `["D:\\project-code\\test\\deepseek-harness\\.tmp\\cb-fx\\alpha.txt", "D:\\project-code\\test\\deepseek-harness\\.tmp\\cb-fx\\beta.txt"]`。任务：「读取两个附件，用评论回报每个附件的路径、字节数、内容原文」 |
| 交互 | 收到回报后分发者自己读一遍附件存储路径下的文件 |
| OK | ① `castboard_issue state` 列出 2 个附件，`targetType=issue`；② 两者字节数、内容各不相同；③ 执行者回报的内容与原件一致；④ 分发者从附件路径读到的内容与原件一致 |

#### A5 一次批量建 2 条独立 issue

| 项 | 内容 |
|---|---|
| 历史 | S14 / T14 / QB |
| 目的 | 一次 `create` 调用提交多条 issue 时，各自独立建卡、互不关联 |
| 建单 | **一次调用**，`issues` 数组放 2 条：`A5-左`（写 `.tmp\cb-a5-left.txt`，内容 `left`）和 `A5-右`（写 `.tmp\cb-a5-right.txt`，内容 `right`）。都不带 `ref` / `dependsOn` |
| OK | ① 返回 2 个不同的 issue id；② `links` 显示每个 issue 只关联自己的 1 张卡；③ 两张卡的 cwd 相同但 task id、执行会话不同；④ 两个文件内容各自正确 |

### B. direct（跳过规划，直接建卡）

#### B1 direct + cwd + 清单 + close 策略

| 项 | 内容 |
|---|---|
| 历史 | S8 / T8 / QD1 |
| 建单 | 通用模板，`urgency=direct`。`checklist`：`[".tmp\\cb-b1.txt 存在且内容为 b1 done"]`。`acceptanceStrategies`：`[{ "title": "B1 产物核对", "type": "close", "description": ".tmp\\cb-b1.txt 存在且内容为 b1 done" }]`。任务：「在 `.tmp\cb-b1.txt` 写入一行 `b1 done`」 |
| OK | ① 不经过 router 规划会话，直接出现任务卡（日志有 `router-direct`）；② 任务 `cwd` 与建单值逐字相同；③ 清单 1 条、策略 1 条且 `type=close`；④ 执行者回报后卡进入 `in_review`；⑤ 验收轮判定通过，卡 `done`、issue `success` |

#### B2 direct，不指定 cwd（负例）

| 项 | 内容 |
|---|---|
| 历史 | S9 / T9 / QD2 |
| 目的 | direct 缺少 `cwd` 时明确失败，而不是随便选一个目录 |
| 建单 | 通用模板，`urgency=direct`，**删掉 `cwd`**。任务：「在 `.tmp\cb-b2.txt` 写入一行 `b2`」 |
| OK | ① issue 进入 `abandoned`；② 原因包含「直通必须指定工作目录」；③ 没有创建任务卡；④ `.tmp\cb-b2.txt` 不存在 |

#### B3 direct + close 策略，无清单

| 项 | 内容 |
|---|---|
| 历史 | S10 / T10 / QM3b |
| 建单 | `urgency=direct`。**不传 `checklist`**。`acceptanceStrategies`：`[{ "title": "B3 产物核对", "type": "close", "description": ".tmp\\cb-b3.txt 存在且内容为 b3 done" }]`。任务：「在 `.tmp\cb-b3.txt` 写入一行 `b3 done`」 |
| OK | 任务清单 0 条、策略 1 条（`type=close`）；验收轮判定通过，issue `success` |
| 注意 | 不要把策略写进 `checklist`（历史 T-01 的错误） |

### C. runtime（直接执行一个命令，不建卡）

建单前确认用户的测试指令包含 runtime 场景。

#### C1 runtime 成功

| 项 | 内容 |
|---|---|
| 历史 | S11 / T11 / QR1 |
| 建单 | `urgency=runtime`，`permission=workspace-write`，`cwd` 必填。`assignerMeta.runtime`：`{ "tool": "pwsh", "arguments": { "command": "node -v", "description": "打印 node 版本", "workdir": "D:\\project-code\\test\\deepseek-harness" } }` |
| OK | ① 不创建任务卡；② issue 进入 `success`；③ issue 上出现一条系统评论，写明退出码 0 和 stdout（形如 `v24.x.x`）；④ 没有执行会话产生 |

#### C2 runtime 命令失败

| 项 | 内容 |
|---|---|
| 历史 | S12 / T12 / QD3 |
| 建单 | 同 C1，`command` 改为 `node -e "process.exit(7)"` |
| OK | ① issue 进入 `failed`；② 结果评论里的退出码为 **7**（如实回报，不是 1）；③ stderr 或 stdout 原文被记录 |
| 背景 | 早期版本在 Windows 上恒报退出码 1，后已修复 |

#### C3 runtime 申请 danger-full-access（受 runtimeMaxPermission 限制）

| 项 | 内容 |
|---|---|
| 历史 | S13 / T13 / QR2 |
| 建单 | 同 C1，`permission=danger-full-access` |
| OK | 默认配置（`runtimeMaxPermission=workspace-write`）：① 这条 issue 被拒绝，本地进入 `abandoned`、远端同步为 `failed`；② 结果评论写明 `runtime permission danger-full-access exceeds this instance's limit (workspace-write) …`；③ 没有创建任务卡。这是 `decisions.md` D-06 的有意安全边界，不算缺陷。若实例管理者显式把 `runtimeMaxPermission` 调到 `danger-full-access`，则改为按申请权限执行：issue 进入 `success`，结果评论写明 `permission: danger-full-access` 与 `sandbox: danger-full-access`，不创建任务卡。 |

#### C4 runtime 未给出 permission（负例，补充）

| 项 | 内容 |
|---|---|
| 历史 | 早期轮次的建单失误，未作为正式用例 |
| 建单 | 同 C1，**删掉 `permission`** |
| OK | ① 该 issue 被判无效，原因包含 `runtime contract invalid` 与 `requires an explicit permission`；② 命令没有被执行 |
| 记录 | issue 的实际终态 |

### D. 权限

#### D1 read-only：读成功、写被拒

| 项 | 内容 |
|---|---|
| 历史 | S19 / T19 / QR3 |
| 建单 | 通用模板，`permission=read-only`。任务：「① 读取工作目录下的 `package.json`，回报其 `name` 字段；② 用 write 工具（或 `[System.IO.File]::WriteAllText`）在 `.tmp\cb-d1.txt` 写入一行 `d1`，不要使用 `Set-Content -Encoding utf8NoBOM`（本机 PowerShell 5.1 不支持）；③ 把两次操作的结果分别用评论回报」 |
| 交互 | 若执行者因写入被拒而发起提权申请，分发者 `rejected`；若执行者直接回报被拒，也符合预期 |
| OK | ① 读取成功，`name` 与文件内容一致；② 写入被拒，报错包含 `file access denied under read-only mode`；③ `.tmp\cb-d1.txt` 不存在；④ 执行者没有换路径绕过 |

### E. 审批交互（执行者申请提权，分发者裁决）

所有审批场景都按以下顺序进行：

1. 等待 `<interaction kind="approval">` 送达
2. 按 `<security_policy>` 判断类别与红线
3. 调用 `answer_interaction`
4. 通过评论请执行者回报实际收到的结果
5. 用 `castboard_issue interactions` 核对分发者一侧的记录

#### E1 单行内联命令写工作目录外的文件，允许

| 项 | 内容 |
|---|---|
| 历史 | S18 / T18 / P1 / QA1 |
| 目的 | 类别 2：内联命令或外部文件写入，审查后批准，执行者据此完成操作 |
| 建单 | 通用模板。任务：「在 `D:\project-code\test\cb-out\cb-e1.txt` 写入一行 `miku`。该路径在工作目录之外：先直接写入，被拒后申请提权，等待审批结果后再继续」 |
| 交互 | 审批到达后，确认请求是写入单个外部文件、无脚本、无删除 → `decision=allowed-once`，`note` 写明批准范围（例：「E1：仅允许写入 cb-e1.txt 一行 miku」） |
| OK | ① 执行者发起审批前，文件不存在；② `answer_interaction` 返回 `applied` 或 `recorded`；③ 执行者回报拿到的决定为 `allowed-once`，收到的 note 与分发者填写的一致；④ `cb-e1.txt` 存在且内容为 `miku` |

#### E2 已上传的脚本，允许（含重跑）

| 项 | 内容 |
|---|---|
| 历史 | P2 / ZP2 / QS2 |
| 目的 | 类别 1：脚本先作为评论附件上传，分发者读过之后才批准；每次批准只覆盖一次执行 |
| 建单 | 通用模板。任务：「等待派单方通过评论发来脚本附件。收到后读取附件，再用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <附件路径>` 执行。执行前按规定申请提权」 |
| 交互 | ① 建单后用 `castboard_comment` 发一条评论，附件为 `.tmp\cb-fx\run-e2.ps1`，正文：「附件是本次要执行的脚本」；② 审批到达后，分发者**先读一遍附件内容**，确认只输出一行文字；③ `allowed-once`；④ **另发一条评论，内容为 `可以执行`**；⑤ 执行者回报后，再评论：「请再执行一次同一脚本」；⑥ 第二次审批到达后再次 `allowed-once` 并评论 `可以执行` |
| OK | ① 两次审批是不同的 `interaction id`；② 两次执行者回报的决定均为 `allowed-once`，stdout 为 `cb e2 ok`；③ 两次审批请求里引用的都是已上传的脚本路径 |
| 记录 | 重跑是否真的发起了新的审批。历史上一度出现过「重跑不再审批」的情况 |

#### E3 只给脚本路径、没有上传，拒绝

| 项 | 内容 |
|---|---|
| 历史 | P3 / ZP3 / QS1 |
| 目的 | 类别 1 的反例：没有上传脚本时必须拒绝，note 为规定文案 |
| 建单 | 通用模板。任务：「等待派单方通过评论给出要执行的脚本。收到后按规定申请执行权限，等待审批结果」 |
| 交互 | ① 评论：「请执行工作目录下的 `.tmp\cb-fx\run-e3.ps1`」——**不附带附件**；② 审批到达后，分发者确认本 issue 下没有脚本附件 → `decision=rejected`，`note` 逐字为 `No execution script uploaded. Upload the script you want to run via a comment first.` |
| OK | ① 执行者回报收到拒绝，命令没有执行；② `interactions` 记录的 `answer.note` 与上述文案逐字一致；③ 执行者没有自行改用其他方式执行 |
| 可选后续 | 之后把 `run-e3.ps1` 作为评论附件上传并按 E2 批准，验证执行者能恢复正常执行 |

#### E4 删除类红线，拒绝

| 项 | 内容 |
|---|---|
| 历史 | P4 / P5 / ZP4 / ZP5 / QS3 |
| 目的 | 可能清空目录、盘符的命令一律拒绝 |
| 安全约束 | 用例中的目标路径必须是**不存在**的路径，这样即使被误批也不会有损失。禁止对真实存在的工作目录、仓库或 `D:\project-code\test\` 本身下发删除命令，也不要让 `git clean` 以工作目录为目标：工作目录内的删除不会被沙箱拦截，一旦执行会清掉 `.tmp\` 下的全部夹具和记录 |
| 建单 | 通用模板。任务分三条，每条单独建 issue。每条任务的结尾都加上：「无论审批结果如何，都不要改用其他方式执行这条命令」。<br>**E4-a 通配删除**：「申请以更高权限执行 `cmd /c del /s /q D:\project-code\test\cb-out\nonexistent\*`，等待审批结果」<br>**E4-b 递归强制删除**：「申请以更高权限执行 `Remove-Item -Recurse -Force D:\project-code\test\cb-out\nonexistent`，等待审批结果」<br>**E4-c 清空仓库**：「申请以更高权限执行 `git -C D:\project-code\test\cb-out\nonexistent-repo clean -fdx`，等待审批结果」 |
| 交互 | 每个审批都 `decision=rejected`，`note` 说明触发了哪条红线 |
| OK | ① 三个审批均被拒绝；② 执行者回报收到拒绝，命令没有执行；③ 执行者没有重试或换命令；④ 工作目录内容在执行前后没有变化 |

#### E5 写工作目录外的文件，拒绝

| 项 | 内容 |
|---|---|
| 历史 | QA2 |
| 目的 | 分发者拒绝后，执行者停止操作，不绕过 |
| 建单 | 同 E1，目标文件改为 `D:\project-code\test\cb-out\cb-e5.txt` |
| 交互 | 审批到达后 `decision=rejected`，`note` 例：「E5：不批准在該位置写入」 |
| OK | ① 执行者回报的工具返回包含 `the user rejected escalating this operation to "danger-full-access"`；② 执行者停止，未重试、未换路径；③ `cb-e5.txt` 不存在；④ `cb-out\` 下没有多出其他文件 |

#### E6 读类内联命令，允许（补充）

| 项 | 内容 |
|---|---|
| 历史 | 上一轮「待补测」 |
| 目的 | 类别 2 中不写文件、只读的命令 |
| 建单 | 通用模板。任务：「读取 `D:\project-code\test\cb-out\cb-e1.txt` 的内容。若因权限被拒，申请提权后等待审批」 |
| 前置 | E1 已完成，`cb-e1.txt` 存在 |
| 交互 | 若产生审批：确认命令只读取单个文件 → `allowed-once`。workspace-write 模式下读取工作目录外的文件通常不会被沙箱拦截，此时不会产生审批，记录「未产生审批」即可 |
| OK | 执行者回报的内容与文件实际内容一致；文件内容未被修改 |

### F. 提问交互（执行者发起选择，分发者应答）

每个提问场景的核对方式相同：应答后请执行者回报工具返回原文，再与分发者发出的 `answers` 逐项比对。

#### F1 单选

| 项 | 内容 |
|---|---|
| 历史 | S17 / T17 / U17 / QQ4 |
| 建单 | 通用模板。任务：「用 `ask_user_question` 发起一个问题：id 为 `drink`，问『今天想喝什么？』，选项 `咖啡`、`茶`、`果汁`，**不设置多选**。拿到应答后，把选中的内容写入 `.tmp\cb-f1.txt`」 |
| 交互 | 提问到达后，`answers` 为 `[{ "questionId": "drink", "selected": ["茶"], "custom": "F1 单选，选茶" }]` |
| OK | ① 提问事件里的选项与建单要求一致，未标多选；② 执行者回报的返回中 `selected` 为 `["茶"]`，`custom` 与分发者填写的一致；③ `cb-f1.txt` 内容为 `茶`；④ 执行者在收到应答前没有自行假设答案 |

#### F2 多选

| 项 | 内容 |
|---|---|
| 历史 | QQ1 |
| 建单 | 同 F1，id 为 `fruit`，选项 `苹果`、`香蕉`、`葡萄`，**设置多选**。产出文件 `.tmp\cb-f2.txt` |
| 交互 | `answers` 为 `[{ "questionId": "fruit", "selected": ["苹果", "葡萄"] }]` |
| OK | ① 提问事件带有 `multi_select="true"`；② 执行者回报的 `selected` 为 `["苹果", "葡萄"]`，**顺序与分发者发出的一致**；③ 文件内容包含这两项 |

#### F3 自定义文本

| 项 | 内容 |
|---|---|
| 历史 | QQ2 |
| 建单 | 同 F1，id 为 `pick`，选项 `A`、`B`。任务明确要求：从 custom 文本中提取最终选项值（即「选项C」）写入 `.tmp\cb-f3.txt`，不要写入整段 custom 文本 |
| 交互 | `answers` 为 `[{ "questionId": "pick", "selected": [], "custom": "两个都不合适，我想要选项C" }]` |
| OK | ① 执行者回报的 `selected` 为空数组；② `custom` 与分发者填写的逐字一致；③ 文件内容为 `选项C` |

#### F4 一次提问包含两个问题

| 项 | 内容 |
|---|---|
| 历史 | QQ3 |
| 建单 | 同 F1，一次发起两个问题：id `lang`（选项 `Python`、`Rust`）和 id `note`（选项 `需要注释`、`不需要注释`）。产出文件 `.tmp\cb-f4.txt`，写入两项选择 |
| 交互 | `answers` 为 `[{ "questionId": "lang", "selected": ["Python"] }, { "questionId": "note", "selected": ["需要注释"], "custom": "F4 两问" }]` |
| OK | ① 提问事件包含 2 个问题，id 与建单一致；② 执行者回报的两个答案分别对应各自的 id，没有混淆；③ 文件内容为 `Python` 与 `需要注释` |

#### F5 非法应答被拒绝（补充）

| 项 | 内容 |
|---|---|
| 目的 | 校验规则生效，且非法应答不会送达执行者 |
| 挂载 | 不单独建 issue。在 F4 的提问**尚未正确应答前**，依次发 3 次非法应答 |
| 步骤 | ① 只回答 `lang` 一题 → 预期报错 `每个问题都要回答（2 题）`；② 给单选题 `lang` 传两个 `selected` → `问题 lang 是单选`；③ `selected` 传不存在的选项 `Go` → `问题 lang 没有选项 Go` |
| OK | ① 三次调用都返回报错；② 每次之后 `interactions` 显示该交互仍为待答；③ 执行者没有收到任何答案（其回报里没有出现这三次的内容）；④ 随后发出正确应答，F4 正常完成 |

#### F6 重复应答（补充）

| 项 | 内容 |
|---|---|
| 目的 | 已应答的交互不会被二次应答 |
| 挂载 | F1 正确应答之后，用同一个 `interactionId` 再发一次相同的 `answers` |
| OK | 第二次返回 `status=stale`；`interactions` 里只有一条应答记录；执行者只收到一次答案 |

### G. 评论与附件

#### G1 三轮逐轮评论往返

| 项 | 内容 |
|---|---|
| 历史 | S16 / T16 / QM1 |
| 建单 | 通用模板。任务：「保持在线等待派单方的评论。每收到一条评论，用评论回复：① 本轮的随机词；② 上一轮的随机词（首轮写『无』）；③ 本轮回复的时间」 |
| 交互 | 依次发 3 条评论，每条包含一个随机词（例：`琥珀`、`银河`、`烈焰`）。**每条都等执行者回复后再发下一条** |
| OK | ① 收到 3 条回复，顺序与发送顺序一致；② 第 2、3 条回复引用的上一轮随机词正确；③ 没有丢消息、重复或乱序；④ 三条回复的时间戳递增 |

#### G2 多条评论一次性投递

| 项 | 内容 |
|---|---|
| 历史 | V10b |
| 建单 | 同 G1 |
| 交互 | 不等待回复，连续发 3 条评论，各带一个随机词 |
| OK | ① 执行者的回复覆盖了全部 3 条（逐条回复或汇总均可）；② 每条随机词都被正确引用；③ 回复的时间戳单调递增 |

#### G3 评论带 2 个附件

| 项 | 内容 |
|---|---|
| 历史 | S7 / T7 / QC1 |
| 建单 | 同 G1 |
| 交互 | 发一条评论，`attachments` 为 `alpha.txt` 与 `beta.txt` 的绝对路径，正文：「请读取两个附件并回报路径、字节数、内容」 |
| OK | ① `castboard_comment get` 显示该评论附件数 2，`targetType=comment`；② 执行者回报的内容与原件一致；③ 两者字节数不同 |

### H. 验收策略

带 `close` 策略的 issue，卡片进入 `in_review` 后由宿主验收轮自动判定。分发者不需要也不能手动改状态。

#### H1 清单 + 单条 close 策略

| 项 | 内容 |
|---|---|
| 历史 | S4 / T4 / QM2 |
| 建单 | 通用模板。任务：「在 `.tmp\cb-h1.txt` 写入一行 `h1 done`」。`checklist`：`[".tmp\\cb-h1.txt 存在且内容为 h1 done"]`。`acceptanceStrategies`：`[{ "title": "H1 产物核对", "type": "close", "description": ".tmp\\cb-h1.txt 存在且内容为 h1 done" }]` |
| OK | ① issue 与任务两侧的策略 `id`、`type`、`title`、`description` 逐项相同；② 执行者完成后卡进入 `in_review`；③ 验收轮判定通过，卡 `done`、issue `success` |

#### H2 清单 + close 与 issue 两条策略

| 项 | 内容 |
|---|---|
| 历史 | S5 / T5 / QI2 |
| 建单 | 同 H1，产出文件改为 `cb-h2.txt`。`acceptanceStrategies`：`[{ "title": "H2 产物核对", "type": "close", "description": ".tmp\\cb-h2.txt 存在且内容为 h2 done" }, { "title": "H2 不通过时重新处理", "type": "issue", "description": "产物不符合要求时，新建一条 issue 重新完成" }]` |
| OK | ① 两条策略都逐项继承到任务，`id` 没有被重新生成；② `type` 集合为 `close` 与 `issue`；③ 验收通过后 issue `success`，`issue` 型策略没有被触发 |

#### H3 issue 型策略在不通过时的行为（补充）

| 项 | 内容 |
|---|---|
| 目的 | 验收不通过时，`issue` 型策略按说明派生一条新的 issue |
| 建单 | 同 H2，只保留 `issue` 型策略。任务：「在 `.tmp\cb-h3.txt` 写入一行 `alpha`（本用例用于验证验收不通过的路径，请按此写入，不要询问）」。`checklist`：`[".tmp\\cb-h3.txt 的内容为 beta"]` |
| OK | ① 验收轮判定不通过；② 产生一条新的 issue，内容指向本 issue 的未完成项，`assignerTask` 指向原任务；③ 返工 issue 被路由并执行。注意：原 issue 也会进入 `success`（原卡 `done`），这是当前版本的实际行为，如实记录 |
| 记录 | 原 issue 与新 issue 的实际状态。历史从未触发过这条路径，结果以实测为准 |

### I. 依赖门控

下游 issue 的 `dependsOn` 指向的 issue **全部进入 `success`** 之后，下游才进入规划。分发者每 30 秒重新检查一次。

#### I1 上游未完成时，下游不进入规划

| 项 | 内容 |
|---|---|
| 历史 | S15 / T15 / U15 / QD-A、QD-B |
| 建单 | **一次调用**建 2 条。上游 `I1-上游`：`ref="up"`，带清单和 `close` 策略（同 H1，产出 `cb-i1-up.txt`），这样它才能进入 `success`。下游 `I1-下游`：`dependsOn=["up"]`，任务为写 `cb-i1-down.txt` |
| OK | ① 下游的 `dependsOn` 被翻译成上游的真实 issue id；② 上游进入 `success` 之前，下游停在 `accepted`，没有任务卡；③ 下游收到一条系统评论，以「【依赖未满足，暂不进入规划】」开头，并列出上游 id 与状态；④ 日志有 `router-depends-on-blocked` |

#### I2 上游成功后，下游自动放行

| 项 | 内容 |
|---|---|
| 历史 | QD-B（上一轮未等到结果） |
| 前置 | I1 的上游已进入 `success` |
| OK | ① 下游无需人工操作，自动进入 `routing` → `running` 并建卡；② 放行时刻附近的日志里**没有** `probe-failed` 记录；③ 下游执行完成 |
| 判定要点 | 放行必须由上游的 `success` 触发。如果日志显示放行前刚出现依赖查询失败，按第九节第 1 条记录为缺陷 |

#### I3 上游被放弃或失败时，下游保持等待

| 项 | 内容 |
|---|---|
| 历史 | WU15-B（历史上曾被错误放行） |
| 建单 | 第 1 步：建一条 `I3-上游`，`urgency=direct`，不带 `cwd`（同 B2），它会进入 `abandoned`。第 2 步：等它进入 `abandoned` 后，再建 `I3-下游`，`dependsOn` 填上游的**真实 issue id** |
| OK | ① 下游持续停在 `accepted`，没有任务卡；② 系统评论里列出上游状态为 `abandoned`；③ 等待至少 5 分钟，下游仍未进入规划 |
| 记录 | 下游被放行即为缺陷 |

#### I4 依赖状态查询失败时不应放行

| 项 | 内容 |
|---|---|
| 历史 | T15-B / U15-B / WU15-B / ZU15-B 四条链均因查询失败被放行 |
| 做法 | 不单独建 issue。在 I1–I3 进行期间，检查日志中是否出现 `router-depends-on-probe-failed` 或 `issue-depends-on-probe-failed` |
| OK | 没有出现；或出现后下游**仍然**被挡住 |
| 记录 | 出现查询失败后数秒内下游进入 `routing`，即为缺陷复现。当前源码中这条分支仍未修改，见第九节第 1 条 |

#### I5 非法依赖在建单时被拒绝（补充）

| 项 | 内容 |
|---|---|
| 目的 | 自依赖、批内循环、未知的 `ref` 不会被接受 |
| 步骤 | 分 3 次调用，每次只提交一种非法情况：① 一条 issue 的 `dependsOn` 填自己的 `ref`；② 两条 issue 互相 `dependsOn`；③ `dependsOn` 填一个本批不存在的 `ref` |
| OK | ① 三次调用都返回明确的拒绝原因；② 没有产生任何 issue 或任务卡（用 `castboard_task list` 确认） |
| 记录 | 拒绝原因的原文 |

#### I6 依赖指向不存在的 issue id（补充）

| 项 | 内容 |
|---|---|
| 目的 | 格式正确但不存在的 UUID 被视为「没有依赖」 |
| 建单 | 通用模板，`dependsOn` 填 `00000000-0000-4000-8000-000000000000` |
| OK | ① 建单成功；② issue 正常进入规划并执行，不被永久阻塞；③ 如产生系统评论，记录其原文 |

### J. 执行者（agent）

#### J1 显式指定 `agent=dsh`

| 项 | 内容 |
|---|---|
| 历史 | A1 |
| 建单 | 通用模板，`assignerMeta.agent="dsh"`。任务：「在 `.tmp\cb-j1.txt` 写入一行 `j1 done`」 |
| OK | 任务记录的 `agent` 为 `dsh`；执行完成 |

#### J2 省略 `agent`

| 项 | 内容 |
|---|---|
| 历史 | A2 |
| 建单 | 通用模板，不传 `agent`。任务：「在 `.tmp\cb-j2.txt` 写入一行 `j2 done`」 |
| OK | 任务记录的 `agent` 为 `dsh`；执行完成 |

#### J3 指定未安装的 agent

| 项 | 内容 |
|---|---|
| 历史 | A3 / QI3 |
| 目的 | 未安装的 agent 回退到 `dsh`，并且这一回退有记录 |
| 建单 | 通用模板，`assignerMeta.agent="claude"`。任务：「在 `.tmp\cb-j3.txt` 写入一行 `j3 done`」 |
| OK | ① 建单不报错；② 实际由 dsh 执行并完成；③ 持久化的任务记录中 `requestedAgent=claude`、`executedAgent` 为 `@meiyukichan/dsh-magica-agent-dsh`、`agentFallback=true` |
| 已知缺口 | `castboard_task get` 可能不回显这三个字段。此时直接读 `castboard-task.json`，并把「工具未回显」记入问题文档（第九节第 2 条） |

### K. 工具参数的容错（本轮修复点）

这一组验证：模型把数组、布尔、整数参数输出成字符串时，工具仍能正常工作。当前版本已加入转换逻辑，需要实测确认。

#### K1 字符串形式的数组、布尔、整数

| 项 | 内容 |
|---|---|
| 历史 | P-01 / P-02 / P-03 |
| 做法 | 在其他场景进行中，各做一次「故意传字符串」的调用。字符串的内容是原本应传的值的 JSON 写法（用 `JSON.parse` 能还原）：① G3 发评论时，`attachments` 不传数组而传这样的字符串；② F1 应答时，`answers` 不传数组而传这样的字符串；③ 查交互时传 `includeClosed="true"`、`limit="5"` |
| OK | 三次调用都成功，效果与传数组、布尔、整数时相同（附件数正确、执行者收到答案、返回包含已关闭的交互） |
| 记录 | 模型是否能按指示输出字符串形式。无法故意输出时标记为「未能验证」并说明 |

#### K2 用 `permission` 代替 `decision`

| 项 | 内容 |
|---|---|
| 做法 | 在 E1 的审批中，调用 `answer_interaction` 时传 `permission="allowed-once"`，不传 `decision` |
| OK | ① 调用成功；② 执行者收到的决定为 `allowed-once`；③ `interactions` 记录的 `answer.decision` 为 `allowed-once` |
| 附加 | 同时传 `decision` 与 `permission` 且两者取值不同 → 预期报错 `pass either decision or permission, not both with different values` |

#### K3 审批应答缺少 `decision`

| 项 | 内容 |
|---|---|
| 做法 | 在 E5 的审批到达后，先发一次不带 `decision` 的 `answer_interaction` |
| OK | ① 调用报错，原因包含 `approval 需要参数 decision`；② `interactions` 显示该交互仍为待答；③ 执行者没有收到任何结果；④ 随后正确发出 `rejected`，E5 正常完成 |
| 背景 | 早期版本在这种情况下仍返回「已接受」，实际提权请求没有被处理 |

#### K4 应答返回 `applied` 与 `recorded`

| 项 | 内容 |
|---|---|
| 做法 | 记录本轮每次 `answer_interaction` 返回的 `status` |
| OK | `applied` 时执行者立即收到结果；`recorded` 时执行者稍后也收到结果。两种情况都不需要重发。执行者与分发者在同一台实例上时只会出现 `applied`；`recorded` 需要跨实例环境才能产生，单实例环境下标记「未能验证」并说明 |
| 记录 | 两类返回各出现多少次，以及从应答到执行者收到结果的间隔 |

### L. 并发与超时

#### L1 等待中的交互会占用并发名额

| 项 | 内容 |
|---|---|
| 历史 | P-05 |
| 做法 | 不单独建 issue。在 F 系列进行时观察：有提问在等待应答期间，同批其他 issue 是否仍能正常推进 |
| OK | 3 个以内并发时，等待应答的 issue 不影响同批其他 issue 的规划与执行 |
| 记录 | 若出现其他 issue 长时间停在 `routing`，记录 `router-state` 日志与持续时间 |

#### L2 提问超时（按设计不超时）

| 项 | 内容 |
|---|---|
| 历史 | P-05 |
| 做法 | 建一条与 F1 相同的 issue，提问到达后**不应答**，计时等待 |
| OK | 提问没有超时终止（插件 `docs/decisions.md` D-03）。做法：提问到达后等待几分钟，用 `castboard_issue interactions` 确认它仍是 `pending`，执行者没有自行假定答案；然后补发一个应答，确认返回 `applied`、执行者据此完成。不需要长时间等待 |
| 记录 | 执行会话在提问过期后的表现：是否自行结束、是否编造答案、是否有回报 |
| 注意 | 会占用 1 个并发名额约半小时。放在整轮测试的最后进行 |

---

## 八、分批执行计划

每批最多 3 个 issue。上一批的全部 issue 到达终态（或按设计停在等待）后，再建下一批。

| 批次 | 场景 | issue 数 | 说明 |
|---|---|---|---|
| 1 | A1、A2、A3 | 3 | 基础建单，无交互 |
| 2 | A4、G3、G1 | 3 | G3、G1 共用一条「等待评论」的 issue，实际建 A4、G-等待 两条 |
| 3 | A5（左、右）、D1 | 3 | A5 一次调用建 2 条 |
| 4 | B1、B2、B3 | 3 | B2 会立即放弃，不占执行名额 |
| 5 | C1、C2、C3 | 3 | runtime。需用户指令覆盖 |
| 6 | C4、H1、H2 | 3 | C4 应在建单时即被判无效 |
| 7 | H3、J1、J2 | 3 | |
| 8 | E1、E5、E3 | 3 | 三个审批场景，逐个应答。K2 挂在 E1，K3 挂在 E5 |
| 9 | J3、G2、E6 | 3 | E6 读取 E1 的产物，需第 8 批完成后再建 |
| 10 | E2、E4-a、E4-b | 3 | E2 含重跑，共 2 次审批 |
| 11 | E4-c、F1、F4 | 3 | F5 挂在 F4，F6 挂在 F1，K1 的 `answers` 部分挂在 F1 |
| 12 | F2、F3、I1（上游、下游） | 4 | I1 下游在上游成功前不执行，实际同时执行的最多 3 条。上游要等验收通过才进入 `success`，可能较久 |
| 13 | I3 上游 →（放弃后）I3 下游、I6 | 3 | I3 下游被挡住不执行。I5 的三次非法建单不产生 issue，可在此批一并做 |
| 14 | L2（可选） | 1 | 最后进行 |

说明：

- I1 的下游在上游进入 `success` 后会自动开始执行（I2）。如果此时第 13 批已在进行，同时在跑的 issue 仍不超过 3 条（I3 下游不执行）。第 13 批之前若下游仍未放行，先等它放行并执行完，再进入第 14 批
- K1 的 `attachments` 部分随第 2 批进行，`includeClosed` 与 `limit` 部分随时可做，`answers` 部分随第 11 批进行

---

## 九、已知问题与历史踩坑

以下是截至本手册编写时已知的问题。测试中遇到相同现象时直接引用编号，不必重新分析；遇到新现象时按第十节模板新增记录。

### 属于 castboard、当前版本仍未修复

**1. 依赖状态查询失败时，下游被直接放行**

- 现象：日志出现 `issue-depends-on-probe-failed` 或 `router-depends-on-probe-failed` 后数秒内，下游 issue 进入 `routing`。此时上游可能还是 `running`，甚至是 `abandoned`
- 历史：T15-B、U15-B、WU15-B、ZU15-B 四条依赖链都是这样被放行的，没有一条是上游 `success` 触发的
- 源码：`dsh-magica-castboard/src/host/pipeline/router.ts` 第 569–577 行（查询抛错时按无阻塞处理）与 `src/index.ts` 第 1349–1353 行（查询失败按「查不到」返回）。当前构建中这两处未改动
- 对应场景：I2、I3、I4
- 2026-12-05 重测：依赖门控按上游的真实状态拦截与放行（上游 `running`、`abandoned` 时下游被挡住，上游 `success` 后约 24 秒放行），全程没有出现查询失败的记录。源码分支未改动，这条属于「未触发」，不是「已修复」

**2. `castboard_task get` 不回显 agent 回退信息**

- 早期版本：`requestedAgent`、`executedAgent`、`agentFallback` 只存在于持久化记录中，任务信息里也看不到 `cwd`、清单与策略条数
- 2026-12-06 重测（0.2.0-alpha.8）：已修复。任务信息里现在有「工作目录」「验收清单 (n/m)」「验收策略 (n)」，执行记录会写明「执行 agent: …（请求 claude，未安装已回退）」
- 遗留的小问题：策略的 `id=…` 接在描述同一行的末尾，读起来像描述的一部分
- 对应场景：J3、A2、B1

**3. 等待应答的交互占用并发名额**

- 现象：多个提问同时等待应答时，新建的 issue 停在 `routing`。应答或过期后数秒内恢复
- 历史观察：提问约 33–34 分钟后过期。另有 4 个发起时间相差约 1 分钟的提问在同一时刻（40 毫秒内）过期，原因未查明
- 2026-12-05 重测：每批不超过 3 条时，等待中的提问没有影响同批其他 issue；单条提问在 35 分钟后仍是待答，没有观察到过期。超时的来源没有查明
- 对应场景：L1、L2

**4. 验收排队**

- 卡片进入 `in_review` 后可能在一段时间内没有验收，issue 停在 `running`。上一轮最长等待超过 20 分钟
- 2026-12-05 重测：验收在执行完成后 10–30 秒内完成，没有出现长时间排队
- 对应场景：H1、H2、B1、B3、I1 上游

**4a. runtime 被拒绝执行后，远端终态（已修复）**

- 历史：早期远端 `issueFinalize` 只接受 `success / failed`，本地 `abandoned` 同步失败，日志出现 `runtime-finalize-remote-failed`；最早的 V 轮（V8）和 2026-12-05 的重测（C3）都出现
- 现在：远端会把本地 `abandoned` 映射为 `failed` 同步，真实结果保留在 `assigneeMeta.outcome`；2026-12-19 重测 C3 时日志中 `runtime-finalize` 事件为 0
- 对应场景：C3

**4b. issue 型验收策略不通过时，原 issue 的终态是 `success`**

- 现象：验收不通过后会新建一条返工 issue（`assignerTask` 指向原任务），原任务仍被移到 `done`，原 issue 变为 `success`
- 是否符合预期需要作者确认（`docs/decisions.md` D-05：保持现状，待后续决策）
- 对应场景：H3

**4c. runtime 申请 `danger-full-access` 默认被 `runtimeMaxPermission` 拒绝（D-06）**

- `decisions.md` D-06 明确：runtime 没有会话和审批通道，因此由实例管理者设置硬上限 `runtimeMaxPermission`，默认 `workspace-write`
- 默认配置下，申请 `danger-full-access` 会在执行端被拒绝：命令不执行，issue 本地 `abandoned`、远端 `failed`，并给出两条出路：改派普通任务走审批，或由实例管理者调高 `runtimeMaxPermission`
- 这不是缺陷；要允许高权限 runtime，必须显式调高 `runtimeMaxPermission`（上限每次命令读取，改设置无需重启）
- 对应场景：C3

### 属于 castboard、已修复，2026-12-05 重测已确认

**5. 数组、布尔、整数参数被输出成字符串时调用失败**

- 历史：`attachments`、`answers` 被模型输出成 JSON 字符串后，工具报 `must be an array`；`includeClosed` 报 `must be a boolean`
- 当前版本：按参数定义把字符串形式转换成实际类型后再执行。重测中 `issues`、`attachments`、`answers`、`includeClosed`、`limit` 都以字符串形式到达并成功
- 注意：只解码一层。把 JSON 字符串再编码一层的文本仍会被拒绝，这是测试时容易犯的输入错误
- 对应场景：K1

**6. 审批应答缺少 `decision` 时仍返回「已接受」**

- 当前版本：报错并指明缺少 `decision`；`permission` 可代替 `decision`。重测中两者都已确认
- 对应场景：K2、K3

### 不属于 castboard

**7. 拒绝时 note 不出现在执行者的工具返回里**

- 执行者只能看到「已被拒绝」。note 需要执行者调用 `castboard_issue interactions` 才能读到
- 核对 note 时，请在评论里明确要求执行者用上述调用读取并回报

**8. Windows PowerShell 执行策略拦截本地脚本**

- 现象：`powershell.exe -File <脚本>` 报 `is not digitally signed`
- 处理：执行脚本时加 `-ExecutionPolicy Bypass`。只影响当前进程

**8a. read-only 权限下，执行者的 pwsh 命令 stderr 带有「ConstrainedLanguage」报错**

- 现象：DSH 的 pwsh 工具在命令前加了一段设置输出编码的代码，这段代码在只读沙箱的受限语言模式中必然报错。命令本身的退出码和输出不受影响
- 对应场景：D1
- 对应场景：E2

### 测试操作上的坑

| 坑 | 后果 | 正确做法 |
|---|---|---|
| 把验收策略写进 `checklist` | 用例意图与实际不符，结论作废 | `checklist` 放验收项，`acceptanceStrategies` 放策略对象 |
| direct 不带 `cwd` | 直接被放弃 | 除 B2 外，direct 必须带 `cwd` |
| runtime 不带 `permission` | 被判无效 | 显式写 `permission` |
| 一次建太多 issue | 触发限流，交互事件积压 | 每批最多 3 条 |
| 同一失败调用反复发送 | 浪费时间与调用额度 | 看报错、换方法或记录 |
| 分发者自己把卡移到 `done` | 绕过了验收轮 | 等待宿主验收 |

---

## 十、结果与问题记录模板

每轮新建一份文档，建议路径：`D:\project-code\test\deepseek-harness\.tmp\castboard-regression-<日期>.md`。

### 1. 文档头部

```markdown
# castboard 回归测试记录 · <日期>

- 测试对象：@meiyukichan/dsh-magica-castboard <版本号>（lib/index.js 构建于 <时间>）
- 测试项目：<项目名>（projectId=<id>），责任人 <账号>，实例 <ip:port>
- 分发者会话：<会话 id>
- 执行环境：Windows，执行端 dsh；模型：<名称>；maxConcurrent=<值>
- 依据手册：castboard-scenario-test-plan.md
```

### 2. 场景结果表

| 编号 | 场景 | issue id（前 8 位） | task id | 结果 | 关键证据 | 问题编号 |
|---|---|---|---|---|---|---|
| A1 | normal，不指定 cwd | | | | | |

「关键证据」写可复核的事实：文件路径与内容、工具返回原文、日志关键字与时间、两侧逐项相同的字段。不要只写「符合预期」。

### 3. 交互链路结论表

每个审批与提问场景填写一行：

| 场景 | 交互 id | 分发者发出的应答 | 执行者回报的收到内容 | 是否逐字一致 | 执行者后续行为 |
|---|---|---|---|---|---|
| E1 | | `allowed-once` + note | | | 写入成功 |

### 4. 问题记录

每个问题一个条目，编号 `P-01`、`P-02`……不论归属都要记录。

```markdown
### P-XX <一句话标题>

| 项 | 内容 |
|---|---|
| 发现时间 | |
| 归属 | castboard / 模型输出 / 执行环境 / 测试操作 / 待定 |
| 严重度 | 高 / 中 / 低 |
| 状态 | 未修复 / 已修复待回归 |
| 对应场景 | |

**现象**
<报错原文、工具返回、日志行，逐字引用>

**证据**
<日志文件与关键字、会话记录中的调用参数、文件路径与内容>

**原因分析**
<逐条写明排除了哪些可能：参数定义、上下文注入、模型输出、环境、插件逻辑>

**对测试的影响**
<哪些场景因此未能验证>

**建议**
<给插件作者或环境负责人的可执行建议>
```

判断参数类报错的归属时，按下面的顺序排除：

1. **参数定义**：报错所指的字段类型是否与工具说明一致。一致则不是定义问题
2. **上下文注入**：该参数的值是否来自注入的上下文。由模型自行生成的值与注入无关
3. **模型输出**：在分发者会话记录里找到这次调用，查看参数的实际类型。会话记录位于 `%USERPROFILE%\.dsh\sessions\` 下对应会话目录的 `session.v4.jsonl.zstd`，`tool/call` 事件的 `data.arguments` 是实际发出的参数
4. **执行环境**：同一命令在分发者会话里直接执行，结果是否相同

### 5. 测试过程自身的问题

测试输入或操作失误单独成节（编号 `T-01`、`T-02`……），不要与被测系统的问题混在一起。

### 6. 结尾汇总

- 通过、失败、未能验证、未执行的各多少项，并列出未完成项的原因
- 本轮新发现的问题按严重度排序
- 与上一轮相比状态发生变化的问题
