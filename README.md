# plugin4review

Claude Code plugins that hand code review and delegated tasks to **local agent CLIs** instead of Codex, so reviews stop eating your Codex quota:

| Plugin | CLI | Commands |
| --- | --- | --- |
| `pi` | [pi coding agent](https://pi.dev) (`pi`) | `/pi:review`, `/pi:adversarial-review`, `/pi:rescue`, `/pi:status`, `/pi:result`, `/pi:cancel`, `/pi:setup` |
| `agy` | Antigravity CLI (`agy`) | `/agy:review`, `/agy:adversarial-review`, `/agy:rescue`, … |
| `devin` | Devin CLI (`devin`) | `/devin:review`, `/devin:adversarial-review`, `/devin:rescue`, … |

The command set and job model follow [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc). The three plugins share one runtime (`core/`); each backend is a thin adapter (`core/lib/backends/<id>.mjs`).

The same runtime also ships as a **pi package** for Devin (`pi-packages/devin`, see [below](#pi-package-devin-inside-pi)), so pi can call Devin for reviews too.

## Install

```bash
/plugin marketplace add /absolute/path/to/plugin4review   # or the git URL once pushed
/plugin install pi@plugin4review      # any or all of: pi, agy, devin
/reload-plugins
/pi:setup                             # checks the CLI, login, and the optional review gate
```

Requirements: Node.js ≥ 18.18, and the CLI installed and signed in (`pi auth check`, `agy usage`, `devin auth status` must succeed).

## Usage

```bash
/pi:review                          # review uncommitted changes (or the branch vs main when clean)
/agy:review --base main --background
/devin:adversarial-review challenge the retry design
/pi:review --model anthropic/claude-sonnet-5-5 --effort high
/agy:rescue investigate the flaky test      # delegated task (write-capable by default)
/agy:rescue --resume apply the top fix
/pi:status   /pi:result   /pi:cancel
/devin:setup --enable-review-gate           # review Claude's edits before every stop
```

`review` is a balanced bug-finding review; `adversarial-review` challenges the design. Both accept focus text, return structured findings (verdict, severity, file:line, recommendation), and never edit files.

## How each backend is driven

| | pi | agy | devin |
| --- | --- | --- | --- |
| Invocation | `pi --print --mode json`, prompt on stdin | `agy --input-format stream-json --output-format stream-json`, prompt on stdin | `devin --prompt-file … --export … --print` |
| Read-only (review, stop gate, rescue without `--write`) | `--tools read,grep,find,ls` (no bash/edit/write) plus `--no-extensions --no-mcp --no-skills --no-prompt-templates --no-approve` | `--mode plan` with no permission bypass and no allow-rules: agy's own file view/search tools only; every shell command and edit is denied (agy's prefix allow-rules cannot be made safe: `command(ls)` also allows `ls; anything`) | `--permission-mode normal` (auto-approves read-only tools only) |
| Write (`rescue --write`) | pi's default tools | `--dangerously-skip-permissions` | `--permission-mode autonomous --sandbox` (writes confined to the workspace) |
| Review JSON | prompt contract + validation + one reformat retry | native `--json-schema` + validation | prompt contract + validation + one reformat retry |
| Session / resume | session header id → `--session` | `conversation_id` → `--conversation` | ATIF export `session_id` → `--resume` |
| Effort | `--effort` → `--thinking` | `--effort` → `--effort` | not supported (pick a model variant such as `swe-2-1-high`) |
| Cancel | CLI runs in its own process group; cancel kills the group | same | same, and `--process-model in-process` so the work is not left in the shared daemon |

Large review inputs (over 192 KB) are written to `.git/<id>-review/…` and the reviewer is told to read that file. Nothing lands in the working tree, and the file is deleted after the run.

### Backend-specific notes

- **agy**: headless agy ends the whole turn when a tool is denied. If that happens during a read-only run, the plugin resumes the conversation once and tells the model to finish without that tool. Read-only runs leave slash-command expansion on, because agy ignores `--mode plan` under `--disable-slash-commands`.
- **devin**: `devin --print` refuses to run in a workspace that devin has not trusted. Either open the repo in `devin` once and accept the trust prompt, or run `/devin:setup --trust-workspace` in that repo. That opt-in is per repository and makes the plugin pass `--respect-workspace-trust false`.

## pi package: Devin inside pi

`pi-packages/devin/` is a [pi](https://pi.dev) package built from the same `core/`:

```bash
pi install /absolute/path/to/plugin4review/pi-packages/devin
```

Inside pi it adds:
- `/devin-review`, `/devin-adversarial-review`, `/devin-task [--write] [--resume]`, `/devin-status`, `/devin-cancel` and `/devin-setup [--trust-workspace]`. These commands run in the background, and the result is added to the conversation without starting a turn.
- `devin_review` and `devin_task` tools that pi's model may call when you ask. Write tasks first ask you to confirm.

See [`pi-packages/devin/README.md`](pi-packages/devin/README.md) for details.

## Configuration

| Env var | Purpose |
| --- | --- |
| `PI_PLUGIN_BINARY` / `AGY_PLUGIN_BINARY` / `DEVIN_PLUGIN_BINARY` | Path to the CLI if it is not on `PATH` |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min) |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

State (jobs, review-gate and trust settings) lives in each plugin's own Claude plugin data directory, keyed by repository.

## Development

```bash
npm run build      # regenerate plugins/<id>/ and pi-packages/<id>/ from core/ (edit core/ only)
npm run check      # fail if plugins/ or pi-packages/ is stale
npm test           # tests against a fake CLI and a fake pi host (no tokens spent)
npm run coverage   # tests + coverage report
```

See `AGENTS.md` for the layout and the adapter contract.

## License

Apache-2.0. Derived from openai/codex-plugin-cc; see `NOTICE`.
