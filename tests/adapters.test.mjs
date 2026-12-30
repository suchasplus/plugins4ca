import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { fakeEnv, makeRepo as makeRepoForGuard, makeTempDir, pluginLib } from "./helpers.mjs";

const pi = (await import(pluginLib("pi", "backends/pi.mjs"))).default;
const piModule = await import(pluginLib("pi", "backends/pi.mjs"));
const { READ_ONLY_TOOLS, readPiDefaults } = piModule;
const agy = (await import(pluginLib("agy", "backends/agy.mjs"))).default;
const agyModule = await import(pluginLib("agy", "backends/agy.mjs"));
const { buildUserMessage } = agyModule;
const devinMod = await import(pluginLib("devin", "backends/devin.mjs"));
const devin = devinMod.default;
const commonModule = await import(pluginLib("pi", "backends/common.mjs"));
const { describeTool, resolveBinary, checkBinary, shorten, sensitiveReadPaths } = commonModule;

function feed(adapter, context, lines) {
  const parser = adapter.createParser(context);
  const events = [];
  for (const line of lines) {
    parser.onLine(typeof line === "string" ? line : JSON.stringify(line), (event) => events.push(event));
  }
  return { parser, events };
}

const ok = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, spawnError: null };

// ------------------------------------------------------------------ pi

test("pi read-only runs restrict tools and disable extensions, MCP and project config", () => {
  const { args, stdin } = pi.buildRun({ prompt: "review", write: false, ephemeral: true, model: "openai/gpt-5.4", effort: "high" });
  assert.deepEqual(args.slice(0, 3), ["--print", "--mode", "json"]);
  assert.equal(args[args.indexOf("--tools") + 1], READ_ONLY_TOOLS.join(","));
  assert.ok(!READ_ONLY_TOOLS.includes("bash"));
  for (const flag of ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve", "--no-session"]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args[args.indexOf("--model") + 1], "openai/gpt-5.4");
  assert.equal(args[args.indexOf("--thinking") + 1], "high");
  assert.equal(stdin, "review");
});

test("pi read-only runs load the read guard with the repo and git dir as roots", () => {
  const repo = makeRepoForGuard();
  const { args, env } = pi.buildRun({ prompt: "r", write: false, cwd: repo });
  assert.equal(args[args.indexOf("-e") + 1], piModule.READ_GUARD_PATH);
  assert.ok(fs.existsSync(piModule.READ_GUARD_PATH));
  const roots = JSON.parse(env.PI_REVIEW_READ_ROOTS);
  assert.equal(roots[0], path.resolve(repo));
  assert.equal(fs.realpathSync(roots[1]), fs.realpathSync(path.join(repo, ".git")));
  assert.deepEqual(piModule.readOnlyRoots(makeTempDir()).length, 1, "outside git: the directory alone");
  assert.deepEqual(piModule.readOnlyRoots(null), []);
  const write = pi.buildRun({ prompt: "w", write: true, cwd: repo });
  assert.ok(!write.args.includes("-e"));
  assert.equal(write.env, null);
});

test("pi read guard blocks reads outside the roots, including via ~, @ and symlinks", async () => {
  const guard = await import(pluginLib("pi", "pi-read-guard.mjs"));
  const repo = fs.realpathSync(makeTempDir());
  const outside = fs.realpathSync(makeTempDir());
  fs.writeFileSync(path.join(outside, "secret.txt"), "s");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "link.txt"));
  const roots = guard.parseRoots(JSON.stringify([repo]));
  const check = (toolName, input, home = outside) => guard.checkToolCall({ toolName, input }, { roots, cwd: repo, home });

  assert.equal(check("read", { path: "src/a.js" }), undefined);
  assert.equal(check("read", { path: path.join(repo, "x") }), undefined);
  assert.equal(check("grep", { pattern: "x" }), undefined, "default path is the cwd");
  assert.equal(check("ls", {}), undefined);
  assert.equal(check("bash", { command: "cat /etc/passwd" }), undefined, "unguarded tools are left to --tools");
  for (const [tool, input] of [
    ["read", { path: path.join(outside, "secret.txt") }],
    ["read", { path: "../" + path.basename(outside) + "/secret.txt" }],
    ["read", { path: "~/secret.txt" }],
    ["read", { path: "@" + path.join(outside, "secret.txt") }],
    ["read", { path: "link.txt" }],
    ["grep", { pattern: "s", path: outside }],
    ["find", { pattern: "*", path: "/" }],
    ["ls", { path: "~" }]
  ]) {
    const result = check(tool, input);
    assert.equal(result?.block, true, `${tool} ${JSON.stringify(input)}`);
    assert.match(result.reason, /outside the repository/);
  }
  // No roots (env missing or garbage): fail closed.
  assert.equal(guard.checkToolCall({ toolName: "read", input: { path: "a" } }, { roots: guard.parseRoots(undefined), cwd: repo }).block, true);
  assert.deepEqual(guard.parseRoots("{}"), []);

  // The default export wires the handler and reads its roots from the environment.
  const handlers = [];
  const previous = process.env.PI_REVIEW_READ_ROOTS;
  process.env.PI_REVIEW_READ_ROOTS = JSON.stringify([repo]);
  try {
    guard.default({ on: (name, handler) => handlers.push([name, handler]) });
  } finally {
    if (previous === undefined) delete process.env.PI_REVIEW_READ_ROOTS;
    else process.env.PI_REVIEW_READ_ROOTS = previous;
  }
  assert.equal(handlers[0][0], "tool_call");
  assert.equal(handlers[0][1]({ toolName: "read", input: { path: "a" } }, { cwd: repo }), undefined);
  assert.equal(handlers[0][1]({ toolName: "read", input: { path: "/etc/hosts" } }, { cwd: repo }).block, true);
});

