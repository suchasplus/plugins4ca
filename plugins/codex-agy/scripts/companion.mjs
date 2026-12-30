#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import backend from "./lib/backend.mjs";
import { ccPluginName } from "./lib/backends/common.mjs";
import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { runBackendTurn } from "./lib/backend-run.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { generateJobId, getConfig, listJobs, setConfig, updateState, upsertJob, writeJobFile } from "./lib/state.mjs";
import {
  buildRepairPrompt as sharedBuildRepairPrompt,
  buildReviewPrompt as sharedBuildReviewPrompt,
  reviewNameFor,
  runReview,
  buildTaskPrompt,
  READ_ONLY_TASK_FOOTER,
  runTurnWithRecovery as sharedRunTurnWithRecovery,
  withRunWarning
} from "./lib/review-run.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const ID = backend.id;
const NAME = backend.displayName;
const COMMAND = backend.commandPrefix ?? `/${ccPluginName(ID)}:`;

function printUsage() {
  if (backend.reviewOnly) {
    const trust = backend.supportsWorkspaceTrust ? " [--trust-workspace|--untrust-workspace]" : "";
    const effort = backend.effortValues ? ` [--effort <${backend.effortValues.join("|")}>]` : "";
    console.log([
      "Usage: node scripts/companion.mjs <command> [options]",
      `  setup [--enable-review-gate|--disable-review-gate]${trust}${backend.supportsWebControl ? " [--no-web|--web]" : ""}`,
      `  review | adversarial-review [--base <ref> | --scope auto|working-tree|branch] [--model <id>]${effort}${backend.supportsWebControl ? " [--no-web]" : ""} [--background|--wait] [-- focus]`,
      "  status [job-id] [--wait] | result [job-id] | cancel [job-id]"
    ].join("\n"));
    return;
  }
  console.log(
    [
      "Usage:",
      `  node scripts/companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]`,
      `  node scripts/companion.mjs review [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <level>] [focus text]`,
      `  node scripts/companion.mjs adversarial-review [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <level>] [focus text]`,
      `  node scripts/companion.mjs task [--background] [--write] [--resume-last|--fresh] [--model <model>] [--effort <level>] [prompt]`,
      `  node scripts/companion.mjs transfer [--source <claude-session.jsonl>] [--background] [--model <model>] [--effort <level>] [--json]`,
      `  node scripts/companion.mjs status [job-id] [--all] [--wait] [--json]`,
      `  node scripts/companion.mjs result [job-id] [--json]`,
      `  node scripts/companion.mjs cancel [job-id] [--json]`,
      "",
      `Backend: ${NAME} (${backend.defaultBinary}; override with ${backend.binaryEnv})`
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

export function normalizeEffort(effort, adapter = backend) {
  if (effort == null || !String(effort).trim()) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!adapter.effortValues) {
    throw new Error(`${adapter.displayName} does not support --effort: ${adapter.effortFlagHint}.`);
  }
  if (!adapter.effortValues.includes(normalized)) {
    throw new Error(`Unsupported effort "${effort}" for ${adapter.displayName}. Use one of: ${adapter.effortValues.join(", ")}.`);
  }
  return normalized;
}

function normalizeModel(model) {
  const normalized = model == null ? "" : String(model).trim();
  return normalized || null;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: { C: "cwd", ...(config.aliasMap ?? {}) }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  return (
    String(text ?? "")
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find(Boolean) ?? fallback
  );
}

function ensureBackendAvailable(cwd) {
  const availability = backend.getAvailability({ cwd, env: process.env });
  if (!availability.available) {
    throw new Error(`${NAME} CLI is not available (${availability.detail}). ${backend.installHint} Then rerun ${COMMAND}setup.`);
  }
}

// ---------------------------------------------------------------- setup

function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const backendStatus = backend.getAvailability({ cwd, env: process.env });
  const authStatus = backendStatus.available
    ? backend.getAuthStatus({ cwd, env: process.env })
    : { loggedIn: false, detail: "skipped (CLI not available)" };
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!backendStatus.available) {
    nextSteps.push(backend.installHint);
  } else if (authStatus.loggedIn === null) {
    nextSteps.push("Try a small review to verify access.");
  } else if (!authStatus.loggedIn) {
    nextSteps.push(backend.loginHint);
  }
  if (!config.stopReviewGate) {
    nextSteps.push(backend.reviewOnly
      ? `Optional: trust both plugin hooks in /hooks and run \`${COMMAND}setup --enable-review-gate\` to review changed turns.`
      : `Optional: run \`${COMMAND}setup --enable-review-gate\` to require a fresh review before stop.`);
  }

  return {
    ready: nodeStatus.available && backendStatus.available && authStatus.loggedIn === true,
    node: nodeStatus,
    backend: backendStatus,
    auth: authStatus,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    ...(backend.supportsWebControl ? { noWeb: Boolean(config.noWeb) } : {}),
    ...(backend.supportsWorkspaceTrust ? { workspaceTrusted: Boolean(config.trustWorkspace) } : {}),
    actionsTaken,
    nextSteps
  };
}

