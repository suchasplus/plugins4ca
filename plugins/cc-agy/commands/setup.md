---
description: Check whether the local Antigravity CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" setup --json $ARGUMENTS
```

Output rules:
- Present the setup result to the user as a short checklist: node, agy CLI, authentication, quota (when reported), review gate.
- If the agy CLI is missing, show the install guidance from `nextSteps`. Do not install anything yourself.
- If Antigravity is installed but not authenticated, preserve the login guidance from `nextSteps` (for example: Run `!agy` once interactively to sign in, then rerun setup.).
- Do not attempt alternate authentication flows.
