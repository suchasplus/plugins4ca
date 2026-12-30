import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";

/**
 * The stop-time review gate, shared by the Claude Code Stop hook and the pi extension's
 * agent_before_settle handler: one prompt that asks the backend for ALLOW/BLOCK, and the
 * parser for its answer.
 */

/**
 * host: who made the changes ("Claude", "pi"); setupCommand/statusCommand: commands whose
 * output never counts as reviewable work.
 */
export function buildReviewGatePrompt(rootDir, { host, setupCommand, statusCommand, lastResponse = "", evidence = "" }) {
  const response = String(lastResponse ?? "").trim();
  return interpolateTemplate(loadPromptTemplate(rootDir, "stop-review-gate"), {
    HOST: host,
    SETUP_COMMAND: setupCommand,
    STATUS_COMMAND: statusCommand,
    RESPONSE_BLOCK: response ? [`Previous ${host} response:`, response].join("\n") : "",
    TURN_EVIDENCE: evidence || "(no evidence collected)"
  });
}

/**
 * Parses the gate's answer. { ok: true } lets the agent stop; { ok: false, finding: true }
 * carries review findings; { ok: false } without finding means the review itself failed.
 */
export function parseReviewGateOutput(rawOutput, { name, manualHint }) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return { ok: false, reason: `The stop-time ${name} review returned no final output. ${manualHint}` };
  }
  const firstLine = text.split(/\r?\n/, 1)[0].trim().replace(/^[*`_]+|[*`_]+$/g, "");
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return { ok: false, finding: true, reason: `${name} stop-time review found issues that still need fixes before ending the session: ${reason}` };
  }
  return { ok: false, reason: `The stop-time ${name} review returned an unexpected answer. ${manualHint}` };
}