function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate", "trust-workspace", "untrust-workspace", ...(backend.reviewOnly ? ["no-web", "web"] : [])]
  });
  if ((options["trust-workspace"] || options["untrust-workspace"]) && !backend.supportsWorkspaceTrust) {
    throw new Error(`${NAME} has no workspace trust setting.`);
  }
  if ((options["no-web"] || options.web) && !backend.supportsWebControl) {
    throw new Error(`${NAME} does not support --no-web or --web.`);
  }
  if (options["no-web"] && options.web) {
    throw new Error("Choose either --no-web or --web.");
  }
  if (options["trust-workspace"] && options["untrust-workspace"]) {
    throw new Error("Choose either --trust-workspace or --untrust-workspace.");
  }
  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const actionsTaken = [];
  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }
  if (options["trust-workspace"]) {
    setConfig(workspaceRoot, "trustWorkspace", true);
    actionsTaken.push(`Marked ${workspaceRoot} as trusted for ${NAME} runs started by this plugin.`);
  } else if (options["untrust-workspace"]) {
    setConfig(workspaceRoot, "trustWorkspace", false);
    actionsTaken.push(`Removed plugin trust for ${workspaceRoot}.`);
  }

  if (options["no-web"] || options.web) {
    setConfig(workspaceRoot, "noWeb", Boolean(options["no-web"]));
    actionsTaken.push(options.web ? "Restored Devin's web search settings." : "Disabled web search for reviews in this repository.");
  }
  const report = buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? report : renderSetupReport(report), options.json);
}

// ---------------------------------------------------------------- runs

function isWorkspaceTrusted(cwd) {
  return Boolean(backend.supportsWorkspaceTrust && getConfig(resolveWorkspaceRoot(cwd)).trustWorkspace);
}

export async function runTurnWithRecovery(request, options = {}, adapter = backend, runner = runBackendTurn) {
  const turn = { ...request, trustWorkspace: request.trustWorkspace ?? isWorkspaceTrusted(request.cwd) };
  return sharedRunTurnWithRecovery(adapter, turn, options, runner);
}

// ---------------------------------------------------------------- review

export function buildReviewPrompt(kind, context, focusText, schemaText) {
  return sharedBuildReviewPrompt({ adapter: backend, rootDir: ROOT_DIR, kind, context, focusText, schemaText });
}

export function buildRepairPrompt(parseError, previousAnswer, schemaText) {
  return sharedBuildRepairPrompt({ rootDir: ROOT_DIR, parseError, previousAnswer, schemaText });
}

