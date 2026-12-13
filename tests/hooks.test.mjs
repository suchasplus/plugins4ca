import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { fakeEnv, git, makeRepo, makeTempDir, pluginLib, REPO_ROOT, pluginScript, runCompanion, runCompanionJson } from "./helpers.mjs";

const NAME_PI = "Pi";

function runHook(id, script, input, { env, args = [] }) {
  return spawnSync(process.execPath, [pluginScript(id, script), ...args], { env, input: JSON.stringify(input), encoding: "utf8", timeout: 60000 });
}

test("SessionStart exports plugin-scoped session id and data dir", () => {
  const { env } = fakeEnv("agy");
  const envFile = path.join(makeTempDir(), "env.sh");
  const result = runHook("agy", "session-lifecycle-hook.mjs", { session_id: "s'1", transcript_path: "/home/u/.claude/projects/p/s 1.jsonl" }, {
    env: { ...env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: "/data/agy-plugin4review" },
    args: ["SessionStart"]
  });
  assert.equal(result.status, 0, result.stderr);
  const exported = fs.readFileSync(envFile, "utf8");
  assert.match(exported, /export AGY_COMPANION_SESSION_ID='s'"'"'1'/);
  assert.match(exported, /export AGY_PLUGIN_DATA='\/data\/agy-plugin4review'/);
  assert.match(exported, /export AGY_PLUGIN_TRANSCRIPT='\/home\/u\/\.claude\/projects\/p\/s 1\.jsonl'/);
  assert.ok(!/CLAUDE_PLUGIN_DATA/.test(exported));
});

test("SessionEnd removes the session's jobs and kills running ones", async () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_MODE: "sleep", PI_COMPANION_SESSION_ID: "sess-1" });
  const launched = runCompanionJson("pi", ["task", "--background", "sleepy"], { cwd: repo, env });
  const jobId = launched.json.jobId;
  const { waitFor, isAlive } = await import("./helpers.mjs");
  const job = await waitFor(() => {
    const snapshot = runCompanionJson("pi", ["status", jobId], { cwd: repo, env }).json;
    return snapshot?.job?.childPid ? snapshot.job : null;
  });
  const result = runHook("pi", "session-lifecycle-hook.mjs", { session_id: "sess-1", cwd: repo }, { env, args: ["SessionEnd"] });
  assert.equal(result.status, 0, result.stderr);
  await waitFor(() => !isAlive(job.childPid));
  assert.equal(runCompanionJson("pi", ["status", "--all"], { cwd: repo, env }).json.running.length, 0);

  const { cleanupSessionJobs } = await import(pluginScript("pi", "session-lifecycle-hook.mjs"));
  assert.equal(cleanupSessionJobs(null, "x"), 0);
  assert.equal(cleanupSessionJobs(makeTempDir(), "x"), 0);
});

test("stop gate is a no-op when disabled and notes running jobs", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("devin");
  const result = runHook("devin", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "s" }, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("stop gate allows on ALLOW and blocks on BLOCK", () => {
  const repo = makeRepo();
  const allowEnv = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["ALLOW: no edits in last turn"]) });
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env: allowEnv.env });
  const allowed = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, last_assistant_message: "Done." }, { env: allowEnv.env });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
  const calls = fs.readFileSync(allowEnv.log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls[0].argv.includes("--tools"), "stop gate must run read-only");
  assert.match(calls[0].input, /Previous Claude response:\nDone\./);
  assert.match(calls[0].input, /\/cc-pi:setup/);

  const blockEnv = { ...allowEnv.env, FAKE_RESPONSES: JSON.stringify(["BLOCK: transfer still credits first"]), FAKE_COUNTER: path.join(makeTempDir(), "c") };
  const blocked = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo }, { env: blockEnv });
  const decision = JSON.parse(blocked.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /transfer still credits first/);

  const missing = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo }, { env: { ...allowEnv.env, PI_PLUGIN_BINARY: "/nonexistent/pi" } });
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /not set up for the review gate/);

  const failing = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo }, { env: { ...allowEnv.env, FAKE_MODE: "crash" } });
  assert.equal(JSON.parse(failing.stdout).decision, "block");
});

