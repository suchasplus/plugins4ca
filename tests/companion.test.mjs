import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  BACKENDS,
  fakeEnv,
  git,
  isAlive,
  makeRepo,
  readLog,
  runCompanion,
  runCompanionJson,
  spawnCompanion,
  waitFor
} from "./helpers.mjs";

const VALID = JSON.stringify({ verdict: "approve", summary: "Looks safe.", findings: [], next_steps: [] });

for (const id of BACKENDS) {
  test(`${id}: setup reports ready and toggles the review gate`, () => {
    const repo = makeRepo();
    const { env } = fakeEnv(id);
    const ready = runCompanionJson(id, ["setup"], { cwd: repo, env });
    assert.equal(ready.status, 0, ready.stderr);
    assert.equal(ready.json.ready, true);
    assert.match(ready.json.backend.detail, /9\.9\.9-fake/);

    const enabled = runCompanion(id, ["setup", "--enable-review-gate"], { cwd: repo, env });
    assert.match(enabled.stdout, /review gate: enabled/);
    if (id === "agy") {
      assert.match(enabled.stdout, /- quota: Gemini Models: weekly 90% \(resets [^)]+\), 5h 100%/);
    } else {
      assert.doesNotMatch(enabled.stdout, /- quota:/);
    }
    assert.match(runCompanion(id, ["setup", "--disable-review-gate"], { cwd: repo, env }).stdout, /review gate: disabled/);
    assert.match(runCompanion(id, ["setup", "--enable-review-gate", "--disable-review-gate"], { cwd: repo, env }).stderr, /Choose either/);

    const missing = runCompanionJson(id, ["setup"], { cwd: repo, env: { ...env, [`${id.toUpperCase()}_PLUGIN_BINARY`]: "/nonexistent/cli" } });
    assert.equal(missing.json.ready, false);
    assert.match(missing.json.auth.detail, /skipped/);

    const badAuth = runCompanionJson(id, ["setup"], { cwd: repo, env: { ...env, FAKE_MODE: "badauth" } });
    assert.equal(badAuth.json.ready, false);
    assert.ok(badAuth.json.nextSteps.length >= 1);
  });

  test(`${id}: review runs read-only, parses structured findings and leaves the tree untouched`, () => {
    const repo = makeRepo();
    const { env, log } = fakeEnv(id);
    const before = git(repo, ["status", "--short"]);
    const result = runCompanionJson(id, ["review", "--model", "test-model"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.result.verdict, "needs-attention");
    assert.equal(result.json.result.findings[0].file, "bank.py");
    assert.equal(git(repo, ["status", "--short"]), before);

    const [call] = readLog(log);
    const argv = call.argv.join(" ");
    assert.match(argv, /--model test-model/);
    if (id === "pi") {
      assert.match(argv, /--tools read,grep,find,ls/);
      assert.match(argv, / -e \S*pi-read-guard\.mjs/);
      const roots = JSON.parse(call.readRoots);
      assert.equal(fs.realpathSync(roots[0]), fs.realpathSync(repo));
      assert.match(roots[1], /\.git$/);
      assert.match(call.input, /other\.balance \+= amount/);
    } else if (id === "agy") {
      assert.match(argv, /--mode plan/);
      assert.match(argv, /--json-schema/);
      assert.doesNotMatch(argv, /--disable-slash-commands/);
      const settings = call.files["--settings"];
      assert.deepEqual(Object.keys(settings.permissions), ["deny"], "read-only settings only ever deny");
      assert.ok(settings.permissions.deny.includes("command(*)"));
      assert.ok(settings.permissions.deny.some((rule) => /^read_file\(.*\.ssh\)$/.test(rule)));
      assert.match(JSON.parse(call.input).message.content, /Shell commands and file edits are not available/);
    } else {
      assert.match(argv, /--permission-mode normal/);
      const config = call.files["--config"];
      for (const rule of ["exec", "edit", "Write(**)", "Fetch(**)"]) {
        assert.ok(config.permissions.deny.includes(rule), rule);
      }
      assert.ok(config.permissions.deny.some((rule) => /^Read\(.*\.ssh\/\*\*\)$/.test(rule)));
      assert.match(call.input, /You are Devin performing a code review/);
    }

    const rendered = runCompanion(id, ["review"], { cwd: repo, env });
    assert.match(rendered.stdout, /Verdict: needs-attention/);
    assert.match(rendered.stdout, /\[high\] transfer mutates recipient first \(bank\.py:13-15\)/);
    assert.match(rendered.stderr, new RegExp(`\\[${id}\\]`));
  });

  test(`${id}: adversarial review passes focus text and repairs invalid JSON once`, () => {
    const repo = makeRepo();
    const { env, log } = fakeEnv(id, { FAKE_RESPONSES: JSON.stringify(["Sorry, here is prose instead of JSON.", VALID]) });
    const result = runCompanionJson(id, ["adversarial-review", "look", "for", "races"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.repaired, true);
    assert.equal(result.json.result.summary, "Looks safe.");
    const calls = readLog(log);
    assert.equal(calls.length, 2);
    const firstInput = id === "agy" ? JSON.parse(calls[0].input).message.content : calls[0].input;
    const secondInput = id === "agy" ? JSON.parse(calls[1].input).message.content : calls[1].input;
    assert.match(firstInput, /adversarial software review/);
    assert.match(firstInput, /User focus: look for races/);
    assert.match(secondInput, /could not be used/);
  });

  test(`${id}: review reports a failure when the reply never becomes valid JSON`, () => {
    const repo = makeRepo();
    const { env } = fakeEnv(id, { FAKE_RESPONSES: JSON.stringify(["still prose"]) });
    const result = runCompanion(id, ["review"], { cwd: repo, env });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /did not return valid structured JSON/);
    assert.match(result.stdout, /still prose/);
  });

  test(`${id}: backend errors surface as failed jobs`, () => {
    const repo = makeRepo();
    const { env } = fakeEnv(id, { FAKE_MODE: "error" });
    const result = runCompanionJson(id, ["review"], { cwd: repo, env });
    assert.equal(result.status, 1);
    assert.ok(result.json.parseError);
    const status = runCompanionJson(id, ["status"], { cwd: repo, env });
    assert.equal(status.json.latestFinished.status, "failed");
  });

  test(`${id}: task runs, records the session and resumes it`, () => {
    const repo = makeRepo();
    const { env, log } = fakeEnv(id, { FAKE_RESPONSES: JSON.stringify(["Investigated: root cause found."]) });
    const first = runCompanionJson(id, ["task", "find", "the", "bug"], { cwd: repo, env });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.json.rawOutput, "Investigated: root cause found.");
    assert.ok(first.json.threadId);

    const candidate = runCompanionJson(id, ["task-resume-candidate"], { cwd: repo, env });
    assert.equal(candidate.json.available, true);
    assert.equal(candidate.json.candidate.threadId, first.json.threadId);

    const resumed = runCompanionJson(id, ["task", "--resume-last", "keep", "going"], { cwd: repo, env });
    assert.equal(resumed.status, 0, resumed.stderr);
    const resumeFlag = { pi: "--session", agy: "--conversation", devin: "--resume" }[id];
    const lastArgv = readLog(log).at(-1).argv;
    assert.equal(lastArgv[lastArgv.indexOf(resumeFlag) + 1], first.json.threadId);

    const result = runCompanion(id, ["result"], { cwd: repo, env });
    assert.match(result.stdout, /Investigated: root cause found\./);
    assert.match(result.stdout, /session ID:/);

    // A stop-gate style ephemeral task never becomes the resume target.
    const before = runCompanionJson(id, ["task-resume-candidate"], { cwd: repo, env }).json.candidate.id;
    assert.equal(runCompanionJson(id, ["task", "--ephemeral", "gate", "check"], { cwd: repo, env }).status, 0);
    assert.equal(runCompanionJson(id, ["task-resume-candidate"], { cwd: repo, env }).json.candidate.id, before);

    assert.match(runCompanion(id, ["task", "--resume-last", "--fresh", "x"], { cwd: repo, env }).stderr, /Choose either/);
    assert.match(runCompanion(id, ["task"], { cwd: repo, env, input: "" }).stderr, /Provide a prompt/);
  });

  test(`${id}: background task can be watched and cancelled, killing the CLI`, async () => {
    const repo = makeRepo();
    const { env } = fakeEnv(id, { FAKE_MODE: "sleep" });
    const launched = runCompanionJson(id, ["task", "--background", "long", "job"], { cwd: repo, env });
    assert.equal(launched.json.status, "queued");
    const jobId = launched.json.jobId;

    const running = await waitFor(() => {
      const snapshot = runCompanionJson(id, ["status", jobId], { cwd: repo, env }).json;
      return snapshot?.job?.status === "running" && snapshot.job.childPid ? snapshot.job : null;
    });
    assert.ok(isAlive(running.childPid));
    assert.match(runCompanion(id, ["status"], { cwd: repo, env }).stdout, new RegExp(`/cc-${id}:cancel ${jobId}`));

    const cancelled = runCompanionJson(id, ["cancel", jobId], { cwd: repo, env });
    assert.equal(cancelled.json.status, "cancelled");
    await waitFor(() => !isAlive(running.childPid));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = runCompanionJson(id, ["status", jobId], { cwd: repo, env });
    assert.equal(after.json.job.status, "cancelled");
    assert.match(runCompanion(id, ["cancel"], { cwd: repo, env }).stderr, /No active/);
  });
}

