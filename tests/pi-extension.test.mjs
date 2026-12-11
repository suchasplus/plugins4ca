import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { fakeEnv, git, makeRepo, makeTempDir, readLog, REPO_ROOT, waitFor } from "./helpers.mjs";

const EXTENSION = path.join(REPO_ROOT, "pi-packages", "pi-devin", "extensions", "index.mjs");
const ext = await import(EXTENSION);

/** Minimal stand-in for pi's ExtensionAPI: records registrations and messages. */
function fakePi() {
  const pi = {
    commands: new Map(),
    tools: new Map(),
    handlers: {},
    messages: [],
    entries: [],
    registerCommand(name, options) {
      pi.commands.set(name, options);
    },
    registerTool(tool) {
      pi.tools.set(tool.name, tool);
    },
    on(event, handler) {
      (pi.handlers[event] ??= []).push(handler);
    },
    sendMessage(message, options) {
      pi.messages.push({ ...message, options });
    },
    appendEntry(customType, data) {
      pi.entries.push({ type: "custom", customType, data });
    }
  };
  return pi;
}

function fakeCtx(cwd, { hasUI = true, confirm = true, entries = [] } = {}) {
  const ctx = {
    cwd,
    hasUI,
    mode: hasUI ? "tui" : "print",
    notes: [],
    statuses: [],
    confirms: 0,
    sessionManager: { getEntries: () => entries },
    inputHandlers: new Set(),
    ui: {
      onTerminalInput: (handler) => {
        ctx.inputHandlers.add(handler);
        return () => ctx.inputHandlers.delete(handler);
      },
      notify: (message, level) => ctx.notes.push({ message, level }),
      setStatus: (_key, value) => ctx.statuses.push(value),
      confirm: async () => {
        ctx.confirms += 1;
        return confirm;
      }
    }
  };
  return ctx;
}

function setup(extraEnv = {}) {
  const { env, log, dataDir } = fakeEnv("devin", extraEnv);
  const settings = ext.createSettingsStore(path.join(dataDir, "devin-review.json"));
  const pi = fakePi();
  ext.createExtension({ env, settings })(pi);
  return { pi, env, log, settings };
}

function argvOf(log, index = -1) {
  const records = readLog(log);
  return records.at(index).argv;
}

test("registers devin commands and model tools", () => {
  const { pi } = setup();
  assert.deepEqual(
    [...pi.commands.keys()].sort(),
    ["devin-adversarial-review", "devin-cancel", "devin-review", "devin-setup", "devin-status", "devin-task"]
  );
  assert.deepEqual([...pi.tools.keys()].sort(), ["devin_review", "devin_task"]);
  for (const tool of pi.tools.values()) {
    assert.equal(tool.parameters.type, "object");
    assert.ok(tool.promptGuidelines.every((line) => line.includes(tool.name)), "guidelines must name their tool");
  }
});

test("/devin-review --wait runs read-only and posts the review without starting a turn", async () => {
  const repo = makeRepo();
  const before = git(repo, ["status", "--porcelain"]);
  const { pi, log } = setup();
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-review").handler("--wait check money flow", ctx);

  const argv = argvOf(log);
  assert.ok(argv.includes("normal"), "read-only permission mode");
  assert.ok(!argv.includes("autonomous") && !argv.includes("--sandbox"));
  assert.ok(argv.includes("in-process"));
  assert.match(readLog(log).at(-1).input, /check money flow/);

  assert.equal(pi.messages.length, 1);
  const [message] = pi.messages;
  assert.equal(message.customType, "devin-review");
  assert.equal(message.options.triggerTurn, false);
  assert.match(message.content, /transfer mutates recipient first/);
  assert.equal(message.details.verdict, "needs-attention");
  assert.equal(message.details.findings.length, 1);
  assert.equal(git(repo, ["status", "--porcelain"]), before);
  assert.equal(ctx.statuses.at(-1), undefined, "status cleared when done");
});

test("review commands run in the background, show progress and report via /devin-status", async () => {
  const repo = makeRepo();
  const { pi } = setup();
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-adversarial-review").handler("", ctx);
  assert.match(ctx.notes[0].message, /started as devin-1/);
  assert.ok(ctx.statuses.some((value) => typeof value === "string" && value.startsWith("Devin adversarial review")));

  await waitFor(() => pi.messages.length === 1);
  assert.match(pi.messages[0].content, /Devin Adversarial Review/);

  await pi.commands.get("devin-status").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /devin-1\s+completed\s+adversarial review/);
});

test("/devin-cancel stops the newest running job", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_MODE: "sleep" });
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-review").handler("", ctx);
  await waitFor(() => readLog(log).length === 1);
  await pi.commands.get("devin-cancel").handler("", ctx);
  await waitFor(() => pi.messages.length === 1);
  assert.match(pi.messages[0].content, /cancelled/i);

  await pi.commands.get("devin-status").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /devin-1\s+cancelled/);

  await pi.commands.get("devin-cancel").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /No running Devin job/);
});

