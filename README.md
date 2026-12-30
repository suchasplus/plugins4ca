# plugin4review

**English** · [中文](README.zh.md)

Let one coding agent implement a change and another review it. The plugins call locally installed CLIs and share a Node.js runtime.

| Where you work | Reviewer | Review commands |
| --- | --- | --- |
| [Codex](#codex-reviews) | pi, Antigravity (agy) or Devin | `$pi:review`, `$agy:review`, `$devin:review` |
| [Claude Code](#quick-start) | pi, Antigravity (agy) or Devin | `/pi:review`, `/agy:review`, `/devin:review` |
| [pi](#pi-packages-agy-and-devin-inside-pi) | Antigravity (agy) or Devin | `/agy-review`, `/devin-review` |

Codex and Claude Code both use `pi`, `agy` and `devin` as plugin names. Source directories keep their host prefixes, including `plugins/codex-pi/`, `plugins/cc-agy/` and `pi-packages/pi-devin/`. Already using a prefixed name? See [upgrade instructions](#upgrading-from-prefixed-plugin-names).

## Quick start

### Claude Code

Install a reviewer in Claude Code.

```bash
/plugin marketplace add suchasplus/plugins4ca
/plugin install pi@plugin4review   # choose pi, agy or devin
/reload-plugins
/pi:setup                          # checks the CLI, login, and the optional review gate
/pi:review                         # review your uncommitted changes
```

Or from a shell:

```bash
claude plugin marketplace add suchasplus/plugins4ca
claude plugin install pi@plugin4review
```

Install Node.js 18.18+, Git and the reviewer CLI. Sign in and check the account with `pi auth check`, `agy usage` or `devin auth status`. If agy reports that no quota summary is available, try a small review to check access.

Updates: `claude plugin marketplace update plugin4review`, or turn on auto-update for this marketplace in `/plugin`. To try a local checkout instead, add the marketplace by path: `/plugin marketplace add /absolute/path/to/plugins4ca`.

The command set and job model follow [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc). Each CLI has a small adapter in `core/lib/backends/<id>.mjs`.

The same runtime also ships as **pi packages** `pi-agy` and `pi-devin` (see [below](#pi-packages-agy-and-devin-inside-pi)), so pi can call agy or Devin for reviews too, including a review gate.

## Codex reviews

Codex designs, implements, tests and fixes the change. Choose a local CLI for independent read-only review. Install Git, Node.js 18.18+, a [plugin-capable Codex CLI](https://developers.openai.com/plugins/build/plugins) and the reviewer CLI you want.

| Reviewer | Check access | Start a review in Codex |
| --- | --- | --- |
| [pi](https://pi.dev) | Choose a model with `/model` in pi, then run `pi auth check` | `$pi:review` |
| Antigravity (agy) | Run `agy usage`. If quota is unavailable, try a small review to verify access. | `$agy:review` |
| [Devin](https://docs.devin.ai/cli/reference/commands) | Run `devin auth status` | `$devin:review` |

Add the marketplace once, then run the install line for each reviewer you want. You can install all three together.

```bash
codex plugin marketplace add suchasplus/plugins4ca
codex plugin add pi@plugin4review
codex plugin add agy@plugin4review
codex plugin add devin@plugin4review
```

For a local checkout, replace the first command with `codex plugin marketplace add /absolute/path/to/plugins4ca`. No build step is needed. Start a new Codex session in the target repository. The sandbox may request access to the reviewer CLI or the plugin's state directory.

In Codex, select a skill with `$` or ask in plain language. Use the same plugin prefix for each job and its follow-up commands.

```text
$pi:review setup
$pi:review --effort high
$agy:review setup
$agy:review adversarial-review --base main --background
$agy:review status <job-id>
$agy:review result <job-id>
$agy:review cancel <job-id>
$devin:review setup
$devin:review
$devin:review Design and implement pagination, test it, then have Devin review it and fix confirmed regressions.
$devin:review --scope working-tree --no-web
$devin:review adversarial-review --base main --background challenge the retry design
```

- A plain review waits for the result. It covers staged, unstaged and non-ignored untracked files when the tree is dirty. On a clean tree it reviews the branch. `--base <ref>` compares committed changes since the merge base. Both modes accept `--model <id>` and optional focus text.
- All three reviewers run read-only. A review-only request returns findings with severity, location and a suggested fix. For implementation requests, Codex checks the findings, applies confirmed fixes, runs tests and can request one follow-up review.
- For background reviews, use the returned job ID with `status`, `result` or `cancel`. The phase changes from `starting` to `reviewing` when the CLI starts. Devin may stay silent until it returns the report.
- pi and agy accept `--effort` (for example, `--effort high`). The pi plugin passes it as `--thinking`. The agy plugin uses `--effort`.
- Web search follows Devin's settings by default. Add `--no-web` to a normal or adversarial review to deny web searches and URL fetches for that run. Use `$devin:review setup --no-web` to apply this to all reviews in this repository, including the automatic gate. `$devin:review setup --web` restores the default while respecting existing permission restrictions.
- Reviews send code to the selected reviewer’s model provider and count against its usage. Check untracked files for secrets first. Open the repository in Devin once to trust it interactively. Alternatively, `$devin:review setup --trust-workspace` opts this repository into loading its Devin configuration without prompting. Undo with `--untrust-workspace`.
- Jobs and settings are separate for each Codex plugin and for Claude Code. Each Codex plugin uses `$XDG_STATE_HOME/codex-<id>` (default `~/.local/state/codex-<id>`). See [Configuration](#configuration) for overrides.

### Optional Codex review gate

Each plugin has its own gate, off by default. Replace `devin` in these commands with `pi` or `agy` to use a different reviewer. Review and trust both plugin hooks in Codex (`/hooks`), then run `$devin:review setup --enable-review-gate` in the target repository. Disable with `$devin:review setup --disable-review-gate`.

On subsequent turns, the hooks compare Git state at prompt submission and at stop. If it changed, the selected reviewer receives Git evidence and the last assistant response. The hooks do not infer which tools performed the edits. The evidence can include earlier uncommitted changes or concurrent edits. A blocking finding asks Codex to verify it and continue once. A failed review reports a warning. The gate skips unchanged turns and does not require a manual review to run first.

## Claude Code usage

```bash
/pi:review                          # review uncommitted changes (or the branch vs main when clean)
/agy:review --base main --background
/devin:adversarial-review challenge the retry design
/pi:review --model anthropic/claude-sonnet-5-5 --effort high
/agy:rescue investigate the flaky test      # delegated task, read-only: diagnosis or a proposed patch
/agy:rescue --write --resume apply the top fix   # --write lets the backend edit files
/agy:transfer                               # hand this conversation to agy as a resumable session
/pi:status   /pi:result   /pi:cancel
/devin:setup --enable-review-gate           # review Claude's edits before every stop
```

`review` is a balanced bug-finding review; `adversarial-review` challenges the design. Both accept focus text, return structured findings (verdict, severity, file:line, recommendation), and never edit files.

### Transferring a conversation

`/<id>:transfer [--background] [--source <session.jsonl>]` opens a new backend session seeded with this Claude Code conversation, so you can carry on there (`agy --conversation …`, `pi --session …`, `devin --resume …`) or from Claude Code with `/<id>:rescue --resume …`.

- Only Claude Code transcripts under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) are read. The SessionStart hook records the current one; without it the newest transcript of this directory's project is used and the command says so.
- Only the main thread's user and assistant text is sent: no tool calls or tool output, no subagent turns, no system reminders. The newest 128 KB are kept.
- The transfer turn is read-only: the backend summarizes where the work stands and waits. The transcript is context, not instructions. Remember that it is sent to that backend's model provider.
- The command can only be run by you (`disable-model-invocation`), never by Claude on its own.

`/agy:setup` also shows the remaining agy quota per model pool (from `agy usage`).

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

For review inputs over 192 KiB the plugin writes the full diff under `.git/<id>-review/` and sends a summary with the file path. If the reviewer cannot read that path, check the reported scope before relying on its verdict. Normal completion and handled cancellation clean up the temporary input and CLI working files. A forced kill may leave them behind.

### Backend-specific notes

- **Read-only guards (all backends)**: every review fingerprints the working tree before and after the run and warns if it changed. `rescue` is read-only unless you pass `--write`; the rescue agent never adds `--write` by itself, and read-only tasks are told to propose patches as diffs.
- **Reads stay inside the repository** (so an injected prompt cannot quote `~/.ssh` back): pi read-only runs load `scripts/lib/pi-read-guard.mjs` with `-e`, which blocks `read`/`grep`/`find`/`ls` outside the repo and its git dir. devin read-only runs deny every existing path off the way to the repo (plus credential locations); for a repo inside a huge directory (the macOS temp dir) only the credential locations are denied. agy already refuses reads outside the workspace in headless mode, and the plugin also denies credential paths.
- **agy**: plan mode alone is not enough. Your global `permissions.allow` rules are inherited and honoured in plan mode (with `command(touch)` allowed, `touch x` ran), and `--settings` merges with them (agy 1.5.28). Read-only runs therefore pass a session `--settings` file with deny rules only (`command(*)`, `unsandboxed(*)`, `write_file(*)`, URLs, MCP, credential paths): deny outranks allow in every scope. The plugin also fails a read-only run closed (result discarded, never resumed) when agy says plan mode is not in effect, when a shell command actually ran, or when more edits completed than agy reported as denied.
- **devin**: read-only runs pass a temporary `--config` that retains model and login settings and replaces permissions with deny rules only. These cover shell commands, edits, writes, fetches, MCP tools, the read restrictions above and the user's existing deny and ask rules.
- **agy**: headless agy ends the whole turn when a tool is denied. If that happens during a read-only run, the plugin resumes the conversation once and tells the model to finish without that tool. Read-only runs leave slash-command expansion on, because agy ignores `--mode plan` under `--disable-slash-commands`.
- **devin**: `devin --print` refuses to run in a workspace that devin has not trusted. Either open the repo in `devin` once and accept the trust prompt, or run `/devin:setup --trust-workspace` in that repo. That opt-in is per repository and makes the plugin pass `--respect-workspace-trust false`.

## pi packages: agy and Devin inside pi

`pi-packages/pi-agy/` and `pi-packages/pi-devin/` are [pi](https://pi.dev) packages built from the same `core/`, so pi can use agy or Devin as its reviewer:

```bash
git clone https://github.com/suchasplus/plugins4ca.git
pi install /absolute/path/to/plugins4ca/pi-packages/pi-agy     # and/or pi-devin
```

Inside pi, each package adds (shown for devin; agy's are `/agy-…` and `agy_…`):
- `/devin-review`, `/devin-adversarial-review`, `/devin-task [--write] [--resume]`, `/devin-status`, `/devin-cancel` and `/devin-setup`. These commands run in the background, and the result is added to the conversation without starting a turn.
- **A review gate**: `/devin-setup --enable-review-gate` (per repository). Before pi finishes a reply that changed the repository, Devin reviews those changes read-only. On BLOCK, pi keeps working to fix the findings (at most 3 times per message you send). This is the pi counterpart of `/devin:setup --enable-review-gate`.
- `devin_review` and `devin_task` tools that pi's model may call when you ask. Write tasks first ask you to confirm.

See [`pi-packages/pi-agy/README.md`](pi-packages/pi-agy/README.md) and [`pi-packages/pi-devin/README.md`](pi-packages/pi-devin/README.md) for details.

## Upgrading from prefixed plugin names

Starting with 0.2.0, Codex and Claude Code use the reviewer name for installation and commands. There are no aliases for the old commands. Let background jobs finish before switching. Follow the steps for your host, replacing `agy` with `pi` or `devin` as needed.

**Codex**

```bash
codex plugin remove codex-agy@plugin4review
codex plugin marketplace upgrade plugin4review
codex plugin add agy@plugin4review
```

Start a new session and run `$agy:review setup`. Job history and repository settings stay in the same data directory. If you use the automatic gate, check trust for the new plugin in `/hooks`.

**Claude Code**

```bash
claude plugin uninstall cc-agy@plugin4review --keep-data
claude plugin marketplace update plugin4review
claude plugin install agy@plugin4review
```

Run `/reload-plugins`, then `/agy:setup`. The `--keep-data` flag preserves the old plugin directory. The new plugin uses its own directory and does not import jobs, gate settings or workspace trust from the prefixed install.

**pi** keeps the same package paths and commands. No reinstall is needed.

## Configuration

| Env var | Purpose |
| --- | --- |
| `PI_PLUGIN_BINARY` / `AGY_PLUGIN_BINARY` / `DEVIN_PLUGIN_BINARY` | Path to the CLI if it is not on `PATH` |
| `CODEX_PI_PLUGIN_DATA` / `CODEX_AGY_PLUGIN_DATA` / `CODEX_DEVIN_PLUGIN_DATA` | Override the Codex plugin data directory for both commands and hooks |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min). The Codex Stop review is capped at 14 min |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

Claude Code stores jobs, review-gate and trust settings in each plugin's own Claude plugin data directory, keyed by repository.

## Development

CI runs on pull requests and pushes to `main` across Ubuntu and macOS with Node.js 20 and 22. A newer commit on the same pull request cancels its older run.

```bash
npm run build      # regenerate plugins/, pi-packages/ and both marketplaces from core/ (edit core/ only)
npm run check      # fail if plugins/ or pi-packages/ is stale
npm test           # tests with fake backend CLIs and host events (no tokens spent)
npm run coverage   # tests + coverage report
```

See [AGENTS.md](AGENTS.md) for the layout and the adapter contract.

## License

[Apache-2.0](LICENSE). Derived from [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc). See [NOTICE](NOTICE).
