import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { makeRepo, pluginLib, REPO_ROOT } from "./helpers.mjs";

const { runReview, withRunWarning } = await import(pluginLib("devin", "review-run.mjs"));
const devin = (await import(pluginLib("devin", "backends/devin.mjs"))).default;
const ROOT = path.join(REPO_ROOT, "plugins", "devin");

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