test("untrusted workspace: error points at /devin-setup, which opts the repo in", async () => {
  const repo = makeRepo();
  const { pi, log, settings } = setup({ FAKE_MODE: "untrusted" });
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-review").handler("--wait", ctx);
  assert.match(pi.messages[0].content, /\/devin-setup --trust-workspace/);

  await pi.commands.get("devin-setup").handler("--trust-workspace", ctx);
  const root = fs.realpathSync(repo);
  assert.ok(settings.isTrusted(root) || settings.isTrusted(repo));
  assert.match(ctx.notes.at(-1).message, /Trusted .* for Devin/);
  assert.match(ctx.notes.at(-1).message, /Login: ok/);

  await pi.commands.get("devin-review").handler("--wait", ctx);
  const argv = argvOf(log);
  assert.equal(argv[argv.indexOf("--respect-workspace-trust") + 1], "false");
  assert.equal(pi.messages[1].details.verdict, "needs-attention");

  await pi.commands.get("devin-setup").handler("--untrust-workspace", ctx);
  assert.ok(!settings.isTrusted(root) && !settings.isTrusted(repo));
});

test("/devin-setup reports a missing CLI and a bad login", async () => {
  const repo = makeRepo();
  const missing = setup({ DEVIN_PLUGIN_BINARY: path.join(makeTempDir(), "no-such-devin") });
  const ctx = fakeCtx(repo);
  await missing.pi.commands.get("devin-setup").handler("", ctx);
  assert.equal(ctx.notes.at(-1).level, "error");
  assert.match(ctx.notes.at(-1).message, /CLI: missing/);

  const badauth = setup({ FAKE_MODE: "badauth" });
  const ctx2 = fakeCtx(repo);
  await badauth.pi.commands.get("devin-setup").handler("", ctx2);
  assert.match(ctx2.notes.at(-1).message, /Login: not ready/);
  assert.match(ctx2.notes.at(-1).message, /devin auth login/);
});

test("headless argument errors go to stderr and the session, not into the void", async () => {
  const repo = makeRepo();
  const { pi } = setup();
  const ctx = fakeCtx(repo, { hasUI: false });
  const written = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).startsWith("[devin]")) {
      written.push(String(chunk));
      return true;
    }
    return original(chunk, ...rest);
  };
  try {
    await pi.commands.get("devin-review").handler("--scope staged", ctx);
  } finally {
    process.stderr.write = original;
  }
  assert.match(written.join(""), /\[devin\] --scope must be/);
  assert.equal(pi.messages.at(-1).customType, "devin-error");
  assert.match(pi.messages.at(-1).content, /--scope must be/);
  assert.equal(pi.messages.at(-1).options.triggerTurn, false);
});

test("argument errors are reported, not thrown", async () => {
  const repo = makeRepo();
  const { pi } = setup();
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-review").handler("--scope everything", ctx);
  assert.match(ctx.notes.at(-1).message, /--scope must be/);
  await pi.commands.get("devin-review").handler("--wait --effort high", ctx);
  assert.match(pi.messages.at(-1).content, /--effort is not supported by Devin/);
});

test("devin_task tool is read-only by default and resumes the previous session", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_RESPONSES: JSON.stringify(["Root cause: transfer order.", "Continued."]) });
  const tool = pi.tools.get("devin_task");
  const ctx = fakeCtx(repo);
  const updates = [];
  const first = await tool.execute("call-1", { prompt: "why does transfer lose money?" }, undefined, (u) => updates.push(u), ctx);
  assert.equal(first.isError, false);
  assert.match(first.content[0].text, /Root cause: transfer order/);
  assert.match(first.content[0].text, /devin --resume devin-session-1/);
  assert.ok(argvOf(log).includes("normal"));
  assert.match(readLog(log)[0].input, /<run_constraints>\nThis is a read-only run\./);
  assert.match(first.content[0].text, /Rerun with --write to let it apply changes/);
  assert.ok(updates.length > 0);
  assert.deepEqual(pi.entries.at(-1).data.sessionId, "devin-session-1");

  const second = await tool.execute("call-2", { prompt: "", resume: true }, undefined, undefined, ctx);
  assert.match(second.content[0].text, /Continued/);
  const argv = argvOf(log);
  assert.equal(argv[argv.indexOf("--resume") + 1], "devin-session-1");
});

test("devin_task write needs the user's confirmation", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_RESPONSES: JSON.stringify(["Fixed."]) });
  const tool = pi.tools.get("devin_task");

  await assert.rejects(tool.execute("c", { prompt: "fix", write: true }, undefined, undefined, fakeCtx(repo, { hasUI: false })), /did not approve/);
  const denied = fakeCtx(repo, { confirm: false });
  await assert.rejects(tool.execute("c", { prompt: "fix", write: true }, undefined, undefined, denied), /did not approve/);
  assert.equal(denied.confirms, 1);
  assert.equal(readLog(log).length, 0, "CLI never started without approval");

  const result = await tool.execute("c", { prompt: "fix", write: true }, undefined, undefined, fakeCtx(repo));
  assert.match(result.content[0].text, /Task \(write-capable\)/);
  assert.doesNotMatch(result.content[0].text, /Read-only run/);
  assert.doesNotMatch(readLog(log)[0].input, /run_constraints/);
  const argv = argvOf(log);
  assert.ok(argv.includes("autonomous") && argv.includes("--sandbox"));
});

