# @meiyukichan/dsh-magica-agent-dsh

DSH 原生执行者。把 DSH 的 session / interaction 实现包装成 spellbook 的 `AgentExecutor` 契约，
并在加载时注册到进程级 `agentExecutors` registry。

- **规范 id**：`@meiyukichan/dsh-magica-agent-dsh`（包名）
- **别名**：`dsh`（由本包自己声明，spellbook 不维护 agent 名单）
- **会话台账**：`$DSH_HOME/storages/spellbook/sessions/<sessionId>.json`

## 安装

```bash
dsh plugin --profile <name> add @meiyukichan/dsh-magica-agent-dsh
```

安装后 `cordis.patch.yml` 会把本包插成一行插件；重复安装或重复加载不会产生第二个 executor。

## 直接使用执行器

```ts
import { createDshExecutor } from '@meiyukichan/dsh-magica-agent-dsh'

const executor = createDshExecutor(ctx, { storeDir })
const session = await executor.start({
  prompt: '...',
  workspace: { id, path },
  agentOptions: { permission: 'workspace-write', model: { provider: 'deepseek', model: 'deepseek-chat' } },
  humanInteraction: true,   // enable only when this side answers approvals/questions
})
```

## 通过注册表使用（推荐）

消费者不直接 import 本包，而是按 **id 或别名** 取执行器：

```ts
import { getAgentExecutor, ensureAgentExecutor } from '@meiyukichan/dsh-magica-spellbook/agent'

const executor = getAgentExecutor(ctx, 'dsh')

// fall back to dsh when the caller requests an agent that is not installed
const { executor: fallback, actual, fellBack } = ensureAgentExecutor(ctx, requested, 'dsh')
```

## 能力

`AgentExecutor` 实现了完整的会话与交互面：

| 能力 | 说明 |
|---|---|
| `start` / `resume` | 正式会话（workspace）与临时会话（无 workspace 时） |
| `startDetached` | 一次性执行，取文本后丢弃 |
| `setup(agentCtx)` | 把 agent scope 交给调用方挂提示段/事件监听 |
| `humanInteraction` | 打开后审批/提问挂住，由看板应答 |
| `listPendingInteractions` / `answerInteraction` | 待决项查询与应答 |
| `waitForQuiescence` / `wake` | 临时会话的静默等待与唤醒 |

依赖 `@meiyukichan/dsh-magica-spellbook` 的契约、注册表与台账；DSH 相关包只做类型引用（`peerDependencies`）。
