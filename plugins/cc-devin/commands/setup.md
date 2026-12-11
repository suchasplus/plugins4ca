---
description: Check whether the local Devin CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate] [--trust-workspace|--untrust-workspace]'
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" setup --json $ARGUMENTS
```

Output rules:
- Present the setup result to the user as a short checklist: node, devin CLI, authentication, quota (when reported), review gate.
- If the devin CLI is missing, show the install guidance from `nextSteps`. Do not install anything yourself.
- If Devin is installed but not authenticated, preserve the login guidance from `nextSteps` (for example: Run `!devin auth login`, then rerun setup.).
- Do not attempt alternate authentication flows.
- `--trust-workspace` lets this plugin run Devin in this repository without Devin's interactive workspace-trust prompt (it passes `--respect-workspace-trust false`). Only suggest it when a run failed because the workspace is untrusted, and say that it trusts the repository's own Devin configuration.
