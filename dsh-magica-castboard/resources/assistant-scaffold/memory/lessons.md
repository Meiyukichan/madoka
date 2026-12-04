<!-- mem kind=lessons updated=YYYY-MM-DD -->
# Methods

<!-- How to do a kind of work, indexed by the trigger that should recall it. The test of a good
     method: someone who never did it can follow and succeed first try. Write only after it was
     used and verified. Trigger = something observable in a future request ("`pnpm build` fails
     with X"), not a topic ("builds").
     Each method: one `## 场景：<trigger>` heading + exactly four lines 触发 / 做法 / 验证 / 记录.
     做法 = concrete commands, paths, tool names. 验证 = a command or assertion.
     No size limit — keep every method that still works; merge only exact duplicates and update
     methods in place instead of deleting. Project knowledge belongs in projects/<slug>.md. -->

## 场景：<observable trigger>

<!-- Replace this placeholder block with the four lines:
- 触发：
- 做法：
- 验证：
- 记录：YYYY-MM-DD

Worked examples:

## 场景：构建 client bundle 报 banner 缺失

- 触发：`pnpm build` 产出的 `lib/client.js` 开头不是 `window.__ModuleLoader__.load(`
- 做法：确认 esbuild 的 `--banner:js` 与 `--footer:js` 同时存在；改完重新 build
- 验证：`node -e "const s=require('fs').readFileSync('lib/client.js','utf8'); if(!s.startsWith('window.__ModuleLoader__.load(')) process.exit(1)"`
- 记录：2026-12-01

## 场景：issue 换代后消息还投到旧会话

- 触发：看板显示新卡，但消息没有出现在新卡的会话里
- 做法：先看 `castboard-link.json` 的 `revision` 是否更新；再确认新 issue 的 `assigneeSessionId`
- 验证：`node -e "const l=require('…/castboard-link.json'); console.log(l.links['<issueId>'])"`
- 记录：2026-12-02
-->