test("devin_review tool returns findings and honours the abort signal", async () => {
  const repo = makeRepo();
  const ok = setup();
  const result = await ok.pi.tools.get("devin_review").execute("c", { kind: "adversarial", focus: "races" }, undefined, undefined, fakeCtx(repo));
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Adversarial Review/);
  assert.equal(result.details.kind, "adversarial");

  const slow = setup({ FAKE_MODE: "sleep" });
  const controller = new AbortController();
  const pending = slow.pi.tools.get("devin_review").execute("c", {}, controller.signal, undefined, fakeCtx(repo));
  await waitFor(() => readLog(slow.log).length === 1);
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.details.verdict, null);
  assert.match(cancelled.content[0].text, /cancelled/i);
});

test("tool errors are thrown to pi and the job is marked failed", async () => {
  const notRepo = makeTempDir();
  const { pi } = setup();
  const ctx = fakeCtx(notRepo);
  await assert.rejects(pi.tools.get("devin_review").execute("c", {}, undefined, undefined, ctx), /git/i);
  await pi.commands.get("devin-status").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /devin-1\s+failed/);
});

test("a second write task is refused while one is running", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_MODE: "sleep" });
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-task").handler("--write fix it", ctx);
  await waitFor(() => readLog(log).length === 1);
  await pi.commands.get("devin-task").handler("--write also this", ctx);
  assert.match(ctx.notes.at(-1).message, /already running/);
  await pi.commands.get("devin-cancel").handler("devin-1", ctx);
  await waitFor(() => pi.messages.length === 1);
});

test("the devin_task tool cannot start a second write task, even after the user approves", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_MODE: "sleep" });
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-task").handler("--write fix it", ctx);
  await waitFor(() => readLog(log).length === 1);
  await assert.rejects(pi.tools.get("devin_task").execute("c", { prompt: "also", write: true }, undefined, undefined, ctx), /already running/);
  assert.equal(ctx.confirms, 0, "no pointless approval prompt");

  // A write job that starts while the confirmation dialog is open is caught afterwards.
  const second = setup({ FAKE_MODE: "sleep" });
  const slowCtx = fakeCtx(repo);
  let release;
  slowCtx.ui.confirm = () => new Promise((resolve) => (release = resolve));
  const pending = second.pi.tools.get("devin_task").execute("c", { prompt: "tool write", write: true }, undefined, undefined, slowCtx);
  await waitFor(() => release);
  await second.pi.commands.get("devin-task").handler("--write command write", slowCtx);
  await waitFor(() => readLog(second.log).length === 1);
  release(true);
  await assert.rejects(pending, /already running/);
  assert.equal(readLog(second.log).length, 1, "only one write task ever ran");
  await pi.commands.get("devin-cancel").handler("", ctx);
  await second.pi.commands.get("devin-cancel").handler("", slowCtx);
  await waitFor(() => pi.messages.length === 1 && second.pi.messages.length === 1);
});

test("/devin-task --resume without an earlier task fails cleanly", async () => {
  const repo = makeRepo();
  const { pi } = setup();
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-task").handler("--resume --wait", ctx);
  assert.match(pi.messages[0].content, /No earlier Devin task/);
  assert.equal(pi.messages[0].details.error.includes("--resume"), true);
});

test("session_start restores task sessions; session_shutdown aborts running jobs", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_MODE: "sleep" });
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  const ctx = fakeCtx(repo, { entries: [{ type: "custom", customType: "devin-task-session", data: { root, sessionId: "older-session" } }] });
  for (const handler of pi.handlers.session_start) {
    handler({}, ctx);
  }
  await pi.commands.get("devin-task").handler("--resume", ctx);
  await waitFor(() => readLog(log).length === 1);
  const argv = argvOf(log);
  assert.equal(argv[argv.indexOf("--resume") + 1], "older-session");

  for (const handler of pi.handlers.session_shutdown) {
    handler({ reason: "quit" }, ctx);
  }
  // The job is cancelled, but its result is not posted into whatever session comes next.
  const fresh = fakeCtx(repo);
  await waitFor(async () => {
    await pi.commands.get("devin-status").handler("", fresh);
    return /devin-1\s+cancelled/.test(fresh.notes.at(-1).message);
  });
  assert.equal(pi.messages.length, 0);
});

