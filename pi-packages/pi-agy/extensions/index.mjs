// pi extension: run an agent CLI (selected by the generated lib/backend.mjs) as a reviewer
// or delegate from inside pi. Generated into pi-packages/<id>/extensions/index.mjs by
// scripts/build.mjs; edit core/pi/extension.mjs, never the generated copy.
//
// Commands (/<id>-review, /<id>-adversarial-review, /<id>-task) run in the background so
// pi stays usable; their results are added to the session as messages without starting a
// turn. The <id>_review / <id>_task tools let pi's model call the CLI itself, in the
// foreground, cancellable with Esc.
//
// The optional review gate (/<id>-setup --enable-review-gate, per repository) reviews what
// pi changed before it settles (agent_before_settle) and, on BLOCK, has pi continue to fix
// the findings: the only place this extension starts a turn, and only once opted in.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import backend from "../lib/backend.mjs";
import { parseArgs, splitRawArgumentString } from "../lib/args.mjs";
import { renderReviewResult } from "../lib/render.mjs";
import { buildTaskPrompt, READ_ONLY_TASK_FOOTER, runReview, runTurnWithRecovery, withRunWarning } from "../lib/review-run.mjs";
import { currentHead, emptyTreeId, repoStateFingerprint } from "../lib/git.mjs";
import { resolveToolPath } from "../lib/pi-read-guard.mjs";
import { buildReviewGatePrompt, parseReviewGateOutput } from "../lib/review-gate.mjs";
import { buildTurnEvidence, mayHaveIndirectChanges } from "../lib/turn-evidence.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const TOOL_OUTPUT_MAX_BYTES = 48 * 1024;
const MAX_REMEMBERED_JOBS = 20;
const SHUTDOWN_WAIT_MS = 10_000;
// Kitty keyboard protocol: CSI 27 [; modifiers [: event]] u. Caps Lock (64) and Num Lock
// (128) may be reported as modifiers; a release event (3) is not a key press.
const KITTY_ESCAPE = /^\x1b\[27(?:;(\d+)(?::(\d+))?)?u$/;
const LOCK_MODIFIERS = 64 | 128;

/** True for an unmodified Esc press as raw terminal input (legacy or kitty encoding). */
export function isEscapeInput(data) {
  if (data === "\x1b") {
    return true;
  }
  const match = KITTY_ESCAPE.exec(String(data ?? ""));
  if (!match) {
    return false;
  }
  const modifiers = match[1] ? Number(match[1]) - 1 : 0;
  const eventType = match[2] ? Number(match[2]) : 1;
  return (modifiers & ~LOCK_MODIFIERS) === 0 && eventType !== 3;
}
// Gate continuations per user prompt: after this many BLOCKs pi may settle anyway.
export const MAX_GATE_BLOCKS = 3;
// pi tools that cannot change files. Edits are recorded by path; bash and any other tool
// (other extensions, MCP) may change files indirectly.
const PI_EDIT_TOOLS = new Set(["edit", "write"]);
const PI_SHELL_TOOLS = new Set(["bash"]);
const PI_READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

// ---------------------------------------------------------------- small helpers

export function truncateForModel(text, maxBytes = TOOL_OUTPUT_MAX_BYTES) {
  const value = String(text ?? "");
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let cut = value.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) {
    cut = cut.slice(0, -1);
  }
  return `${cut}\n\n[Output truncated to ${maxBytes} bytes.]`;
}