async function executeReviewRun(request) {
  ensureBackendAvailable(request.cwd);
  const onProgress = request.onProgress;
  const result = await runReview({
    adapter: backend,
    rootDir: ROOT_DIR,
    cwd: request.cwd,
    kind: request.kind,
    base: request.base,
    scope: request.scope,
    noWeb: request.noWeb,
    focusText: request.focusText,
    model: request.model,
    effort: request.effort,
    trustWorkspace: isWorkspaceTrusted(request.cwd),
    onProgress
  });
  const { target, reviewName, run, parsed, context } = result;

  const payload = {
    review: reviewName,
    target,
    threadId: run.sessionId,
    context,
    backend: { id: ID, status: run.ok ? 0 : 1, stderr: run.stderr, stdout: run.finalMessage, error: run.error, usage: run.usage },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    runError: result.runError,
    repaired: Boolean(run.repaired)
  };

  return {
    exitStatus: result.ok ? 0 : 1,
    threadId: run.sessionId,
    payload,
    rendered: withRunWarning(renderReviewResult(parsed, { reviewLabel: reviewName, targetLabel: target.label }), result),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(run.finalMessage, `${reviewName} finished.`),
    jobTitle: `${NAME} ${reviewName}`,
    jobClass: "review",
    targetLabel: target.label
  };
}

// ---------------------------------------------------------------- task

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  return sessionId ? jobs.filter((job) => job.sessionId === sessionId) : jobs;
}

function findLatestResumableTaskJob(jobs) {
  // Ephemeral tasks (the stop gate's reviews) are never resume targets for /rescue --resume.
  return (
    jobs.find(
      (job) => job.jobClass === "task" && !job.ephemeral && job.threadId && job.status !== "queued" && job.status !== "running"
    ) ?? null
  );
}

function resolveLatestTaskSession(workspaceRoot, options = {}) {
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use ${COMMAND}status before continuing it.`);
  }
  return findLatestResumableTaskJob(visibleJobs)?.threadId ?? null;
}

function buildTaskRunMetadata({ prompt, resumeLast = false, transferFrom = null }) {
  if (transferFrom) {
    // First: a transcript may well mention the stop-gate marker.
    return { title: `${NAME} Transfer`, summary: `Claude Code session ${path.basename(transferFrom, ".jsonl")}` };
  }
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return { title: `${NAME} Stop Gate Review`, summary: "Stop-gate review of previous Claude turn" };
  }
  return {
    title: resumeLast ? `${NAME} Resume` : `${NAME} Task`,
    summary: shorten(prompt || (resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task"))
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureBackendAvailable(request.cwd);
  const metadata = buildTaskRunMetadata(request);

  let resumeSessionId = null;
  if (request.resumeLast) {
    resumeSessionId = resolveLatestTaskSession(workspaceRoot, { excludeJobId: request.jobId });
    if (!resumeSessionId) {
      throw new Error(`No previous ${NAME} task session was found for this repository.`);
    }
  }
  if (!request.prompt && !resumeSessionId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const run = await runTurnWithRecovery(
    {
      cwd: workspaceRoot,
      // The stop gate (ephemeral) has its own read-only prompt and output contract.
      prompt: request.ephemeral
        ? request.prompt || DEFAULT_CONTINUE_PROMPT
        : buildTaskPrompt(backend, request.prompt || DEFAULT_CONTINUE_PROMPT, { write: Boolean(request.write) }),
      write: Boolean(request.write),
      ephemeral: Boolean(request.ephemeral),
      model: request.model,
      effort: request.effort,
      resumeSessionId
    },
    { onProgress: request.onProgress }
  );

  const rawOutput = run.finalMessage ?? "";
  const failureMessage = run.error ?? run.stderr ?? "";
  const payload = {
    status: run.ok ? 0 : 1,
    threadId: run.sessionId,
    rawOutput,
    error: run.error,
    touchedFiles: run.touchedFiles ?? [],
    usage: run.usage ?? null
  };
  return {
    exitStatus: run.ok ? 0 : 1,
    threadId: run.sessionId,
    payload: request.transferFrom ? { ...payload, transferredFrom: request.transferFrom } : payload,
    rendered:
      renderTaskResult({ rawOutput: run.ok ? rawOutput : "", failureMessage: run.ok ? "" : failureMessage }, {}) +
      (request.transferFrom
        ? run.ok
          ? renderTransferFooter(request.transferFrom, run.sessionId)
          : ""
        : // Ephemeral runs (the stop gate) are parsed by a hook: keep their output exact.
          run.ok && !request.write && !request.ephemeral
          ? `\n${READ_ONLY_TASK_FOOTER(NAME)}\n`
          : ""),
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${metadata.title} finished.`)),
    jobTitle: metadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