test("parseStopReviewOutput handles every answer shape", async () => {
  const { parseStopReviewOutput, buildStopReviewPrompt } = await import(pluginScript("agy", "stop-review-gate-hook.mjs"));
  assert.equal(parseStopReviewOutput("ALLOW: fine").ok, true);
  assert.equal(parseStopReviewOutput("**ALLOW: fine**").ok, true);
  assert.match(parseStopReviewOutput("BLOCK: broken\nmore").reason, /broken/);
  assert.match(parseStopReviewOutput("BLOCK:").reason, /BLOCK:/);
  assert.match(parseStopReviewOutput("").reason, /no final output/);
  assert.match(parseStopReviewOutput("maybe").reason, /unexpected answer/);
  assert.match(buildStopReviewPrompt({}), /stop-gate review/);
  assert.ok(!buildStopReviewPrompt({}).includes("Previous Claude response"));
});

test("interpretStopReviewResult maps every companion outcome to a verdict", async () => {
  const { interpretStopReviewResult } = await import(pluginScript("pi", "stop-review-gate-hook.mjs"));
  const ok = (rawOutput) => ({ status: 0, stdout: JSON.stringify({ status: 0, rawOutput }), stderr: "" });
  assert.equal(interpretStopReviewResult(ok("ALLOW: fine")).ok, true);
  const blocked = interpretStopReviewResult(ok("BLOCK: overdraft"));
  assert.equal(blocked.finding, true);
  assert.match(blocked.reason, /overdraft/);

  const timedOut = interpretStopReviewResult({ error: { code: "ETIMEDOUT" }, status: null, stdout: "", stderr: "" });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.finding, undefined, "a timeout is a failure, not a finding");
  assert.match(timedOut.reason, /timed out after 15 minutes\. Run \/cc-pi:review --wait/);

  assert.match(interpretStopReviewResult({ status: 0, stdout: "not json", stderr: "" }).reason, /returned invalid JSON/);
  assert.match(interpretStopReviewResult({ status: 0, stdout: "", stderr: "" }).reason, /returned invalid JSON/);

  // The payload's own error wins over stderr, and only its first line is kept.
  const payloadError = interpretStopReviewResult({
    status: 0,
    stdout: JSON.stringify({ status: 1, error: "quota exhausted\nstack…", rawOutput: "ALLOW: printed before failing" }),
    stderr: "ignored"
  });
  assert.equal(payloadError.ok, false);
  assert.match(payloadError.reason, /review failed: quota exhausted Run \/cc-pi:review/);
  assert.doesNotMatch(payloadError.reason, /stack|ignored/);

  assert.match(interpretStopReviewResult({ status: 2, stdout: "garbage", stderr: "\n  boom\nmore" }).reason, /review failed: boom Run/);
  assert.match(interpretStopReviewResult({ status: 2, stdout: "", stderr: "" }).reason, /review failed\. Run \/cc-pi:review/);
  assert.match(interpretStopReviewResult({ status: 1, stdout: undefined, stderr: undefined }).reason, /review failed\. Run/);
});

test("stop gate reports a running job of this session in notes and block reasons", async () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_MODE: "sleep", PI_COMPANION_SESSION_ID: "sess-run" });
  const launched = runCompanionJson("pi", ["task", "--background", "sleepy"], { cwd: repo, env });
  const jobId = launched.json.jobId;
  const { waitFor } = await import("./helpers.mjs");
  await waitFor(() => runCompanionJson("pi", ["status", jobId], { cwd: repo, env }).json?.job?.status === "running");
  const hookEnv = { ...env, FAKE_MODE: "", FAKE_RESPONSES: JSON.stringify(["BLOCK: still wrong"]) };
  delete hookEnv.PI_COMPANION_SESSION_ID;
  try {
    // Gate off: only a note on stderr.
    const off = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "sess-run" }, { env: hookEnv });
    assert.equal(off.status, 0, off.stderr);
    assert.equal(off.stdout, "");
    assert.match(off.stderr, new RegExp(`job ${jobId} is still running\\. Check /cc-pi:status and use /cc-pi:cancel ${jobId}`));

    // Another session's job is not this session's business.
    const other = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "someone-else" }, { env: hookEnv });
    assert.doesNotMatch(other.stderr, /still running/);

    runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env: hookEnv });
    // Gate on but the CLI is missing: setup hint plus the running note.
    const missing = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "sess-run" }, { env: { ...hookEnv, PI_PLUGIN_BINARY: "/nonexistent/pi" } });
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /not set up for the review gate[\s\S]*still running/);

    // A no-change turn skips the review but still notes the job.
    const quiet = writeTranscript([userPrompt("status?"), toolUse("Read", { file_path: "bank.py" })]);
    const skipped = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "sess-run", transcript_path: quiet }, { env: hookEnv });
    assert.equal(skipped.stdout, "");
    assert.match(skipped.stderr, /still running/);

    // A block reason leads with the running job.
    const blocked = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "sess-run" }, { env: hookEnv });
    const decision = JSON.parse(blocked.stdout);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, new RegExp(`^${NAME_PI} job ${jobId} is still running[\\s\\S]*still wrong`));

    // An ALLOW lets Claude stop with the note.
    const allowed = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, session_id: "sess-run" }, {
      env: { ...hookEnv, FAKE_RESPONSES: JSON.stringify(["ALLOW: fine"]), FAKE_COUNTER: path.join(makeTempDir(), "c") }
    });
    assert.equal(allowed.stdout, "");
    assert.match(allowed.stderr, /still running/);
  } finally {
    runCompanionJson("pi", ["cancel", jobId], { cwd: repo, env });
  }
});