test("a new pi session forgets the previous session's resume target and ignores its late results", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_RESPONSES: JSON.stringify(["first task done"]) });
  const ctx = fakeCtx(repo);
  for (const handler of pi.handlers.session_start) {
    handler({}, ctx);
  }
  await pi.commands.get("devin-task").handler("--wait investigate", ctx);
  assert.equal(pi.messages.length, 1);

  // Switch sessions (shutdown + start) in the same pi process: no task records in the new one.
  for (const handler of pi.handlers.session_shutdown) {
    handler({ reason: "new" }, ctx);
  }
  const next = fakeCtx(repo, { entries: [] });
  for (const handler of pi.handlers.session_start) {
    handler({}, next);
  }
  await pi.commands.get("devin-task").handler("--resume --wait", next);
  assert.match(pi.messages.at(-1).content, /No earlier Devin task/);
  assert.equal(readLog(log).length, 1, "nothing resumed the old session");
});

test("resume targets follow the current branch of the pi session tree", async () => {
  const repo = makeRepo();
  const { pi, log } = setup();
  const root = git(repo, ["rev-parse", "--show-toplevel"]).trim();
  const onBranch = { type: "custom", customType: "devin-task-session", data: { root, sessionId: "current-branch-session" } };
  const abandoned = { type: "custom", customType: "devin-task-session", data: { root, sessionId: "abandoned-branch-session" } };
  let branch = [onBranch];
  const ctx = fakeCtx(repo);
  ctx.sessionManager = { getEntries: () => [onBranch, abandoned], getBranch: () => branch };
  for (const handler of pi.handlers.session_start) {
    handler({}, ctx);
  }
  await pi.commands.get("devin-task").handler("--resume --wait", ctx);
  let argv = argvOf(log);
  assert.equal(argv[argv.indexOf("--resume") + 1], "current-branch-session");

  branch = [abandoned];
  for (const handler of pi.handlers.session_tree) {
    handler({ newLeafId: "x", oldLeafId: "y" }, ctx);
  }
  await pi.commands.get("devin-task").handler("--resume --wait", ctx);
  argv = argvOf(log);
  assert.equal(argv[argv.indexOf("--resume") + 1], "abandoned-branch-session");
});

test("a background job from another branch never posts into, or sets resume targets for, the new branch", async () => {
  const repo = makeRepo();
  const { pi, log, env } = setup({ FAKE_MODE: "sleep" });
  const ctx = fakeCtx(repo);
  ctx.sessionManager = { getBranch: () => [] };
  for (const handler of pi.handlers.session_start) {
    handler({}, ctx);
  }
  await pi.commands.get("devin-task").handler("long investigation", ctx);
  await waitFor(() => readLog(log).length === 1);
  for (const handler of pi.handlers.session_tree) {
    handler({ newLeafId: "other", oldLeafId: "here" }, ctx);
  }
  // Let the old job finish: kill the sleeping fake CLI by cancelling the job.
  await pi.commands.get("devin-cancel").handler("", ctx);
  await waitFor(() => ctx.notes.some((note) => /after you switched pi session or branch/.test(note.message)));
  assert.equal(pi.messages.length, 0, "old-branch result not posted");
  assert.equal(pi.entries.length, 0, "no resume record appended to the new branch");
  await pi.commands.get("devin-task").handler("--resume --wait", ctx);
  assert.match(pi.messages.at(-1).content, /No earlier Devin task/);
  assert.ok(env);
});

test("session_shutdown waits until running jobs have terminated", async () => {
  const repo = makeRepo();
  const { pi, log } = setup({ FAKE_MODE: "sleep" });
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-review").handler("", ctx);
  await waitFor(() => readLog(log).length === 1);
  let statusAfter = null;
  for (const handler of pi.handlers.session_shutdown) {
    await handler({ reason: "quit" }, ctx);
  }
  const fresh = fakeCtx(repo);
  await pi.commands.get("devin-status").handler("", fresh);
  statusAfter = fresh.notes.at(-1).message;
  assert.match(statusAfter, /devin-1\s+cancelled/, "the job had finished terminating when shutdown returned");

  // With nothing running, shutdown returns immediately.
  const idle = setup();
  const started = Date.now();
  for (const handler of idle.pi.handlers.session_shutdown) {
    await handler({ reason: "quit" }, ctx);
  }
  assert.ok(Date.now() - started < 500);
});

test("a tool call whose signal is already aborted never starts the CLI", async () => {
  const repo = makeRepo();
  const { pi, log } = setup();
  const controller = new AbortController();
  controller.abort();
  const ctx = fakeCtx(repo);
  await assert.rejects(pi.tools.get("devin_review").execute("c", {}, controller.signal, undefined, ctx), /cancelled before it started/);
  await assert.rejects(pi.tools.get("devin_task").execute("c", { prompt: "x" }, controller.signal, undefined, ctx), /cancelled before it started/);
  assert.equal(readLog(log).length, 0);
  await pi.commands.get("devin-status").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /cancelled/);
});

test("print mode waits and writes the result to stdout", async () => {
  const repo = makeRepo();
  const { pi } = setup();
  const ctx = fakeCtx(repo, { hasUI: false });
  const written = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (String(chunk).includes("Devin Review")) {
      written.push(String(chunk));
      return true;
    }
    return original(chunk, ...rest);
  };
  try {
    await pi.commands.get("devin-review").handler("", ctx);
  } finally {
    process.stdout.write = original;
  }
  assert.equal(pi.messages.length, 1);
  assert.equal(written.length, 1);
});