function renderTransferFooter(source, sessionId) {
  const lines = ["", `Transferred from Claude Code transcript: ${source}`];
  if (sessionId) {
    lines.push(`Continue in ${NAME}: \`${backend.resumeCommand(sessionId)}\``);
  }
  lines.push(`Continue from Claude Code: ${COMMAND}rescue --resume <next instruction> (add --write to let ${NAME} edit files)`);
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- jobs

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, ephemeral = false }) {
  return createJobRecord(
    {
      id: generateJobId(prefix),
      kind,
      kindLabel: getJobKindLabel(kind, jobClass),
      title,
      workspaceRoot,
      jobClass,
      summary,
      write,
      ...(ephemeral ? { ephemeral: true } : {})
    },
    { sessionIdEnv: SESSION_ID_ENV }
  );
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, { stderr: !options.json });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function enqueueBackgroundJob(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");
  // Persist the full request before the worker exists: it reads the job file on start-up.
  const queuedRecord = { ...job, status: "queued", phase: "queued", pid: null, logFile, request };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  const child = spawn(process.execPath, [SCRIPT_PATH, "task-worker", "--cwd", cwd, "--job-id", job.id], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  if (child.pid) {
    // Record the worker pid (so a queued job can be cancelled) without clobbering the
    // running/finished status the worker may already have written.
    updateState(job.workspaceRoot, (state) => {
      const stored = state.jobs.find((entry) => entry.id === job.id);
      if (stored && stored.status === "queued" && !stored.pid) {
        stored.pid = child.pid;
      }
    });
  }
  return { jobId: job.id, status: "queued", title: job.title, summary: job.summary, logFile };
}

// ---------------------------------------------------------------- handlers

async function handleReview(argv, kind) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait", "write", ...(backend.reviewOnly ? ["no-web"] : [])],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const focusText = positionals.join(" ").trim();
  const model = normalizeModel(options.model);
  const effort = normalizeEffort(options.effort);
  if (options.write) {
    throw new Error("Reviews are read-only. Remove --write.");
  }
  if (options["no-web"] && !backend.supportsWebControl) {
    throw new Error(`${NAME} does not support --no-web.`);
  }
  if (backend.reviewOnly && options.background && options.wait) {
    throw new Error("Choose either --wait or --background.");
  }
  const target = resolveReviewTarget(cwd, { base: options.base, scope: options.scope });
  const reviewName = reviewNameFor(kind);
  const job = createCompanionJob({
    prefix: "review",
    kind: kind === "adversarial" ? "adversarial-review" : "review",
    title: `${NAME} ${reviewName}`,
    workspaceRoot,
    jobClass: "review",
    summary: `${reviewName} ${target.label}`
  });

  const noWeb = Boolean(backend.supportsWebControl && (options["no-web"] || getConfig(workspaceRoot).noWeb));
  const request = { cwd, base: options.base, scope: options.scope, model, effort, focusText, kind, noWeb };
  // Claude Code detaches its own shell. Codex needs a tracked worker.
  if (backend.reviewOnly && options.background) {
    ensureBackendAvailable(cwd);
    const payload = enqueueBackgroundJob(cwd, job, request);
    outputCommandResult(payload, `${payload.title} queued. Check ${COMMAND}status ${job.id} for progress.\n`, options.json);
    return;
  }
  await runForegroundCommand(job, (progress) => executeReviewRun({ ...request, onProgress: progress }), { json: options.json });
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"] === "-") {
    return fs.readFileSync(0, "utf8");
  }
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }
  return positionals.join(" ") || readStdinIfPiped();
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "ephemeral"],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const model = normalizeModel(options.model);
  const effort = normalizeEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);
  const resumeLast = Boolean(options["resume-last"] || options.resume);
  if (resumeLast && options.fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
  const write = Boolean(options.write);
  const metadata = buildTaskRunMetadata({ prompt, resumeLast });
  const ephemeral = Boolean(options.ephemeral);
  const job = createCompanionJob({ prefix: "task", kind: "task", title: metadata.title, workspaceRoot, jobClass: "task", summary: metadata.summary, write, ephemeral });
  const request = { cwd, model, effort, prompt, write, resumeLast, ephemeral, jobId: job.id };

  if (options.background) {
    ensureBackendAvailable(cwd);
    const payload = enqueueBackgroundJob(cwd, job, request);
    outputCommandResult(
      payload,
      `${payload.title} started in the background as ${payload.jobId}. Check ${COMMAND}status ${payload.jobId} for progress.\n`,
      options.json
    );
    return;
  }

  await runForegroundCommand(job, (progress) => executeTaskRun({ ...request, onProgress: progress }), { json: options.json });
}