function shorten(text, limit = 80) {
  const value = String(text ?? "").trim().replace(/\s+/g, " ");
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function progressText(update) {
  if (typeof update === "string") {
    return update;
  }
  return update?.message ?? "";
}

export function agentDir(env = process.env) {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

// ---------------------------------------------------------------- per-repo settings

/** Per-repo opt-ins (workspace trust, review gate) live in <pi agent dir>/<id>-review.json. */
export function createSettingsStore(file) {
  const read = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      return data && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  };
  const write = (data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  };
  const toggleList = (key, root, enabled) => {
    const data = read();
    const set = new Set(Array.isArray(data[key]) ? data[key] : []);
    if (enabled) {
      set.add(root);
    } else {
      set.delete(root);
    }
    write({ ...data, [key]: [...set].sort() });
  };
  return {
    file,
    isGateEnabled(root) {
      const list = read().reviewGate;
      return Array.isArray(list) && list.includes(root);
    },
    setGate(root, enabled) {
      toggleList("reviewGate", root, enabled);
    },
    isTrusted(root) {
      return Array.isArray(read().trustedWorkspaces) && read().trustedWorkspaces.includes(root);
    },
    setTrusted(root, trusted) {
      toggleList("trustedWorkspaces", root, trusted);
    }
  };
}

// ---------------------------------------------------------------- argument parsing

export function parseReviewArgs(raw) {
  const { options, positionals } = parseArgs(splitRawArgumentString(raw ?? ""), {
    valueOptions: ["base", "scope", "model", "effort"],
    booleanOptions: ["wait"]
  });
  const scope = options.scope ?? "auto";
  if (!["auto", "working-tree", "branch"].includes(scope)) {
    throw new Error(`--scope must be auto, working-tree or branch (got "${scope}").`);
  }
  return {
    base: options.base ?? null,
    scope,
    model: options.model ?? null,
    effort: options.effort ?? null,
    wait: Boolean(options.wait),
    focusText: positionals.join(" ").trim()
  };
}

export function parseTaskArgs(raw) {
  const { options, positionals } = parseArgs(splitRawArgumentString(raw ?? ""), {
    valueOptions: ["model", "effort"],
    booleanOptions: ["write", "resume", "wait"]
  });
  return {
    write: Boolean(options.write),
    resume: Boolean(options.resume),
    wait: Boolean(options.wait),
    model: options.model ?? null,
    effort: options.effort ?? null,
    prompt: positionals.join(" ").trim()
  };
}

export function normalizeEffort(adapter, effort) {
  if (effort == null || effort === "") {
    return null;
  }
  if (!adapter.effortValues) {
    throw new Error(`--effort is not supported by ${adapter.displayName}: ${adapter.effortFlagHint}.`);
  }
  const value = String(effort).trim().toLowerCase();
  if (!adapter.effortValues.includes(value)) {
    throw new Error(`--effort must be one of ${adapter.effortValues.join(", ")}.`);
  }
  return value;
}

// ---------------------------------------------------------------- rendering

export function renderTaskOutcome(adapter, run, meta = {}) {
  const lines = [`# ${adapter.displayName} ${meta.write ? "Task (write-capable)" : "Task (read-only)"}`, ""];
  if (run.ok) {
    lines.push(run.finalMessage || "(no output)");
  } else {
    lines.push(`${adapter.displayName} did not finish: ${run.error ?? "unknown error"}`);
    if (run.finalMessage) {
      lines.push("", run.finalMessage);
    }
  }
  if (run.touchedFiles?.length) {
    lines.push("", `Files touched: ${run.touchedFiles.join(", ")}`);
  }
  if (run.sessionId) {
    lines.push("", `Session: \`${adapter.resumeCommand(run.sessionId)}\``);
  }
  if (run.ok && !meta.write) {
    lines.push("", READ_ONLY_TASK_FOOTER(adapter.displayName));
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderReviewOutcome(result) {
  const text = withRunWarning(renderReviewResult(result.parsed, { reviewLabel: result.reviewName, targetLabel: result.target.label }), result);
  if (result.run.cancelled) {
    return `${text}\n${result.run.error}\n`;
  }
  return text;
}

// ---------------------------------------------------------------- review gate

function messageText(message) {
  if (!message || message.role !== "assistant") {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  return (Array.isArray(message.content) ? message.content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

/** The last assistant text in an agent_before_settle context preview. */
export function lastAssistantText(context) {
  const messages = context?.contextMessages ?? context?.llmMessages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messageText(messages[index]).trim();
    if (text) {
      return text;
    }
  }
  return "";
}

/** What pi did since the last user prompt, in turn-evidence's activity shape. */
export function createActivity(cwd, startedAt = new Date().toISOString()) {
  return { cwd, files: new Set(), usedShell: false, otherTools: new Set(), startedAt, baseline: null, baseHead: null, blocks: 0 };
}

export function recordToolCall(activity, event, { id, home = os.homedir() } = {}) {
  const name = String(event?.toolName ?? "");
  const input = event?.input ?? {};
  if (PI_EDIT_TOOLS.has(name)) {
    const target = input.path ?? input.file_path;
    if (typeof target === "string" && target) {
      // Resolve the way pi's tools do ("@" prefix, "~" for home), or the evidence would
      // look at a path that was never edited.
      activity.files.add(resolveToolPath(target, activity.cwd, home));
    }
  } else if (PI_SHELL_TOOLS.has(name)) {
    activity.usedShell = true;
  } else if (PI_READ_ONLY_TOOLS.has(name) || name === `${id}_review` || (name === `${id}_task` && !input.write)) {
    // Cannot change files.
  } else if (name) {
    activity.otherTools.add(name);
  }
}

export function activityForEvidence(activity) {
  return {
    files: [...activity.files],
    usedShell: activity.usedShell,
    otherTools: [...activity.otherTools],
    startedAt: activity.startedAt,
    baseHead: activity.baseHead
  };
}

// ---------------------------------------------------------------- extension

/**
 * Builds the extension. Every dependency is injectable so tests can drive it with a fake
 * `pi` and a fake CLI; the default export wires the real ones.
 */
export function createExtension({
  adapter = backend,
  rootDir = PACKAGE_ROOT,
  env = process.env,
  settings = createSettingsStore(path.join(agentDir(env), `${adapter.id}-review.json`)),
  reviewImpl = runReview,
  turnImpl = runTurnWithRecovery
} = {}) {
  const ID = adapter.id;
  const NAME = adapter.displayName;
  const SETUP_COMMAND = `/${ID}-setup`;
  const jobs = new Map(); // id -> job
  const lastTaskSession = new Map(); // repo root -> backend session id, for the current pi session
  let generation = 0; // bumped on every pi session start/shutdown
  let jobCounter = 0;
  let currentUi = null;

  const turnOptions = { env, forwardSignals: false };

  function ui() {
    return currentUi;
  }

  function notify(message, level = "info") {
    try {
      ui()?.notify?.(message, level);
    } catch {
      // A stale UI (session replaced) must never break a job.
    }
  }

  /** Errors must be visible without a UI too (print/JSON mode): stderr plus a session message. */
  function reportError(pi, ctx, message) {
    if (ctx?.hasUI) {
      try {
        ctx.ui.notify(message, "error");
        return;
      } catch {
        // Fall through to the headless path.
      }
    }
    process.stderr.write(`[${ID}] ${message}\n`);
    pi.sendMessage({ customType: `${ID}-error`, content: message, display: true, details: { error: message } }, { triggerTurn: false });
  }

  function refreshStatus() {
    const running = [...jobs.values()].filter((job) => job.status === "running");
    try {
      if (running.length === 0) {
        ui()?.setStatus?.(ID, undefined);
      } else {
        const latest = running[running.length - 1];
        const extra = running.length > 1 ? ` (+${running.length - 1})` : "";
        ui()?.setStatus?.(ID, `${NAME} ${latest.kind}${extra}: ${shorten(latest.message || "running", 60)}`);
      }
    } catch {
      // Ignore UI failures.
    }
  }

  function ensureAvailable(cwd) {
    const availability = adapter.getAvailability({ cwd, env });
    if (!availability.available) {
      throw new Error(`${NAME} CLI is not available: ${availability.detail}. ${adapter.installHint}`);
    }
  }

  /** One write-capable job at a time: two would edit the same workspace concurrently. */
  function assertNoRunningWrite(except = null) {
    const busy = [...jobs.values()].find((job) => job !== except && job.status === "running" && job.write);
    if (busy) {
      throw new Error(`A write-capable ${NAME} task (${busy.id}) is already running; wait for it or /${ID}-cancel it.`);
    }
  }

  function startJob(kind, title) {
    jobCounter += 1;
    const job = {
      id: `${ID}-${jobCounter}`,
      kind,
      title,
      status: "running",
      message: "starting",
      startedAt: Date.now(),
      controller: new AbortController(),
      summary: null,
      generation
    };
    job.done = new Promise((resolve) => (job.markDone = resolve));
    jobs.set(job.id, job);
    while (jobs.size > MAX_REMEMBERED_JOBS) {
      const oldest = [...jobs.values()].find((entry) => entry.status !== "running");
      if (!oldest) {
        break;
      }
      jobs.delete(oldest.id);
    }
    refreshStatus();
    return job;
  }

  function finishJob(job, status, summary) {
    job.status = status;
    job.summary = summary;
    job.finishedAt = Date.now();
    job.markDone?.();
    refreshStatus();
  }

  function progressFor(job, onUpdate) {
    return (update) => {
      const text = progressText(update);
      if (!text) {
        return;
      }
      job.message = text;
      refreshStatus();
      onUpdate?.(text);
    };
  }

  // ------------------------------------------------------------ runs

  async function doReview(job, cwd, kind, args, onUpdate) {
    ensureAvailable(cwd);
    const root = resolveWorkspaceRoot(cwd);
    const result = await reviewImpl({
      adapter,
      rootDir,
      cwd,
      kind,
      base: args.base,
      scope: args.scope,
      focusText: args.focusText,
      model: args.model,
      effort: normalizeEffort(adapter, args.effort),
      trustWorkspace: Boolean(adapter.supportsWorkspaceTrust && settings.isTrusted(root)),
      setupCommand: SETUP_COMMAND,
      onProgress: progressFor(job, onUpdate),
      turnOptions: { ...turnOptions, signal: job.controller.signal }
    });
    return {
      text: renderReviewOutcome(result),
      ok: Boolean(result.ok),
      cancelled: Boolean(result.run.cancelled),
      details: {
        kind,
        target: result.target,
        verdict: result.parsed.parsed?.verdict ?? null,
        findings: result.parsed.parsed?.findings ?? [],
        parseError: result.parsed.parseError ?? null,
        sessionId: result.run.sessionId ?? null,
        usage: result.run.usage ?? null
      }
    };
  }

  async function doTask(job, cwd, args, onUpdate) {
    ensureAvailable(cwd);
    const root = resolveWorkspaceRoot(cwd);
    let resumeSessionId = null;
    if (args.resume) {
      resumeSessionId = lastTaskSession.get(root) ?? null;
      if (!resumeSessionId) {
        throw new Error(`No earlier ${NAME} task in this pi session for ${root}; run one without --resume first.`);
      }
    }
    if (!args.prompt && !resumeSessionId) {
      throw new Error("Give the task a prompt.");
    }
    const run = await turnImpl(
      adapter,
      {
        cwd: root,
        prompt: buildTaskPrompt(adapter, args.prompt || CONTINUE_PROMPT, { write: Boolean(args.write) }),
        write: Boolean(args.write),
        ephemeral: false,
        model: args.model,
        effort: normalizeEffort(adapter, args.effort),
        resumeSessionId,
        trustWorkspace: Boolean(adapter.supportsWorkspaceTrust && settings.isTrusted(root)),
        setupCommand: SETUP_COMMAND
      },
      { ...turnOptions, signal: job.controller.signal, onProgress: progressFor(job, onUpdate) }
    );
    if (run.sessionId && job.generation === generation) {
      // A job from a pi session that has since ended must not leak into the new one.
      lastTaskSession.set(root, run.sessionId);
    }
    return {
      text: renderTaskOutcome(adapter, run, { write: args.write }),
      ok: Boolean(run.ok),
      cancelled: Boolean(run.cancelled),
      details: {
        write: Boolean(args.write),
        sessionId: run.sessionId ?? null,
        touchedFiles: run.touchedFiles ?? [],
        usage: run.usage ?? null,
        root
      }
    };
  }

  const GATE_MANUAL_HINT = `Run /${ID}-review --wait manually, or turn the gate off with \`${SETUP_COMMAND} --disable-review-gate\`.`;

  /** One read-only, ephemeral backend turn that answers ALLOW or BLOCK for pi's changes. */
  async function runReviewGate(job, root, activity, lastResponse) {
    ensureAvailable(root);
    const prompt = buildReviewGatePrompt(rootDir, {
      host: "pi",
      setupCommand: SETUP_COMMAND,
      statusCommand: `/${ID}-status`,
      lastResponse,
      evidence: buildTurnEvidence(root, activityForEvidence(activity))
    });
    const run = await turnImpl(
      adapter,
      {
        cwd: root,
        prompt,
        write: false,
        ephemeral: true,
        model: null,
        effort: null,
        resumeSessionId: null,
        trustWorkspace: Boolean(adapter.supportsWorkspaceTrust && settings.isTrusted(root)),
        setupCommand: SETUP_COMMAND
      },
      { ...turnOptions, signal: job.controller.signal, onProgress: progressFor(job) }
    );
    if (run.cancelled) {
      return { ok: false, cancelled: true, reason: `The ${NAME} review gate was cancelled.` };
    }
    if (!run.ok) {
      // A failed run never passes as ALLOW, even if it printed one before failing.
      return { ok: false, reason: `The stop-time ${NAME} review failed: ${run.error ?? "unknown error"}. ${GATE_MANUAL_HINT}` };
    }
    return parseReviewGateOutput(run.finalMessage, { name: NAME, manualHint: GATE_MANUAL_HINT });
  }

  // ------------------------------------------------------------ registration

  return function register(pi) {
    let mode = null;
    const postResult = (customType, text, details) => {
      // The result joins the conversation (so the user can ask pi to act on it) but does
      // not start a turn: pi must not fix review findings unless the user asks.
      pi.sendMessage({ customType, content: text, display: true, details }, { triggerTurn: false });
      if (mode === "print") {
        // `pi -p "/devin-review"` prints only assistant text; show the result too.
        process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      }
    };

    const runInBackground = (job, customType, work) => {
      const promise = (async () => {
        const current = () => job.generation === generation;
        try {
          const outcome = await work();
          finishJob(job, outcome.cancelled ? "cancelled" : outcome.ok ? "completed" : "failed", shorten(outcome.text.split("\n").find((l) => l && !l.startsWith("#")) ?? ""));
          if (!current()) {
            // Its pi session or branch changed meanwhile: never post into the new one, but
            // say where the result went so it isn't silently lost.
            const where = outcome.details?.sessionId ? ` Continue it with \`${adapter.resumeCommand(outcome.details.sessionId)}\`.` : "";
            notify(`${job.title} (${job.id}) ${job.status} after you switched pi session or branch; its result was not added here.${where}`, "warning");
            return;
          }
          if (outcome.details?.sessionId && customType === `${ID}-task`) {
            pi.appendEntry?.(`${ID}-task-session`, { root: outcome.details.root, sessionId: outcome.details.sessionId });
          }
          postResult(customType, outcome.text, { job: job.id, ...outcome.details });
          notify(`${job.title} ${job.status}.`, job.status === "completed" ? "info" : "warning");
        } catch (error) {
          finishJob(job, job.controller.signal.aborted ? "cancelled" : "failed", error.message);
          if (!current()) {
            return;
          }
          postResult(customType, `# ${job.title}\n\n${job.status === "cancelled" ? "Cancelled." : `Failed: ${error.message}`}\n`, { job: job.id, error: error.message });
          notify(`${job.title} ${job.status}: ${error.message}`, "error");
        }
      })();
      job.promise = promise;
      return promise;
    };

    const runFromCommand = async (job, customType, wait, work, ctx) => {
      mode = ctx.mode ?? mode;
      const promise = runInBackground(job, customType, work);
      if (wait || !ctx.hasUI) {
        // Print/JSON mode has no later moment to deliver a background result.
        await promise;
      } else {
        notify(`${job.title} started as ${job.id}. /${ID}-status to follow it, /${ID}-cancel to stop it.`);
      }
    };

    // Resume targets follow the *current branch* of the pi session tree: entries on an
    // abandoned branch must not decide which Devin session `--resume` continues.
    const rebuildResumeTargets = (ctx) => {
      lastTaskSession.clear();
      try {
        const manager = ctx.sessionManager;
        const entries = manager?.getBranch?.() ?? manager?.getEntries?.() ?? [];
        for (const entry of entries) {
          if (entry.type === "custom" && entry.customType === `${ID}-task-session` && entry.data?.sessionId) {
            lastTaskSession.set(entry.data.root, entry.data.sessionId);
          }
        }
      } catch {
        // Older sessions without entries are fine.
      }
    };

    // What pi changed since the last user prompt, for the review gate.
    let activity = null;

    pi.on("session_start", (_event, ctx) => {
      generation += 1;
      activity = null;
      currentUi = ctx.hasUI ? ctx.ui : null;
      rebuildResumeTargets(ctx);
    });

    pi.on("session_tree", (_event, ctx) => {
      // A different branch is a different conversation: jobs started on the old branch
      // keep running but may not post into, or set resume targets for, this one.
      generation += 1;
      activity = null;
      rebuildResumeTargets(ctx);
    });

    pi.on("session_shutdown", async () => {
      generation += 1;
      const running = [...jobs.values()].filter((job) => job.status === "running");
      for (const job of running) {
        job.controller.abort();
      }
      currentUi = null;
      // pi exits once shutdown handlers return: wait until every CLI process group is gone
      // (the runner escalates to SIGKILL after its grace period), with a hard cap.
      if (running.length > 0) {
        let capTimer;
        await Promise.race([
          Promise.all(running.map((job) => job.done)),
          new Promise((resolve) => {
            capTimer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
          })
        ]);
        clearTimeout(capTimer);
      }
    });

    pi.on("input", (event, ctx) => {
      if (event?.streamingBehavior) {
        return undefined; // Steering a running turn: still the same piece of work.
      }
      const cwd = ctx?.cwd ?? process.cwd();
      activity = createActivity(cwd);
      try {
        const root = resolveWorkspaceRoot(cwd);
        if (settings.isGateEnabled(root)) {
          activity.baseline = repoStateFingerprint(root);
          // No commits yet: the empty tree is the baseline, so a first commit made during
          // the turn is still shown as a diff.
          activity.baseHead = currentHead(root) ?? emptyTreeId(root);
        }
      } catch {
        // Not a repository: the gate never runs here.
      }
      return undefined;
    });

    pi.on("tool_call", (event, ctx) => {
      activity ??= createActivity(ctx?.cwd ?? process.cwd(), null);
      recordToolCall(activity, event, { id: ID });
      return undefined; // Observe only: never block a tool.
    });

    // Gate warnings must be visible in print/JSON mode too, where there is no UI.
    const gateWarning = (ctx, message) => {
      notify(message, "warning");
      if (!ctx?.hasUI) {
        process.stderr.write(`[${ID}] ${message}\n`);
      }
    };

    pi.on("agent_before_settle", async (event, ctx) => {
      if (event?.outcome !== "completed" || ctx?.signal?.aborted) {
        return undefined;
      }
      const cwd = ctx?.cwd ?? activity?.cwd ?? process.cwd();
      let root;
      try {
        root = resolveWorkspaceRoot(cwd);
      } catch {
        return undefined;
      }
      if (!settings.isGateEnabled(root)) {
        return undefined;
      }
      const current = activity ?? createActivity(cwd, null);
      activity = current;
      const changed = current.baseline
        ? repoStateFingerprint(root) !== current.baseline
        : current.files.size > 0 || mayHaveIndirectChanges(activityForEvidence(current));
      if (!changed) {
        return undefined; // Nothing in the repository changed: no review needed.
      }
      if (current.blocks >= MAX_GATE_BLOCKS) {
        gateWarning(ctx, `${NAME} review gate blocked ${MAX_GATE_BLOCKS} times for this prompt; letting pi stop. Run /${ID}-review to check again.`);
        return undefined;
      }
      currentUi = ctx?.hasUI ? ctx.ui : currentUi;
      const job = startJob("review gate", `${NAME} review gate`);
      const abort = () => job.controller.abort();
      // agent_before_settle runs after the agent run has ended, so ctx.signal is usually
      // gone and pi's Esc only flags the boundary. Watch the terminal for Esc ourselves
      // (without consuming it, so pi still drops the continuation) and keep
      // /<id>-cancel and any signal pi does provide working.
      ctx?.signal?.addEventListener?.("abort", abort, { once: true });
      let stopWatchingInput = null;
      try {
        stopWatchingInput = ctx?.hasUI
          ? ctx.ui.onTerminalInput?.((data) => {
              if (isEscapeInput(data)) {
                abort();
              }
              return undefined;
            }) ?? null
          : null;
      } catch {
        stopWatchingInput = null;
      }
      let verdict;
      try {
        verdict = await runReviewGate(job, root, current, lastAssistantText(event.context));
      } catch (error) {
        verdict = { ok: false, reason: `The stop-time ${NAME} review failed: ${error.message} ${GATE_MANUAL_HINT}` };
      } finally {
        ctx?.signal?.removeEventListener?.("abort", abort);
        try {
          stopWatchingInput?.();
        } catch {
          // A stale UI: nothing left to unsubscribe from.
        }
      }
      finishJob(job, verdict.cancelled ? "cancelled" : verdict.ok ? "completed" : "failed", shorten(verdict.reason ?? "ALLOW"));
      if (verdict.ok) {
        notify(`${NAME} review gate: no blocking issues.`);
        return undefined;
      }
      if (verdict.cancelled) {
        notify(`${NAME} review gate cancelled.`, "warning");
        return undefined;
      }
      if (!verdict.finding) {
        // The review itself failed (CLI, login, quota): asking pi to fix that would loop.
        gateWarning(ctx, verdict.reason);
        return undefined;
      }
      current.blocks += 1;
      return {
        entries: [
          ...(event.entries ?? []),
          {
            type: "custom_message",
            customType: `${ID}-review-gate`,
            content: `${verdict.reason}\n\nFix these issues, then finish your reply. (${NAME} review gate, block ${current.blocks} of ${MAX_GATE_BLOCKS}; \`${SETUP_COMMAND} --disable-review-gate\` turns it off.)`,
            display: true,
            details: { job: job.id, reason: verdict.reason, block: current.blocks }
          }
        ],
        continue: true
      };
    });

    for (const kind of ["review", "adversarial"]) {
      const name = kind === "adversarial" ? `${ID}-adversarial-review` : `${ID}-review`;
      pi.registerCommand(name, {
        description:
          kind === "adversarial"
            ? `${NAME} adversarial review of local git changes (challenges the design) [--base <ref>] [--scope auto|working-tree|branch] [--model <m>] [--wait] [focus]`
            : `${NAME} code review of local git changes [--base <ref>] [--scope auto|working-tree|branch] [--model <m>] [--wait] [focus]`,
        handler: async (raw, ctx) => {
          currentUi = ctx.hasUI ? ctx.ui : currentUi;
          let args;
          try {
            args = parseReviewArgs(raw);
          } catch (error) {
            reportError(pi, ctx, error.message);
            return;
          }
          const job = startJob(kind === "adversarial" ? "adversarial review" : "review", `${NAME} ${kind === "adversarial" ? "adversarial review" : "review"}`);
          await runFromCommand(job, `${ID}-review`, args.wait, () => doReview(job, ctx.cwd, kind, args), ctx);
        }
      });
    }

    pi.registerCommand(`${ID}-task`, {
      description: `Delegate a task to ${NAME} (read-only unless --write) [--write] [--resume] [--model <m>] [--wait] <prompt>`,
      handler: async (raw, ctx) => {
        currentUi = ctx.hasUI ? ctx.ui : currentUi;
        let args;
        try {
          args = parseTaskArgs(raw);
          if (args.write) {
            assertNoRunningWrite();
          }
        } catch (error) {
          reportError(pi, ctx, error.message);
          return;
        }
        const job = startJob(args.write ? "task (write)" : "task", `${NAME} task`);
        job.write = args.write;
        await runFromCommand(job, `${ID}-task`, args.wait, () => doTask(job, ctx.cwd, args), ctx);
      }
    });

    pi.registerCommand(`${ID}-status`, {
      description: `Show ${NAME} jobs started in this pi session`,
      handler: async (_raw, ctx) => {
        const list = [...jobs.values()].reverse();
        const text =
          list.length === 0
            ? `No ${NAME} jobs in this session.`
            : list
                .map((job) => {
                  const seconds = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
                  const detail = job.status === "running" ? job.message : job.summary;
                  return `${job.id}  ${job.status.padEnd(9)} ${job.kind}  ${seconds}s  ${shorten(detail ?? "", 70)}`;
                })
                .join("\n");
        if (ctx.hasUI) {
          ctx.ui.notify(text, "info");
        } else {
          process.stdout.write(`${text}\n`);
        }
      }
    });

    pi.registerCommand(`${ID}-cancel`, {
      description: `Cancel a running ${NAME} job (the newest one when no id is given)`,
      getArgumentCompletions: (prefix) => {
        const items = [...jobs.values()]
          .filter((job) => job.status === "running" && job.id.startsWith(prefix ?? ""))
          .map((job) => ({ value: job.id, label: `${job.id} ${job.kind}` }));
        return items.length > 0 ? items : null;
      },
      handler: async (raw, ctx) => {
        currentUi = ctx.hasUI ? ctx.ui : currentUi;
        const wanted = String(raw ?? "").trim();
        const running = [...jobs.values()].filter((job) => job.status === "running");
        const job = wanted ? jobs.get(wanted) : running[running.length - 1];
        if (!job || job.status !== "running") {
          notify(wanted ? `No running ${NAME} job ${wanted}.` : `No running ${NAME} job.`, "warning");
          return;
        }
        job.controller.abort();
        notify(`Cancelling ${job.id}…`);
      }
    });

    pi.registerCommand(`${ID}-setup`, {
      description: `Check the ${NAME} CLI and login [--enable-review-gate|--disable-review-gate]${adapter.supportsWorkspaceTrust ? " [--trust-workspace|--untrust-workspace]" : ""}`,
      handler: async (raw, ctx) => {
        const { options } = parseArgs(splitRawArgumentString(raw ?? ""), {
          booleanOptions: ["trust-workspace", "untrust-workspace", "enable-review-gate", "disable-review-gate"]
        });
        const root = resolveWorkspaceRoot(ctx.cwd);
        const lines = [];
        if (options["enable-review-gate"] || options["disable-review-gate"]) {
          settings.setGate(root, Boolean(options["enable-review-gate"]));
          lines.push(
            options["enable-review-gate"]
              ? `Review gate on for ${root}: before pi finishes a reply that changed this repository, ${NAME} reviews the changes and pi keeps working on blocking findings.`
              : `Review gate off for ${root}.`
          );
        }
        if (options["trust-workspace"] || options["untrust-workspace"]) {
          if (!adapter.supportsWorkspaceTrust) {
            lines.push(`${NAME} has no workspace-trust setting.`);
          } else {
            settings.setTrusted(root, Boolean(options["trust-workspace"]));
            lines.push(
              options["trust-workspace"]
                ? `Trusted ${root} for ${NAME} runs from pi (passes --respect-workspace-trust false; ${NAME} will honour this repo's own ${NAME} config).`
                : `Removed workspace trust for ${root}.`
            );
          }
        }
        const availability = adapter.getAvailability({ cwd: ctx.cwd, env });
        lines.push(`CLI: ${availability.available ? "ok" : "missing"} — ${availability.detail}`);
        if (availability.available) {
          const auth = adapter.getAuthStatus({ cwd: ctx.cwd, env });
          const login = auth.loggedIn === null ? "unverified" : auth.loggedIn ? "ok" : "not ready";
          lines.push(`Login: ${login} — ${auth.detail}`);
          if (auth.loggedIn === null) {
            lines.push("Try a small review to verify access.");
          } else if (!auth.loggedIn) {
            lines.push(adapter.loginHint.replace("`!", "`"));
          }
        } else {
          lines.push(adapter.installHint);
        }
        lines.push(`Review gate for ${root}: ${settings.isGateEnabled(root) ? "on" : "off"}`);
        if (adapter.supportsWorkspaceTrust) {
          lines.push(`Workspace trust for ${root}: ${settings.isTrusted(root) ? "on" : "off"} (settings: ${settings.file})`);
        }
        const text = lines.join("\n");
        if (ctx.hasUI) {
          ctx.ui.notify(text, availability.available ? "info" : "error");
        } else {
          process.stdout.write(`${text}\n`);
        }
      }
    });

    // ------------------------------------------------------------ tools for pi's model

    const toolExecute = (kind) =>
      async function execute(_toolCallId, params, signal, onUpdate, ctx) {
        const job = startJob(kind === "task" ? "task" : kind === "adversarial" ? "adversarial review" : "review", `${NAME} ${kind}`);
        const abort = () => job.controller.abort();
        if (signal?.aborted) {
          abort(); // Already cancelled: an abort listener would never fire.
        } else {
          signal?.addEventListener?.("abort", abort, { once: true });
        }
        const update = (text) => onUpdate?.({ content: [{ type: "text", text }], details: { job: job.id } });
        try {
          if (job.controller.signal.aborted) {
            throw new Error(`${NAME} ${kind} was cancelled before it started.`);
          }
          let outcome;
          if (kind === "task") {
            if (params.write) {
              assertNoRunningWrite(job); // Don't ask the user for something that can't run.
              const approved = ctx?.hasUI
                ? await ctx.ui.confirm(`${NAME} write access`, `Let ${NAME} edit files in ${resolveWorkspaceRoot(ctx.cwd)} for this task?`)
                : false;
              if (!approved) {
                throw new Error(`The user did not approve a write-capable ${NAME} task. Run it read-only or ask the user.`);
              }
              // Re-check after the (async) confirmation: a write job may have started meanwhile.
              assertNoRunningWrite(job);
            }
            job.write = Boolean(params.write);
            outcome = await doTask(job, ctx.cwd, { prompt: params.prompt ?? "", write: Boolean(params.write), resume: Boolean(params.resume), model: params.model ?? null }, update);
          } else {
            outcome = await doReview(job, ctx.cwd, kind, { base: params.base ?? null, scope: params.scope ?? "auto", focusText: params.focus ?? "", model: params.model ?? null }, update);
          }
          finishJob(job, outcome.cancelled ? "cancelled" : outcome.ok ? "completed" : "failed", shorten(outcome.text));
          if (outcome.details?.sessionId && kind === "task" && job.generation === generation) {
            pi.appendEntry?.(`${ID}-task-session`, { root: outcome.details.root, sessionId: outcome.details.sessionId });
          }
          return {
            content: [{ type: "text", text: truncateForModel(outcome.text) }],
            details: { job: job.id, ...outcome.details },
            isError: !outcome.ok
          };
        } catch (error) {
          finishJob(job, job.controller.signal.aborted ? "cancelled" : "failed", error.message);
          throw error;
        } finally {
          signal?.removeEventListener?.("abort", abort);
        }
      };

    pi.registerTool({
      name: `${ID}_review`,
      label: `${NAME} review`,
      description:
        `Ask ${NAME} (an independent coding agent, via its local CLI) for a read-only code review of the repository's git changes: ` +
        "uncommitted changes, or the branch against its base. Returns a verdict and findings with file:line. Slow (minutes) and spends the user's " +
        `${NAME} quota.`,
      promptSnippet: `${ID}_review: get an independent ${NAME} code review of local git changes`,
      promptGuidelines: [
        `Use ${ID}_review only when the user asks for a ${NAME} review or an independent second opinion on code changes; it is slow and costs ${NAME} quota.`,
        `After ${ID}_review returns, present its findings and ask before fixing anything.`
      ],
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["review", "adversarial"], description: "review: balanced bug-finding review; adversarial: challenge the design and assumptions" },
          base: { type: "string", description: "Base git ref to review the branch against (e.g. main)" },
          scope: { type: "string", enum: ["auto", "working-tree", "branch"], description: "What to review; auto picks uncommitted changes, else the branch" },
          focus: { type: "string", description: "Optional focus for the reviewer" },
          model: { type: "string", description: `Optional ${NAME} model id` }
        }
      },
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const kind = params.kind === "adversarial" ? "adversarial" : "review";
        return toolExecute(kind)(toolCallId, params, signal, onUpdate, ctx);
      }
    });

    pi.registerTool({
      name: `${ID}_task`,
      label: `${NAME} task`,
      description:
        `Delegate an investigation or a fix to ${NAME} (an independent coding agent, via its local CLI). Read-only unless write is true; ` +
        "write asks the user first. resume continues the previous task's session. Slow and spends the user's " +
        `${NAME} quota.`,
      promptSnippet: `${ID}_task: delegate an investigation or fix to ${NAME}`,
      promptGuidelines: [
        `Use ${ID}_task only when the user asks to hand work to ${NAME}; set write only when the user asked ${NAME} to change files.`
      ],
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: `What ${NAME} should do` },
          write: { type: "boolean", description: `Allow ${NAME} to edit files (asks the user)` },
          resume: { type: "boolean", description: `Continue the previous ${NAME} task session` },
          model: { type: "string", description: `Optional ${NAME} model id` }
        },
        required: ["prompt"]
      },
      execute: toolExecute("task")
    });
  };
}

export default createExtension();