test("pi: write tasks get the full tool set and report touched files", () => {
  const repo = makeRepo();
  const { env, log } = fakeEnv("pi", { FAKE_MODE: "write", FAKE_RESPONSES: JSON.stringify(["Done."]) });
  const result = runCompanionJson("pi", ["task", "--write", "fix", "it"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.json.touchedFiles, ["touched.txt"]);
  assert.ok(fs.existsSync(path.join(repo, "touched.txt")));
  assert.ok(!readLog(log)[0].argv.includes("--tools"));
});

test("pi: foreground review cancelled from another process stops the CLI", async () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_MODE: "sleep" });
  const child = spawnCompanion("pi", ["review"], { cwd: repo, env });
  const running = await waitFor(() => {
    const status = runCompanionJson("pi", ["status"], { cwd: repo, env }).json;
    const job = status?.running?.[0];
    return job?.childPid ? job : null;
  });
  runCompanion("pi", ["cancel", running.id], { cwd: repo, env });
  await new Promise((resolve) => child.on("close", resolve));
  await waitFor(() => !isAlive(running.childPid));
  assert.equal(runCompanionJson("pi", ["status", running.id], { cwd: repo, env }).json.job.status, "cancelled");
});

test("pi: a companion killed by a signal records a final job state instead of staying running", async () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi", { FAKE_MODE: "sleep" });
  const child = spawnCompanion("pi", ["task", "long", "work"], { cwd: repo, env });
  const running = await waitFor(() => {
    const job = runCompanionJson("pi", ["status"], { cwd: repo, env }).json?.running?.[0];
    return job?.childPid ? job : null;
  });
  child.kill("SIGTERM");
  await new Promise((resolve) => child.on("close", resolve));
  await waitFor(() => !isAlive(running.childPid));
  const job = runCompanionJson("pi", ["status", running.id], { cwd: repo, env }).json.job;
  assert.equal(job.status, "cancelled");
  assert.match(runCompanion("pi", ["result", running.id], { cwd: repo, env }).stdout + JSON.stringify(job), /Interrupted by SIGTERM/);
});