test("helpers: argument parsing, effort, truncation, settings store", () => {
  assert.deepEqual(ext.parseReviewArgs("--base main --scope branch --model swe-2 focus on races"), {
    base: "main",
    scope: "branch",
    model: "swe-2",
    effort: null,
    wait: false,
    focusText: "focus on races"
  });
  assert.deepEqual(ext.parseTaskArgs("--write --resume --wait do it"), {
    write: true,
    resume: true,
    wait: true,
    model: null,
    effort: null,
    prompt: "do it"
  });
  const withEffort = { displayName: "X", effortValues: ["low", "high"], effortFlagHint: "" };
  assert.equal(ext.normalizeEffort(withEffort, "HIGH"), "high");
  assert.equal(ext.normalizeEffort(withEffort, ""), null);
  assert.throws(() => ext.normalizeEffort(withEffort, "max"), /must be one of/);

  assert.equal(ext.truncateForModel("short"), "short");
  const long = ext.truncateForModel("é".repeat(100), 51);
  assert.ok(Buffer.byteLength(long.split("\n\n")[0]) <= 51);
  assert.match(long, /truncated to 51 bytes/);

  const file = path.join(makeTempDir(), "nested", "s.json");
  const store = ext.createSettingsStore(file);
  assert.equal(store.isTrusted("/r"), false);
  store.setTrusted("/r", true);
  assert.equal(store.isTrusted("/r"), true);
  fs.writeFileSync(file, "not json");
  assert.equal(store.isTrusted("/r"), false);

  assert.equal(ext.agentDir({ PI_CODING_AGENT_DIR: "/x" }), "/x");
  assert.match(ext.agentDir({}), /\.pi[\\/]agent$/);
});

// ---------------------------------------------------------------- review gate

function settleEvent(text = "Fixed the transfer.", outcome = "completed") {
  return {
    type: "agent_before_settle",
    outcome,
    continue: false,
    entries: [],
    context: { contextMessages: [{ role: "user", content: "fix it" }, { role: "assistant", content: [{ type: "text", text }] }] }
  };
}

async function emit(pi, event, payload, ctx) {
  let result;
  for (const handler of pi.handlers[event] ?? []) {
    result = (await handler(payload, ctx)) ?? result;
  }
  return result;
}

function gateSetup(extraEnv = {}) {
  const harness = setup(extraEnv);
  const repo = fs.realpathSync(makeRepo({ dirty: false }));
  harness.settings.setGate(repo, true);
  return { ...harness, repo, ctx: fakeCtx(repo) };
}

/** A user prompt, then pi edits bank.py with its edit tool. */
async function editTurn(pi, repo, ctx, content = "class Account:\n    def withdraw(self, amount):\n        self.balance -= amount\n") {
  await emit(pi, "input", { type: "input", text: "add withdraw", source: "interactive" }, ctx);
  fs.writeFileSync(path.join(repo, "bank.py"), content);
  await emit(pi, "tool_call", { type: "tool_call", toolName: "edit", input: { path: "bank.py" } }, ctx);
}

test("review gate: off by default, and never runs when the repository did not change", async () => {
  const { pi, log, settings } = setup();
  const repo = makeRepo({ dirty: false });
  const ctx = fakeCtx(repo);
  await editTurn(pi, repo, ctx);
  assert.equal(await emit(pi, "agent_before_settle", settleEvent(), ctx), undefined);
  assert.equal(readLog(log).length, 0, "gate off: no backend run");

  settings.setGate(fs.realpathSync(repo), true);
  git(repo, ["checkout", "--", "bank.py"]);
  await emit(pi, "input", { type: "input", text: "what does bank.py do?", source: "interactive" }, ctx);
  await emit(pi, "tool_call", { type: "tool_call", toolName: "read", input: { path: "bank.py" } }, ctx);
  await emit(pi, "tool_call", { type: "tool_call", toolName: "bash", input: { command: "ls" } }, ctx);
  assert.equal(await emit(pi, "agent_before_settle", settleEvent("It holds Account."), ctx), undefined);
  assert.equal(readLog(log).length, 0, "nothing changed: no backend run");
});

test("review gate: BLOCK makes pi continue with the findings; the review runs read-only on the turn's diff", async () => {
  const { pi, log, repo, ctx } = gateSetup({ FAKE_RESPONSES: JSON.stringify(["BLOCK: withdraw allows overdrafts"]) });
  await editTurn(pi, repo, ctx);
  const result = await emit(pi, "agent_before_settle", settleEvent("Added withdraw."), ctx);

  assert.equal(result.continue, true);
  const [entry] = result.entries;
  assert.equal(entry.type, "custom_message");
  assert.equal(entry.customType, "devin-review-gate");
  assert.equal(entry.display, true);
  assert.match(entry.content, /withdraw allows overdrafts/);
  assert.match(entry.content, /block 1 of 3/);
  assert.match(entry.content, /\/devin-setup --disable-review-gate/);

  const [record] = readLog(log);
  assert.ok(record.argv.includes("normal") && !record.argv.includes("autonomous"), "read-only backend run");
  assert.match(record.input, /previous pi turn/);
  assert.match(record.input, /\/devin-setup or \/devin-status/);
  assert.match(record.input, /Previous pi response:\nAdded withdraw\./);
  assert.match(record.input, /self\.balance -= amount/, "evidence carries the diff");
  assert.doesNotMatch(record.input, /Claude/);
  assert.equal(git(repo, ["status", "--porcelain"]).trim(), "M bank.py", "the gate never edits");
});