test("pi write runs keep the default tool set and resume sessions", () => {
  const { args } = pi.buildRun({ prompt: "fix", write: true, resumeSessionId: "abc" });
  assert.ok(!args.includes("--tools"));
  assert.ok(!args.includes("--no-session"));
  assert.equal(args[args.indexOf("--session") + 1], "abc");
  assert.equal(pi.resumeCommand("abc"), "pi --session abc");
});

test("pi parser extracts session, progress, final text, usage and touched files", () => {
  const { parser, events } = feed(pi, { write: true }, [
    "not json",
    "{broken",
    { type: "session", id: "s-1" },
    { type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } },
    { type: "tool_execution_start", toolName: "edit", args: { path: "src/a.js" } },
    { type: "tool_execution_end", toolName: "edit", isError: true },
    { type: "compaction_start", reason: "overflow" },
    { type: "message_end", message: { role: "user", content: "hi" } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello " }, { type: "thinking", thinking: "x" }, { type: "text", text: "world" }], stopReason: "stop", usage: { input: 3, output: 2, totalTokens: 5, cost: { total: 0.5 } } } },
    { type: "agent_settled", aborted: false },
    { type: "unknown_event" }
  ]);
  const outcome = parser.finish(ok);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, "s-1");
  assert.equal(outcome.finalMessage, "Hello world");
  assert.deepEqual(outcome.touchedFiles, ["src/a.js"]);
  assert.equal(outcome.usage.totalTokens, 5);
  assert.ok(events.some((e) => e.phase === "verifying"));
  assert.ok(events.some((e) => e.phase === "editing"));
  assert.ok(events.some((e) => /failed/.test(e.message)));
  assert.ok(events.some((e) => /Compacting/.test(e.message)));
  assert.ok(events.some((e) => e.threadId === "s-1"));
});