test("agy: a run aborted by a denied tool is resumed once and completes", () => {
  const repo = makeRepo();
  const { env, log } = fakeEnv("agy", { FAKE_MODE: "deny-first" });
  const result = runCompanionJson("agy", ["review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.result.verdict, "needs-attention");
  const calls = readLog(log);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].argv[calls[1].argv.indexOf("--conversation") + 1], "agy-conv-1");
  assert.match(JSON.parse(calls[1].input).message.content, /Bash\) is not permitted/);
});

test("devin: workspace trust is opt-in per repository", () => {
  const repo = makeRepo();
  const { env, log } = fakeEnv("devin", { FAKE_MODE: "untrusted" });
  const refused = runCompanionJson("devin", ["review"], { cwd: repo, env });
  assert.equal(refused.status, 1);
  assert.match(refused.json.parseError, /`\/cc-devin:setup --trust-workspace`/);

  const setup = runCompanion("devin", ["setup", "--trust-workspace"], { cwd: repo, env });
  assert.match(setup.stdout, /workspace trusted for plugin runs: yes/);
  const trusted = runCompanionJson("devin", ["review"], { cwd: repo, env });
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.ok(readLog(log).at(-1).argv.includes("--respect-workspace-trust"));

  assert.match(runCompanion("devin", ["setup", "--untrust-workspace"], { cwd: repo, env }).stdout, /trusted for plugin runs: no/);
  assert.match(runCompanion("pi", ["setup", "--trust-workspace"], { cwd: repo, env: fakeEnv("pi").env }).stderr, /no workspace trust/);
});

