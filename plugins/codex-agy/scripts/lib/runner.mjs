import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { terminateProcessTree } from "./process.mjs";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 3000;
export const DEFAULT_RUN_TIMEOUT_MS = 45 * 60 * 1000;

function appendCapped(buffer, chunk) {
  if (buffer.length >= MAX_CAPTURE_BYTES) {
    return buffer;
  }
  const next = buffer + chunk;
  return next.length > MAX_CAPTURE_BYTES ? next.slice(0, MAX_CAPTURE_BYTES) : next;
}

const winPath = path.win32;
const WINDOWS_SHIM = /\.(cmd|bat)$/i;
// Characters cmd.exe treats literally inside double quotes (no " % ^ & | < > ! or newlines).
const SAFE_SHIM_ARG = /^[\w\-.:\\/=@+, ]*$/;

/** Finds the file Windows would run for `command` (PATH + PATHEXT), or null. */
export function resolveWindowsCommand(command, env = process.env, exists = fs.existsSync) {
  const exts = String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasExt = /\.[^\\/]+$/.test(command);
  const candidates = (dir) => (hasExt ? [winPath.join(dir, command)] : exts.map((ext) => winPath.join(dir, `${command}${ext.toLowerCase()}`)));
  if (/[\\/]/.test(command)) {
    return candidates(winPath.dirname(command)).map((file) => (hasExt ? command : winPath.join(winPath.dirname(command), winPath.basename(file)))).find((file) => exists(file)) ?? null;
  }
  for (const dir of String(env.PATH || env.Path || "").split(";").filter(Boolean)) {
    const found = candidates(dir).find((file) => exists(file));
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * How to spawn `command` on this platform. npm-installed CLIs are `.cmd` shims on Windows,
 * which Node can only start through a shell; that is allowed only when every argument is
 * made of characters cmd.exe treats literally. Prompts never travel in argv (they go via
 * stdin or a file), so this only rejects exotic model names or paths.
 */
export function planSpawn(command, args, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  if (platform !== "win32") {
    return { command, args, shell: false };
  }
  const resolved = resolveWindowsCommand(command, env, exists);
  if (!resolved || !WINDOWS_SHIM.test(resolved)) {
    return { command: resolved ?? command, args, shell: false };
  }
  const unsafe = args.find((arg) => !SAFE_SHIM_ARG.test(String(arg)));
  if (unsafe !== undefined) {
    throw new Error(
      `Refusing to pass ${JSON.stringify(String(unsafe))} to ${winPath.basename(resolved)} through cmd.exe. Use a simpler value or point the *_PLUGIN_BINARY env var at the CLI's .exe/.js entry.`
    );
  }
  return { command: `"${resolved}"`, args: args.map((arg) => (/[ ]/.test(String(arg)) || String(arg) === "" ? `"${arg}"` : String(arg))), shell: true };
}

/** True while any process in the group led by `pid` exists (POSIX), or the pid itself (Windows). */
export function processGroupAlive(pid, killImpl = process.kill.bind(process), platform = process.platform) {
  try {
    killImpl(platform === "win32" ? pid : -pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Synchronous callbacks run when this process is terminated by a forwarded SIGINT/SIGTERM,
 * just before it exits (after the CLI's process group is gone). Job tracking uses this to
 * record a final state, since the normal completion path never runs.
 */
export const terminationHooks = new Set();

function runTerminationHooks(signal) {
  for (const hook of terminationHooks) {
    try {
      hook(signal);
    } catch {
      // Best effort: never block process exit.
    }
  }
}

export function resolveRunTimeoutMs(env = process.env, override = null) {
  const raw = override ?? env.REVIEW_PLUGIN_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RUN_TIMEOUT_MS;
}

/**
 * Runs one backend CLI turn.
 *
 * The child is spawned `detached` so it leads its own process group: cancelling a job
 * can then signal the whole tree (the CLI plus any shell commands it started), and the
 * companion forwards SIGTERM/SIGINT to that group so a killed companion never orphans it.
 */
export function runBackendProcess({
  command,
  args = [],
  cwd,
  env = process.env,
  stdin = null,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  onLine = null,
  onSpawn = null,
  spawnImpl = spawn,
  signal = null,
  forwardSignals = true
}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let pending = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killStartedAt = null;
    let killTimer = null;

    let child;
    try {
      const plan = planSpawn(command, args, { env });
      child = spawnImpl(plan.command, plan.args, {
        cwd,
        env,
        shell: plan.shell,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      resolve({ exitCode: null, signal: null, stdout, stderr, timedOut, aborted, spawnError: error });
      return;
    }

    const killChild = (signal = "SIGTERM") => {
      if (child.pid) {
        try {
          terminateProcessTree(child.pid, { signal });
        } catch {
          // Best effort.
        }
      }
    };

    let forwarding = false;
    const forwardSignal = (signal) => {
      if (forwarding) {
        return;
      }
      forwarding = true;
      process.exitCode = 130;
      process.removeListener("SIGTERM", forwardSignal);
      process.removeListener("SIGINT", forwardSignal);
      // Stay alive until the CLI's process group is gone: a cancelled write task must not
      // keep editing after the job shows as cancelled. Escalate to SIGKILL after the grace.
      killChild("SIGTERM");
      const pid = child.pid;
      const startedAt = Date.now();
      const exitSelf = () => {
        runTerminationHooks(signal);
        process.kill(process.pid, signal);
      };
      const poll = setInterval(() => {
        if (!pid || !processGroupAlive(pid)) {
          clearInterval(poll);
          exitSelf();
        } else if (Date.now() - startedAt >= KILL_GRACE_MS) {
          killChild("SIGKILL");
          clearInterval(poll);
          setTimeout(exitSelf, 100);
        }
      }, 50);
    };
    // A standalone companion forwards its own termination to the CLI's group. An embedding
    // host (the pi extension) must not: SIGINT belongs to the host, which cancels via `signal`.
    if (forwardSignals) {
      process.once("SIGTERM", forwardSignal);
      process.once("SIGINT", forwardSignal);
    }

    const onAbort = () => {
      aborted = true;
      killStartedAt ??= Date.now();
      killChild("SIGTERM");
      killTimer = setTimeout(() => killChild("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killStartedAt ??= Date.now();
      killChild("SIGTERM");
      killTimer = setTimeout(() => killChild("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    // After a cancel or timeout, the CLI leader may exit on SIGTERM while a child that
    // ignores it (and holds no pipe) lives on. Resolve only once the whole group is gone,
    // escalating to SIGKILL when the grace period runs out.
    const waitForGroupExit = (done) => {
      const pid = child.pid;
      if (!pid || process.platform === "win32" || !processGroupAlive(pid)) {
        done();
        return;
      }
      const poll = setInterval(() => {
        if (!processGroupAlive(pid)) {
          clearInterval(poll);
          done();
        } else if (Date.now() - (killStartedAt ?? Date.now()) >= KILL_GRACE_MS) {
          killChild("SIGKILL");
          clearInterval(poll);
          setTimeout(done, 100);
        }
      }, 50);
    };

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (forwarding) {
        // This process is being terminated: do no further work (no job-state writes that
        // could race the cancel); the signal handler exits once the group is gone.
        clearTimeout(timer);
        return;
      }
      clearTimeout(timer);
      const complete = () => {
        if (killTimer) {
          clearTimeout(killTimer);
        }
        process.removeListener("SIGTERM", forwardSignal);
        process.removeListener("SIGINT", forwardSignal);
        signal?.removeEventListener("abort", onAbort);
        if (pending.trim() && onLine) {
          onLine(pending);
        }
        pending = "";
        resolve({ stdout, stderr, timedOut, aborted, ...result });
      };
      if (timedOut || aborted) {
        waitForGroupExit(complete);
      } else {
        complete();
      }
    };

    child.on("error", (error) => finish({ exitCode: null, signal: null, spawnError: error }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal: signal ?? null, spawnError: null }));

    if (child.pid) {
      onSpawn?.(child.pid);
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = appendCapped(stdout, chunk);
      if (!onLine) {
        return;
      }
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.trim()) {
          try {
            onLine(line);
          } catch {
            // A bad progress line must never kill the run.
          }
        }
        newline = pending.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.stdin.on("error", () => {});
    if (stdin != null) {
      child.stdin.end(String(stdin));
    } else {
      child.stdin.end();
    }
  });
}
