import process from "node:process";

import { runCommand, stripAnsi } from "../process.mjs";
import { checkBinary, describeTool, emitProgress, firstLine, resolveBinary, shorten } from "./common.mjs";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// Read-only runs get no shell at all. agy's `command(<prefix>)` allow-rules match a prefix
// of the whole command line, and agy 1.5.28 runs allowed lines through a shell: with only
// `command(ls)` allowed, `ls; touch x` and `cat $(touch x)` both executed, and
// `command(git diff)` let `git diff --output=<file>` write files. No prefix list is safe,
// so reviewers use agy's own file viewing/search tools and every command is denied.

export function buildUserMessage(prompt, { guardSlash = false } = {}) {
  let content = String(prompt);
  if (guardSlash && content.trimStart().startsWith("/")) {
    // Read-only runs keep slash-command expansion on (plan mode needs it); never let a
    // prompt that starts with "/" be read as a command.
    content = `Request:\n${content}`;
  }
  return `${JSON.stringify({ event: "user", message: { content } })}\n`;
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
    "Use only your file viewing and search tools (read files, list directories, search). Shell commands and file edits are not available in this read-only run: any attempt is denied and aborts the review.",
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
      const quota = firstLine(payload.response).replace(/\t/g, " ");
      return { loggedIn: true, detail: quota ? `signed in (${quota})` : "signed in" };
    }
    const detail = firstLine(stripAnsi(result.stderr || payload?.error || result.stdout)) || `exit ${result.status}`;
    return { loggedIn: false, detail: `agy usage failed: ${shorten(detail, 200)}` };
  },

  buildRun({ prompt, write = false, model = null, effort = null, resumeSessionId = null, schemaPath = null }) {
    const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
    if (write) {
      // Headless agy cannot ask for approval, so write-capable runs must pre-approve tools.
      args.push("--disable-slash-commands", "--dangerously-skip-permissions");
    } else {
      // Plan mode and no allow-rules: headless agy then denies file edits and every shell
      // command. Outside plan mode agy auto-approves edits, and `--mode plan` is ignored
      // when `--disable-slash-commands` is set, so that flag must stay off here.
      args.push("--mode", "plan");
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
              state.toolCalls.set(key, { name, params, done: false, phase: update.phase });
              emitProgress(emit, update.message, update.phase);
            }
            const call = state.toolCalls.get(key);
            if ((step.state === "DONE" || step.state === "ERROR") && !call.done) {
              call.done = true;
              if (info.error || step.state === "ERROR") {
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
        if (spawnError) {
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
          finalMessage,
          structured,
          usage: result.usage ?? null,
          touchedFiles: [...state.touchedFiles],
          deniedActions: denied.map((entry) => entry?.display_name || entry?.action).filter(Boolean),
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