async function handleTransfer(argv) {
  const { buildTransferPrompt, parseTranscript, resolveTranscriptPath } = await import("./lib/claude-transfer.mjs");
  const { options } = parseCommandInput(argv, {
    valueOptions: ["source", "model", "effort", "cwd"],
    booleanOptions: ["json", "background"],
    aliasMap: { m: "model" }
  });
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const { file, guessed } = resolveTranscriptPath(cwd, { source: options.source ?? null });
  const parsed = parseTranscript(file);
  if (guessed && !options.json) {
    process.stderr.write(`[${ID}] No transcript path from this session; using the newest transcript for this directory: ${file}\n`);
  }
  // A transfer is a read-only task: the transcript is context, never permission to act,
  // and the session it opens is what `rescue --resume` continues.
  const request = {
    cwd,
    model: normalizeModel(options.model),
    effort: normalizeEffort(options.effort),
    prompt: buildTransferPrompt(parsed),
    write: false,
    resumeLast: false,
    ephemeral: false,
    transferFrom: file
  };
  const metadata = buildTaskRunMetadata(request);
  const job = createCompanionJob({ prefix: "task", kind: "task", title: metadata.title, workspaceRoot, jobClass: "task", summary: metadata.summary });
  request.jobId = job.id;

  if (options.background) {
    ensureBackendAvailable(cwd);
    const payload = enqueueBackgroundJob(cwd, job, request);
    outputCommandResult(
      payload,
      `${payload.title} started in the background as ${payload.jobId}. Check ${COMMAND}status ${payload.jobId} for progress.\n`,
      options.json
    );
    return;
  }
  await runForegroundCommand(job, (progress) => executeTaskRun({ ...request, onProgress: progress }), { json: options.json });
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, { valueOptions: ["cwd", "job-id"] });
  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }
  if (backend.reviewOnly && (storedJob.jobClass !== "review" || storedJob.status !== "queued")) {
    return;
  }
  if (storedJob.status === "cancelled") {
    return;
  }
  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress({ ...storedJob, workspaceRoot }, { logFile: storedJob.logFile ?? null });
  const execute = storedJob.jobClass === "review" ? executeReviewRun : executeTaskRun;
  await runTrackedJob({ ...storedJob, workspaceRoot, logFile }, () => execute({ ...request, onProgress: progress }), { logFile });
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  const isActive = (status) => status === "queued" || status === "running";
  let snapshot = buildSingleJobSnapshot(cwd, reference);
  while (isActive(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }
  return { ...snapshot, waitTimedOut: isActive(snapshot.job.status), timeoutMs };
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });
  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, { timeoutMs: options["timeout-ms"], pollIntervalMs: options["poll-interval-ms"] })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }
  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }
  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(options.json ? report : renderStatusReport(report), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  const cwd = resolveCommandCwd(options);
  const { workspaceRoot, job } = resolveResultJob(cwd, positionals[0] ?? "");
  const storedJob = readStoredJob(workspaceRoot, job.id);
  outputCommandResult({ job, storedJob }, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  const workspaceRoot = resolveWorkspaceRoot(resolveCommandCwd(options));
  const candidate = findLatestResumableTaskJob(filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot))));
  const payload = {
    available: Boolean(candidate),
    sessionId: getCurrentClaudeSessionId(),
    candidate: candidate
      ? {
          id: candidate.id,
          status: candidate.status,
          title: candidate.title ?? null,
          summary: candidate.summary ?? null,
          threadId: candidate.threadId,
          completedAt: candidate.completedAt ?? null,
          updatedAt: candidate.updatedAt ?? null
        }
      : null
  };
  outputCommandResult(
    payload,
    candidate ? `Resumable task found: ${candidate.id} (${candidate.status}).\n` : "No resumable task found for this session.\n",
    options.json
  );
}

