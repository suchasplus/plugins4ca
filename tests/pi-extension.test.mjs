import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { fakeEnv, git, makeRepo, makeTempDir, readLog, REPO_ROOT, waitFor } from "./helpers.mjs";

const EXTENSION = path.join(REPO_ROOT, "pi-packages", "devin", "extensions", "index.mjs");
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
    ui: {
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
