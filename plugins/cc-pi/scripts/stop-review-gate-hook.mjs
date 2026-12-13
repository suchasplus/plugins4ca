#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import backend from "./lib/backend.mjs";
import { ccPluginName } from "./lib/backends/common.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { buildReviewGatePrompt, parseReviewGateOutput } from "./lib/review-gate.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { buildTurnEvidence, mayHaveIndirectChanges, readLastTurnActivity } from "./lib/turn-evidence.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const ID = backend.id;
const NAME = backend.displayName;
const PLUGIN = ccPluginName(ID);

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (message) {
    process.stderr.write(`${message}\n`);
  }
}

const MANUAL_HINT = `Run /${PLUGIN}:review --wait manually or bypass the gate.`;

export function buildStopReviewPrompt(input = {}, evidence = "") {
  return buildReviewGatePrompt(ROOT_DIR, {
    host: "Claude",
    setupCommand: `/${PLUGIN}:setup`,
    statusCommand: `/${PLUGIN}:status`,
    lastResponse: input.last_assistant_message,
    evidence
  });
}

export function parseStopReviewOutput(rawOutput) {
  return parseReviewGateOutput(rawOutput, { name: NAME, manualHint: MANUAL_HINT });
}

function runStopReview(cwd, input = {}, evidence = "") {
  const childEnv = { ...process.env, ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {}) };
  // Read-only (no --write) and ephemeral: the gate must never edit the repository.
  const result = spawnSync(
    process.execPath,
    [path.join(SCRIPT_DIR, "companion.mjs"), "task", "--json", "--ephemeral", "--prompt-file", "-"],
    { cwd, env: childEnv, encoding: "utf8", timeout: STOP_REVIEW_TIMEOUT_MS, input: buildStopReviewPrompt(input, evidence) }
  );
  return interpretStopReviewResult(result);
}

/** Turns the companion's spawnSync result ({ error, status, stdout, stderr }) into the gate's verdict. */
export function interpretStopReviewResult(result) {
  const manual = MANUAL_HINT;
  if (result.error?.code === "ETIMEDOUT") {
    return { ok: false, reason: `The stop-time ${NAME} review timed out after 15 minutes. ${manual}` };
  }
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    payload = null;
  }
  if (result.status !== 0 || (payload && payload.status !== 0)) {
    // A failed run never passes the gate, even if it printed "ALLOW:" before failing.
    const detail = String(payload?.error || result.stderr || "").trim().split(/\r?\n/)[0] ?? "";
    return {
      ok: false,
      reason: detail ? `The stop-time ${NAME} review failed: ${detail} ${manual}` : `The stop-time ${NAME} review failed. ${manual}`
    };
  }
  if (!payload) {
    return { ok: false, reason: `The stop-time ${NAME} review returned invalid JSON. ${manual}` };
  }
  return parseStopReviewOutput(payload.rawOutput);
}

function main() {
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const sessionId = input.session_id || process.env[SESSION_ID_ENV] || null;
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => !sessionId || job.sessionId === sessionId);
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningNote = runningJob
    ? `${NAME} job ${runningJob.id} is still running. Check /${PLUGIN}:status and use /${PLUGIN}:cancel ${runningJob.id} if you want to stop it.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningNote);
    return;
  }
  const availability = backend.getAvailability({ cwd });
  if (!availability.available) {
    logNote(`${NAME} is not set up for the review gate (${availability.detail}). Run /${PLUGIN}:setup.`);
    logNote(runningNote);
    return;
  }

  const activity = readLastTurnActivity(input.transcript_path, cwd);
  if (activity && activity.files.length === 0 && !mayHaveIndirectChanges(activity)) {
    // Nothing the previous turn did could have changed code: skip the backend run.
    logNote(runningNote);
    return;
  }
  const review = runStopReview(cwd, input, buildTurnEvidence(workspaceRoot, activity));
  if (!review.ok && !review.finding && input.stop_hook_active) {
    // Claude is already continuing because of this hook and the review itself failed
    // again (auth, quota, crash): blocking once more would loop forever. Let it stop.
    logNote(`The stop-time ${NAME} review failed again, so the gate is letting Claude stop: ${review.reason}`);
    logNote(runningNote);
    return;
  }
  if (!review.ok) {
    emitDecision({ decision: "block", reason: runningNote ? `${runningNote} ${review.reason}` : review.reason });
    return;
  }
  logNote(runningNote);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