test("review gate: ALLOW lets pi settle; a failed review warns without looping", async () => {
  const allow = gateSetup({ FAKE_RESPONSES: JSON.stringify(["ALLOW: looks fine"]) });
  await editTurn(allow.pi, allow.repo, allow.ctx);
  assert.equal(await emit(allow.pi, "agent_before_settle", settleEvent(), allow.ctx), undefined);
  assert.match(allow.ctx.notes.at(-1).message, /no blocking issues/);

  const failed = gateSetup({ FAKE_MODE: "error" });
  await editTurn(failed.pi, failed.repo, failed.ctx);
  assert.equal(await emit(failed.pi, "agent_before_settle", settleEvent(), failed.ctx), undefined);
  assert.equal(failed.ctx.notes.at(-1).level, "warning");
  assert.match(failed.ctx.notes.at(-1).message, /stop-time Devin review failed/);

  const odd = gateSetup({ FAKE_RESPONSES: JSON.stringify(["Looks good to me."]) });
  await editTurn(odd.pi, odd.repo, odd.ctx);
  assert.equal(await emit(odd.pi, "agent_before_settle", settleEvent(), odd.ctx), undefined, "an unexpected answer never passes as BLOCK");
  assert.match(odd.ctx.notes.at(-1).message, /unexpected answer/);
});

test("review gate: at most three blocks per prompt, counted again after the next prompt", async () => {
  const { pi, log, repo, ctx } = gateSetup({ FAKE_RESPONSES: JSON.stringify(Array(5).fill("BLOCK: still wrong")) });
  await editTurn(pi, repo, ctx);
  for (let block = 1; block <= 3; block += 1) {
    const result = await emit(pi, "agent_before_settle", settleEvent(), ctx);
    assert.match(result.entries[0].content, new RegExp(`block ${block} of 3`));
  }
  assert.equal(await emit(pi, "agent_before_settle", settleEvent(), ctx), undefined);
  assert.equal(readLog(log).length, 3, "no fourth review");
  assert.match(ctx.notes.at(-1).message, /blocked 3 times/);

  // Headless (pi -p): the warning goes to stderr, since there is no UI to show it.
  const writes = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => writes.push(String(chunk)) > 0;
  try {
    await emit(pi, "agent_before_settle", settleEvent(), fakeCtx(repo, { hasUI: false }));
  } finally {
    process.stderr.write = original;
  }
  assert.match(writes.join(""), /\[devin\] .*blocked 3 times/);

  await editTurn(pi, repo, ctx, "class Account:\n    pass\n# v2\n");
  assert.equal((await emit(pi, "agent_before_settle", settleEvent(), ctx)).continue, true, "a new prompt starts a new count");
});

test("review gate: steering keeps the turn's baseline; aborted runs and non-repos are skipped", async () => {
  const { pi, log, repo, ctx } = gateSetup({ FAKE_RESPONSES: JSON.stringify(["ALLOW: ok"]) });
  await editTurn(pi, repo, ctx);
  // A steering message mid-run must not reset the baseline to the already-edited tree.
  await emit(pi, "input", { type: "input", text: "also add docs", source: "interactive", streamingBehavior: "steer" }, ctx);
  assert.equal(await emit(pi, "agent_before_settle", settleEvent("", "aborted"), ctx), undefined);
  assert.equal(readLog(log).length, 0, "an aborted run is not reviewed");
  await emit(pi, "agent_before_settle", settleEvent(), ctx);
  assert.equal(readLog(log).length, 1, "the steered turn is still reviewed");

  const plain = makeTempDir();
  const plainCtx = fakeCtx(plain);
  await emit(pi, "input", { type: "input", text: "hi", source: "interactive" }, plainCtx);
  assert.equal(await emit(pi, "agent_before_settle", settleEvent(), plainCtx), undefined);
  assert.equal(readLog(log).length, 1);
});

test("review gate: commits made during the turn count as changes", async () => {
  const { pi, log, repo, ctx } = gateSetup({ FAKE_RESPONSES: JSON.stringify(["BLOCK: commit broke withdraw"]) });
  await emit(pi, "input", { type: "input", text: "add withdraw and commit", source: "interactive" }, ctx);
  fs.writeFileSync(path.join(repo, "bank.py"), "class Account:\n    def withdraw(self):\n        raise\n");
  await emit(pi, "tool_call", { type: "tool_call", toolName: "bash", input: { command: "git commit -am withdraw" } }, ctx);
  git(repo, ["commit", "-qam", "withdraw"]);
  const result = await emit(pi, "agent_before_settle", settleEvent(), ctx);
  assert.equal(result.continue, true);
  assert.match(readLog(log)[0].input, /Commits made during the previous turn[\s\S]*withdraw/);
});

