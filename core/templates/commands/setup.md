---
description: Check whether the local {{NAME}} CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--enable-review-gate|--disable-review-gate]{{SETUP_ARG_HINT}}'
allowed-tools: Bash(node:*)
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" setup --json $ARGUMENTS
```

Output rules:
- Present the setup result to the user as a short checklist: node, {{ID}} CLI, authentication, quota (when reported), review gate.
- If the {{ID}} CLI is missing, show the install guidance from `nextSteps`. Do not install anything yourself.
- If {{NAME}} is installed but not authenticated, preserve the login guidance from `nextSteps` (for example: {{LOGIN_EXAMPLE}}).
- Do not attempt alternate authentication flows.
{{SETUP_EXTRA_RULES}}