test("pi parser classifies provider errors, crashes, timeouts and empty replies", () => {
  const errorRun = feed(pi, {}, [{ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429" } }]);
  assert.match(errorRun.parser.finish(ok).error, /Pi error: 429/);
  assert.match(feed(pi, {}, ["garbage"]).parser.finish({ ...ok, exitCode: 1, stderr: "\u001b[31mbad flag\u001b[0m" }).error, /bad flag/);
  assert.match(feed(pi, {}, ["garbage line"]).parser.finish({ ...ok, exitCode: 1 }).error, /garbage line/);
  assert.match(feed(pi, {}, []).parser.finish({ ...ok, exitCode: null, signal: "SIGTERM" }).error, /signal SIGTERM/);
  assert.match(feed(pi, {}, []).parser.finish({ ...ok, timedOut: true }).error, /time limit/);
  assert.match(feed(pi, {}, []).parser.finish({ ...ok, spawnError: new Error("ENOENT") }).error, /Could not start pi/);
  assert.match(feed(pi, {}, []).parser.finish(ok).error, /without a final message/);
  const truncated = feed(pi, {}, [{ type: "message_end", message: { role: "assistant", content: "partial", stopReason: "length" } }]);
  // pi exits 1 on a length stop only in --mode text; in --mode json (ours) it exits 0.
  assert.equal(truncated.parser.finish(ok).ok, true);
  for (const failure of [{ exitCode: 1 }, { timedOut: true }, { spawnError: new Error("ENOENT") }, { exitCode: null, signal: "SIGKILL" }]) {
    const run = feed(pi, {}, [{ type: "message_end", message: { role: "assistant", content: "partial", stopReason: "length" } }]).parser.finish({ ...ok, ...failure });
    assert.equal(run.ok, false, JSON.stringify(failure));
    assert.ok(run.error);
  }
});

test("pi auth status reads default provider and pi auth check", () => {
  const { env } = fakeEnv("pi");
  assert.deepEqual(readPiDefaults(env), { provider: "fakeprov", model: "fake-1" });
  assert.equal(pi.getAuthStatus({ env }).loggedIn, true);
  assert.match(pi.getAuthStatus({ env }).detail, /fakeprov\/fake-1 is ready/);
  assert.equal(pi.getAuthStatus({ env: { ...env, FAKE_MODE: "badauth" } }).loggedIn, false);
  const noSettings = { ...env, PI_CODING_AGENT_DIR: makeTempDir() };
  assert.match(pi.getAuthStatus({ env: noSettings }).detail, /no default provider/);
  assert.deepEqual(readPiDefaults({ PI_CODING_AGENT_DIR: "/nonexistent" }), { provider: null, model: null });
  assert.equal(pi.getAvailability({ env }).available, true);
});

// ------------------------------------------------------------------ agy

test("agy read-only runs use real plan mode with no shell allow-rules", () => {
  const { args, stdin } = agy.buildRun({ prompt: "review", write: false, schemaPath: "/s.json", model: "m", effort: "max", resumeSessionId: "c1" });
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  // agy ignores --mode plan when slash commands are disabled, and prefix allow-rules let
  // `ls; anything` run: neither may appear in a read-only run.
  assert.ok(!args.includes("--disable-slash-commands"));
  // Session settings may only add deny rules: plan mode honours allow-rules.
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  assert.deepEqual(Object.keys(settings.permissions), ["deny"]);
  for (const rule of agyModule.READ_ONLY_DENY) {
    assert.ok(settings.permissions.deny.includes(rule), rule);
  }
  assert.deepEqual(agyModule.READ_ONLY_DENY.slice(0, 3), ["command(*)", "unsandboxed(*)", "write_file(*)"]);
  assert.equal(agyModule.READ_ONLY_COMMANDS, undefined);
  assert.equal(args[args.indexOf("--json-schema") + 1], "/s.json");
  assert.equal(args[args.indexOf("--conversation") + 1], "c1");
  assert.equal(args[args.indexOf("--effort") + 1], "max");
  assert.deepEqual(JSON.parse(stdin), { event: "user", message: { content: "review" } });
  assert.equal(buildUserMessage("x").endsWith("\n"), true);
  assert.doesNotMatch(agy.readOnlyToolNote, /git diff|permitted are/);
  assert.match(agy.readOnlyToolNote, /Shell commands and file edits are not available/);
  assert.match(agy.recoveryPrompt("Bash"), /Bash/);
  assert.match(agy.recoveryPrompt(""), /a denied tool/);
});

test("agy read-only prompts starting with a slash are not expanded as commands", () => {
  const { stdin } = agy.buildRun({ prompt: "  /reset everything", write: false });
  assert.equal(JSON.parse(stdin).message.content, "Request:\n  /reset everything");
  const write = agy.buildRun({ prompt: "/fix", write: true });
  assert.equal(JSON.parse(write.stdin).message.content, "/fix");
});

test("agy write runs pre-approve tools and drop plan mode", () => {
  const { args } = agy.buildRun({ prompt: "fix", write: true });
  assert.ok(args.includes("--dangerously-skip-permissions"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(!args.includes("--mode"));
  assert.ok(!args.includes("--settings"));
  assert.equal(agy.resumeCommand("c9"), "agy --conversation c9");
});

test("agy parser reads stream-json init, tool steps, text and result", () => {
  const { parser, events } = feed(agy, { write: true }, [
    "warning: something",
    { event: "init", conversation_id: "c-1", init: { model: "gemini" } },
    { event: "step_update", step_update: { conversation_id: "c-2", step_index: 1, step_type: "tool", tool_name: "replace_file_content", state: "RUNNING", tool_info: { parameters: { TargetFile: "/r/a.py" } } } },
    { event: "step_update", step_update: { step_index: 1, step_type: "tool", tool_name: "replace_file_content", state: "DONE", tool_info: {} } },
    { event: "step_update", step_update: { step_index: 2, step_type: "tool", tool_name: "run_command", state: "ERROR", tool_info: { parameters: { CommandLine: "pytest" }, error: "denied" } } },
    { event: "step_update", step_update: { step_index: 4, step_type: "tool", tool_name: "read_file", state: "ERROR", tool_info: { parameters: { Path: "/r/x" }, error: { type: "TOOL_ERROR", message: "file does not exist" } } } },
    { event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "Hel" } },
    { event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "lo" } },
    { event: "other" }
  ]);
  const streamed = parser.finish(ok);
  assert.equal(streamed.finalMessage, "Hello");
  assert.equal(streamed.sessionId, "c-2");
  assert.deepEqual(streamed.touchedFiles, ["/r/a.py"]);
  assert.ok(events.some((e) => /gemini/.test(e.message)));
  assert.ok(events.some((e) => e.phase === "verifying"));
  assert.ok(events.some((e) => /failed: denied/.test(e.message)));
  assert.ok(events.some((e) => /read_file failed: file does not exist/.test(e.message)), "agy error objects are rendered");
  assert.ok(!events.some((e) => /\[object Object\]/.test(e.message)));

  const withResult = feed(agy, {}, [{ event: "result", result: { status: "SUCCESS", conversation_id: "c-3", response: "Final", structured_output: { a: 1 }, usage: { total_tokens: 9 } } }]);
  const outcome = withResult.parser.finish(ok);
  assert.equal(outcome.finalMessage, "Final");
  assert.deepEqual(outcome.structured, { a: 1 });
  assert.equal(outcome.sessionId, "c-3");
  assert.ok(withResult.events.some((e) => e.message === "Turn completed."));
});

test("agy parser reports denials, failures, timeouts and spawn errors", () => {
  const denied = feed(agy, {}, [{ event: "result", result: { status: "SUCCESS", response: "", denied_actions: [{ display_name: "Bash" }, { action: "edit" }, {}] } }]).parser.finish(ok);
  assert.equal(denied.ok, false);
  assert.deepEqual(denied.deniedActions, ["Bash", "edit"]);
  assert.match(denied.error, /denied: Bash, edit/);
  assert.match(feed(agy, {}, []).parser.finish(ok).error, /without a final message/);
  const failed = feed(agy, {}, [{ event: "result", result: { status: "ERROR", error: "quota" } }]).parser.finish({ ...ok, exitCode: 1 });
  assert.match(failed.error, /quota/);
  assert.match(feed(agy, {}, ["oops"]).parser.finish({ ...ok, exitCode: 2 }).error, /oops/);
  assert.match(feed(agy, {}, []).parser.finish({ ...ok, exitCode: 2 }).error, /exit 2/);
  assert.match(feed(agy, {}, []).parser.finish({ ...ok, timedOut: true }).error, /time limit/);
  assert.match(feed(agy, {}, []).parser.finish({ ...ok, spawnError: new Error("ENOENT") }).error, /Could not start agy/);
});

// Event shapes below are copied from real agy 1.5.28 probes (plan mode vs default mode).
const agyCommandStep = (state, extra = {}) => ({
  event: "step_update",
  step_update: { step_index: 2, state, step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls; touch chained.txt" }, ...extra } }
});
const agyEditStep = (index, state) => ({
  event: "step_update",
  step_update: { step_index: index, state, step_type: "tool", tool_name: "edit_file", tool_info: { name: "edit_file", parameters: { Path: `/r/f${index}.txt` } } }
});

test("agy read-only guard accepts denied commands and denied edits (plan mode held)", () => {
  const { parser } = feed(agy, { write: false }, [
    agyCommandStep("ACTIVE"),
    agyCommandStep("ERROR", { error: { type: "TOOL_ERROR", message: "permission check failed: user denied permission" } }),
    agyEditStep(5, "ACTIVE"),
    agyEditStep(5, "DONE"),
    { event: "result", result: { status: "SUCCESS", response: "Review text", denied_actions: [{ action: "command", display_name: "Bash" }, { action: "write_file", display_name: "Edit" }] } }
  ]);
  const outcome = parser.finish(ok);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.policyViolation, false);
  assert.equal(outcome.finalMessage, "Review text");
  assert.equal(agyModule.readOnlyViolation({ toolCalls: [], denied: [], stderr: "" }), null);
});

test("agy read-only guard fails closed when a command actually ran", () => {
  const { parser } = feed(agy, { write: false }, [
    agyCommandStep("ACTIVE"),
    agyCommandStep("DONE", { output: "Command exited with code 0." }),
    { event: "result", result: { status: "SUCCESS", response: "DONE", structured_output: { verdict: "approve" } } }
  ]);
  const outcome = parser.finish(ok);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.policyViolation, true);
  assert.match(outcome.error, /Read-only guard: agy executed a shell command .*ls; touch chained\.txt/);
  assert.equal(outcome.finalMessage, "");
  assert.equal(outcome.structured, null);
  // The same stream in a write run is fine.
  const write = feed(agy, { write: true }, [agyCommandStep("ACTIVE"), agyCommandStep("DONE"), { event: "result", result: { status: "SUCCESS", response: "DONE" } }]);
  assert.equal(write.parser.finish(ok).ok, true);
});

test("agy read-only guard fails closed on edits beyond the denied ones", () => {
  const { parser } = feed(agy, { write: false }, [
    agyEditStep(1, "ACTIVE"),
    agyEditStep(1, "DONE"),
    agyEditStep(2, "ACTIVE"),
    agyEditStep(2, "DONE"),
    { event: "result", result: { status: "SUCCESS", response: "ok", denied_actions: [{ action: "write_file", display_name: "Edit" }, { action: "command" }] } }
  ]);
  const outcome = parser.finish(ok);
  assert.equal(outcome.policyViolation, true);
  assert.match(outcome.error, /agy edited \/r\/f1\.txt, \/r\/f2\.txt in a read-only run/);
});

test("agy read-only guard fails closed when agy says plan mode has no effect", () => {
  const stderr = "\u001b[33mwarning: --mode plan has no effect while slash command expansion is disabled\u001b[0m\n";
  const { parser } = feed(agy, { write: false }, [{ event: "result", result: { status: "SUCCESS", response: "LGTM" } }]);
  const outcome = parser.finish({ ...ok, stderr });
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /plan mode is not in effect \(warning: --mode plan has no effect/);
  assert.doesNotMatch(outcome.error, /\u001b/);
  assert.equal(feed(agy, { write: true }, [{ event: "result", result: { status: "SUCCESS", response: "x" } }]).parser.finish({ ...ok, stderr }).ok, true);
});

test("agy auth status uses agy usage", () => {
  const { env } = fakeEnv("agy");
  const status = agy.getAuthStatus({ env });
  assert.equal(status.loggedIn, true);
  assert.equal(status.detail, "signed in");
  assert.equal(status.quota, "Gemini Models: weekly 90% (resets 2026-12-14T09:26:04Z), 5h 100% | Claude and GPT models: weekly 100%");
  // Real `agy usage` rows, an unknown row shape and an empty reply.
  const { summarizeQuota } = agyModule;
  assert.equal(summarizeQuota("A\tMonthly Limit Remaining\t5%\t\nheader only"), "A: Monthly 5% | header only");
  assert.equal(summarizeQuota(""), null);
  assert.equal(summarizeQuota(undefined), null);
  assert.match(agy.getAuthStatus({ env: { ...env, FAKE_MODE: "badauth" } }).detail, /not signed in/);
});

// ------------------------------------------------------------------ devin

test("devin read-only runs use normal permissions, in-process agent and prompt file", () => {
  const workDir = makeTempDir();
  const { args, stdin, context } = devin.buildRun({ prompt: "review me", write: false, model: "swe-2-1-high", workDir });
  assert.equal(args[args.indexOf("--permission-mode") + 1], "normal");
  assert.ok(!args.includes("--sandbox"));
  assert.equal(args[args.indexOf("--process-model") + 1], "in-process");
  assert.ok(!args.includes("--respect-workspace-trust"));
  assert.equal(args.at(-1), "--print");
  assert.equal(fs.readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8"), "review me");
  assert.equal(context.exportFile, path.join(workDir, "export.json"));
  assert.equal(stdin, null);
  assert.throws(() => devin.buildRun({ prompt: "x" }), /workDir/);
});

test("devin read-only runs pass a config that keeps the user's settings and adds deny rules", () => {
  const devinModule = devinMod;
  const home = makeTempDir();
  fs.mkdirSync(path.join(home, ".config", "devin"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".config", "devin", "config.json"),
    JSON.stringify({ agent: { model: "swe-2-1-xhigh" }, permissions: { allow: ["Exec(npm)"], ask: ["Read(private/**)"], deny: ["Exec(sudo)"] } })
  );
  const workDir = makeTempDir();
  const repo = path.join(home, "src", "repo");
  const { args } = devin.buildRun({ prompt: "x", write: false, workDir, cwd: repo, env: { HOME: home } });
  const configFile = args[args.indexOf("--config") + 1];
  assert.equal(path.dirname(configFile), workDir, "the config lives in the run's private temp dir");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(config.agent.model, "swe-2-1-xhigh");
  assert.deepEqual(Object.keys(config.permissions), ["deny"]);
  assert.ok(config.permissions.deny.includes("Read(private/**)"));
  assert.ok(config.permissions.deny.includes("mcp__*"));
  assert.equal(config.permissions.deny[0], "Exec(sudo)");
  for (const rule of devinModule.READ_ONLY_DENY) {
    assert.ok(config.permissions.deny.includes(rule), rule);
  }
  assert.ok(config.permissions.deny.includes(`Read(${path.join(home, ".ssh")}/**)`));
  assert.ok(config.permissions.deny.includes(`Read(${path.join(home, ".netrc")})`));

  // No or broken user config: deny rules only. XDG and Windows locations are honoured.
  const bare = devinModule.buildReadOnlyConfig({ userConfig: ["not", "an", "object"], home, repoRoot: repo });
  assert.deepEqual(Object.keys(bare), ["permissions"]);
  assert.equal(devinModule.userConfigPath({ env: { XDG_CONFIG_HOME: "/x" }, platform: "linux", home: "/h" }), path.join("/x", "devin", "config.json"));
  assert.equal(devinModule.userConfigPath({ env: {}, platform: "darwin", home: "/h" }), path.join("/h", ".config", "devin", "config.json"));
  assert.equal(devinModule.userConfigPath({ env: { APPDATA: "C:\\A" }, platform: "win32", home: "C:\\h" }), "C:\\A\\devin\\config.json");
  assert.equal(devinModule.userConfigPath({ env: {}, platform: "win32", home: "C:\\h" }), "C:\\h\\AppData\\Roaming\\devin\\config.json");

  const write = devin.buildRun({ prompt: "fix", write: true, workDir: makeTempDir(), env: { HOME: home } });
  assert.ok(!write.args.includes("--config"), "write runs keep the user's own permissions");
});

test("sensitive read paths cover credential dirs but never the repository itself", () => {
  const home = "/home/u";
  const all = sensitiveReadPaths({ home });
  assert.ok(all.includes("/home/u/.ssh") && all.includes("/home/u/.config") && all.includes("/home/u/Library/Application Support"));
  const inConfig = sensitiveReadPaths({ home, repoRoot: "/home/u/.config/nvim" });
  assert.ok(!inConfig.includes("/home/u/.config"), "a repo under ~/.config stays readable");
  assert.ok(inConfig.includes("/home/u/.ssh"));
  assert.ok(!sensitiveReadPaths({ home, repoRoot: "/home/u/.ssh" }).includes("/home/u/.ssh"));
  assert.deepEqual(sensitiveReadPaths({}), []);
});

test("confineReadPaths denies every existing path except the way to the kept trees", () => {
  const { confineReadPaths } = commonModule;
  const top = fs.realpathSync(makeTempDir());
  for (const dir of ["home/u/repo/src", "home/u/repo2", "home/u/other", "home/v", "etc", "real/target"]) {
    fs.mkdirSync(path.join(top, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(top, "home/u/secret.txt"), "s");
  fs.symlinkSync(path.join(top, "home/u/repo"), path.join(top, "home/u/repo-link"));
  fs.symlinkSync(path.join(top, "real/target"), path.join(top, "home/u/elsewhere-link"));
  const repo = path.join(top, "home/u/repo");
  // List only inside the test tree: the real temp dir can hold tens of thousands of entries.
  const scopedFs = { ...fs, readdirSync: (dir) => (dir === top || dir.startsWith(`${top}${path.sep}`) ? fs.readdirSync(dir) : []) };
  const denied = confineReadPaths([repo, path.join(repo, ".git"), null], { fsImpl: scopedFs });
  for (const blocked of ["home/u/repo2", "home/u/other", "home/u/secret.txt", "home/v", "etc", "real", "home/u/elsewhere-link"]) {
    assert.ok(denied.includes(path.join(top, blocked)), blocked);
  }
  assert.ok(!denied.some((entry) => entry === repo || entry.startsWith(`${repo}${path.sep}`)), "nothing inside the repo");
  assert.ok(!denied.includes(path.join(top, "home/u/repo-link")), "a symlink that leads into the repo stays readable");
  assert.ok(!denied.includes(path.join(top, "home/u")), "ancestors stay reachable");
  assert.deepEqual(confineReadPaths([]), []);
  assert.throws(() => confineReadPaths([repo], { fsImpl: scopedFs, maxEntries: 1 }), /Too many paths/);
  // Unreadable ancestors are skipped, not fatal.
  const fakeFs = { readdirSync: () => { throw new Error("EACCES"); }, realpathSync: (p) => p };
  assert.deepEqual(confineReadPaths(["/a/b"], { fsImpl: fakeFs }), []);
});

test("devin read rules use dir/** for directories and exact rules for files", () => {
  const { readRulesFor, readOnlyDeniedPaths } = devinMod;
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, "f.txt"), "x");
  assert.deepEqual(readRulesFor(dir), [`Read(${dir}/**)`]);
  assert.deepEqual(readRulesFor(path.join(dir, "f.txt")), [`Read(${path.join(dir, "f.txt")})`]);
  assert.deepEqual(readRulesFor(path.join(dir, "missing")), [`Read(${path.join(dir, "missing")})`, `Read(${path.join(dir, "missing")}/**)`]);

  const home = "/home/u";
  assert.deepEqual(readOnlyDeniedPaths({ home }), commonModule.sensitiveReadPaths({ home }), "no repo: credentials only");
  const confined = readOnlyDeniedPaths({ repoRoot: "/nope/repo", home, gitDir: "/nope/repo/.git", confine: (keeps) => {
    assert.ok(keeps.includes("/nope/repo") && keeps.includes("/nope/repo/.git"));
    return ["/other"];
  } });
  assert.equal(confined[0], "/other");
  assert.ok(confined.includes("/home/u/.ssh"));
  const fallback = readOnlyDeniedPaths({ repoRoot: "/r", home, confine: () => { throw new Error("too many"); } });
  assert.deepEqual(fallback, commonModule.sensitiveReadPaths({ home, repoRoot: "/r" }));
});

test("devin read-only config confines reads to the real repository", () => {
  const repo = makeRepoForGuard();
  const home = makeTempDir();
  const { args } = devin.buildRun({ prompt: "x", write: false, workDir: makeTempDir(), cwd: repo, env: { HOME: home } });
  const deny = JSON.parse(fs.readFileSync(args[args.indexOf("--config") + 1], "utf8")).permissions.deny;
  const real = fs.realpathSync(repo);
  assert.ok(!deny.some((rule) => rule.includes(`${real}/`) || rule.includes(`${real})`) || rule.includes(`${repo})`)), "no rule touches the repository");
  assert.ok(deny.includes(`Read(${path.join(home, ".ssh")})`), "credential paths are always denied");
});

test("agy read-only settings go to a file in the run dir when one is given", () => {
  const workDir = makeTempDir();
  const { args } = agy.buildRun({ prompt: "x", write: false, workDir, cwd: "/repo", env: { HOME: "/home/u" } });
  const file = args[args.indexOf("--settings") + 1];
  assert.equal(path.dirname(file), workDir);
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(settings.permissions.deny.includes("read_file(/home/u/.aws)"));
  assert.ok(!agy.buildRun({ prompt: "x", write: true, workDir }).args.includes("--settings"));
});

test("devin write runs use autonomous mode inside the sandbox; trust is opt-in", () => {
  const { args } = devin.buildRun({ prompt: "fix", write: true, workDir: makeTempDir(), resumeSessionId: "s1", trustWorkspace: true });
  assert.equal(args[args.indexOf("--permission-mode") + 1], "autonomous");
  assert.ok(args.includes("--sandbox"));
  assert.equal(args[args.indexOf("--resume") + 1], "s1");
  assert.equal(args[args.indexOf("--respect-workspace-trust") + 1], "false");
  assert.equal(devin.resumeCommand("s1"), "devin --resume s1");
});

test("devin parser reads stdout text and the exported session id", () => {
  const workDir = makeTempDir();
  const exportFile = path.join(workDir, "export.json");
  fs.writeFileSync(exportFile, JSON.stringify({ session_id: "happy-cat", final_metrics: { total_steps: 4 } }));
  const { parser, events } = feed(devin, { exportFile }, ["line one", "line two"]);
  const outcome = parser.finish({ ...ok, stdout: "\u001b[1mAnswer\u001b[0m\n" });
  assert.equal(outcome.finalMessage, "Answer");
  assert.equal(outcome.sessionId, "happy-cat");
  assert.deepEqual(outcome.usage, { total_steps: 4 });
  assert.equal(events.length, 1);
});

test("devin parser explains trust failures and other errors", () => {
  const exportFile = path.join(makeTempDir(), "missing.json");
  const trust = feed(devin, { exportFile }, []).parser.finish({ ...ok, exitCode: 1, stderr: "Error: Refusing to run in an untrusted workspace: /x" });
  assert.match(trust.error, /--trust-workspace/);
  assert.equal(trust.sessionId, null);
  assert.match(feed(devin, { exportFile }, []).parser.finish({ ...ok, exitCode: 2, stderr: "boom" }).error, /boom/);
  assert.match(feed(devin, { exportFile }, []).parser.finish({ ...ok, exitCode: null, signal: "SIGKILL" }).error, /SIGKILL/);
  assert.match(feed(devin, { exportFile }, []).parser.finish(ok).error, /without a final message/);
  assert.match(feed(devin, { exportFile }, []).parser.finish({ ...ok, timedOut: true }).error, /time limit/);
  assert.match(feed(devin, { exportFile }, []).parser.finish({ ...ok, spawnError: new Error("x") }).error, /Could not start devin/);
});

test("devin auth status parses devin auth status", () => {
  const { env } = fakeEnv("devin");
  assert.equal(devin.getAuthStatus({ env }).loggedIn, true);
  assert.equal(devin.getAuthStatus({ env: { ...env, FAKE_MODE: "badauth" } }).loggedIn, false);
});

// ------------------------------------------------------------------ common

test("common helpers resolve binaries and describe tools", () => {
  assert.equal(resolveBinary(pi, {}), "pi");
  assert.equal(resolveBinary(pi, { PI_PLUGIN_BINARY: " /x/pi " }), "/x/pi");
  assert.equal(checkBinary(pi, { env: { ...process.env, PI_PLUGIN_BINARY: "/nonexistent/pi" } }).available, false);
  assert.equal(describeTool("read", { path: "a.js" }, { review: true }).phase, "reviewing");
  assert.equal(describeTool("grep", {}).message, "Calling grep");
  assert.equal(describeTool("bash", { command: "ls" }, { review: true }).phase, "reviewing");
  assert.equal(describeTool("bash", { command: "ls" }).phase, "running");
  assert.equal(shorten("x".repeat(200), 10).length, 10);
});