function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  const cwd = resolveCommandCwd(options);
  const { workspaceRoot, job } = resolveCancelableJob(cwd, positionals[0] ?? "", { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const completedAt = nowIso();
  const nextJob = { ...job, status: "cancelled", phase: "cancelled", pid: null, childPid: null, completedAt, errorMessage: "Cancelled by user." };

  // Mark cancelled first so a worker that finishes concurrently does not overwrite the state.
  writeJobFile(workspaceRoot, job.id, { ...existing, ...nextJob, cancelledAt: completedAt });
  upsertJob(workspaceRoot, { id: job.id, status: "cancelled", phase: "cancelled", pid: null, childPid: null, errorMessage: "Cancelled by user.", completedAt });

  // The backend CLI leads its own process group: kill it first, then the companion/worker.
  const childPid = existing.childPid ?? job.childPid ?? null;
  const killed = [];
  for (const pid of [childPid, existing.pid ?? job.pid ?? null]) {
    if (Number.isInteger(pid) && pid !== process.pid) {
      const outcome = terminateProcessTree(pid);
      if (outcome.delivered) {
        killed.push(pid);
      }
    }
  }
  appendLogLine(job.logFile, `Cancelled by user${killed.length ? ` (signalled ${killed.join(", ")})` : ""}.`);

  outputCommandResult({ jobId: job.id, status: "cancelled", title: job.title, signalled: killed }, renderCancelReport(nextJob), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  const reviewCommands = [undefined, "help", "--help", "setup", "review", "adversarial-review", "task-worker", "status", "result", "cancel"];
  if (backend.reviewOnly && !reviewCommands.includes(subcommand)) {
    throw new Error(`Unsupported review command: ${subcommand}`);
  }
  switch (subcommand) {
    case undefined:
    case "help":
    case "--help":
      printUsage();
      return;
    case "setup":
      handleSetup(argv);
      return;
    case "review":
      await handleReview(argv, "standard");
      return;
    case "adversarial-review":
      await handleReview(argv, "adversarial");
      return;
    case "task":
      await handleTask(argv);
      return;
    case "transfer":
      await handleTransfer(argv);
      return;
    case "task-worker":
      await handleTaskWorker(argv);
      return;
    case "status":
      await handleStatus(argv);
      return;
    case "result":
      handleResult(argv);
      return;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      return;
    case "cancel":
      handleCancel(argv);
      return;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
