# skills.json — format

<!-- Reference only: this file is NOT copied into an assistant library (`_` prefix). The real
     `skills.json` is a strict JSON array; it starts empty (`[]`) and is edited by the curator and
     by the human. -->

The file is one JSON array. Each entry:

```jsonc
{
  "name": "playwright-open",                 // unique id in this file
  "description": "Open a URL with playwright and read the rendered page; never guess from the URL."
}
```

Rules:

- Skills here are **what this user prefers** the assistant to use (skills, MCP servers, workflows,
  CLI tools). It is not a capability catalogue: if the user never chose it, leave it out.
- `description` is an imperative recipe — the command, tool name, or parameters that make it work.
- Same `name` already present: update its `description`; never add a duplicate.
- A skill that cannot be invoked from this machine does not go in.
- At most 15 entries; when full, drop the least-used instead of growing.

Example of a full array:

```json
[
  {
    "name": "playwright-open",
    "description": "Open a URL with playwright and read the rendered page; never guess from the URL."
  },
  {
    "name": "pnpm-typecheck",
    "description": "Run `node scripts/typecheck.mjs` in the package; it must print nothing."
  }
]
```
