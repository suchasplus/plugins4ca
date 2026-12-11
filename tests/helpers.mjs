import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FAKE_CLI = path.join(REPO_ROOT, "tests", "fixtures", "fake-cli.mjs");
fs.chmodSync(FAKE_CLI, 0o755);

export const BACKENDS = ["pi", "agy", "devin"];

export function pluginScript(id, script = "companion.mjs") {
  return path.join(REPO_ROOT, "plugins", `cc-${id}`, "scripts", script);
}

export function pluginLib(id, lib) {
  return path.join(REPO_ROOT, "plugins", `cc-${id}`, "scripts", "lib", lib);
}

export function makeTempDir(prefix = "p4r-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** Creates a repo with one commit and an uncommitted change to bank.py. */
export function makeRepo({ dirty = true } = {}) {
  const dir = makeTempDir("p4r-repo-");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(dir, "bank.py"), "class Account:\n    pass\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  if (dirty) {
    fs.writeFileSync(path.join(dir, "bank.py"), "class Account:\n    def transfer(self, other, amount):\n        other.balance += amount\n");
  }
  return dir;
}

/** Env for running a plugin against the fake CLI with isolated state. */
export function fakeEnv(id, extra = {}) {
  const dataDir = makeTempDir(`p4r-data-${id}-`);
  const log = path.join(dataDir, "fake.log");
  const base = { ...process.env };
  delete base.CLAUDE_PLUGIN_DATA;
  delete base[`${id.toUpperCase()}_COMPANION_SESSION_ID`];
  delete base[`${id.toUpperCase()}_PLUGIN_TRANSCRIPT`];
  const env = {
    ...base,
    FAKE_CLI_KIND: id,
    FAKE_LOG: log,
    FAKE_COUNTER: path.join(dataDir, "counter"),
    [`${id.toUpperCase()}_PLUGIN_BINARY`]: FAKE_CLI,
    [`${id.toUpperCase()}_PLUGIN_DATA`]: dataDir,
    PI_CODING_AGENT_DIR: path.join(dataDir, "pi-agent"),
    // Transfer tests write their own transcripts; never fall back to the real ~/.claude.
    CLAUDE_CONFIG_DIR: path.join(dataDir, "claude"),
    ...extra
  };
  fs.mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ defaultProvider: "fakeprov", defaultModel: "fake-1" }));
  return { env, dataDir, log };
}

export function readLog(log) {
  if (!fs.existsSync(log)) {
    return [];
  }
  return fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function runCompanion(id, args, { cwd, env, input } = {}) {
  const result = spawnSync(process.execPath, [pluginScript(id), ...args], { cwd, env, encoding: "utf8", input, timeout: 60000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function runCompanionJson(id, args, options) {
  const result = runCompanion(id, [...args, "--json"], options);
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return { ...result, json };
}

export function spawnCompanion(id, args, { cwd, env }) {
  return spawn(process.execPath, [pluginScript(id), ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
}

export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("waitFor timed out");
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
