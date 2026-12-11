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
 *   buildRun(request) -> { args, stdin, context }
 *       request: { prompt, write, ephemeral, model, effort, resumeSessionId,
 *                  schemaPath, cwd, workDir, env }
 *   createParser(context) -> { onLine(line, emit), finish(processResult) -> RunOutcome }
 *       RunOutcome: { ok, sessionId, finalMessage, structured, usage, touchedFiles, error }
 *   resumeCommand(sessionId) -> string
 * }
 */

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
