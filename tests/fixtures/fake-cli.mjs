#!/usr/bin/env node
// Fake pi / agy / devin CLI for tests. FAKE_CLI_KIND selects the wire format.
// Behaviour knobs (env):
//   FAKE_LOG        file to append {argv, input} records to
//   FAKE_RESPONSES  JSON array of replies consumed one per run (default: a valid review)
//   FAKE_COUNTER    file used to count runs (required with FAKE_RESPONSES)
//   FAKE_MODE       error | sleep | deny-first | untrusted | write | badauth | crash | reply-then-fail
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const kind = process.env.FAKE_CLI_KIND ?? "pi";
const argv = process.argv.slice(2);
const mode = process.env.FAKE_MODE ?? "";

export const DEFAULT_REVIEW = {
  verdict: "needs-attention",
  summary: "Do not merge: transfer credits before debiting.",
  findings: [
    {
      severity: "high",
      title: "transfer mutates recipient first",
      body: "If withdraw raises, the recipient keeps the money.",
      file: "bank.py",
      line_start: 13,
      line_end: 15,
      confidence: 0.9,
      recommendation: "Withdraw first, then credit."
    }
  ],
  next_steps: ["Swap the two statements in transfer."]
};

async function readStdin() {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

function flagValue(name) {
  const index = argv.indexOf(name);
  return index === -1 ? null : argv[index + 1];
}

// Contents of the settings/config files the plugin passes (they live in a temp dir that
// is deleted after the run), plus the pi read guard's roots.
function passedFiles() {
  const files = {};
  for (const flag of ["--settings", "--config"]) {
    const index = argv.indexOf(flag);
    if (index !== -1) {
      try {
        files[flag] = JSON.parse(fs.readFileSync(argv[index + 1], "utf8"));
      } catch {
        files[flag] = argv[index + 1];
      }
    }
  }
  return files;
}

function log(input) {
  if (process.env.FAKE_LOG) {
    const record = { kind, argv, input, cwd: process.cwd(), files: passedFiles(), readRoots: process.env.PI_REVIEW_READ_ROOTS ?? null };
    fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(record)}\n`);
  }
}

function nextReply() {
  const responses = process.env.FAKE_RESPONSES ? JSON.parse(process.env.FAKE_RESPONSES) : null;
  if (!responses) {
    return JSON.stringify(DEFAULT_REVIEW);
  }
  const counter = process.env.FAKE_COUNTER;
  const count = counter && fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
  if (counter) {
    fs.writeFileSync(counter, String(count + 1));
  }
  return responses[Math.min(count, responses.length - 1)];
}

function emit(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function sleepForever() {
  setInterval(() => {}, 1000);
}

if (argv[0] === "--version") {
  process.stdout.write(`${kind} 9.9.9-fake\n`);
  process.exit(0);
}

if (mode === "crash") {
  process.stderr.write("fatal: boom\n");
  process.exit(3);
}

// ------------------------------------------------------------------ pi
if (kind === "pi") {
  if (argv[0] === "auth") {
    process.stdout.write(JSON.stringify({ status: mode === "badauth" ? "not_ready" : "ready", provider: flagValue("--provider") }));
    process.exit(mode === "badauth" ? 1 : 0);
  }
  const input = await readStdin();
  log(input);
  const sessionId = flagValue("--session") ?? "pi-session-1";
  emit({ type: "session", version: 3, id: sessionId, cwd: process.cwd() });
  emit({ type: "agent_start" });
  emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "bank.py" } });
  emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false });
  if (mode === "sleep") {
    sleepForever();
  } else {
    if (mode === "write" && !argv.includes("--tools")) {
      fs.writeFileSync(path.join(process.cwd(), "touched.txt"), "edited\n");
      emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "write", args: { path: "touched.txt" } });
    }
    const message =
      mode === "error"
        ? { role: "assistant", content: [], stopReason: "error", errorMessage: "provider exploded" }
        : { role: "assistant", content: [{ type: "text", text: nextReply() }], stopReason: "stop", usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.01 } } };
    emit({ type: "message_end", message });
    emit({ type: "agent_settled", aborted: false });
    if (mode === "reply-then-fail") {
      // A full reply followed by a failing exit (e.g. crash during shutdown).
      process.stderr.write("fatal: crashed after replying\n");
      process.exit(4);
    }
    process.exit(0);
  }
}

// ------------------------------------------------------------------ agy
if (kind === "agy") {
  if (argv[0] === "usage") {
    if (mode === "no-quota-summary") {
      process.stderr.write("Error: no quota summary is available for this account\n");
      process.exit(1);
    }
    if (mode === "badauth") {
      process.stderr.write("not signed in\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-14T09:26:04Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-11T15:43:43Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\n" }));
    process.exit(0);
  }
  const raw = await readStdin();
  log(raw);
  const conversation = flagValue("--conversation") ?? "agy-conv-1";
  emit({ event: "init", conversation_id: conversation, init: { model: "fake-model" } });
  emit({ event: "step_update", step_update: { step_index: 1, step_type: "tool", tool_name: "view_file", state: "RUNNING", tool_info: { parameters: { AbsolutePath: "/repo/bank.py" } } } });
  emit({ event: "step_update", step_update: { step_index: 1, step_type: "tool", tool_name: "view_file", state: "DONE", tool_info: {} } });
  if (mode === "sleep") {
    sleepForever();
  } else if (mode === "deny-first" && !flagValue("--conversation")) {
    emit({ event: "result", result: { status: "SUCCESS", conversation_id: conversation, response: "", denied_actions: [{ display_name: "Bash" }] } });
    process.exit(0);
  } else if (mode === "error") {
    emit({ event: "result", result: { status: "ERROR", conversation_id: conversation, error: "quota exhausted" } });
    process.exit(1);
  } else {
    const reply = nextReply();
    emit({ event: "step_update", step_update: { step_index: 2, step_type: "agent_response", text_delta: reply } });
    let structured = null;
    if (flagValue("--json-schema")) {
      try {
        structured = JSON.parse(reply);
      } catch {
        structured = null;
      }
    }
    emit({ event: "result", result: { status: "SUCCESS", conversation_id: conversation, response: reply, structured_output: structured, usage: { total_tokens: 42 } } });
    process.exit(0);
  }
}

// ------------------------------------------------------------------ devin
if (kind === "devin") {
  if (argv[0] === "auth") {
    process.stdout.write(mode === "badauth" ? "Not logged in.\n" : "Logged in (via Devin).\n");
    process.exit(mode === "badauth" ? 1 : 0);
  }
  const promptFile = flagValue("--prompt-file");
  const prompt = promptFile ? fs.readFileSync(promptFile, "utf8") : await readStdin();
  log(prompt);
  if (mode === "untrusted" && flagValue("--respect-workspace-trust") !== "false") {
    process.stderr.write(`Error: Refusing to run in an untrusted workspace: ${process.cwd()}\n`);
    process.exit(1);
  }
  if (mode === "sleep") {
    sleepForever();
  } else {
    const exportFile = flagValue("--export");
    if (exportFile) {
      fs.writeFileSync(exportFile, JSON.stringify({ schema_version: "ATIF-v1.7", session_id: flagValue("--resume") ?? "devin-session-1", final_metrics: { total_steps: 3 } }));
    }
    if (mode === "error") {
      process.stderr.write("Error: model unavailable\n");
      process.exit(2);
    }
    process.stdout.write(`\u001b[0m${nextReply()}\n`);
    process.exit(0);
  }
}
