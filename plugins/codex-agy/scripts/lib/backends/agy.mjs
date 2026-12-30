import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { runCommand, stripAnsi } from "../process.mjs";
import { checkBinary, describeTool, emitProgress, firstLine, resolveBinary, sensitiveReadPaths, shorten } from "./common.mjs";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// Read-only runs get no shell at all. agy's `command(<prefix>)` allow-rules match a prefix
// of the whole command line, and agy 1.5.28 runs allowed lines through a shell: with only
// `command(ls)` allowed, `ls; touch x` and `cat $(touch x)` both executed, and
// `command(git diff)` let `git diff --output=<file>` write files. No prefix list is safe,
// so reviewers use agy's own file viewing/search tools and every command is denied.

// Plan mode still honours allow-rules (agy 1.5.28: with `command(touch)` allowed,
// `touch x` ran in plan mode, and `read_file(**)` let it read outside the workspace), and
// `--settings` merges with the user's rules instead of replacing them. Deny beats ask and
// allow in every scope, so read-only runs add these session-only deny rules.
export const READ_ONLY_DENY = [
  "command(*)",
  "unsandboxed(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "mcp(*)"
];

export function buildReadOnlySettings({ home, repoRoot } = {}) {
  return {
    permissions: {
      deny: [...READ_ONLY_DENY, ...sensitiveReadPaths({ home, repoRoot }).map((entry) => `read_file(${entry})`)]
    }
  };
}

export function buildUserMessage(prompt, { guardSlash = false } = {}) {
  let content = String(prompt);
  if (guardSlash && content.trimStart().startsWith("/")) {
    // Read-only runs keep slash-command expansion on (plan mode needs it); never let a
    // prompt that starts with "/" be read as a command.
    content = `Request:\n${content}`;
  }
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

// agy prints this (and then auto-approves edits) when plan mode is switched off by another flag.
const PLAN_IGNORED_PATTERN = /--mode plan has no effect|plan mode (?:is )?(?:ignored|disabled|unavailable)/i;

/**
 * Plan mode is the only thing keeping a read-only agy run read-only: global
 * `permissions.allow` rules are inherited and `--settings` merges rather than replaces
 * them (verified on agy 1.5.28). Returns a reason when the stream shows that a command
 * or edit actually ran, so the run fails closed instead of reporting a "read-only" result.
 */
export function readOnlyViolation({ toolCalls, denied, stderr }) {
  const warning = String(stderr ?? "").split(/\r?\n/).find((line) => PLAN_IGNORED_PATTERN.test(line));
  if (warning) {
    return `agy reported that plan mode is not in effect (${shorten(stripAnsi(warning), 160)})`;
  }
  const executed = [...toolCalls].filter((call) => call.done && !call.failed);
  const commands = executed.filter((call) => call.kind === "command");
  if (commands.length > 0) {
    return `agy executed a shell command in a read-only run: ${shorten(commands[0].label, 120)}`;
  }
  // A denied edit is reported as DONE and listed in denied_actions; any edit beyond those ran.
  const edits = executed.filter((call) => call.kind === "edit");
  const deniedEdits = (denied ?? []).filter((entry) => entry?.action !== "command").length;
  if (edits.length > deniedEdits) {
    return `agy edited ${shorten(edits.map((call) => call.label).join(", "), 160)} in a read-only run`;
  }
  return null;
}

/**
 * Condenses `agy usage` rows ("<pool>\t<window> Limit Remaining\t<pct>\t<reset>") into
 * "Gemini Models: weekly 89% (resets 2026-12-14T09:26:04Z), 5h 100%". Unknown row shapes
 * are kept verbatim, so a format change still shows something.
 */
export function summarizeQuota(text) {
  const rows = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rows.length === 0) {
    return null;
  }
  const pools = new Map();
  const other = [];
  for (const row of rows) {
    const [pool, windowName, remaining, reset] = row.split("\t").map((part) => part.trim());
    if (!pool || !windowName || !remaining) {
      other.push(row.replace(/\t+/g, " "));
      continue;
    }
    const label = /five hour/i.test(windowName) ? "5h" : /week/i.test(windowName) ? "weekly" : windowName.replace(/\s*limit remaining$/i, "");
    const items = pools.get(pool) ?? [];
    items.push(`${label} ${remaining}${reset && !/^100%$/.test(remaining) ? ` (resets ${reset})` : ""}`);
    pools.set(pool, items);
  }
  return [...[...pools].map(([pool, items]) => `${pool}: ${items.join(", ")}`), ...other].join(" | ");
}

