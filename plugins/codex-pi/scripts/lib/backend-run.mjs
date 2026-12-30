import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { resolveBinary } from "./backends/common.mjs";
import { resolveRunTimeoutMs, runBackendProcess, terminationHooks } from "./runner.mjs";

/**
 * Runs one turn of `adapter` and returns its RunOutcome plus process diagnostics.
 * Every run gets a private temp dir (prompt/export files) that is removed afterwards.
 */
export async function runBackendTurn(adapter, request, options = {}) {
  const env = options.env ?? process.env;
  const onProgress = options.onProgress ?? null;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `${adapter.id}-run-`));
  // A forwarded signal exits the companion without unwinding this async frame.
  const cleanup = () => fs.rmSync(workDir, { recursive: true, force: true });
  terminationHooks.add(cleanup);
  try {
    const built = adapter.buildRun({ ...request, workDir, env });
    const { args, stdin, context } = built;
    // Adapters may add variables for the child only (pi's read guard roots).
    const childEnv = built.env ? { ...env, ...built.env } : env;
    const parser = adapter.createParser(context);
    const binary = resolveBinary(adapter, env);
    onProgress?.({ message: `Starting ${adapter.displayName}${request.write ? " (write-capable)" : " (read-only)"}.`, phase: "starting" });

    const processResult = await runBackendProcess({
      command: binary,
      args,
      cwd: request.cwd,
      env: childEnv,
      stdin,
      timeoutMs: resolveRunTimeoutMs(env, options.timeoutMs),
      onLine: (line) => parser.onLine(line, onProgress),
      onSpawn: (pid) => onProgress?.({
        message: `${binary} started (pid ${pid}).`,
        childPid: pid,
        // Some CLIs (Devin --print) emit nothing until the final response.
        phase: request.phase ?? "running"
      }),
      spawnImpl: options.spawnImpl,
      signal: options.signal ?? null,
      forwardSignals: options.forwardSignals ?? true
    });

    const debugDir = env.REVIEW_PLUGIN_DEBUG_DIR;
    if (debugDir) {
      fs.mkdirSync(debugDir, { recursive: true });
      const stem = path.join(debugDir, `${adapter.id}-${Date.now()}`);
      fs.writeFileSync(`${stem}.argv.json`, JSON.stringify([binary, ...args], null, 2));
      fs.writeFileSync(`${stem}.stdout`, processResult.stdout);
      fs.writeFileSync(`${stem}.stderr`, processResult.stderr);
    }
    let outcome = parser.finish(processResult);
    if (processResult.aborted) {
      outcome = { ...outcome, ok: false, cancelled: true, error: `${adapter.displayName} run was cancelled.` };
    }
    if (outcome.sessionId) {
      onProgress?.({ message: "", threadId: outcome.sessionId });
    }
    return {
      ...outcome,
      exitCode: processResult.exitCode,
      stderr: processResult.stderr,
      argv: [binary, ...args]
    };
  } finally {
    terminationHooks.delete(cleanup);
    cleanup();
  }
}
