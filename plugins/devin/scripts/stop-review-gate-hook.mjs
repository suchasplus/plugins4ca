#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import backend from "./lib/backend.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { buildTurnEvidence, mayHaveIndirectChanges, readLastTurnActivity } from "./lib/turn-evidence.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const ID = backend.id;
const NAME = backend.displayName;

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

export function buildStopReviewPrompt(input = {}, evidence = "") {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  return interpolateTemplate(loadPromptTemplate(ROOT_DIR, "stop-review-gate"), {
    PLUGIN_ID: ID,
    CLAUDE_RESPONSE_BLOCK: lastAssistantMessage ? ["Previous Claude response:", lastAssistantMessage].join("\n") : "",
    TURN_EVIDENCE: evidence || "(no evidence collected)"
  });
}

export function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  const manual = `Run /${ID}:review --wait manually or bypass the gate.`;
  if (!text) {
    return { ok: false, reason: `The stop-time ${NAME} review returned no final output. ${manual}` };
  }
  const firstLine = text.split(/\r?\n/, 1)[0].trim().replace(/^[*`_]+|[*`_]+$/g, "");
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return { ok: false, finding: true, reason: `${NAME} stop-time review found issues that still need fixes before ending the session: ${reason}` };
  }
  return { ok: false, reason: `The stop-time ${NAME} review returned an unexpected answer. ${manual}` };
}

function runStopReview(cwd, input = {}, evidence = "") {
  const childEnv = { ...process.env, ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {}) };
  // Read-only (no --write) and ephemeral: the gate must never edit the repository.
  const result = spawnSync(
    process.execPath,
    [path.join(SCRIPT_DIR, "companion.mjs"), "task", "--json", "--ephemeral", "--prompt-file", "-"],
    { cwd, env: childEnv, encoding: "utf8", timeout: STOP_REVIEW_TIMEOUT_MS, input: buildStopReviewPrompt(input, evidence) }
  );
  const manual = `Run /${ID}:review --wait manually or bypass the gate.`;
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
    ? `${NAME} job ${runningJob.id} is still running. Check /${ID}:status and use /${ID}:cancel ${runningJob.id} if you want to stop it.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningNote);
    return;
  }
  const availability = backend.getAvailability({ cwd });
  if (!availability.available) {
    logNote(`${NAME} is not set up for the review gate (${availability.detail}). Run /${ID}:setup.`);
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
