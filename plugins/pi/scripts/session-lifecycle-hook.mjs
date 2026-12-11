#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { TRANSCRIPT_PATH_ENV } from "./lib/claude-transfer.mjs";
import { terminateProcessTree } from "./lib/process.mjs";
import { loadState, OWN_PLUGIN_DATA_ENV, resolveStateFile, saveState, withStateLock } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

export function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

export function cleanupSessionJobs(cwd, sessionId, killImpl = terminateProcessTree) {
  if (!cwd || !sessionId) {
    return 0;
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (!fs.existsSync(resolveStateFile(workspaceRoot))) {
    return 0;
  }
  return withStateLock(workspaceRoot, () => cleanupLocked(workspaceRoot, sessionId, killImpl));
}

function cleanupLocked(workspaceRoot, sessionId, killImpl) {
  const state = loadState(workspaceRoot);
  const sessionJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  if (sessionJobs.length === 0) {
    return 0;
  }
  for (const job of sessionJobs) {
    if (job.status !== "queued" && job.status !== "running") {
      continue;
    }
    for (const pid of [job.childPid, job.pid]) {
      try {
        if (Number.isInteger(pid)) {
          killImpl(pid);
        }
      } catch {
        // Ignore teardown failures during session shutdown.
      }
    }
  }
  saveState(workspaceRoot, { ...state, jobs: state.jobs.filter((job) => job.sessionId !== sessionId) });
  return sessionJobs.length;
}

function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";
  if (eventName === "SessionStart") {
    appendEnvVar(SESSION_ID_ENV, input.session_id);
    // For `/<id>:transfer`. SessionStart also fires after /clear and on resume, so this
    // follows the conversation the user is in.
    appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
    // Inside its own hook CLAUDE_PLUGIN_DATA is this plugin's dir; re-export it under a
    // plugin-specific name so exports from other plugins cannot redirect our state.
    appendEnvVar(OWN_PLUGIN_DATA_ENV, process.env.CLAUDE_PLUGIN_DATA);
    return;
  }
  if (eventName === "SessionEnd") {
    cleanupSessionJobs(input.cwd || process.cwd(), input.session_id || process.env[SESSION_ID_ENV]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