test("review gate: /devin-setup turns it on and off per repository", async () => {
  const { pi, settings } = setup();
  const repo = fs.realpathSync(makeRepo({ dirty: false }));
  const ctx = fakeCtx(repo);
  await pi.commands.get("devin-setup").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /Review gate for .*: off/);
  await pi.commands.get("devin-setup").handler("--enable-review-gate", ctx);
  assert.ok(settings.isGateEnabled(repo));
  assert.match(ctx.notes.at(-1).message, /Review gate on for/);
  assert.match(ctx.notes.at(-1).message, /Review gate for .*: on/);
  assert.ok(!settings.isGateEnabled(fs.realpathSync(makeRepo())), "other repositories stay off");
  await pi.commands.get("devin-setup").handler("--disable-review-gate", ctx);
  assert.ok(!settings.isGateEnabled(repo));
  assert.match(pi.commands.get("devin-setup").description, /--enable-review-gate/);
});

test("review gate helpers: tool classification and the last assistant text", () => {
  const activity = ext.createActivity("/repo", "2026-01-01T00:00:00Z");
  ext.recordToolCall(activity, { toolName: "write", input: { path: "@src/a.js" } }, { id: "devin" });
  ext.recordToolCall(activity, { toolName: "read", input: { path: "b.js" } }, { id: "devin" });
  ext.recordToolCall(activity, { toolName: "devin_review", input: {} }, { id: "devin" });
  ext.recordToolCall(activity, { toolName: "devin_task", input: { prompt: "look" } }, { id: "devin" });
  assert.deepEqual(ext.activityForEvidence(activity), { files: [path.resolve("/repo", "src/a.js")], usedShell: false, otherTools: [], startedAt: "2026-01-01T00:00:00Z", baseHead: null });
  ext.recordToolCall(activity, { toolName: "devin_task", input: { prompt: "fix", write: true } }, { id: "devin" });
  ext.recordToolCall(activity, { toolName: "bash", input: { command: "sed -i x" } }, { id: "devin" });
  ext.recordToolCall(activity, { toolName: "write", input: {} }, { id: "devin" });
  const evidence = ext.activityForEvidence(activity);
  assert.equal(evidence.usedShell, true);
  assert.deepEqual(evidence.otherTools, ["devin_task"]);
  assert.equal(evidence.files.length, 1);

  assert.equal(ext.lastAssistantText({ contextMessages: [{ role: "assistant", content: "first" }, { role: "assistant", content: [{ type: "tool_call" }] }, { role: "user", content: "x" }] }), "first");
  assert.equal(ext.lastAssistantText({ llmMessages: [{ role: "assistant", content: [{ type: "text", text: "llm" }] }] }), "llm");
  assert.equal(ext.lastAssistantText(undefined), "");

  const homeDir = fs.realpathSync(makeTempDir("p4r-home-"));
  const tilde = ext.createActivity("/elsewhere");
  ext.recordToolCall(tilde, { toolName: "edit", input: { path: "~/repo/src/a.js" } }, { id: "devin", home: homeDir });
  ext.recordToolCall(tilde, { toolName: "write", input: { path: "@~/repo/b.js" } }, { id: "devin", home: homeDir });
  assert.deepEqual(ext.activityForEvidence(tilde).files, [path.join(homeDir, "repo", "src", "a.js"), path.join(homeDir, "repo", "b.js")]);
});

test("pi-agy: the same extension drives agy, and its gate review runs in plan mode with deny rules", async () => {
  const agyExt = await import(path.join(REPO_ROOT, "pi-packages", "pi-agy", "extensions", "index.mjs"));
  const { env, log, dataDir } = fakeEnv("agy", { FAKE_RESPONSES: JSON.stringify(["BLOCK: missing test"]) });
  const settings = agyExt.createSettingsStore(path.join(dataDir, "agy-review.json"));
  const pi = fakePi();
  agyExt.createExtension({ env, settings })(pi);
  assert.deepEqual(
    [...pi.commands.keys()].sort(),
    ["agy-adversarial-review", "agy-cancel", "agy-review", "agy-setup", "agy-status", "agy-task"]
  );
  assert.deepEqual([...pi.tools.keys()].sort(), ["agy_review", "agy_task"]);

  const repo = fs.realpathSync(makeRepo({ dirty: false }));
  settings.setGate(repo, true);
  const ctx = fakeCtx(repo);
  await editTurn(pi, repo, ctx);
  const result = await emit(pi, "agent_before_settle", settleEvent(), ctx);
  assert.equal(result.entries[0].customType, "agy-review-gate");
  const { argv } = readLog(log).at(-1);
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--settings"));
  assert.ok(!argv.includes("--dangerously-skip-permissions"));
});

