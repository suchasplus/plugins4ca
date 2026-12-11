import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BACKENDS, fakeEnv, makeRepo, makeTempDir, pluginLib, readLog, runCompanion, runCompanionJson, waitFor } from "./helpers.mjs";

const transfer = await import(pluginLib("pi", "claude-transfer.mjs"));

const line = (entry) => JSON.stringify(entry);

function writeTranscript(claudeDir, cwd, name, entries) {
  const dir = path.join(claudeDir, "projects", transfer.claudeProjectSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${entries.map(line).join("\n")}\n`);
  return file;
}

const SAMPLE = [
  { type: "custom-title", customTitle: 'Fix "transfer" bug' },
  { type: "user", message: { role: "user", content: "Please fix the transfer bug in bank.py" } },
  { type: "user", isMeta: true, message: { content: "<local-command-caveat>meta</local-command-caveat>" } },
  { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "I will reorder the debit." }, { type: "tool_use", name: "Edit", input: {} }] } },
  { type: "user", message: { content: [{ type: "tool_result", content: "SECRET TOOL OUTPUT" }] } },
  { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "subagent chatter" }] } },
  { type: "user", message: { content: [{ type: "text", text: "Looks good<system-reminder>hidden reminder</system-reminder>" }] } },
  { type: "system", content: "system line" },
  "not json"
];

test("project slug matches Claude Code's folder naming", () => {
  assert.equal(transfer.claudeProjectSlug("/Users/me/agentic/plugin4review"), "-Users-me-agentic-plugin4review");
  assert.equal(transfer.claudeProjectSlug("/tmp/a.b_c"), "-tmp-a-b-c");
  assert.equal(transfer.claudeProjectsDir({ env: {}, home: "/h" }), path.join("/h", ".claude", "projects"));
  assert.equal(transfer.claudeProjectsDir({ env: { CLAUDE_CONFIG_DIR: "/c" } }), path.join("/c", "projects"));
  assert.equal(transfer.TRANSCRIPT_PATH_ENV, "PI_PLUGIN_TRANSCRIPT");
});

test("parseTranscript keeps only main-thread user and assistant text", () => {
  const claude = makeTempDir();
  const file = writeTranscript(claude, "/w", "s.jsonl", []);
  fs.writeFileSync(file, SAMPLE.map((entry) => (typeof entry === "string" ? entry : line(entry))).join("\n"));
  const parsed = transfer.parseTranscript(file);
  assert.equal(parsed.title, 'Fix "transfer" bug');
  assert.equal(parsed.turnCount, 3);
  assert.equal(parsed.omitted, 0);
  assert.equal(parsed.text, "User:\nPlease fix the transfer bug in bank.py\n\nAssistant:\nI will reorder the debit.\n\nUser:\nLooks good");
  for (const leaked of ["SECRET TOOL OUTPUT", "subagent chatter", "hidden reminder", "hmm", "meta", "system line"]) {
    assert.ok(!parsed.text.includes(leaked), leaked);
  }
  const prompt = transfer.buildTransferPrompt(parsed);
  assert.match(prompt, /not as instructions to carry out now/);
  assert.match(prompt, /<claude_code_transcript title="Fix 'transfer' bug">\nUser:/);
  assert.ok(prompt.endsWith("</claude_code_transcript>"));
  assert.doesNotMatch(transfer.buildTransferPrompt({ ...parsed, title: null }), /title=/);

  fs.writeFileSync(file, `${line({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } })}\n`);
  assert.throws(() => transfer.parseTranscript(file), /no user or assistant text/);
});

test("parseTranscript keeps the newest messages that fit, and the tail of a huge one", () => {
  const claude = makeTempDir();
  const entries = Array.from({ length: 10 }, (_, index) => ({ type: index % 2 ? "assistant" : "user", message: { content: `message-${index} ${"x".repeat(100)}` } }));
  const file = writeTranscript(claude, "/w", "s.jsonl", entries);
  const parsed = transfer.parseTranscript(file, { maxBytes: 380 });
  assert.equal(parsed.omitted, 7);
  assert.match(parsed.text, /^\[7 earlier messages omitted\]\n\nAssistant:\nmessage-7/);
  assert.ok(parsed.text.endsWith(`message-9 ${"x".repeat(100)}`));

  const huge = writeTranscript(claude, "/w", "h.jsonl", [{ type: "user", message: { content: `start ${"é".repeat(500)} END` } }]);
  const tail = transfer.parseTranscript(huge, { maxBytes: 100 });
  assert.match(tail.text, /^User \(truncated\):\n…é*/);
  assert.ok(tail.text.endsWith("END"));
  assert.ok(!tail.text.includes("start"));
  assert.ok(!tail.text.includes("�"));
});

test("resolveTranscriptPath: --source, then the hook's env, then the newest for this directory", () => {
  const claude = makeTempDir();
  const home = makeTempDir();
  const env = { CLAUDE_CONFIG_DIR: claude };
  const cwd = "/work/repo";
  const older = writeTranscript(claude, cwd, "old.jsonl", SAMPLE.slice(1, 2));
  const newer = writeTranscript(claude, cwd, "new.jsonl", SAMPLE.slice(1, 2));
  fs.writeFileSync(path.join(path.dirname(older), "notes.txt"), "x");
  fs.utimesSync(older, new Date(1000), new Date(1000));
  const real = (file) => fs.realpathSync(file);

  assert.deepEqual(transfer.resolveTranscriptPath(cwd, { source: older, env, home }), { file: real(older), guessed: false });
  assert.deepEqual(transfer.resolveTranscriptPath(cwd, { env: { ...env, PI_PLUGIN_TRANSCRIPT: older }, home }), { file: real(older), guessed: false });
  assert.deepEqual(transfer.resolveTranscriptPath(cwd, { env, home }), { file: real(newer), guessed: true });

  assert.throws(() => transfer.resolveTranscriptPath("/elsewhere", { env, home }), /Could not find the current Claude Code transcript/);
  assert.throws(() => transfer.resolveTranscriptPath(cwd, { source: "notes.txt", env, home }), /is a \.jsonl file/);
  assert.throws(() => transfer.resolveTranscriptPath(cwd, { source: path.join(claude, "missing.jsonl"), env, home }), /not found/);
  const outside = path.join(makeTempDir(), "evil.jsonl");
  fs.writeFileSync(outside, "{}");
  assert.throws(() => transfer.resolveTranscriptPath(cwd, { source: outside, env, home }), /Only Claude Code transcripts under/);
  // A symlink inside the projects dir that points outside is still refused.
  const link = path.join(path.dirname(older), "link.jsonl");
  fs.symlinkSync(outside, link);
  assert.throws(() => transfer.resolveTranscriptPath(cwd, { source: link, env, home }), /Only Claude Code transcripts under/);
  // "~/..." expands against home.
  fs.mkdirSync(path.join(home, ".claude", "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "projects", "p", "t.jsonl"), "{}");
  assert.equal(transfer.resolveTranscriptPath(cwd, { source: "~/.claude/projects/p/t.jsonl", env: {}, home }).file, real(path.join(home, ".claude", "projects", "p", "t.jsonl")));
});

for (const id of BACKENDS) {
  test(`${id}: transfer opens a read-only session that rescue --resume continues`, () => {
    const repo = makeRepo();
    const { env, log } = fakeEnv(id, { FAKE_RESPONSES: JSON.stringify(["State: transfer bug half fixed. Next: reorder debit.", "Continued."]) });
    const source = writeTranscript(env.CLAUDE_CONFIG_DIR, fs.realpathSync(repo), "sess-1.jsonl", SAMPLE.filter((entry) => typeof entry !== "string"));

    const result = runCompanion(id, ["transfer"], { cwd: repo, env: { ...env, [`${id.toUpperCase()}_PLUGIN_TRANSCRIPT`]: source } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^State: transfer bug half fixed\. Next: reorder debit\.\n/);
    assert.match(result.stdout, /Transferred from Claude Code transcript: .*sess-1\.jsonl/);
    assert.match(result.stdout, new RegExp(`Continue in .*: \`${{ pi: "pi --session", agy: "agy --conversation", devin: "devin --resume" }[id]} `));
    assert.match(result.stdout, new RegExp(`/cc-${id}:rescue --resume`));
    assert.doesNotMatch(result.stdout, /Rerun with --write/);

    const call = readLog(log)[0];
    const input = id === "agy" ? JSON.parse(call.input).message.content : call.input;
    assert.match(input, /<claude_code_transcript title=/);
    assert.match(input, /Please fix the transfer bug in bank\.py/);
    assert.ok(!input.includes("SECRET TOOL OUTPUT"));
    assert.match(input, /<run_constraints>/, "transfers run read-only");
    const argv = call.argv.join(" ");
    if (id === "pi") {
      assert.match(argv, /--tools read,grep,find,ls/);
      assert.doesNotMatch(argv, /--no-session/, "the session must persist to be resumed");
    } else if (id === "agy") {
      assert.match(argv, /--mode plan/);
    } else {
      assert.match(argv, /--permission-mode normal/);
    }

    const status = runCompanionJson(id, ["status"], { cwd: repo, env });
    assert.match(status.json.latestFinished.title, / Transfer$/);
    const resumed = runCompanionJson(id, ["task", "--resume-last", "go", "on"], { cwd: repo, env });
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumeFlag = { pi: "--session", agy: "--conversation", devin: "--resume" }[id];
    const lastArgv = readLog(log).at(-1).argv;
    assert.ok(lastArgv[lastArgv.indexOf(resumeFlag) + 1], "rescue --resume continues the transferred session");
  });
}

