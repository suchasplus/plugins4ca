import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { fakeEnv, makeTempDir, pluginLib } from "./helpers.mjs";

const pi = (await import(pluginLib("pi", "backends/pi.mjs"))).default;
const { READ_ONLY_TOOLS, readPiDefaults } = await import(pluginLib("pi", "backends/pi.mjs"));
const agy = (await import(pluginLib("agy", "backends/agy.mjs"))).default;
const agyModule = await import(pluginLib("agy", "backends/agy.mjs"));
const { buildUserMessage } = agyModule;
const devin = (await import(pluginLib("devin", "backends/devin.mjs"))).default;
const { describeTool, resolveBinary, checkBinary, shorten } = await import(pluginLib("pi", "backends/common.mjs"));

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
  assert.ok(!args.includes("--settings"));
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

test("agy auth status uses agy usage", () => {
  const { env } = fakeEnv("agy");
  const status = agy.getAuthStatus({ env });
  assert.equal(status.loggedIn, true);
  assert.match(status.detail, /90%/);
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
