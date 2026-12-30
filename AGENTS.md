# AGENTS.md

## Layout

- `core/` is the only source of truth:
  - `core/companion.mjs` is the command entry point: setup, review, adversarial-review, task, transfer, status, result, cancel.
  - `core/lib/claude-transfer.mjs` reads a Claude Code transcript for `transfer` (only under the Claude projects dir, only main-thread user/assistant text). A transfer is a read-only, resumable task.
  - `core/*-hook.mjs` are the SessionStart/SessionEnd and Stop hooks.
  - `core/lib/` holds the shared runtime: git context, state, jobs, rendering, the runner, and structured-output parsing.
  - `core/lib/backends/{pi,agy,devin}.mjs` are the per-CLI adapters. `common.mjs` documents the adapter contract.
  - `core/lib/review-run.mjs` is the host-neutral review pipeline (context → prompt → run → JSON validation/repair) used by all three hosts.
  - `core/pi/extension.mjs` is the pi extension: commands, model tools, background jobs.
  - `core/prompts/`, `core/schemas/` and `core/templates/` hold prompts, the review JSON schema, and the command/agent/skill/hook/manifest templates (`{{PLACEHOLDERS}}`).
- `plugins/cc-<id>/` is **generated** by `npm run build`; never edit it by hand. Claude Code uses the backend ID as its public plugin name and command prefix, e.g. `/agy:review`. Keep the `cc-` prefix on the source directory. Claude Code copies each plugin directory on install, so every plugin carries its own copy of the runtime, plus a generated `scripts/lib/backend.mjs` that selects its adapter.
- `core/codex/` and `core/templates/codex/` supply the review-only Codex host, hooks, skill and manifest. `plugins/codex-<id>/` for each backend and `.agents/plugins/marketplace.json` are generated. Use the same short public name in Codex (e.g. `$agy:review`). Keep the `codex-` prefix on source and state directories so trust settings and jobs remain separate from Claude Code.
- `pi-packages/pi-<id>/` (for each id in `PI_PACKAGE_IDS`: `agy`, `devin`) is a generated pi package: `extensions/index.mjs`, which comes from `core/pi/extension.mjs`, plus `lib/`, prompts and schemas. Never edit it by hand either.
- `core/lib/review-gate.mjs` holds the stop-time gate's prompt builder and ALLOW/BLOCK parser, shared by the Codex and Claude Code Stop hooks and the pi extension's `agent_before_settle` gate.
- `.claude-plugin/marketplace.json` is generated too.

## Rules

- After changing anything in `core/` or `scripts/build.mjs`, run `npm run build`. `npm run check` (and the build test) fails if `plugins/` is stale.
- Read-only runs must stay read-only. Review, adversarial-review, the stop gate, and `task` without `--write` must never pass a write-capable flag. `tests/adapters.test.mjs` pins the argv for every backend.
  - Never trust a CLI's mode alone: agy plan mode honours inherited allow-rules, and devin lets a repo's `.devin/config.json` add allow-rules. Read-only runs add session deny rules (agy `--settings`, devin `--config`); deny outranks allow in both. Session settings for read-only runs must never contain allow or ask rules.
  - Reads are confined to the repository (pi: `lib/pi-read-guard.mjs` via `-e`; devin: deny every path off the way to the repo; all: credential paths from `SENSITIVE_HOME_PATHS`).
  - `task` is read-only unless the user typed `--write`; the rescue templates must never tell the forwarder to add it.
- The pi extension runs inside pi's process. It must never register process signal handlers (it passes `forwardSignals: false`), and it cancels through `AbortSignal`. Its results must not start a pi turn (`triggerTurn: false`). The only exception is the opt-in review gate, which continues pi on BLOCK, at most `MAX_GATE_BLOCKS` times per user prompt, and never on a failed review.
- Tests use `tests/fixtures/fake-cli.mjs` through `<ID>_PLUGIN_BINARY` and must not call a real CLI. Run them with `npm test`; get coverage with `npm run coverage`.
- Codex state uses `CODEX_<ID>_PLUGIN_DATA` or `$XDG_STATE_HOME/codex-<id>`. Claude Code state uses `<ID>_PLUGIN_DATA`, and `CLAUDE_PLUGIN_DATA` only when it names this plugin's own dir. Writes are atomic, and `updateState` takes a cross-process lock.
- Commit messages: English, semantic (`feat:`, `fix:`, `test:` …).

## Adding a backend

1. Add `core/lib/backends/<id>.mjs` implementing the contract in `common.mjs`: `buildRun`, `createParser`, `getAvailability`, `getAuthStatus`, `resumeCommand`, and the hint fields.
2. Add `<id>` to `BACKEND_IDS` in `scripts/build.mjs`.
3. Teach `tests/fixtures/fake-cli.mjs` the CLI's wire format, and add it to `BACKENDS` in `tests/helpers.mjs`.
4. Optionally add `<id>` to `PI_PACKAGE_IDS` to also ship it as a pi package (`pi-<id>`).
5. `npm test`.
