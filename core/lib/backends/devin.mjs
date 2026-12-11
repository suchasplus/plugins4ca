import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { runCommand, stripAnsi } from "../process.mjs";
import { checkBinary, emitProgress, firstLine, resolveBinary, shorten } from "./common.mjs";

const devin = {
  id: "devin",
  displayName: "Devin",
  binaryEnv: "DEVIN_PLUGIN_BINARY",
  defaultBinary: "devin",
  installHint: "Install the Devin CLI and make sure `devin` is on PATH (see `devin setup`).",
  loginHint: "Run `!devin auth login`, then rerun setup.",
  effortValues: null,
  effortFlagHint: "Devin has no effort flag; pick a model variant such as `swe-2-1-high` instead",
  modelHint: "a `devin models` id such as `swe-2-1-high` or `swe-2-1-xhigh`",
  nativeSchema: false,
  supportsWorkspaceTrust: true,
  safetyNotes: [
    "Reviews and tasks without `--write` run `devin --permission-mode normal`, which auto-approves only read-only tools. Write tasks run `--permission-mode autonomous --sandbox`, which confines writes to the workspace.",
    "Every run uses `--process-model in-process`, so cancelling stops the work instead of leaving it in Devin's shared daemon.",
    "`devin --print` refuses to run in a workspace Devin has not trusted. Open the repo in `devin` once and accept the prompt, or opt in for that one repository with `/devin-setup --trust-workspace`, which passes `--respect-workspace-trust false`. That trusts the repository's own Devin configuration."
  ],

  getAvailability({ cwd, env = process.env } = {}) {
    return checkBinary(devin, { cwd, env });
  },

  getAuthStatus({ cwd, env = process.env } = {}) {
    const result = runCommand(resolveBinary(devin, env), ["auth", "status"], { cwd, env });
    const text = stripAnsi(`${result.stdout}\n${result.stderr}`);
    if (result.status === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) {
      return { loggedIn: true, detail: firstLine(text) };
    }
    return { loggedIn: false, detail: shorten(firstLine(text) || `exit ${result.status}`, 200) };
  },

  buildRun({ prompt, write = false, model = null, resumeSessionId = null, workDir, trustWorkspace = false, setupCommand = null }) {
    if (!workDir) {
      throw new Error("devin runs need a workDir for the prompt and export files.");
    }
    const promptFile = path.join(workDir, "prompt.md");
    const exportFile = path.join(workDir, "export.json");
    fs.writeFileSync(promptFile, String(prompt), "utf8");

    const args = ["--prompt-file", promptFile, "--export", exportFile];
    if (write) {
      // Autonomous mode auto-approves tools but requires the sandbox, which confines
      // writes to the workspace: the closest match to Codex's workspace-write sandbox.
      args.push("--permission-mode", "autonomous", "--sandbox");
    } else {
      // "normal" auto-approves only read-only tools; never autonomous/dangerous for reviews.
      args.push("--permission-mode", "normal");
    }
    // Run the agent in this process, not the shared daemon, so cancelling the job
    // actually stops the work.
    args.push("--process-model", "in-process");
    if (trustWorkspace) {
      // Only when the user ran `/devin:setup --trust-workspace` for this repository.
      args.push("--respect-workspace-trust", "false");
    }
    if (model) {
      args.push("--model", String(model));
    }
    if (resumeSessionId) {
      args.push("--resume", String(resumeSessionId));
    }
    args.push("--print");
    return { args, stdin: null, context: { write, exportFile, setupCommand: setupCommand ?? "/devin:setup" } };
  },

  createParser(context = {}) {
    let announced = false;
    return {
      onLine(_line, emit) {
        if (!announced) {
          announced = true;
          emitProgress(emit, "Devin is responding.", context.write ? "running" : "reviewing");
        }
      },

      finish({ exitCode, signal, stdout, stderr, timedOut, spawnError }) {
        let exported = null;
        try {
          exported = JSON.parse(fs.readFileSync(context.exportFile, "utf8"));
        } catch {
          exported = null;
        }
        const sessionId = typeof exported?.session_id === "string" ? exported.session_id : null;
        const metrics = exported?.final_metrics ?? null;
        const finalMessage = stripAnsi(stdout).trim();

        let error = null;
        if (spawnError) {
          error = `Could not start devin: ${spawnError.message}`;
        } else if (timedOut) {
          error = "Devin did not finish before the time limit and was stopped.";
        } else if (exitCode !== 0) {
          const detail = firstLine(stripAnsi(stderr)) || (signal ? `signal ${signal}` : `exit ${exitCode}`);
          error = /trust/i.test(stderr)
            ? `devin refused to run in an untrusted workspace: ${shorten(detail, 200)}. Trust it once with \`${context.setupCommand ?? "/devin:setup"} --trust-workspace\` (or open it in \`devin\` and accept the trust prompt), then retry.`
            : `devin exited unsuccessfully: ${shorten(detail, 300)}`;
        } else if (!finalMessage) {
          error = "Devin finished without a final message.";
        }

        return {
          ok: !error,
          sessionId,
          finalMessage,
          structured: null,
          usage: metrics,
          touchedFiles: [],
          error
        };
      }
    };
  },

  resumeCommand(sessionId) {
    return `devin --resume ${sessionId}`;
  }
};

export default devin;
