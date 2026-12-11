# pi-devin-review

A [pi](https://pi.dev) package that lets pi use the **Devin CLI** (`devin`) as an independent code reviewer and delegate. It is generated from the plugin4review monorepo (`core/`), the same runtime as the Claude Code `devin` plugin.

## Install

```bash
pi install /absolute/path/to/plugin4review/pi-packages/devin   # or: pi -e <same path> to try it once
```

Then, inside pi in a git repository:

```
/devin-setup                 # checks the devin CLI and login; add --trust-workspace if the CLI refuses an untrusted repo
```

## Commands

| Command | What it does |
| --- | --- |
| `/devin-review [--base <ref>] [--scope auto\|working-tree\|branch] [--model <m>] [--wait] [focus]` | Read-only review of uncommitted changes (or the branch against its base). |
| `/devin-adversarial-review …` | Same inputs, but challenges the design and assumptions. |
| `/devin-task [--write] [--resume] [--model <m>] [--wait] <prompt>` | Delegate an investigation (read-only) or, with `--write`, a fix. `--resume` continues the previous task's Devin session. |
| `/devin-status` | Jobs started in this pi session. |
| `/devin-cancel [job-id]` | Stop a running job (newest by default). |
| `/devin-setup` | CLI and login check; `--trust-workspace` / `--untrust-workspace` toggle the per-repo opt-in. |

Commands run in the background, so you can keep working in pi; the footer shows progress. Results are added to the conversation as a message **without starting a turn**. Read them, then ask pi to act on the findings if you want. `--wait` makes the command block until the run finishes. In print mode (`pi -p "/devin-review"`), commands always wait and print the result.

## Tools for pi's model

- `devin_review` (`kind`, `base`, `scope`, `focus`, `model`): pi can ask Devin for a review when you ask for one ("get a Devin review of this branch"). It runs in the foreground; press Esc to cancel.
- `devin_task` (`prompt`, `write`, `resume`, `model`): hands work to Devin. With `write: true`, pi first asks you to confirm.

Both tools tell pi to use them only when you ask, since each run takes minutes and spends Devin quota.

## Safety

- Reviews and tasks without `--write` run `devin --permission-mode normal` with a session config that denies shell, edits, web fetches and reads outside the repository (every existing path off the way to it, plus ~/.ssh, ~/.aws, ~/.config, …), so even a repository's own `.devin/config.json` allow-rules cannot widen them. Write tasks run `--permission-mode autonomous --sandbox`, which confines writes to the workspace.
- Every run uses `--process-model in-process`, so cancelling stops the work instead of leaving it in Devin's shared daemon.
- `devin --print` refuses to run in a workspace Devin has not trusted. Open the repo in `devin` once and accept the prompt, or opt in for that one repository with `/devin-setup --trust-workspace`, which passes `--respect-workspace-trust false`. That trusts the repository's own Devin configuration.

## Configuration

| Env var | Purpose |
| --- | --- |
| `DEVIN_PLUGIN_BINARY` | Path to the `devin` binary if it is not on `PATH` |
| `REVIEW_PLUGIN_TIMEOUT_MS` | Per-run time limit (default 45 min) |
| `REVIEW_PLUGIN_DEBUG_DIR` | Save each run's argv, raw stdout and stderr here |

## License

Apache-2.0. Derived from openai/codex-plugin-cc; see `NOTICE`.