test("stop gate reads cwd from CLAUDE_PROJECT_DIR, accepts empty input, and fails cleanly on bad input", () => {
  const repo = makeRepo();
  const { env, log } = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["BLOCK: from project dir"]) });
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const fromEnv = spawnSync(process.execPath, [pluginScript("pi", "stop-review-gate-hook.mjs")], {
    env: { ...env, CLAUDE_PROJECT_DIR: repo },
    input: "",
    encoding: "utf8",
    timeout: 60000
  });
  assert.equal(fromEnv.status, 0, fromEnv.stderr);
  assert.match(JSON.parse(fromEnv.stdout).reason, /from project dir/);
  assert.match(fs.readFileSync(log, "utf8"), /other\.balance \+= amount/, "the review ran in the project dir");

  const bad = spawnSync(process.execPath, [pluginScript("pi", "stop-review-gate-hook.mjs")], { env, input: "{not json", encoding: "utf8", timeout: 60000 });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /JSON/);
});

test("render helpers produce status, results and cancel reports", async () => {
  const render = await import(pluginLib("devin", "render.mjs"));
  const job = { id: "task-1", status: "completed", kindLabel: "rescue", title: "Devin Task", threadId: "s1", jobClass: "task", write: true, summary: "did it", phase: "done", duration: "3s", logFile: "/l" };
  const detail = render.renderJobStatusReport(job);
  assert.match(detail, /Resume in Devin: devin --resume s1/);
  assert.match(detail, /\/cc-devin:review --wait/);
  const status = render.renderStatusReport({ config: { stopReviewGate: true }, running: [{ ...job, status: "running", elapsed: "1s", progressPreview: ["Calling read"] }], latestFinished: job, recent: [{ ...job, id: "task-0", status: "failed" }], needsReview: true });
  assert.match(status, /\| task-1 \| rescue \| running/);
  assert.match(status, /stop-time review gate is enabled/);
  assert.match(render.renderStatusReport({ config: {}, running: [], latestFinished: null, recent: [] }), /No jobs recorded yet/);
  assert.match(render.renderStoredJobResult(job, { result: { rawOutput: "raw" }, threadId: "s1" }), /raw\n\nDevin session ID: s1/);
  assert.match(render.renderStoredJobResult({ ...job, threadId: null }, { rendered: "R" }), /^R\n$/);
  assert.match(render.renderStoredJobResult({ ...job, errorMessage: "boom" }, null), /boom/);
  assert.match(render.renderStoredJobResult({ ...job, threadId: null }, { errorMessage: "e2" }), /e2/);
  assert.match(render.renderStoredJobResult({ ...job, threadId: null }, {}), /No captured result/);
  assert.match(render.renderCancelReport(job), /Cancelled task-1/);
  assert.match(render.renderTaskResult({ failureMessage: "" }), /did not return a final message/);
  assert.match(render.renderReviewResult({ parsed: { verdict: "x" }, rawOutput: "{}" }, { reviewLabel: "Review", targetLabel: "t" }), /unexpected review shape/);
  const full = render.renderReviewResult(
    { parsed: { verdict: "approve", summary: "ok", findings: [{ severity: "low", title: "", body: "", file: "", line_start: 2 }, { severity: "critical", title: "Big", body: "b", file: "f", line_start: 1, line_end: 1, recommendation: "fix" }, null], next_steps: ["one", ""] } },
    { reviewLabel: "Review", targetLabel: "t" }
  );
  assert.ok(full.indexOf("[critical] Big") < full.indexOf("[low]"));
  assert.match(full, /Next steps:\n- one/);
  assert.match(render.renderSetupReport({ ready: false, node: { detail: "v1" }, backend: { detail: "d" }, auth: { detail: "a" }, reviewGateEnabled: false, actionsTaken: ["did"], nextSteps: ["do"] }), /Actions taken:\n- did/);
});

