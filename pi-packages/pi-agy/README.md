# pi-agy

A [pi](https://pi.dev) package that lets pi use the **Antigravity CLI** (`agy`) as an independent code reviewer and delegate. It is generated from the plugin4review monorepo (`core/`), the same runtime as the Claude Code `cc-agy` plugin.

## Install

```bash
git clone https://github.com/suchasplus/plugins4ca.git
pi install /absolute/path/to/plugins4ca/pi-packages/pi-agy   # or: pi -e <same path> to try it once
```

Then, inside pi in a git repository:

```
/agy-setup                 # checks the agy CLI and login
/agy-review                # review your uncommitted changes
/agy-setup --enable-review-gate   # optional: review pi's own changes before it finishes
```

## Commands

| Command | What it does |
| --- | --- |
| `/agy-review [--base <ref>] [--scope auto\|working-tree\|branch] [--model <m>] [--wait] [focus]` | Read-only review of uncommitted changes (or the branch against its base). |
| `/agy-adversarial-review …` | Same inputs, but challenges the design and assumptions. |
| `/agy-task [--write] [--resume] [--model <m>] [--wait] <prompt>` | Delegate an investigation (read-only) or, with `--write`, a fix. `--resume` continues the previous task's Antigravity session. |
| `/agy-status` | Jobs started in this pi session. |
| `/agy-cancel [job-id]` | Stop a running job (newest by default). |
| `/agy-setup [--enable-review-gate\|--disable-review-gate]` | CLI and login check; turns the review gate on or off for this repository. |

Commands run in the background, so you can keep working in pi; the footer shows progress. Results are added to the conversation as a message **without starting a turn**. Read them, then ask pi to act on the findings if you want. `--wait` makes the command block until the run finishes. In print mode (`pi -p "/agy-review"`), commands always wait and print the result.

## Review gate

`/agy-setup --enable-review-gate` turns on a per-repository gate (stored in `~/.pi/agent/agy-review.json`). Each time pi is about to finish a reply that changed the repository (edits, shell commands, commits), Antigravity reviews just those changes, read-only, and answers ALLOW or BLOCK:

- **ALLOW**: pi finishes as usual.
- **BLOCK**: the findings are added to the conversation and pi keeps working to fix them. This happens at most 3 times per message you send; after that pi finishes and you get a warning.
- If the review itself fails (CLI missing, login, quota), pi finishes and you get a warning. It never loops on a failure.

Replies that changed nothing in the repository are never reviewed. Each gate review is a Antigravity run: it takes time and spends quota. Esc cancels it. `/agy-setup --disable-review-gate` turns the gate off.

## Tools for pi's model

- `agy_review` (`kind`, `base`, `scope`, `focus`, `model`): pi can ask Antigravity for a review when you ask for one ("get a Antigravity review of this branch"). It runs in the foreground; press Esc to cancel.
- `agy_task` (`prompt`, `write`, `resume`, `model`): hands work to Antigravity. With `write: true`, pi first asks you to confirm.

Both tools tell pi to use them only when you ask, since each run takes minutes and spends Antigravity quota.

## Safety

- Reviews always run read-only.

## Configuration

| Env var | Purpose |
| --- | --- |
| `AGY_PLUGIN_BINARY` | Path to the `agy` binary if it is not on `PATH` |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min) |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

## License

Apache-2.0. Derived from openai/codex-plugin-cc; see `NOTICE`.
