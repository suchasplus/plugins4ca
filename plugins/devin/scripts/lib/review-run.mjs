import fs from "node:fs";
import path from "node:path";

import { runBackendTurn } from "./backend-run.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";
import { parseStructuredReply, readOutputSchema } from "./structured.mjs";

/**
 * Host-neutral review pipeline shared by the Claude Code companion and the pi extension.
 * Nothing here reads plugin state or a generated backend module: the caller passes the
 * adapter, the package root (for prompts/ and schemas/) and any per-repo settings.
 */

export function reviewSchemaPath(rootDir) {
  return path.join(rootDir, "schemas", "review-output.schema.json");
}

/** Appends the run failure to a rendered review whose JSON parsed despite the failure. */
export function withRunWarning(text, result) {
  if (!result.runError || !result.parsed?.parsed) {
    return text;
  }
  return `${text.trimEnd()}\n\nWarning: the reviewer did not finish cleanly (${result.runError}). These findings may be incomplete.\n`;
}

export function reviewNameFor(kind) {
  return kind === "adversarial" ? "Adversarial Review" : "Review";
}

/**
 * Runs one backend turn. A read-only run that the CLI aborted because a tool was denied
 * (agy ends the turn instead of reporting the denial to the model) is resumed once with
 * a note telling the model to finish without that tool.
 */
export async function runTurnWithRecovery(adapter, request, options = {}, runner = runBackendTurn) {
  const run = await runner(adapter, request, options);
  const denied = run.deniedActions ?? [];
  if (
    run.ok ||
    run.cancelled ||
    request.write ||
    denied.length === 0 ||
    run.finalMessage ||
    !run.sessionId ||
    !adapter.recoveryPrompt
  ) {
    return run;
  }
  options.onProgress?.({
    message: `${adapter.displayName} was denied ${denied.join(", ")}; resuming once without it.`,
    phase: "investigating"
  });
  const retry = await runner(
    adapter,
    { ...request, resumeSessionId: run.sessionId, prompt: adapter.recoveryPrompt(denied.join(", ")) },
    options
  );
  return { ...retry, recovered: true };
}

export function buildReviewPrompt({ adapter, rootDir, kind, context, focusText, schemaText }) {
  const template = loadPromptTemplate(rootDir, kind === "adversarial" ? "adversarial-review" : "review");
  return interpolateTemplate(template, {
    REVIEWER_NAME: adapter.displayName,
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: [context.collectionGuidance, adapter.readOnlyToolNote].filter(Boolean).join("\n"),
    OUTPUT_CONTRACT: interpolateTemplate(loadPromptTemplate(rootDir, "output-contract"), { SCHEMA: schemaText }),
    REVIEW_INPUT: context.content
  });
}

export function buildRepairPrompt({ rootDir, parseError, previousAnswer, schemaText }) {
  return interpolateTemplate(loadPromptTemplate(rootDir, "repair-json"), {
    PARSE_ERROR: parseError,
    SCHEMA: schemaText,
    PREVIOUS_ANSWER: previousAnswer
  });
}

/**
 * Collects the git review context, runs a read-only review turn, validates the JSON reply
 * and asks for at most one reformat. Always read-only, always ephemeral.
 *
 * Returns { target, context, run, parsed, reviewName }, where `context` drops the prompt
 * body and `parsed` is parseStructuredReply's result.
 */
export async function runReview({
  adapter,
  rootDir,
  cwd,
  kind = "review",
  base = null,
  scope = "auto",
  focusText = "",
  model = null,
  effort = null,
  trustWorkspace = false,
  setupCommand = null,
  onProgress = null,
  turnOptions = {},
  runner = runBackendTurn
}) {
  ensureGitRepository(cwd);
  const target = resolveReviewTarget(cwd, { base, scope });
  const reviewName = reviewNameFor(kind);
  const context = collectReviewContext(cwd, target, { spillDirName: `${adapter.id}-review` });
  const schemaPath = reviewSchemaPath(rootDir);
  const schema = readOutputSchema(schemaPath);
  const schemaText = JSON.stringify(schema, null, 2);
  const options = { ...turnOptions, onProgress };
  if (context.spillFile) {
    onProgress?.({
      message: `Review input is ${context.diffBytes} bytes; saved to ${context.spillFile} for the reviewer to read.`,
      phase: "starting"
    });
  }

  try {
    const turnRequest = {
      cwd: context.repoRoot,
      write: false,
      ephemeral: true,
      model,
      effort,
      trustWorkspace,
      setupCommand,
      schemaPath: adapter.nativeSchema ? schemaPath : null
    };
    const prompt = buildReviewPrompt({ adapter, rootDir, kind, context, focusText, schemaText });
    let run = await runTurnWithRecovery(adapter, { ...turnRequest, prompt }, options, runner);
    let parsed = parseStructuredReply(run.finalMessage, schema, {
      structured: run.structured,
      failureMessage: run.error ?? run.stderr
    });

    // One repair attempt: ask the backend to reformat its own answer (no new investigation).
    if (!parsed.parsed && run.finalMessage && !run.cancelled) {
      onProgress?.({ message: `Reply was not valid review JSON (${parsed.parseError}); asking for a reformat.`, phase: "finalizing" });
      const repairRun = await runTurnWithRecovery(
        adapter,
        { ...turnRequest, prompt: buildRepairPrompt({ rootDir, parseError: parsed.parseError, previousAnswer: run.finalMessage, schemaText }) },
        options,
        runner
      );
      const repaired = parseStructuredReply(repairRun.finalMessage, schema, { structured: repairRun.structured });
      if (repaired.parsed && repairRun.ok) {
        parsed = repaired;
        run = { ...run, repaired: true };
      } else if (repairRun.cancelled) {
        // Cancelled during the reformat turn: report the cancellation, not the old parse error.
        run = { ...run, ok: false, cancelled: true, error: repairRun.error };
      } else if (!repairRun.ok && repairRun.error) {
        parsed = { ...parsed, parseError: `${parsed.parseError} (reformat attempt failed: ${repairRun.error})` };
      }
    }

    // Valid JSON from a run that then failed (timeout, crash, error stop) is not a
    // successful review: the reviewer may not have finished.
    const runError = run.ok ? null : run.error ?? `${adapter.displayName} run failed.`;
    return {
      ok: Boolean(parsed.parsed) && !runError,
      runError,
      target,
      reviewName,
      run,
      parsed,
      context: { repoRoot: context.repoRoot, branch: context.branch, summary: context.summary, inputMode: context.inputMode }
    };
  } finally {
    if (context.spillFile) {
      fs.rmSync(context.spillFile, { force: true });
    }
  }
}
