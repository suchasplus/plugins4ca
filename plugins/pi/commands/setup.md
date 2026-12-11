---
description: Check whether the local Pi CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]'
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" setup --json $ARGUMENTS
```

Output rules:
- Present the setup result to the user as a short checklist: node, pi CLI, authentication, quota (when reported), review gate.
- If the pi CLI is missing, show the install guidance from `nextSteps`. Do not install anything yourself.
- If Pi is installed but not authenticated, preserve the login guidance from `nextSteps` (for example: Run `!pi auth login <provider>` or configure a provider API key, then set a default model with `pi` (/model).).
- Do not attempt alternate authentication flows.