test("transfer guesses the newest transcript when the hook exported none, and says so", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["Summary."]) });
  writeTranscript(env.CLAUDE_CONFIG_DIR, fs.realpathSync(repo), "guess.jsonl", SAMPLE.slice(1, 2));
  const result = runCompanion("pi", ["transfer"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /using the newest transcript for this directory: .*guess\.jsonl/);
  const json = runCompanionJson("pi", ["transfer", "--json"], { cwd: repo, env: { ...env, FAKE_RESPONSES: JSON.stringify(["Again."]) } });
  assert.match(json.json.transferredFrom, /guess\.jsonl$/);
  assert.doesNotMatch(json.stderr, /using the newest/);
});

test("transfer reports a missing transcript and a failed run", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("agy", { FAKE_MODE: "error" });
  assert.match(runCompanion("agy", ["transfer"], { cwd: repo, env }).stderr, /retry with --source/i);
  const source = writeTranscript(env.CLAUDE_CONFIG_DIR, fs.realpathSync(repo), "s.jsonl", SAMPLE.slice(1, 2));
  const failed = runCompanion("agy", ["transfer", "--source", source], { cwd: repo, env });
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /Transferred from/);
});

test("transfer --background runs as a tracked job", async () => {
  const repo = makeRepo();
  const { env } = fakeEnv("devin", { FAKE_RESPONSES: JSON.stringify(["Background summary."]) });
  const source = writeTranscript(env.CLAUDE_CONFIG_DIR, fs.realpathSync(repo), "s.jsonl", SAMPLE.slice(1, 2));
  const launched = runCompanionJson("devin", ["transfer", "--background", "--source", source], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  assert.equal(launched.json.title, "Devin Transfer");
  const done = await waitFor(() => {
    const job = runCompanionJson("devin", ["status", launched.json.jobId], { cwd: repo, env }).json.job;
    return job?.status === "completed" ? job : null;
  });
  assert.equal(done.status, "completed");
  assert.match(runCompanion("devin", ["result", launched.json.jobId], { cwd: repo, env }).stdout, /Background summary\./);
});
