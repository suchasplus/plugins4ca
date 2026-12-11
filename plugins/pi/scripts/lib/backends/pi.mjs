import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveGitDir } from "../git.mjs";
import { READ_ROOTS_ENV } from "../pi-read-guard.mjs";
import { runCommand, stripAnsi } from "../process.mjs";
import { checkBinary, describeTool, emitProgress, firstLine, resolveBinary, shorten } from "./common.mjs";

// Read-only tool allowlist: no bash, no edit/write. MCP, extensions, skills, prompt
// templates and project-local config are also switched off for read-only runs so a
// reviewed repository cannot add tools to the reviewer.
export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
// Loaded with -e (explicit paths still load under --no-extensions): blocks reads outside
// the repository and its git dir, so an injected prompt cannot read ~/.ssh and quote it.
export const READ_GUARD_PATH = fileURLToPath(new URL("../pi-read-guard.mjs", import.meta.url));

export function readOnlyRoots(cwd) {
  if (!cwd) {
    return [];
  }
  const roots = [path.resolve(cwd)];
  try {
    // Large review inputs are spilled into the git dir (outside the tree for worktrees).
    roots.push(resolveGitDir(cwd));
  } catch {
    // Not a git repository: the working directory alone.
  }
  return roots;
}
export const READ_ONLY_FLAGS = [
  "--no-extensions",
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-approve"
];
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function piAgentDir(env) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function readPiDefaults(env = process.env) {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(piAgentDir(env), "settings.json"), "utf8"));
    return {
      provider: typeof settings.defaultProvider === "string" ? settings.defaultProvider : null,
      model: typeof settings.defaultModel === "string" ? settings.defaultModel : null
    };
  } catch {
    return { provider: null, model: null };
  }
}