test("effort is validated per backend", () => {
  const repo = makeRepo();
  assert.match(runCompanion("devin", ["task", "--effort", "high", "x"], { cwd: repo, env: fakeEnv("devin").env }).stderr, /does not support --effort/);
  assert.match(runCompanion("agy", ["task", "--effort", "none", "x"], { cwd: repo, env: fakeEnv("agy").env }).stderr, /Use one of: low/);
  const { env, log } = fakeEnv("pi", { FAKE_RESPONSES: JSON.stringify(["ok"]) });
  assert.equal(runCompanion("pi", ["task", "--effort", "XHIGH", "x"], { cwd: repo, env }).status, 0);
  assert.ok(readLog(log)[0].argv.join(" ").includes("--thinking xhigh"));
});

test("large reviews spill to the git dir, are read by the reviewer and cleaned up", () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "bank.py"), "line of text that repeats\n".repeat(12000));
  const { env, log } = fakeEnv("pi");
  const result = runCompanionJson("pi", ["review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.context.inputMode, "spill-file");
  const prompt = readLog(log)[0].input;
  const spill = prompt.match(/saved at: (\S+)/)[1];
  assert.ok(spill.includes(`${path.sep}.git${path.sep}pi-review${path.sep}`));
  assert.equal(fs.existsSync(spill), false);
});

test("companion rejects unknown commands and prints usage", () => {
  const repo = makeRepo();
  const { env } = fakeEnv("pi");
  assert.match(runCompanion("pi", ["bogus"], { cwd: repo, env }).stderr, /Unknown subcommand/);
  assert.match(runCompanion("pi", ["help"], { cwd: repo, env }).stdout, /Backend: Pi/);
  assert.match(runCompanion("pi", ["status", "--wait"], { cwd: repo, env }).stderr, /requires a job id/);
  assert.match(runCompanion("pi", ["result"], { cwd: repo, env }).stderr, /No finished Pi jobs/);
  assert.match(runCompanion("pi", ["task-worker"], { cwd: repo, env }).stderr, /--job-id/);
  assert.match(runCompanion("pi", ["task-worker", "--job-id", "nope"], { cwd: repo, env }).stderr, /No stored job/);
});

for (const id of BACKENDS) {
  test(`${id}: task is read-only by default and tells the backend so`, () => {
    const repo = makeRepo();
    const { env, log } = fakeEnv(id, { FAKE_RESPONSES: JSON.stringify(["Diagnosis.", "Patched.", "ALLOW: fine"]) });
    const readOnly = runCompanion(id, ["task", "fix", "the", "bug"], { cwd: repo, env });
    assert.equal(readOnly.status, 0, readOnly.stderr);
    assert.match(readOnly.stdout, /Diagnosis\.\n\n\(Read-only run: .* did not edit files\. Rerun with --write to let it apply changes\.\)\n$/);
    const [first, second, third] = [0, 1, 2].map((index) => () => readLog(log)[index]);
    assert.match(first().input, /<run_constraints>(\n|\\n)This is a read-only run\./);
    assert.match(first().input, /fix the bug/);

    const write = runCompanion(id, ["task", "--write", "fix", "the", "bug"], { cwd: repo, env });
    assert.equal(write.status, 0, write.stderr);
    assert.doesNotMatch(write.stdout, /Read-only run/);
    assert.doesNotMatch(second().input, /run_constraints/);

    // The stop gate (ephemeral) keeps its own prompt and exact output contract.
    const gate = runCompanion(id, ["task", "--ephemeral", "gate", "check"], { cwd: repo, env });
    assert.equal(gate.stdout, "ALLOW: fine\n");
    assert.doesNotMatch(third().input, /run_constraints/);
  });
}