function describeDenied(denied) {
  return [...new Set((denied ?? []).map((entry) => entry?.display_name || entry?.action).filter(Boolean))].join(", ");
}

const agy = {
  id: "agy",
  displayName: "Antigravity",
  binaryEnv: "AGY_PLUGIN_BINARY",
  defaultBinary: "agy",
  installHint: "Install the Antigravity CLI (`agy`) and make sure it is on PATH (run `agy install` once to configure paths).",
  loginHint: "Run `!agy` once interactively to sign in, then rerun setup.",
  effortValues: EFFORTS,
  effortFlagHint: "maps to `agy --effort`",
  modelHint: "an `agy models` id such as `gemini-4-neon-high` or `claude-sonnet-5-5-high`",
  nativeSchema: true,
  readOnlyToolNote:
    "Use only your file viewing and search tools (read files, list directories, search). Shell commands and file edits are not available in this read-only run: any attempt is denied and aborts the run.",
  recoveryPrompt: (denied) =>
    `The action you attempted (${denied || "a denied tool"}) is not permitted in this read-only run. Do not retry it. Continue using only your file viewing and search tools, then give your final answer in the required format.`,

  getAvailability({ cwd, env = process.env } = {}) {
    return checkBinary(agy, { cwd, env });
  },

  getAuthStatus({ cwd, env = process.env } = {}) {
    const result = runCommand(resolveBinary(agy, env), ["usage", "--json"], { cwd, env });
    let payload = null;
    try {
      payload = JSON.parse(result.stdout);
    } catch {
      payload = null;
    }
    if (result.status === 0 && payload?.status === "SUCCESS") {
      return { loggedIn: true, detail: "signed in", quota: summarizeQuota(payload.response) };
    }
    const detail = firstLine(stripAnsi(result.stderr || payload?.error || result.stdout)) || `exit ${result.status}`;
    if (/no quota summary is available for this account/i.test(detail)) {
      return { loggedIn: null, detail: "agy cannot report quota for this account. Login is unverified." };
    }
    return { loggedIn: false, detail: `agy usage failed: ${shorten(detail, 200)}` };
  },

  buildRun({ prompt, write = false, model = null, effort = null, resumeSessionId = null, schemaPath = null, cwd = null, workDir = null, env = process.env }) {
    const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
    if (write) {
      // Headless agy cannot ask for approval, so write-capable runs must pre-approve tools.
      args.push("--disable-slash-commands", "--dangerously-skip-permissions");
    } else {
      // Plan mode plus session deny rules: headless agy then denies file edits, every shell
      // command, URLs, MCP and reads of credential paths, whatever the user's allow-rules
      // say. Outside plan mode agy auto-approves edits, and `--mode plan` is ignored when
      // `--disable-slash-commands` is set, so that flag must stay off here.
      args.push("--mode", "plan");
      const settings = buildReadOnlySettings({ home: env?.HOME || env?.USERPROFILE || os.homedir(), repoRoot: cwd });
      if (workDir) {
        // A file, not inline JSON: Windows .cmd shims cannot take quotes or braces safely.
        const settingsFile = path.join(workDir, "agy-read-only-settings.json");
        fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
        args.push("--settings", settingsFile);
      } else {
        args.push("--settings", JSON.stringify(settings));
      }
    }
    if (model) {
      args.push("--model", String(model));
    }
    if (effort) {
      args.push("--effort", String(effort));
    }
    if (resumeSessionId) {
      args.push("--conversation", String(resumeSessionId));
    }
    if (schemaPath) {
      args.push("--json-schema", String(schemaPath));
    }
    return { args, stdin: buildUserMessage(prompt, { guardSlash: !write }), context: { write } };
  },

  createParser(context = {}) {
    const state = {
      conversationId: null,
      model: null,
      textByStep: new Map(),
      toolCalls: new Map(),
      touchedFiles: new Set(),
      result: null,
      nonJson: []
    };

    return {
      onLine(line, emit) {
        const trimmed = line.trim();
        let event = null;
        if (trimmed.startsWith("{")) {
          try {
            event = JSON.parse(trimmed);
          } catch {
            event = null;
          }
        }
        if (!event) {
          state.nonJson.push(stripAnsi(trimmed));
          return;
        }

        if (event.event === "init") {
          state.conversationId = event.conversation_id || state.conversationId;
          state.model = event.init?.model ?? state.model;
          emitProgress(
            emit,
            `Antigravity conversation ${state.conversationId || "started"}${state.model ? ` (${state.model})` : ""}.`,
            "starting",
            { threadId: state.conversationId }
          );
          return;
        }

        if (event.event === "step_update") {
          const step = event.step_update ?? {};
          if (step.conversation_id && step.conversation_id !== state.conversationId) {
            state.conversationId = step.conversation_id;
            emitProgress(emit, `Antigravity conversation ${state.conversationId}.`, null, { threadId: state.conversationId });
          }
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            const key = step.step_index ?? 0;
            state.textByStep.set(key, `${state.textByStep.get(key) ?? ""}${step.text_delta}`);
          }
          if (step.step_type === "tool") {
            const key = String(step.step_index ?? state.toolCalls.size);
            const info = step.tool_info ?? {};
            const name = String(step.tool_name ?? info.name ?? "tool");
            const params = info.parameters && typeof info.parameters === "object" ? info.parameters : {};
            if (!state.toolCalls.has(key)) {
              const update = describeTool(name, params, { review: !context.write });
              const command = params.CommandLine ?? params.command ?? null;
              const kind = command || /command|shell|terminal/i.test(name) ? "command" : update.phase === "editing" ? "edit" : "other";
              const label = String(command ?? params.TargetFile ?? params.Path ?? params.AbsolutePath ?? params.path ?? name);
              state.toolCalls.set(key, { name, params, done: false, failed: false, phase: update.phase, kind, label });
              emitProgress(emit, update.message, update.phase);
            }
            const call = state.toolCalls.get(key);
            if ((step.state === "DONE" || step.state === "ERROR") && !call.done) {
              call.done = true;
              call.failed = Boolean(info.error || step.state === "ERROR");
              if (call.failed) {
                const reason = typeof info.error === "string" ? info.error : info.error?.message ?? info.error?.type ?? "";
                emitProgress(emit, `Tool ${name} failed${reason ? `: ${shorten(reason, 80)}` : ""}.`);
              } else if (call.phase === "editing") {
                const source = Object.keys(params).length > 0 ? params : call.params;
                const target = source.TargetFile ?? source.AbsolutePath ?? source.path ?? null;
                if (target) {
                  state.touchedFiles.add(String(target));
                }
              }
            }
          }
          return;
        }

        if (event.event === "result") {
          state.result = event.result ?? {};
          if (state.result.conversation_id) {
            state.conversationId = state.result.conversation_id;
          }
          const status = String(state.result.status ?? "ended").toLowerCase();
          emitProgress(emit, `Turn ${status === "success" ? "completed" : status}.`, "finalizing", {
            threadId: state.conversationId
          });
        }
      },

      finish({ exitCode, signal, stderr, timedOut, spawnError }) {
        const result = state.result ?? {};
        const streamed = [...state.textByStep.values()].join("").trim();
        const finalMessage = (typeof result.response === "string" ? result.response : streamed).trim();
        const structured =
          result.structured_output && typeof result.structured_output === "object" ? result.structured_output : null;
        const denied = Array.isArray(result.denied_actions) ? result.denied_actions : [];

        let error = null;
        const violation = context.write ? null : readOnlyViolation({ toolCalls: state.toolCalls.values(), denied, stderr });
        if (violation) {
          error = `Read-only guard: ${violation}. The result was discarded; check the working tree for changes.`;
        } else if (spawnError) {
          error = `Could not start agy: ${spawnError.message}`;
        } else if (timedOut) {
          error = "Antigravity did not finish before the time limit and was stopped.";
        } else if (exitCode !== 0 || (result.status && result.status !== "SUCCESS")) {
          const detail =
            (typeof result.error === "string" && result.error.trim()) ||
            firstLine(stripAnsi(stderr)) ||
            state.nonJson.at(-1) ||
            (signal ? `signal ${signal}` : `exit ${exitCode}, status ${result.status ?? "unknown"}`);
          error = `agy run failed: ${shorten(detail, 300)}`;
        } else if (!finalMessage && !structured) {
          error =
            denied.length > 0
              ? `Antigravity stopped without an answer after agy denied: ${describeDenied(denied)}.`
              : "Antigravity finished without a final message.";
        }

        return {
          ok: !error,
          sessionId: state.conversationId,
          // A run that broke read-only is not a review: never surface its answer.
          finalMessage: violation ? "" : finalMessage,
          structured: violation ? null : structured,
          usage: result.usage ?? null,
          touchedFiles: [...state.touchedFiles],
          deniedActions: denied.map((entry) => entry?.display_name || entry?.action).filter(Boolean),
          policyViolation: Boolean(violation),
          error
        };
      }
    };
  },

  resumeCommand(sessionId) {
    return `agy --conversation ${sessionId}`;
  }
};

export default agy;
