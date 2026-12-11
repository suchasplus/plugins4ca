---
description: Hand the current Claude Code conversation to Pi as a new, resumable session
argument-hint: '[--background] [--source <claude-session.jsonl>] [--model <model>] [--effort <off|minimal|low|medium|high|xhigh|max>] '
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Transfer this Claude Code conversation to Pi. The companion reads the conversation's user and assistant text (no tool calls or results) from the Claude Code transcript, keeps the newest 128 KB, and opens a read-only Pi session that summarizes where the work stands.

Raw slash-command arguments:
`$ARGUMENTS`

Rules:
- Run exactly one command and do nothing else:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/companion.mjs" transfer $ARGUMENTS
```

- Run it in the foreground. Without `--background` it takes one Pi turn, often a minute or more. With `--background` the companion starts its own background job and returns at once; then point the user to `/cc-pi:status`.
- Return the command output verbatim, including the session line and the resume commands.
- Do not add the transcript, a summary of your own, or any other context. The companion reads the transcript itself.
- If the command fails because it cannot find the transcript, tell the user to retry with `--source <path to the session .jsonl under ~/.claude/projects>`.
