# dsh-magica-spellbook（0.2.0-alpha.8）

面向 **DSH 0.2.1-rc.5** 的插件 SDK。它提供三样东西：

- **AgentExecutor 契约 + 进程级注册表**：各 agent 插件（`dsh-magica-agent-dsh`、`-claude`、`-codex`）自己实现并注册，消费方按 id 或别名取；
- **核心工具层**：诊断日志、进站 HTTP 路由、private-network outbound fetch、工作区查找；
- **浏览器面板**：待决交互卡片 + 目录选择器，供插件在自己的 client 半里装配。

它**不是插件**：没有 `apply(ctx)`、没有 `dsh.bundle`、没有 `cordis.patch.yml`。

## 目录

```
src/
├── index.ts                  host 入口（core / shared / agent 的汇总）
├── agent/
│   ├── contract.ts           契约与类型（AgentExecutor / AgentSessionHandle / …）
│   ├── registry.ts           进程级注册表（挂在 ctx.root，按 id 或别名解析）
│   ├── store.ts              会话台账（$DSH_HOME/storages/spellbook/sessions）
│   └── base.ts               空实现基类（不支持的调用明确抛错）
├── core/                     logger / router / net / home / ensure-workspace
├── shared/                   线上契约 + dsh 类型面（全部 import type）
└── client/
    ├── index.ts              浏览器入口
    ├── panel/                交互卡片 + 输入框接管（样式是字符串）
    └── directory-browser/    可嵌入目录选择器（以源码形式导出）
```

**agent 名单不在这里**：spellbook 只存注册表里的条目，`id` / `aliases` 由各 agent 包自己声明。

## 命令

```bash
pnpm typecheck   # tsc --noEmit
pnpm test        # node --test (116 tests)
pnpm build       # lib/index.js + lib/agent.js + lib/client.js (minified) + lib/types/**
pnpm verify      # output contract: three minified JS files / zero dsh runtime imports / client bare-import allowlist
```

`test` 固定带 `--test-isolation=none`：默认隔离模式会给每个测试文件起子进程并接管管道，在受限沙箱下会 `EPERM`。构建脚本同理——它调 **esbuild CLI** 而不是 JS API。

## host 半：取一个 agent 执行器

```ts
import { getAgentExecutor, ensureAgentExecutor } from '@meiyukichan/dsh-magica-spellbook/agent'

// Aliases (declared by the agent package itself) or the full package name both work
const executor = getAgentExecutor(ctx, 'dsh')

// An uninstalled agent was requested → fall back to dsh and report honestly (actual is the canonical id)
const { executor, actual, fellBack } = ensureAgentExecutor(ctx, task.agent, 'dsh')

const session = await actual.start({
  prompt: '把这个 issue 处理掉',
  workspace: { id, path },
  agentOptions: { permission: 'workspace-write' },
  humanInteraction: true,          // Turn on only when this side answers approvals/questions
  setup: agentCtx => { /* Attach system-prompt sections, install session/event listeners */ },
})
await session.firstTurn
```

agent 包注册自己：

```ts
registerAgentExecutor(ctx, {
  descriptor: { id: '@acme/dsh-agent-x', aliases: ['x'], label: 'X', capabilities },
  source: '@acme/dsh-agent-x',
  executor,
})
```

## client 半

```ts
import { createInteractionSurface, INTERACTION_LOCALE_NS, zh, en } from '@meiyukichan/dsh-magica-spellbook/client'

export const inject = ['slots', 'uiSession', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(INTERACTION_LOCALE_NS, { zh, en }))
  const surface = createInteractionSurface(ctx, {
    t: ctx.locale.bind(INTERACTION_LOCALE_NS),
    pluginId: '@acme/dsh-panel',
  })
  ctx.effect(() => () => surface?.dispose())
}
```

目录选择器以源码导出，消费方自己编译：

```tsx
import { DirectoryBrowser } from '@meiyukichan/dsh-magica-spellbook/directory-browser'
```

## 依赖形状

- 对 `@deepseek-ai/*` **只有类型 import**（构建时擦除，`verify` 断言产物无该子串）；
- 需要的能力由消费方 `inject` 自己声明，spellbook 不替宿主做假设；
- `peerDependencies` 用三段式范围：`>=0.2.0-rc.2 <0.3.0-0 || >=0.2.1-rc.5 <0.3.0-0 || >=0.2.2-rc.1 <0.3.0-0`；
- 运行时唯一的 npm 依赖是 `undici`（代理出站，惰性 `require`；缺失时报错而不是静默直连）；
- **不声明 `@deepseek-ai/dsh` 本体**：本包没有 import 它。

## 会话台账

`agent/store.ts` 负责 JSON 台账，位置固定：

```text
$DSH_HOME/storages/spellbook/sessions/<sessionId>.json
```

写入由创建会话的 agent 包调用；旧 `storages/magica/sessions` 会在首次访问时惰性迁移过来。

## 已知限制

- `lib/client.js` 是 **ESM bundle**，不是 `window.__ModuleLoader__` 闭包工厂：spellbook 不是插件，shell 不直接加载它。要做成可加载插件形态，改 `scripts/build.mjs` 的 client 一档并补 `dsh.client` 即可。
- `./directory-browser` 是唯一源码直出入口（`.tsx` + CSS Module）。发布只带 `src/client/directory-browser/`，该目录必须自包含。
- `docs/design/` 是 0.2 早期的设计记录，其中 sessions / interactions 章节描述的逻辑已迁移到 `dsh-magica-agent-dsh`，阅读时以本 README 与源码为准。
