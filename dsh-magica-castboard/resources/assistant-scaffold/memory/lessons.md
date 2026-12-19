<!-- mem kind=lessons updated=YYYY-MM-DD -->
# Methods

<!-- How to do a kind of work, indexed by the trigger that should recall it. The test of a good
     method: someone who never did it can follow and succeed first try. Write only after it was
     used and verified. Trigger = something observable in a future request ("`pnpm build` fails
     with X"), not a topic ("builds").
     Each method: one `## Scenario: <trigger>` heading + exactly four lines Trigger / Action / Verify / Record.
     Action = concrete commands, paths, tool names. Verify = a command or assertion.
     No size limit — keep every method that still works; merge only exact duplicates and update
     methods in place instead of deleting. Project knowledge belongs in projects/<slug>.md. -->

## 场景：<observable trigger>

<!-- Replace this placeholder block with the four lines:
- Trigger:
- Action:
- Verify:
- Record: YYYY-MM-DD

Worked examples:

## Scenario: client bundle build fails with a missing banner

- Trigger: the `lib/client.js` produced by `pnpm build` does not start with `window.__ModuleLoader__.load(`
- Action: confirm esbuild's `--banner:js` and `--footer:js` are both present; rebuild after the fix
- Verify: `node -e "const s=require('fs').readFileSync('lib/client.js','utf8'); if(!s.startsWith('window.__ModuleLoader__.load(')) process.exit(1)"`
- Record: 2026-12-01

## Scenario: messages still go to the old session after an issue rotation

- Trigger: the board shows a new card, but messages do not appear in the new card's session
- Action: first check whether the `revision` in `castboard-link.json` changed; then confirm the new issue's `assigneeSessionId`
- Verify: `node -e "const l=require('…/castboard-link.json'); console.log(l.links['<issueId>'])"`
- Record: 2026-12-02
-->