function writeTranscript(entries) {
  const file = path.join(makeTempDir(), "transcript.jsonl");
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n{partial`);
  return file;
}

const userPrompt = (text) => ({ type: "user", message: { role: "user", content: text } });
const toolUse = (name, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });
const toolResult = () => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } });

function gateEnv(responses) {
  const setup = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(responses) });
  return setup;
}

test("stop gate skips the backend when the last turn made no edits and ran no shell", () => {
  const repo = makeRepo();
  const { env, log } = gateEnv(["BLOCK: should never run"]);
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const transcript = writeTranscript([
    userPrompt("edit it"),
    toolUse("Edit", { file_path: path.join(repo, "bank.py") }),
    toolResult(),
    userPrompt("what is the status?"),
    toolUse("Read", { file_path: path.join(repo, "bank.py") }),
    { type: "user", isMeta: true, message: { role: "user", content: "<system reminder>" } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/x" } }] } }
  ]);
  const result = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, transcript_path: transcript }, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(fs.existsSync(log), false, "backend never started");
});

test("stop gate hands the reviewer the last turn's edits as evidence", () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "notes.md"), "older uncommitted change\n");
  fs.writeFileSync(path.join(repo, "新文件.py"), "print('NEW_FILE_BODY')\n");
  const { env, log } = gateEnv(["ALLOW: fine"]);
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const transcript = writeTranscript([
    userPrompt([{ type: "text", text: "fix transfer" }]),
    toolUse("Edit", { file_path: path.join(repo, "bank.py") }),
    toolUse("Write", { file_path: "新文件.py" }),
    toolUse("Write", { file_path: "/etc/elsewhere.conf" }),
    toolUse("Bash", { command: "pytest" })
  ]);
  const result = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, transcript_path: transcript, last_assistant_message: "Done." }, { env });
  assert.equal(result.status, 0, result.stderr);
  const [call] = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.match(call.input, /<previous_turn_evidence>/);
  assert.match(call.input, /Files the previous turn edited directly:\n- .*bank\.py/);
  assert.match(call.input, /\+    def transfer\(self, other, amount\):/);
  assert.match(call.input, /NEW_FILE_BODY/);
  assert.match(call.input, /outside this repository \(not shown\): \/etc\/elsewhere\.conf/);
  assert.match(call.input, /also ran shell commands[\s\S]*\?\? notes\.md/);
  // The turn ran Bash, so other uncommitted changes are shown too (flagged as possibly older).
  assert.match(call.input, /## Other new files[\s\S]*older uncommitted change/);
});

test("stop gate falls back to the whole working tree when the transcript is unreadable", async () => {
  const repo = makeRepo();
  const { buildTurnEvidence, readLastTurnActivity } = await import(pluginLib("pi", "turn-evidence.mjs"));
  assert.equal(readLastTurnActivity(null), null);
  assert.equal(readLastTurnActivity(path.join(makeTempDir(), "missing.jsonl")), null);
  assert.equal(readLastTurnActivity(writeTranscript([toolResult()])), null, "no real user prompt");
  const evidence = buildTurnEvidence(repo, null);
  assert.match(evidence, /could not be read/);
  assert.match(evidence, /M bank\.py/);
  assert.match(evidence, /other\.balance \+= amount/);
  assert.match(buildTurnEvidence(repo, null, { maxBytes: 100 }), /Evidence truncated at 100 bytes/);

  const fresh = makeTempDir();
  spawnSync("git", ["init", "-q"], { cwd: fresh });
  fs.writeFileSync(path.join(fresh, "a.txt"), "first\n");
  spawnSync("git", ["add", "a.txt"], { cwd: fresh });
  const noHead = buildTurnEvidence(fresh, { files: [path.join(fresh, "a.txt")], usedShell: false });
  assert.match(noHead, /\+first/, "repos without commits still get a diff");
  const reverted = buildTurnEvidence(repo, { files: [path.join(repo, "missing-now.py")], usedShell: false });
  assert.match(reverted, /no tracked changes/);
});

test("stop gate blocks a failed run even if it printed ALLOW first", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["ALLOW: looks fine"]), FAKE_MODE: "reply-then-fail" });
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const result = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo }, { env });
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /review failed: .*crashed after replying/);
});

test("a shell-only turn still gives the reviewer the diff and new file bodies", async () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "a&b.py"), "SHELL_CREATED = True\n");
  const { buildTurnEvidence } = await import(pluginLib("pi", "turn-evidence.mjs"));
  const evidence = buildTurnEvidence(repo, { files: [], usedShell: true });
  assert.match(evidence, /made no direct file edits/);
  assert.match(evidence, /## Other uncommitted changes against HEAD[\s\S]*other\.balance \+= amount/);
  assert.match(evidence, /## Other new files[\s\S]*SHELL_CREATED = True/);

  // Without shell commands, only the directly edited files are shown.
  const editsOnly = buildTurnEvidence(repo, { files: [path.join(repo, "bank.py")], usedShell: false });
  assert.doesNotMatch(editsOnly, /SHELL_CREATED/);
  assert.match(editsOnly, /other\.balance \+= amount/);

  // Files already shown as direct edits are not repeated.
  const both = buildTurnEvidence(repo, { files: [path.join(repo, "bank.py")], usedShell: true });
  assert.equal(both.match(/other\.balance \+= amount/g).length, 1);
});

test("staged renames do not break the partly staged section of the evidence", async () => {
  const repo = makeRepo({ dirty: false });
  fs.mkdirSync(path.join(repo, "src"));
  const body = Array.from({ length: 20 }, (_, index) => `LINE_${index} = ${index}\n`).join("");
  fs.writeFileSync(path.join(repo, "src", "old.py"), body);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "src"]);
  // A staged rename whose original path is "src/…": misparsed, it became the pathspec
  // "/old.py", git failed, and the whole section read "(none)".
  git(repo, ["mv", "src/old.py", "src/new.py"]);
  fs.writeFileSync(path.join(repo, "src", "new.py"), `${body}RENAMED_STAGED = 1\n`);
  git(repo, ["add", "src/new.py"]);
  fs.appendFileSync(path.join(repo, "src", "new.py"), "RENAMED_WORKTREE = 1\n");
  fs.writeFileSync(path.join(repo, "bank.py"), "class Account:\n    INDEX_ONLY = 1\n");
  git(repo, ["add", "bank.py"]);
  fs.writeFileSync(path.join(repo, "bank.py"), "class Account:\n    WORKTREE = 1\n");
  const { buildTurnEvidence, partlyStagedPaths } = await import(pluginLib("pi", "turn-evidence.mjs"));
  assert.deepEqual(partlyStagedPaths("RM src/new.py\0src/old.py\0MM bank.py\0R  a.py\0b.py\0M  c.py\0"), [
    "src/new.py",
    "src/old.py",
    "bank.py"
  ]);
  assert.deepEqual(partlyStagedPaths(null), []);
  const evidence = buildTurnEvidence(repo, { files: [], usedShell: true });
  const section = evidence.split("## Staged changes of partly staged files (index against HEAD)")[1] ?? "";
  assert.match(section, /\+    INDEX_ONLY = 1/, "the staged content of a partly staged file is shown");
  assert.match(section, /rename from src\/old\.py[\s\S]*\+RENAMED_STAGED = 1/, "a staged rename is paired with its original path");
  assert.doesNotMatch(section, /RENAMED_WORKTREE/, "only the index side is in this section");
});

test("commits made during the turn are recovered from the reflog as evidence", async () => {
  const repo = makeRepo({ dirty: false });
  const { buildTurnEvidence, readLastTurnActivity } = await import(pluginLib("pi", "turn-evidence.mjs"));
  const startedAt = new Date(Date.now() - 2000).toISOString();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  fs.writeFileSync(path.join(repo, "bank.py"), "COMMITTED_IN_TURN = 1\n");
  spawnSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "turn commit"], { cwd: repo });
  const transcript = writeTranscript([{ ...userPrompt("commit it"), timestamp: startedAt }, toolUse("Bash", { command: "git commit -am x" })]);
  const activity = readLastTurnActivity(transcript, repo);
  assert.equal(activity.startedAt, startedAt);
  const evidence = buildTurnEvidence(repo, activity);
  assert.match(evidence, /## Commits made during the previous turn\n\n[0-9a-f]+ turn commit/);
  assert.match(evidence, /\+COMMITTED_IN_TURN = 1/);

  const noTime = buildTurnEvidence(repo, { ...activity, startedAt: null });
  assert.doesNotMatch(noTime, /Commits made during/);
});

test("a stop gate re-entered after its own failure lets Claude stop instead of looping", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_MODE: "crash" });
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const first = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo }, { env });
  assert.equal(JSON.parse(first.stdout).decision, "block", "first failure still blocks");
  const again = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, stop_hook_active: true }, { env });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, "");
  assert.match(again.stderr, /failed again, so the gate is letting Claude stop/);

  // Real findings still block when re-entered: that is the gate's purpose.
  const blockEnv = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["BLOCK: still broken"]) });
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env: blockEnv.env });
  const blocked = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, stop_hook_active: true }, { env: blockEnv.env });
  assert.equal(JSON.parse(blocked.stdout).decision, "block");
  assert.match(JSON.parse(blocked.stdout).reason, /still broken/);
});

test("edits delegated to a subagent or other tools are never skipped by the gate", async () => {
  const repo = makeRepo();
  const { env, log } = gateEnv(["ALLOW: fine"]);
  runCompanion("pi", ["setup", "--enable-review-gate"], { cwd: repo, env });
  const transcript = writeTranscript([
    userPrompt("/devin:rescue --fresh fix it"),
    toolUse("Agent", { subagent_type: "devin:devin-rescue", prompt: "fix it" }),
    { type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "bank.py" } }] } },
    toolUse("Read", { file_path: "bank.py" })
  ]);
  const result = runHook("pi", "stop-review-gate-hook.mjs", { cwd: repo, transcript_path: transcript }, { env });
  assert.equal(result.status, 0, result.stderr);
  const [call] = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.match(call.input, /also ran shell commands or other tools \(Agent\)/);
  // The instructions must count indirect changes too, matching the evidence.
  assert.match(call.input, /shell commands \(patch scripts, formatters, commits\), or delegated agents and tools/);
  assert.doesNotMatch(call.input, /Only direct edits made in that specific turn count/);
  assert.match(call.input, /other\.balance \+= amount/);

  const { readLastTurnActivity, mayHaveIndirectChanges } = await import(pluginLib("pi", "turn-evidence.mjs"));
  const readOnly = readLastTurnActivity(writeTranscript([userPrompt("look"), toolUse("Read", {}), toolUse("Grep", {}), toolUse("WebSearch", {})]));
  assert.equal(mayHaveIndirectChanges(readOnly), false);
  const mcp = readLastTurnActivity(writeTranscript([userPrompt("x"), toolUse("mcp__github__create_file", {})]));
  assert.deepEqual(mcp.otherTools, ["mcp__github__create_file"]);
  assert.equal(mayHaveIndirectChanges(mcp), true);
});

test("review-gate lib: host-neutral prompt and every answer shape", async () => {
  const gate = await import(pluginLib("pi", "review-gate.mjs"));
  const root = path.join(REPO_ROOT, "plugins", "cc-pi");
  const withResponse = gate.buildReviewGatePrompt(root, { host: "pi", setupCommand: "/x-setup", statusCommand: "/x-status", lastResponse: " Done. ", evidence: "EVIDENCE" });
  assert.match(withResponse, /previous pi turn/);
  assert.match(withResponse, /\/x-setup or \/x-status/);
  assert.match(withResponse, /Previous pi response:\nDone\./);
  assert.match(withResponse, /EVIDENCE/);
  assert.doesNotMatch(withResponse, /\{\{|Claude/);
  const bare = gate.buildReviewGatePrompt(root, { host: "Claude", setupCommand: "/a", statusCommand: "/b" });
  assert.doesNotMatch(bare, /Previous Claude response/);
  assert.match(bare, /\(no evidence collected\)/);

  const opts = { name: "Pi", manualHint: "HINT" };
  assert.deepEqual(gate.parseReviewGateOutput("**ALLOW: fine**", opts), { ok: true, reason: null });
  const block = gate.parseReviewGateOutput("BLOCK: broken\nmore", opts);
  assert.equal(block.finding, true);
  assert.match(block.reason, /found issues .*: broken$/);
  assert.match(gate.parseReviewGateOutput("BLOCK:", opts).reason, /BLOCK:$/);
  for (const raw of ["", null, "maybe"]) {
    const result = gate.parseReviewGateOutput(raw, opts);
    assert.equal(result.ok, false);
    assert.equal(result.finding, undefined);
    assert.match(result.reason, /HINT$/);
  }
});
