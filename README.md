# plugin4review

Claude Code plugins that hand code review and delegated tasks to **local agent CLIs** instead of Codex, so reviews stop eating your Codex quota:

| Claude Code plugin | CLI | Commands |
| --- | --- | --- |
| `cc-pi` | [pi coding agent](https://pi.dev) (`pi`) | `/cc-pi:review`, `/cc-pi:adversarial-review`, `/cc-pi:rescue`, `/cc-pi:transfer`, `/cc-pi:status`, `/cc-pi:result`, `/cc-pi:cancel`, `/cc-pi:setup` |
| `cc-agy` | Antigravity CLI (`agy`) | `/cc-agy:review`, `/cc-agy:adversarial-review`, `/cc-agy:rescue`, … |
| `cc-devin` | Devin CLI (`devin`) | `/cc-devin:review`, `/cc-devin:adversarial-review`, `/cc-devin:rescue`, … |

## Quick start

In Claude Code:

```bash
/plugin marketplace add suchasplus/plugins4ca
/plugin install cc-pi@plugin4review   # any or all of: cc-pi, cc-agy, cc-devin
/reload-plugins
/cc-pi:setup                          # checks the CLI, login, and the optional review gate
/cc-pi:review                         # review your uncommitted changes
```

Or from a shell:

```bash
claude plugin marketplace add suchasplus/plugins4ca
claude plugin install cc-pi@plugin4review
```

Requirements: Node.js ≥ 18.18, and the backend CLI installed and signed in (`pi auth check`, `agy usage`, `devin auth status` must succeed). The plugins only call the CLI on your machine; they bring no CLI of their own.

Updates: `claude plugin marketplace update plugin4review`, or turn on auto-update for this marketplace in `/plugin`. To try a local checkout instead, add the marketplace by path: `/plugin marketplace add /absolute/path/to/plugin4review`.

Upgrading from the earlier `pi`, `agy` or `devin` plugin names: uninstall the old plugin (`claude plugin uninstall pi@plugin4review`), refresh the marketplace, then install `cc-pi@plugin4review`. Commands move from `/pi:…` to `/cc-pi:…`. Job history and the review-gate setting start fresh, so turn the gate on again with `/cc-pi:setup --enable-review-gate` if you used it.

The command set and job model follow [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc). The three plugins share one runtime (`core/`); each backend is a thin adapter (`core/lib/backends/<id>.mjs`).

The same runtime also ships as **pi packages** `pi-agy` and `pi-devin` (see [below](#pi-packages-agy-and-devin-inside-pi)), so pi can call agy or Devin for reviews too, including a review gate.

## Usage

```bash
/cc-pi:review                          # review uncommitted changes (or the branch vs main when clean)
/cc-agy:review --base main --background
/cc-devin:adversarial-review challenge the retry design
/cc-pi:review --model anthropic/claude-sonnet-5-5 --effort high
/cc-agy:rescue investigate the flaky test      # delegated task, read-only: diagnosis or a proposed patch
/cc-agy:rescue --write --resume apply the top fix   # --write lets the backend edit files
/cc-agy:transfer                               # hand this conversation to agy as a resumable session
/cc-pi:status   /cc-pi:result   /cc-pi:cancel
/cc-devin:setup --enable-review-gate           # review Claude's edits before every stop
```

`review` is a balanced bug-finding review; `adversarial-review` challenges the design. Both accept focus text, return structured findings (verdict, severity, file:line, recommendation), and never edit files.

### Transferring a conversation

`/cc-<id>:transfer [--background] [--source <session.jsonl>]` opens a new backend session seeded with this Claude Code conversation, so you can carry on there (`agy --conversation …`, `pi --session …`, `devin --resume …`) or from Claude Code with `/cc-<id>:rescue --resume …`.

- Only Claude Code transcripts under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) are read. The SessionStart hook records the current one; without it the newest transcript of this directory's project is used and the command says so.
- Only the main thread's user and assistant text is sent: no tool calls or tool output, no subagent turns, no system reminders. The newest 128 KB are kept.
- The transfer turn is read-only: the backend summarizes where the work stands and waits. The transcript is context, not instructions. Remember that it is sent to that backend's model provider.
- The command can only be run by you (`disable-model-invocation`), never by Claude on its own.

`/cc-agy:setup` also shows the remaining agy quota per model pool (from `agy usage`).

## How each backend is driven

| | pi | agy | devin |
| --- | --- | --- | --- |
| Invocation | `pi --print --mode json`, prompt on stdin | `agy --input-format stream-json --output-format stream-json`, prompt on stdin | `devin --prompt-file … --export … --print` |
| Read-only (review, stop gate, rescue without `--write`) | `--tools read,grep,find,ls` (no bash/edit/write) plus `--no-extensions --no-mcp --no-skills --no-prompt-templates --no-approve` and `-e pi-read-guard.mjs` (reads confined to the repo) | `--mode plan` plus a deny-only `--settings` file (shell, writes, URLs, MCP, credential paths): agy's own file view/search tools only | `--permission-mode normal` plus `--config` with deny rules for shell, edits, fetches and reads outside the repo (normal mode's own classifier also rejects `;` chains, `$(…)`, `git diff --output`, `sort -o`, `find -fprint`, `rg --pre`) |
| Write (`rescue --write`) | pi's default tools | `--dangerously-skip-permissions` | `--permission-mode autonomous --sandbox` (writes confined to the workspace) |
| Review JSON | prompt contract + validation + one reformat retry | native `--json-schema` + validation | prompt contract + validation + one reformat retry |
| Session / resume | session header id → `--session` | `conversation_id` → `--conversation` | ATIF export `session_id` → `--resume` |
| Effort | `--effort` → `--thinking` | `--effort` → `--effort` | not supported (pick a model variant such as `swe-2-1-high`) |
| Cancel | CLI runs in its own process group; cancel kills the group | same | same, and `--process-model in-process` so the work is not left in the shared daemon |

Large review inputs (over 192 KB) are written to `.git/<id>-review/…` and the reviewer is told to read that file. Nothing lands in the working tree, and the file is deleted after the run.

### Backend-specific notes

- **Read-only guards (all backends)**: every review fingerprints the working tree before and after the run and warns if it changed. `rescue` is read-only unless you pass `--write`; the rescue agent never adds `--write` by itself, and read-only tasks are told to propose patches as diffs.
- **Reads stay inside the repository** (so an injected prompt cannot quote `~/.ssh` back): pi read-only runs load `scripts/lib/pi-read-guard.mjs` with `-e`, which blocks `read`/`grep`/`find`/`ls` outside the repo and its git dir. devin read-only runs deny every existing path off the way to the repo (plus credential locations); for a repo inside a huge directory (the macOS temp dir) only the credential locations are denied. agy already refuses reads outside the workspace in headless mode, and the plugin also denies credential paths.
- **agy**: plan mode alone is not enough. Your global `permissions.allow` rules are inherited and honoured in plan mode (with `command(touch)` allowed, `touch x` ran), and `--settings` merges with them (agy 1.5.28). Read-only runs therefore pass a session `--settings` file with deny rules only (`command(*)`, `unsandboxed(*)`, `write_file(*)`, URLs, MCP, credential paths): deny outranks allow in every scope. The plugin also fails a read-only run closed (result discarded, never resumed) when agy says plan mode is not in effect, when a shell command actually ran, or when more edits completed than agy reported as denied.
- **devin**: a repository's own `.devin/config.json` outranks your user config, so a reviewed repo could allow `exec` and `Write(**)` (verified: it did). Read-only runs pass `--config` with your user config plus deny rules (`exec`, `edit`, `Write(**)`, `Fetch(**)` and the read confinement above), which no project allow can override.
- **agy**: headless agy ends the whole turn when a tool is denied. If that happens during a read-only run, the plugin resumes the conversation once and tells the model to finish without that tool. Read-only runs leave slash-command expansion on, because agy ignores `--mode plan` under `--disable-slash-commands`.
- **devin**: `devin --print` refuses to run in a workspace that devin has not trusted. Either open the repo in `devin` once and accept the trust prompt, or run `/cc-devin:setup --trust-workspace` in that repo. That opt-in is per repository and makes the plugin pass `--respect-workspace-trust false`.

## pi packages: agy and Devin inside pi

`pi-packages/pi-agy/` and `pi-packages/pi-devin/` are [pi](https://pi.dev) packages built from the same `core/`, so pi can use agy or Devin as its reviewer:

```bash
git clone https://github.com/suchasplus/plugins4ca.git
pi install /absolute/path/to/plugins4ca/pi-packages/pi-agy     # and/or pi-devin
```

Inside pi, each package adds (shown for devin; agy's are `/agy-…` and `agy_…`):
- `/devin-review`, `/devin-adversarial-review`, `/devin-task [--write] [--resume]`, `/devin-status`, `/devin-cancel` and `/devin-setup`. These commands run in the background, and the result is added to the conversation without starting a turn.
- **A review gate**: `/devin-setup --enable-review-gate` (per repository). Before pi finishes a reply that changed the repository, Devin reviews those changes read-only. On BLOCK, pi keeps working to fix the findings (at most 3 times per message you send). This is the pi counterpart of `/cc-devin:setup --enable-review-gate`.
- `devin_review` and `devin_task` tools that pi's model may call when you ask. Write tasks first ask you to confirm.

See [`pi-packages/pi-agy/README.md`](pi-packages/pi-agy/README.md) and [`pi-packages/pi-devin/README.md`](pi-packages/pi-devin/README.md) for details.

## Configuration

| Env var | Purpose |
| --- | --- |
| `PI_PLUGIN_BINARY` / `AGY_PLUGIN_BINARY` / `DEVIN_PLUGIN_BINARY` | Path to the CLI if it is not on `PATH` |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min) |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

State (jobs, review-gate and trust settings) lives in each plugin's own Claude plugin data directory, keyed by repository.

## Development

```bash
npm run build      # regenerate plugins/cc-<id>/ and pi-packages/pi-<id>/ from core/ (edit core/ only)
npm run check      # fail if plugins/ or pi-packages/ is stale
npm test           # tests against a fake CLI and a fake pi host (no tokens spent)
npm run coverage   # tests + coverage report
```

See `AGENTS.md` for the layout and the adapter contract.

## License

Apache-2.0. Derived from openai/codex-plugin-cc; see `NOTICE`.
