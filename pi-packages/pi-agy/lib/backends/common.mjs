import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { binaryAvailable } from "../process.mjs";

/**
 * Backend adapter contract (one default export per backends/<id>.mjs):
 *
 * {
 *   id, displayName, binaryEnv, defaultBinary, installHint, loginHint,
 *   effortValues: string[] | null,       // null: backend has no effort knob
 *   nativeSchema: boolean,               // true when the CLI enforces a JSON schema itself
 *   getAvailability({ cwd, env }) -> { available, detail }
 *   getAuthStatus({ cwd, env }) -> { loggedIn, detail }
 *   buildRun(request) -> { args, stdin, context, env? }   // env: extra child variables
 *       request: { prompt, write, ephemeral, model, effort, resumeSessionId,
 *                  schemaPath, cwd, workDir, env }
 *   createParser(context) -> { onLine(line, emit), finish(processResult) -> RunOutcome }
 *       RunOutcome: { ok, sessionId, finalMessage, structured, usage, touchedFiles, error }
 *   resumeCommand(sessionId) -> string
 * }
 */

/** The Claude Code plugin for a backend is named cc-<id>; its commands are /cc-<id>:<command>. */
export function ccPluginName(id) {
  return `cc-${id}`;
}

export function resolveBinary(adapter, env = process.env) {
  const override = env[adapter.binaryEnv];
  return override && override.trim() ? override.trim() : adapter.defaultBinary;
}

function versionDetail(binary, raw) {
  const line = String(raw ?? "").split(/\r?\n/)[0].trim();
  const name = binary.split(/[\\/]/).pop();
  return line.toLowerCase().startsWith(name.toLowerCase()) ? line : `${name} ${line}`.trim();
}

export function checkBinary(adapter, { cwd, env = process.env } = {}) {
  const binary = resolveBinary(adapter, env);
  const status = binaryAvailable(binary, ["--version"], { cwd, env });
  return status.available
    ? { available: true, detail: versionDetail(binary, status.detail) }
    : { available: false, detail: `${binary}: ${status.detail}` };
}

export function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

const VERIFY_PATTERN =
  /\b(test|tests|lint|build|typecheck|check|verify|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|tsc|eslint|ruff)\b/i;

/** Maps a tool name + arguments to a progress line and job phase. */
export function describeTool(toolName, args = {}, options = {}) {
  const name = String(toolName ?? "tool");
  const lower = name.toLowerCase();
  const command = args.command ?? args.CommandLine ?? args.cmd ?? null;
  const target = args.path ?? args.file_path ?? args.AbsolutePath ?? args.TargetFile ?? args.pattern ?? args.Query ?? null;

  if (command) {
    return {
      message: `Running command: ${shorten(command, 80)}`,
      phase: VERIFY_PATTERN.test(String(command)) ? "verifying" : options.review ? "reviewing" : "running"
    };
  }
  if (/(edit|write|replace|patch|create)/.test(lower)) {
    return { message: `Editing ${shorten(target ?? name, 80)}`, phase: "editing" };
  }
  return {
    message: target ? `${name}: ${shorten(target, 80)}` : `Calling ${name}`,
    phase: options.review ? "reviewing" : "investigating"
  };
}

export function emitProgress(emit, message, phase = null, extra = {}) {
  if (!emit) {
    return;
  }
  emit({ message, phase, ...extra });
}

export function firstLine(text) {
  return (
    String(text ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

// Credential and tool-config locations under the home directory. Read-only runs deny reads
// there, so a prompt-injected reviewer cannot quote secrets back in its answer.
export const SENSITIVE_HOME_PATHS = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".config",
  ".local/share",
  ".netrc",
  ".git-credentials",
  ".docker",
  ".kube",
  ".npmrc",
  ".yarnrc",
  ".pypirc",
  ".gem/credentials",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".m2/settings.xml",
  ".gradle/gradle.properties",
  ".terraform.d",
  ".password-store",
  ".gemini",
  ".codex",
  ".claude",
  ".pi",
  ".devin",
  ".antigravity",
  ".bash_history",
  ".zsh_history",
  ".python_history",
  ".psql_history",
  ".mysql_history",
  "Library/Keychains",
  "Library/Application Support",
  "Library/Cookies",
  "AppData"
];

/**
 * Absolute sensitive paths for a read-only run. An entry that contains the repository (a
 * repo kept under ~/.config, say) is left out, or the reviewer could not read the repo.
 */
export function sensitiveReadPaths({ home, repoRoot = null, pathImpl = path } = {}) {
  if (!home) {
    return [];
  }
  const root = repoRoot ? pathImpl.resolve(repoRoot) : null;
  return SENSITIVE_HOME_PATHS.map((entry) => pathImpl.join(home, ...entry.split("/"))).filter((candidate) => {
    if (!root) {
      return true;
    }
    const relative = pathImpl.relative(candidate, root);
    return relative.startsWith("..") || pathImpl.isAbsolute(relative);
  });
}

/**
 * Deny-only confinement for CLIs whose rules cannot say "only under X" (an allow cannot
 * beat a broader ask or deny): for every ancestor of the kept paths, list its entries and
 * return each one that is not on the way to a kept path. Denying those (and everything
 * under them) leaves the kept trees readable and everything that exists elsewhere denied.
 */
export function confineReadPaths(keepPaths, { fsImpl = fs, pathImpl = path, maxEntries = 4000 } = {}) {
  const keeps = [...new Set(keepPaths.filter(Boolean).map((entry) => pathImpl.resolve(entry)))];
  if (keeps.length === 0) {
    return [];
  }
  const onPath = new Set();
  const ancestors = new Set();
  for (const keep of keeps) {
    onPath.add(keep);
    let current = keep;
    while (pathImpl.dirname(current) !== current) {
      current = pathImpl.dirname(current);
      onPath.add(current);
      ancestors.add(current);
    }
  }
  const denied = [];
  for (const ancestor of [...ancestors].sort()) {
    if (keeps.some((keep) => ancestor === keep || isWithin(ancestor, keep, pathImpl))) {
      continue; // Inside a kept tree: everything below stays readable.
    }
    let entries = [];
    try {
      entries = fsImpl.readdirSync(ancestor);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = pathImpl.join(ancestor, entry);
      if (onPath.has(candidate)) {
        continue;
      }
      // A symlink (macOS /tmp -> /private/tmp) whose target leads to a kept path: CLIs
      // canonicalise rule paths, so denying it would deny the repository itself.
      let real = candidate;
      try {
        real = fsImpl.realpathSync(candidate);
      } catch {
        real = candidate;
      }
      if (real !== candidate && (onPath.has(real) || keeps.some((keep) => isWithin(real, keep, pathImpl)))) {
        continue;
      }
      denied.push(candidate);
    }
    if (denied.length > maxEntries) {
      throw new Error(`Too many paths to confine reads (${denied.length}).`);
    }
  }
  return denied;
}

function isWithin(target, root, pathImpl) {
  const relative = pathImpl.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !pathImpl.isAbsolute(relative);
}
