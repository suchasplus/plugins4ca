import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveGitDir } from "../git.mjs";
import { runCommand, stripAnsi } from "../process.mjs";
import { ccPluginName, checkBinary, confineReadPaths, emitProgress, firstLine, resolveBinary, sensitiveReadPaths, shorten } from "./common.mjs";

// A repository's own `.devin/config.json` outranks the user config, so a reviewed repo can
// allow `exec`/`Write(**)`/`Read(**)` and turn a "read-only" normal-mode run into a
// write-capable one (verified on devin 3000.17). Deny rules win over allow at every
// level, so read-only runs pass `--config` with these denies merged into the user config.
export const READ_ONLY_DENY = ["exec", "edit", "Write(**)", "Fetch(**)", "mcp__*"];

export function userConfigPath({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (platform === "win32") {
    return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "devin", "config.json");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "devin", "config.json");
}

/**
 * Paths outside the repository to deny reads for. devin cannot express "only under the
 * repo" (`ask: read` also outranks `allow: Read(<repo>/**)`), so every existing entry off
 * the path to the repository and its git dir is denied, plus the credential locations.
 */
export function readOnlyDeniedPaths({ repoRoot, home, gitDir = null, confine = confineReadPaths } = {}) {
  const sensitive = sensitiveReadPaths({ home, repoRoot });
  if (!repoRoot) {
    return sensitive;
  }
  const keeps = [repoRoot, gitDir];
  for (const entry of [repoRoot, gitDir]) {
    try {
      keeps.push(entry ? fs.realpathSync(entry) : null);
    } catch {
      // Missing: the literal path is enough.
    }
  }
  let outside = [];
  try {
    outside = confine(keeps);
  } catch {
    // Too many entries to list: fall back to the credential locations alone.
  }
  return [...new Set([...outside, ...sensitive])];
}

/** The user's devin config (kept for model and login settings) plus read-only deny rules. */
export function buildReadOnlyConfig({ userConfig = null, home, repoRoot, deniedPaths = null, noWeb = false } = {}) {
  const base = userConfig && typeof userConfig === "object" && !Array.isArray(userConfig) ? userConfig : {};
  const permissions = base.permissions && typeof base.permissions === "object" ? base.permissions : {};
  const reads = (deniedPaths ?? sensitiveReadPaths({ home, repoRoot })).flatMap((entry) => readRulesFor(entry));
  // Non-interactive runs cannot ask. Preserve those restrictions as denials
  // and never forward a user's preapproved tools into a review session.
  const inherited = [permissions.deny, permissions.ask].filter(Array.isArray).flat();
  // Devin evaluates web_search separately from URL fetch permissions.
  const webRules = noWeb ? ["web_search", "webfetch"] : [];
  const deny = [...new Set([...inherited, ...READ_ONLY_DENY, ...webRules, ...reads])];
  return { ...base, permissions: { deny } };
}

/**
 * `Read(<dir>/**)` for a directory and an exact `Read(<file>)` for anything else: a bare
 * directory rule could also match a sibling that shares its name as a prefix (`repo` vs
 * `repo2`). A path that does not exist yet gets both forms.
 */
export function readRulesFor(entry, { fsImpl = fs } = {}) {
  let isDirectory = null;
  try {
    isDirectory = fsImpl.statSync(entry).isDirectory();
  } catch {
    isDirectory = null;
  }
  if (isDirectory === true) {
    return [`Read(${entry}/**)`];
  }
  return isDirectory === false ? [`Read(${entry})`] : [`Read(${entry})`, `Read(${entry}/**)`];
}

function readUserConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The Claude Code plugin's setup command; the pi extension passes its own.
const DEFAULT_SETUP_COMMAND = `/${ccPluginName("devin")}:setup`;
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
    "Reviews and tasks without `--write` run `devin --permission-mode normal` with a session config that denies shell, edits, web fetches and reads outside the repository (every existing path off the way to it, plus ~/.ssh, ~/.aws, ~/.config, …), so even a repository's own `.devin/config.json` allow-rules cannot widen them. Write tasks run `--permission-mode autonomous --sandbox`, which confines writes to the workspace.",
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

  buildRun({ prompt, write = false, noWeb = false, model = null, resumeSessionId = null, workDir, cwd = null, env = process.env, trustWorkspace = false, setupCommand = null }) {
    if (!workDir) {
      throw new Error("devin runs need a workDir for the prompt and export files.");
    }
    const promptFile = path.join(workDir, "prompt.md");
    const exportFile = path.join(workDir, "export.json");
    const constraints = !write && noWeb ? "Do not search the web or fetch URLs. Use only local repository evidence.\n\n" : "";
    fs.writeFileSync(promptFile, constraints + String(prompt), "utf8");

    const args = ["--prompt-file", promptFile, "--export", exportFile];
    if (write) {
      // Autonomous mode auto-approves tools but requires the sandbox, which confines
      // writes to the workspace: the closest match to Codex's workspace-write sandbox.
      args.push("--permission-mode", "autonomous", "--sandbox");
    } else {
      // "normal" auto-approves only read-only tools; never autonomous/dangerous for reviews.
      args.push("--permission-mode", "normal");
      const home = env?.HOME || env?.USERPROFILE || os.homedir();
      const configFile = path.join(workDir, "devin-read-only-config.json");
      let gitDir = null;
      try {
        gitDir = cwd ? resolveGitDir(cwd) : null;
      } catch {
        gitDir = null;
      }
      const deniedPaths = readOnlyDeniedPaths({ repoRoot: cwd, home, gitDir });
      const config = buildReadOnlyConfig({ userConfig: readUserConfig(userConfigPath({ env, home })), home, repoRoot: cwd, deniedPaths, noWeb });
      fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");
      args.push("--config", configFile);
    }
    // Run the agent in this process, not the shared daemon, so cancelling the job
    // actually stops the work.
    args.push("--process-model", "in-process");
    if (trustWorkspace) {
      // Only when the user ran `/cc-devin:setup --trust-workspace` (or /devin-setup in pi) for this repository.
      args.push("--respect-workspace-trust", "false");
    }
    if (model) {
      args.push("--model", String(model));
    }
    if (resumeSessionId) {
      args.push("--resume", String(resumeSessionId));
    }
    args.push("--print");
    return { args, stdin: null, context: { write, exportFile, setupCommand: setupCommand ?? DEFAULT_SETUP_COMMAND } };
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
            ? `devin refused to run in an untrusted workspace: ${shorten(detail, 200)}. Trust it once with \`${context.setupCommand ?? DEFAULT_SETUP_COMMAND} --trust-workspace\` (or open it in \`devin\` and accept the trust prompt), then retry.`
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
