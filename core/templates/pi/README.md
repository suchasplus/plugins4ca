# {{PI_PACKAGE_NAME}}

A [pi](https://pi.dev) package that lets pi use the **{{NAME}} CLI** (`{{BINARY}}`) as an independent code reviewer and delegate. It is generated from the plugin4review monorepo (`core/`), the same runtime as the Claude Code `{{ID}}` plugin.

## Install

```bash
pi install /absolute/path/to/plugin4review/pi-packages/{{ID}}   # or: pi -e <same path> to try it once
```

Then, inside pi in a git repository:

```
/{{ID}}-setup                 # checks the {{BINARY}} CLI and login{{SETUP_PI_HINT}}
```

## Commands

| Command | What it does |
| --- | --- |
| `/{{ID}}-review [--base <ref>] [--scope auto\|working-tree\|branch] [--model <m>] [--wait] [focus]` | Read-only review of uncommitted changes (or the branch against its base). |
| `/{{ID}}-adversarial-review …` | Same inputs, but challenges the design and assumptions. |
| `/{{ID}}-task [--write] [--resume] [--model <m>] [--wait] <prompt>` | Delegate an investigation (read-only) or, with `--write`, a fix. `--resume` continues the previous task's {{NAME}} session. |
| `/{{ID}}-status` | Jobs started in this pi session. |
| `/{{ID}}-cancel [job-id]` | Stop a running job (newest by default). |
| `/{{ID}}-setup` | CLI and login check{{SETUP_PI_TABLE}}. |

Commands run in the background, so you can keep working in pi; the footer shows progress. Results are added to the conversation as a message **without starting a turn**. Read them, then ask pi to act on the findings if you want. `--wait` makes the command block until the run finishes. In print mode (`pi -p "/{{ID}}-review"`), commands always wait and print the result.

## Tools for pi's model

- `{{ID}}_review` (`kind`, `base`, `scope`, `focus`, `model`): pi can ask {{NAME}} for a review when you ask for one ("get a {{NAME}} review of this branch"). It runs in the foreground; press Esc to cancel.
- `{{ID}}_task` (`prompt`, `write`, `resume`, `model`): hands work to {{NAME}}. With `write: true`, pi first asks you to confirm.

Both tools tell pi to use them only when you ask, since each run takes minutes and spends {{NAME}} quota.

## Safety

{{SAFETY_NOTES}}

## Configuration

| Env var | Purpose |
| --- | --- |
| `{{BINARY_ENV}}` | Path to the `{{BINARY}}` binary if it is not on `PATH` |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min) |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

## License

Apache-2.0. Derived from openai/codex-plugin-cc; see `NOTICE`.
