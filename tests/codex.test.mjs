import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { BACKENDS, fakeEnv, git, makeRepo, readLog, REPO_ROOT, runCompanionJson, waitFor } from "./helpers.mjs";

const pluginRoot = (id) => path.join(REPO_ROOT, "plugins", `codex-${id}`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function fixture(extra = {}, id = "devin") {
  const root = pluginRoot(id);
  const cwd = makeRepo();
  const { env, dataDir, log } = fakeEnv(id, extra);
  env[`CODEX_${id.toUpperCase()}_PLUGIN_DATA`] = path.join(dataDir, "codex");
  env.XDG_CONFIG_HOME = path.join(dataDir, "config");
  const run = (file, args, input) => spawnSync(process.execPath, [path.join(root, "scripts", file), ...args], {
    cwd, env, input, encoding: "utf8", timeout: 30000
  });
  const command = (...args) => run("companion.mjs", args);
  const json = (subcommand, ...args) => {
    const result = command(subcommand, "--json", ...args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const hook = (event, fields) => {
    const input = { hook_event_name: event, session_id: "s1", turn_id: "t1", cwd, ...fields };
    const result = run("review-hook.mjs", [], JSON.stringify(input));
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { cwd, env, log, command, json, hook };
}

function assertReadOnly({ argv, files }) {
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "normal");
  assert.equal(argv[argv.indexOf("--process-model") + 1], "in-process");
  assert.ok(argv.includes("--print"));
  assert.ok(!argv.includes("--sandbox"));
  const { permissions } = files["--config"];
  assert.deepEqual(Object.keys(permissions), ["deny"]);
  for (const rule of ["exec", "edit", "Write(**)", "Fetch(**)", "mcp__*"]) {
    assert.ok(permissions.deny.includes(rule), rule);
  }
}

for (const id of BACKENDS) {
  test(`codex-${id} installs a self-contained review skill and both hooks`, async () => {
    const root = pluginRoot(id);
    const { default: adapter } = await import(pathToFileURL(path.join(root, "scripts/lib/backend.mjs")));
    assert.equal(adapter.dataDir({ XDG_STATE_HOME: "/state" }), path.join("/state", `codex-${id}`));
    assert.equal(adapter.dataDir({ [`CODEX_${id.toUpperCase()}_PLUGIN_DATA`]: "/custom" }), "/custom");
    assert.throws(() => adapter.buildRun({ write: true }), /cannot run write tasks/);
    const catalog = readJson(path.join(REPO_ROOT, ".agents", "plugins", "marketplace.json"));
    const entry = catalog.plugins.find((item) => item.name === id);
    assert.equal(path.resolve(REPO_ROOT, entry.source.path), root);
    const manifest = readJson(path.join(root, "plugin.json"));
    assert.equal(manifest.name, id);
    assert.equal(adapter.commandPrefix, `$${id}:review `);
    assert.equal(manifest.version, readJson(path.join(REPO_ROOT, "package.json")).version);
    const skill = path.join(root, "skills", "review");
    assert.match(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8"), /^---\nname: review\n/);
    const prefix = `$${id}:review`;
    assert.ok(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8").includes(prefix));
    assert.ok(fs.readFileSync(path.join(skill, "agents/openai.yaml"), "utf8").includes(prefix));
    assert.ok(manifest.extensions["com.openai"].interface.defaultPrompt.every(text => text.includes(prefix)));
    assert.ok(fs.existsSync(path.resolve(skill, "../../scripts/companion.mjs")));
    assert.deepEqual(fs.readdirSync(path.join(root, "scripts/lib/backends")).sort(), [`${id}.mjs`, "common.mjs"].sort());
    assert.equal(fs.existsSync(path.join(root, "scripts/lib/pi-read-guard.mjs")), id === "pi");
    const { hooks } = readJson(path.resolve(root, manifest.extensions["com.openai"].hooks));
    for (const event of ["UserPromptSubmit", "Stop"]) {
      assert.equal(hooks[event][0].hooks[0].command, 'node "${PLUGIN_ROOT}/scripts/review-hook.mjs"');
    }
    assert.ok(!fs.existsSync(path.join(root, "scripts/lib/claude-transfer.mjs")));
  });
}

test("Codex runs Devin on the Git changes and leaves implementation to Codex", () => {
  const { json, command, cwd, log } = fixture();
  const file = path.join(cwd, "new file.py");
  fs.writeFileSync(file, "new_change = True\n");
  const before = git(cwd, ["status", "--short"]);
  const result = json("review", "--model", "fast", "--", "focus on transfers");
  assert.equal(result.result.findings[0].file, "bank.py");
  assert.equal(result.target.mode, "working-tree");
  const [review] = readLog(log);
  assertReadOnly(review);
  assert.ok(!review.files["--config"].permissions.deny.includes("web_search"));
  assert.ok(!review.argv.includes("--respect-workspace-trust"));
  assert.equal(review.argv[review.argv.indexOf("--model") + 1], "fast");
  assert.match(review.input, /new_change = True/);
  assert.match(review.input, /focus on transfers/);
  assert.equal(git(cwd, ["status", "--short"]), before);
  assert.notEqual(command("review", "--write").status, 0);
  assert.notEqual(command("adversarial-review", "--write").status, 0);
  assert.notEqual(command("task", "--write", "fix").status, 0);
  assert.notEqual(command("transfer").status, 0);
  assert.notEqual(command("review", "--wait", "--background").status, 0);
  assert.equal(readLog(log).length, 1);
});

test("Codex workspace trust, gate and review jobs are independent from Claude Code", () => {
  const { env, cwd, json, command } = fixture({ FAKE_MODE: "untrusted" });
  const refused = command("review");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /\$devin:review setup --trust-workspace/);
  assert.equal(json("setup", "--trust-workspace", "--enable-review-gate").workspaceTrusted, true);
  assert.equal(json("review").backend.status, 0);
  const claude = runCompanionJson("devin", ["setup"], { env, cwd }).json;
  assert.equal(claude.workspaceTrusted, false);
  assert.equal(claude.reviewGateEnabled, false);
  assert.equal(runCompanionJson("devin", ["status"], { env, cwd }).json.latestFinished, null);
  assert.equal(json("setup", "--untrust-workspace").workspaceTrusted, false);
});

test("background adversarial review tracks a branch review through result", () => {
  const { json, cwd, log, command } = fixture();
  git(cwd, ["checkout", "-qb", "feature"]);
  git(cwd, ["commit", "-qam", "feature"]);
  fs.writeFileSync(path.join(cwd, "bank.py"), "pending_only\n");
  const { jobId } = json("adversarial-review", "--base", "main", "--background", "--no-web", "--", "concurrency");
  const { job } = json("status", jobId, "--wait", "--timeout-ms", "10000", "--poll-interval-ms", "100");
  assert.equal(job.status, "completed");
  assert.match(command("result", jobId).stdout, /bank.py:13-15/);
  const [review] = readLog(log);
  assertReadOnly(review);
  assert.ok(review.files["--config"].permissions.deny.includes("web_search"));
  assert.match(review.input, /adversarial software review/);
  assert.match(review.input, /concurrency/);
  assert.match(review.input, /other.balance/);
  assert.doesNotMatch(review.input, /pending_only/);
});

test("a silent CLI leaves starting on spawn and cancellation removes both temporary locations", async () => {
  const { json, log, cwd } = fixture({ FAKE_MODE: "sleep", REVIEW_PLUGIN_TIMEOUT_MS: "20000" });
  fs.appendFileSync(path.join(cwd, "bank.py"), "# change\n".repeat(25000));
  const { jobId } = json("review", "--background");
  await waitFor(() => readLog(log).length > 0);
  const { argv } = readLog(log)[0];
  const workDir = path.dirname(argv[argv.indexOf("--config") + 1]);
  const spillDir = path.join(cwd, ".git", "devin-review");
  const [spill] = fs.readdirSync(spillDir);
  const active = json("status", jobId).job;
  assert.equal(active.phase, "reviewing");
  assert.ok(active.childPid > 0);
  assert.ok(fs.existsSync(path.join(workDir, "prompt.md")));
  assert.ok(fs.existsSync(path.join(workDir, "devin-read-only-config.json")));
  assert.ok(spill);
  assert.equal(json("cancel", jobId).status, "cancelled");
  await waitFor(() => !fs.existsSync(workDir) && !fs.existsSync(path.join(spillDir, spill)));
  assert.equal(json("status", jobId).job.status, "cancelled");
});

test("no-web covers JSON repair without changing later reviews", () => {
  const valid = JSON.stringify({ verdict: "approve", summary: "ok", findings: [], next_steps: [] });
  const { json, log } = fixture({ FAKE_RESPONSES: JSON.stringify(["invalid", valid, valid]) });
  assert.equal(json("review", "--no-web").repaired, true);
  json("review");
  const [initial, repair, normal] = readLog(log);
  for (const call of [initial, repair]) {
    assertReadOnly(call);
    assert.ok(call.files["--config"].permissions.deny.includes("web_search"));
    assert.ok(call.files["--config"].permissions.deny.includes("webfetch"));
    assert.match(call.input, /Do not search the web/);
  }
  assert.ok(!normal.files["--config"].permissions.deny.includes("web_search"));
});

test("repository no-web setting applies to reviews and Stop until reset, preserving user denials", () => {
  const { json, log, env, hook, command, cwd } = fixture({ FAKE_RESPONSES: '["ALLOW: ok"]' });
  assert.notEqual(command("setup", "--web", "--no-web").status, 0);
  assert.equal(json("setup", "--enable-review-gate", "--no-web").noWeb, true);
  hook("UserPromptSubmit");
  fs.appendFileSync(path.join(cwd, "bank.py"), "# local change\n");
  fs.writeFileSync(path.join(cwd, "new.py"), "fresh_change = True\n");
  assert.deepEqual(hook("Stop"), {});
  const [gate] = readLog(log);
  assert.ok(gate.files["--config"].permissions.deny.includes("web_search"));
  assert.match(gate.input, /local change/);
  assert.match(gate.input, /fresh_change = True/);
  assert.doesNotMatch(gate.input, /made no direct file edits|also ran shell commands|from the session transcript/);
  delete env.FAKE_RESPONSES;
  json("review");
  assert.equal(json("setup", "--web").noWeb, false);
  json("review");
  const settings = path.join(env.XDG_CONFIG_HOME, "devin");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(path.join(settings, "config.json"), JSON.stringify({ permissions: { deny: ["web_search"] } }));
  json("review");
  assert.deepEqual(readLog(log).map(call => call.files["--config"].permissions.deny.includes("web_search")), [true, true, false, true]);
});

test("Codex gate skips disabled, unchanged and unrelated turns, then blocks once on a committed change", () => {
  const { cwd, log, hook, json } = fixture({ FAKE_RESPONSES: '["BLOCK: transfer order"]' });
  hook("UserPromptSubmit");
  fs.writeFileSync(path.join(cwd, "new.py"), "a = 1\n");
  assert.deepEqual(hook("Stop"), {});
  json("setup", "--enable-review-gate");
  hook("UserPromptSubmit");
  assert.deepEqual(hook("Stop"), {});
  hook("UserPromptSubmit");
  git(cwd, ["commit", "-qam", "change transfer"]);
  assert.deepEqual(hook("Stop", { session_id: "different" }), {});
  assert.deepEqual(hook("Stop", { turn_id: "different" }), {});
  const result = hook("Stop", { last_assistant_message: "Changed transfer." });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /transfer order/);
  assert.deepEqual(hook("Stop"), {});
  hook("UserPromptSubmit");
  fs.writeFileSync(path.join(cwd, "new.py"), "a = 2\n");
  assert.deepEqual(hook("Stop", { stop_hook_active: true }), {});
  const calls = readLog(log);
  assert.equal(calls.length, 1);
  assertReadOnly(calls[0]);
  assert.match(calls[0].input, /previous Codex turn/);
  assert.match(calls[0].input, /Changed transfer/);
  assert.match(calls[0].input, /Only Git snapshots/);
  assert.doesNotMatch(calls[0].input, /made no direct file edits|also ran shell commands/);
  assert.match(calls[0].input, /other.balance/);
});

test("Codex gate reports failures without requesting repeated turns", () => {
  const { cwd, env, hook, json } = fixture({ FAKE_RESPONSES: '["ALLOW: ok","unexpected"]' });
  json("setup", "--enable-review-gate");
  const change = () => {
    hook("UserPromptSubmit");
    fs.appendFileSync(path.join(cwd, "bank.py"), "# changed\n");
    return hook("Stop");
  };
  assert.deepEqual(change(), {});
  assert.match(change().systemMessage, /unexpected/);
  env.FAKE_MODE = "error";
  assert.match(change().systemMessage, /model unavailable/);
  json("setup", "--disable-review-gate");
  assert.deepEqual(change(), {});
});

function checkReviewer(call, id) {
  const { argv, files } = call;
  const value = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(call.kind, id);
  if (id === "pi") {
    assert.equal(value("--tools"), "read,grep,find,ls");
    assert.ok(argv.includes("--no-extensions") && argv.includes("--no-mcp") && argv.includes("--no-session"));
    assert.equal(value("-e"), path.join(pluginRoot(id), "scripts/lib/pi-read-guard.mjs"));
    assert.ok(JSON.parse(call.readRoots).some(root => fs.realpathSync(root) === fs.realpathSync(call.cwd)));
  } else {
    assert.equal(value("--mode"), "plan");
    assert.ok(!argv.includes("--dangerously-skip-permissions") && !argv.includes("--disable-slash-commands"));
    const permissions = files["--settings"].permissions;
    assert.deepEqual(Object.keys(permissions), ["deny"]);
    assert.ok(permissions.deny.includes("command(*)") && permissions.deny.includes("write_file(*)"));
  }
}

for (const id of ["pi", "agy"]) {
  test(`codex-${id} reviews read-only and exposes only supported options`, () => {
    const { command, json, log, cwd, env } = fixture({}, id);
    const setup = json("setup");
    assert.equal(setup.ready, true);
    assert.equal(setup.reviewGateEnabled, false);
    assert.ok(setup.nextSteps[0].includes(`$${id}:review setup`));
    assert.ok(!("noWeb" in setup || "workspaceTrusted" in setup));
    const help = command("help").stdout;
    assert.match(help, /--effort/);
    assert.doesNotMatch(help, /--no-web|--trust-workspace/);
    for (const args of [["review", "--write"], ["task"], ["transfer"], ["review", "--effort", "invalid"],
      ["review", "--no-web"], ["setup", "--web"], ["setup", "--trust-workspace"]]) {
      assert.notEqual(command(...args).status, 0, args.join(" "));
    }
    const result = json("review", "--model", "fast", "--effort", "high", "--", "check transfers");
    assert.equal(result.result.findings[0].file, "bank.py");
    const calls = readLog(log);
    assert.equal(calls.length, 1);
    const [call] = calls;
    checkReviewer(call, id);
    assert.match(call.input, /check transfers/);
    assert.match(call.input, /other.balance/);
    assert.equal(call.argv[call.argv.indexOf("--model") + 1], "fast");
    assert.equal(call.argv[call.argv.indexOf(id === "pi" ? "--thinking" : "--effort") + 1], "high");
    assert.equal(call.argv.includes("--json-schema"), id === "agy");
    assert.equal(runCompanionJson(id, ["status"], { env, cwd }).json.latestFinished, null);
  });

  test(`codex-${id} tracks background adversarial reviews and uses its own gate`, () => {
    const { command, json, hook, env, cwd, log } = fixture({}, id);
    const { jobId } = json("adversarial-review", "--background", "--effort", "low");
    const { job } = json("status", jobId, "--wait", "--timeout-ms", "15000", "--poll-interval-ms", "100");
    assert.equal(job.status, "completed");
    assert.match(command("result", jobId).stdout, /bank.py:13-15/);
    env.FAKE_RESPONSES = '["BLOCK: incorrect transfer"]';
    json("setup", "--enable-review-gate");
    assert.equal(runCompanionJson(id, ["setup"], { env, cwd }).json.reviewGateEnabled, false);
    hook("UserPromptSubmit");
    fs.appendFileSync(path.join(cwd, "bank.py"), "# gate test\n");
    const stop = hook("Stop");
    assert.equal(stop.decision, "block");
    assert.match(stop.reason, id === "pi" ? /Pi stop-time/ : /Antigravity stop-time/);
    assert.deepEqual(hook("Stop"), {});
    const calls = readLog(log);
    assert.equal(calls.length, 2);
    for (const call of calls) checkReviewer(call, id);
    assert.match(calls[0].input, /adversarial software review/);
    assert.ok(calls[1].input.includes(`$${id}:review setup`));
    assert.match(calls[1].input, /gate test/);
  });
}

test("codex-agy treats missing quota as inconclusive, without recommending a new login", () => {
  const { json } = fixture({ FAKE_MODE: "no-quota-summary" }, "agy");
  const setup = json("setup");
  assert.equal(setup.auth.loggedIn, null);
  assert.match(setup.nextSteps[0], /small review/);
  assert.equal(json("review").result.findings[0].file, "bank.py");
});