test("review gate: Esc during the review cancels the backend run, and pi settles", async () => {
  const { pi, log, repo, ctx } = gateSetup({ FAKE_MODE: "sleep" });
  await editTurn(pi, repo, ctx);
  const pending = emit(pi, "agent_before_settle", settleEvent(), ctx);
  await waitFor(() => readLog(log).length === 1 && ctx.inputHandlers.size === 1);
  for (const handler of ctx.inputHandlers) {
    assert.equal(handler("x"), undefined, "other keys pass through untouched");
    assert.equal(handler("\x1b"), undefined, "Esc is not consumed: pi sees it too");
  }
  assert.equal(await pending, undefined);
  assert.match(ctx.notes.at(-1).message, /review gate cancelled/);
  assert.equal(ctx.inputHandlers.size, 0, "the terminal listener is removed");
  await pi.commands.get("devin-status").handler("", ctx);
  assert.match(ctx.notes.at(-1).message, /cancelled\s+review gate/);
});

test("isEscapeInput: legacy and kitty Esc presses, not other keys or releases", () => {
  for (const data of ["\x1b", "\x1b[27u", "\x1b[27;1u", "\x1b[27;1:1u", "\x1b[27;1:2u", "\x1b[27;65u", "\x1b[27;129u", "\x1b[27;193:1u"]) {
    assert.equal(ext.isEscapeInput(data), true, JSON.stringify(data));
  }
  for (const data of ["x", "\x1b[A", "\x1b[27;2u", "\x1b[27;5u", "\x1b[27;1:3u", "\x1b[13u", "", undefined]) {
    assert.equal(ext.isEscapeInput(data), false, JSON.stringify(data));
  }
});

test("review gate: a repository without commits still notices re-staged edits", async () => {
  const { pi, log, settings } = setup({ FAKE_RESPONSES: JSON.stringify(["ALLOW: ok"]) });
  const repo = fs.realpathSync(makeTempDir("p4r-nohead-"));
  git(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "bank.py"), "x = 1\n");
  git(repo, ["add", "bank.py"]);
  settings.setGate(repo, true);
  const ctx = fakeCtx(repo);
  await emit(pi, "input", { type: "input", text: "change x", source: "interactive" }, ctx);
  fs.writeFileSync(path.join(repo, "bank.py"), "x = 2\n");
  git(repo, ["add", "bank.py"]);
  await emit(pi, "agent_before_settle", settleEvent(), ctx);
  assert.equal(readLog(log).length, 1, "the staged change is reviewed");
});

test("review gate: staging-only edits and a first commit made during the turn are reviewed with their diff", async () => {
  const staged = gateSetup({ FAKE_RESPONSES: JSON.stringify(["ALLOW: ok"]) });
  fs.writeFileSync(path.join(staged.repo, "bank.py"), "class Account:\n    staged = 1\n");
  git(staged.repo, ["add", "bank.py"]);
  fs.writeFileSync(path.join(staged.repo, "bank.py"), "class Account:\n    staged = 1\n    worktree = 1\n");
  await emit(staged.pi, "input", { type: "input", text: "restage", source: "interactive" }, staged.ctx);
  const patch = path.join(makeTempDir(), "p.diff");
  fs.writeFileSync(patch, git(staged.repo, ["diff", "--cached"]).replace("+    staged = 1", "+    staged = 2"));
  git(staged.repo, ["reset", "-q", "bank.py"]);
  git(staged.repo, ["apply", "--cached", patch]);
  await emit(staged.pi, "tool_call", { type: "tool_call", toolName: "bash", input: { command: "git apply --cached p.diff" } }, staged.ctx);
  await emit(staged.pi, "agent_before_settle", settleEvent(), staged.ctx);
  assert.equal(readLog(staged.log).length, 1, "an index-only change is reviewed");
  const stagedInput = readLog(staged.log)[0].input;
  assert.match(stagedInput, /Staged changes of partly staged files[\s\S]*\+    staged = 2/, "the reviewer sees the staged content");

  const { pi, log, settings } = setup({ FAKE_RESPONSES: JSON.stringify(["ALLOW: ok"]) });
  const repo = fs.realpathSync(makeTempDir("p4r-first-"));
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "t@example.com"]);
  git(repo, ["config", "user.name", "t"]);
  settings.setGate(repo, true);
  const ctx = fakeCtx(repo);
  await emit(pi, "input", { type: "input", text: "create and commit", source: "interactive" }, ctx);
  fs.writeFileSync(path.join(repo, "app.py"), "print('first commit body')\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "first"]);
  await emit(pi, "tool_call", { type: "tool_call", toolName: "bash", input: { command: "git commit" } }, ctx);
  await emit(pi, "agent_before_settle", settleEvent(), ctx);
  const input = readLog(log).at(-1).input;
  assert.match(input, /Commits made during the previous turn[\s\S]*first/);
  assert.match(input, /first commit body/);
});