function assistantText(message) {
  if (!message || message.role !== "assistant") {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  return (Array.isArray(message.content) ? message.content : [])
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function sumUsage(total, usage) {
  if (!usage || typeof usage !== "object") {
    return total;
  }
  const next = total ?? { input: 0, output: 0, cacheRead: 0, totalTokens: 0, cost: 0 };
  next.input += Number(usage.input) || 0;
  next.output += Number(usage.output) || 0;
  next.cacheRead += Number(usage.cacheRead) || 0;
  next.totalTokens += Number(usage.totalTokens) || 0;
  next.cost += Number(usage.cost?.total) || 0;
  return next;
}

const pi = {
  id: "pi",
  displayName: "Pi",
  binaryEnv: "PI_PLUGIN_BINARY",
  defaultBinary: "pi",
  installHint: "Install pi with `npm install -g @earendil-works/pi-coding-agent` (or your package manager).",
  loginHint: "Run `!pi auth login <provider>` or configure a provider API key, then set a default model with `pi` (/model).",
  effortValues: EFFORTS,
  effortFlagHint: "maps to `pi --thinking`",
  modelHint: "a pi model pattern such as `anthropic/claude-sonnet-5-5`, `openai/gpt-5.4` or `sonnet:high`",
  nativeSchema: false,

  getAvailability({ cwd, env = process.env } = {}) {
    return checkBinary(pi, { cwd, env });
  },

  getAuthStatus({ cwd, env = process.env } = {}) {
    const defaults = readPiDefaults(env);
    if (!defaults.provider) {
      return {
        loggedIn: false,
        detail: "no default provider in pi settings; run `pi` once and pick a model with /model, or pass --model provider/id"
      };
    }
    const result = runCommand(resolveBinary(pi, env), ["auth", "check", "--provider", defaults.provider, "--json"], {
      cwd,
      env
    });
    let status = null;
    try {
      status = JSON.parse(result.stdout)?.status ?? null;
    } catch {
      status = null;
    }
    const target = `${defaults.provider}${defaults.model ? `/${defaults.model}` : ""}`;
    if (result.status === 0 && status === "ready") {
      return { loggedIn: true, detail: `default model ${target} is ready` };
    }
    return {
      loggedIn: false,
      detail: `default provider ${defaults.provider} is ${status ?? "not ready"}${result.stderr.trim() ? `: ${firstLine(result.stderr)}` : ""}`
    };
  },

  buildRun({ prompt, write = false, ephemeral = false, model = null, effort = null, resumeSessionId = null, cwd = null }) {
    const args = ["--print", "--mode", "json"];
    let env = null;
    if (!write) {
      args.push("--tools", READ_ONLY_TOOLS.join(","), ...READ_ONLY_FLAGS, "-e", READ_GUARD_PATH);
      env = { [READ_ROOTS_ENV]: JSON.stringify(readOnlyRoots(cwd)) };
    }
    if (model) {
      args.push("--model", String(model));
    }
    if (effort) {
      args.push("--thinking", String(effort));
    }
    if (resumeSessionId) {
      args.push("--session", String(resumeSessionId));
    } else if (ephemeral) {
      args.push("--no-session");
    }
    // The prompt goes through stdin ("piped stdin is prepended to the first prompt"),
    // which keeps large review inputs clear of ARG_MAX.
    return { args, stdin: prompt, env, context: { write } };
  },

  createParser(context = {}) {
    const state = {
      sessionId: null,
      lastAssistant: null,
      usage: null,
      touchedFiles: new Set(),
      nonJson: []
    };

    return {
      onLine(line, emit) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          state.nonJson.push(stripAnsi(trimmed));
          return;
        }
        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          state.nonJson.push(stripAnsi(trimmed));
          return;
        }
        switch (event.type) {
          case "session":
            state.sessionId = event.id ?? state.sessionId;
            emitProgress(emit, `Pi session ${state.sessionId ?? "started"}.`, "starting", {
              threadId: state.sessionId
            });
            break;
          case "tool_execution_start": {
            const update = describeTool(event.toolName, event.args ?? {}, { review: !context.write });
            emitProgress(emit, update.message, update.phase);
            if (update.phase === "editing" && (event.args?.path || event.args?.file_path)) {
              state.touchedFiles.add(String(event.args.path ?? event.args.file_path));
            }
            break;
          }
          case "tool_execution_end":
            if (event.isError) {
              emitProgress(emit, `Tool ${event.toolName} failed.`);
            }
            break;
          case "message_end":
            if (event.message?.role === "assistant") {
              state.lastAssistant = event.message;
              state.usage = sumUsage(state.usage, event.message.usage);
            }
            break;
          case "compaction_start":
            emitProgress(emit, `Compacting context (${event.reason ?? "threshold"}).`);
            break;
          case "agent_settled":
            emitProgress(emit, event.aborted ? "Pi run aborted." : "Turn completed.", "finalizing");
            break;
          default:
            break;
        }
      },

      finish({ exitCode, signal, stderr, timedOut, spawnError }) {
        const finalMessage = assistantText(state.lastAssistant).trim();
        const stopReason = state.lastAssistant?.stopReason ?? null;
        let error = null;
        if (spawnError) {
          error = `Could not start pi: ${spawnError.message}`;
        } else if (timedOut) {
          error = "Pi did not finish before the time limit and was stopped.";
        } else if (stopReason === "error" || stopReason === "aborted") {
          error = `Pi ${stopReason}: ${state.lastAssistant?.errorMessage ?? "no details"}`;
        } else if (exitCode !== 0) {
          const detail = firstLine(stripAnsi(stderr)) || state.nonJson.at(-1) || (signal ? `signal ${signal}` : `exit ${exitCode}`);
          error = `pi exited unsuccessfully: ${shorten(detail, 300)}`;
        } else if (!finalMessage) {
          error = "Pi finished without a final message.";
        }
        return {
          // A "length" stop with text and a clean exit has no error and is ok (pi exits 1 on
          // length only in --mode text, not in our --mode json); a timeout,
          // spawn failure or non-zero exit is never ok, whatever the last stopReason was.
          ok: !error,
          sessionId: state.sessionId,
          finalMessage,
          structured: null,
          usage: state.usage,
          touchedFiles: [...state.touchedFiles],
          error
        };
      }
    };
  },

  resumeCommand(sessionId) {
    return `pi --session ${sessionId}`;
  }
};

export default pi;
