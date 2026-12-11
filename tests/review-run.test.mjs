import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { makeRepo, pluginLib, REPO_ROOT } from "./helpers.mjs";

const { runReview, withRunWarning } = await import(pluginLib("devin", "review-run.mjs"));
const devin = (await import(pluginLib("devin", "backends/devin.mjs"))).default;
const ROOT = path.join(REPO_ROOT, "plugins", "cc-devin");

const VALID = JSON.stringify({ verdict: "approve", summary: "Looks fine.", findings: [], next_steps: [] });

function scriptedRunner(outcomes) {
  const calls = [];
  const runner = async (_adapter, request) => {
    calls.push(request);
    return outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
  };
  return { runner, calls };
}

test("valid JSON from a run that failed is not a successful review", async () => {
  const { runner } = scriptedRunner([{ ok: false, error: "Devin did not finish before the time limit and was stopped.", finalMessage: VALID }]);
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd: makeRepo(), runner });
  assert.equal(result.parsed.parsed.verdict, "approve");
  assert.equal(result.ok, false);
  assert.match(result.runError, /time limit/);
  assert.match(withRunWarning("# Review\n", result), /did not finish cleanly .*time limit.*may be incomplete/);
});

test("a repair turn only counts when that run succeeded too", async () => {
  const { runner, calls } = scriptedRunner([
    { ok: true, finalMessage: "prose, not JSON" },
    { ok: false, error: "devin exited unsuccessfully: crash", finalMessage: VALID }
  ]);
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd: makeRepo(), runner });
  assert.equal(calls.length, 2);
  assert.equal(result.parsed.parsed, null);
  assert.equal(result.ok, false);
});

test("a clean run with valid JSON is ok and gets no warning", async () => {
  const { runner, calls } = scriptedRunner([{ ok: true, finalMessage: VALID }]);
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd: makeRepo(), runner, trustWorkspace: true, setupCommand: "/devin-setup" });
  assert.equal(result.ok, true);
  assert.equal(result.runError, null);
  assert.equal(withRunWarning("text", result), "text");
  assert.equal(calls[0].write, false);
  assert.equal(calls[0].trustWorkspace, true);
  assert.equal(calls[0].setupCommand, "/devin-setup");
});

test("cancelling during the reformat turn is reported as a cancellation", async () => {
  const { runner } = scriptedRunner([
    { ok: true, finalMessage: "prose, not JSON" },
    { ok: false, cancelled: true, error: "Devin run was cancelled.", finalMessage: "" }
  ]);
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd: makeRepo(), runner });
  assert.equal(result.run.cancelled, true);
  assert.equal(result.ok, false);
  assert.equal(result.runError, "Devin run was cancelled.");
});

test("a failed (not cancelled) reformat turn is named in the parse error", async () => {
  const { runner } = scriptedRunner([
    { ok: true, finalMessage: "prose, not JSON" },
    { ok: false, error: "devin exited unsuccessfully: quota", finalMessage: "" }
  ]);
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd: makeRepo(), runner });
  assert.equal(result.run.cancelled, undefined);
  assert.match(result.parsed.parseError, /reformat attempt failed: devin exited unsuccessfully: quota/);
});

test("a read-only policy violation is never resumed", async () => {
  const { runTurnWithRecovery } = await import(pluginLib("agy", "review-run.mjs"));
  const agy = (await import(pluginLib("agy", "backends/agy.mjs"))).default;
  const { runner, calls } = scriptedRunner([
    { ok: false, policyViolation: true, error: "Read-only guard: ...", finalMessage: "", sessionId: "c1", deniedActions: ["Edit"] }
  ]);
  const run = await runTurnWithRecovery(agy, { prompt: "x", write: false }, {}, runner);
  assert.equal(calls.length, 1);
  assert.equal(run.policyViolation, true);
  // Without the violation flag the same denial is resumed once.
  const again = scriptedRunner([{ ok: false, error: "denied", finalMessage: "", sessionId: "c1", deniedActions: ["Edit"] }, { ok: true, finalMessage: "done" }]);
  const recovered = await runTurnWithRecovery(agy, { prompt: "x", write: false }, {}, again.runner);
  assert.equal(again.calls.length, 2);
  assert.equal(recovered.recovered, true);
});

test("a read-only review that changes the working tree is flagged", async () => {
  const fs = await import("node:fs");
  const cwd = makeRepo();
  const runner = async () => {
    fs.writeFileSync(path.join(cwd, "sneaky.txt"), "written during a read-only run\n");
    return { ok: true, finalMessage: VALID };
  };
  const result = await runReview({ adapter: devin, rootDir: ROOT, cwd, runner });
  assert.equal(result.ok, true);
  assert.equal(result.treeChanged, true);
  assert.match(withRunWarning("# Review\n", result), /working tree changed while this read-only review ran/);

  // A failed run with unparsable output still carries the tree warning, but no "incomplete" note.
  const failed = withRunWarning("text", { runError: "boom", parsed: { parsed: null }, treeChanged: true });
  assert.doesNotMatch(failed, /did not finish cleanly/);
  assert.match(failed, /working tree changed/);

  const untouched = await runReview({ adapter: devin, rootDir: ROOT, cwd, runner: async () => ({ ok: true, finalMessage: VALID }) });
  assert.equal(untouched.treeChanged, false);
});

test("worktreeFingerprint tracks edits, untracked files and works without commits", async () => {
  const fs = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { worktreeFingerprint } = await import(pluginLib("devin", "git.mjs"));
  const { makeTempDir } = await import("./helpers.mjs");
  const cwd = makeRepo();
  const first = worktreeFingerprint(cwd);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(worktreeFingerprint(cwd), first);
  const tracked = execFileSync("git", ["ls-files"], { cwd, encoding: "utf8" }).split("\n").filter(Boolean)[0];
  fs.appendFileSync(path.join(cwd, tracked), "more\n");
  const edited = worktreeFingerprint(cwd);
  assert.notEqual(edited, first);
  fs.writeFileSync(path.join(cwd, "new.txt"), "x");
  assert.notEqual(worktreeFingerprint(cwd), edited);

  const fresh = makeTempDir();
  execFileSync("git", ["init", "-q"], { cwd: fresh });
  fs.writeFileSync(path.join(fresh, "a.txt"), "a");
  assert.match(worktreeFingerprint(fresh), /^[0-9a-f]{64}$/);
  assert.equal(worktreeFingerprint(makeTempDir()), null);
});

test("buildTaskPrompt adds read-only constraints only to read-only tasks", async () => {
  const { buildTaskPrompt, READ_ONLY_TASK_FOOTER } = await import(pluginLib("agy", "review-run.mjs"));
  const agy = (await import(pluginLib("agy", "backends/agy.mjs"))).default;
  const prompt = buildTaskPrompt(agy, "fix it");
  assert.match(prompt, /^<run_constraints>\nThis is a read-only run\..*unified diff.*Shell commands and file edits are not available/s);
  assert.ok(prompt.endsWith("</run_constraints>\n\nfix it"));
  assert.equal(buildTaskPrompt(agy, "fix it", { write: true }), "fix it");
  assert.doesNotMatch(buildTaskPrompt({}, "x"), /undefined/);
  assert.match(READ_ONLY_TASK_FOOTER("Antigravity"), /Antigravity did not edit files/);
});
