import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BACKENDS, makeRepo, makeTempDir, pluginLib, REPO_ROOT, waitFor } from "./helpers.mjs";

// state.mjs reads env at call time, so point it at an isolated dir per test.
function withEnv(vars, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

const state = await import(pluginLib("pi", "state.mjs"));

test("plugin data dir ignores CLAUDE_PLUGIN_DATA that belongs to another plugin", () => {
  assert.equal(state.OWN_PLUGIN_DATA_ENV, "PI_PLUGIN_DATA");
  assert.equal(state.resolvePluginDataDir({ PI_PLUGIN_DATA: "/own" }), "/own");
  assert.equal(state.resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/x/data/grok-build-xai" }), null);
  assert.equal(state.resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/x/data/cc-pi-plugin4review" }), "/x/data/cc-pi-plugin4review");
  // The pre-rename plugin's data dir belongs to another (old) plugin now.
  assert.equal(state.resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/x/data/pi-plugin4review" }), null);
  assert.equal(state.resolvePluginDataDir({}), null);
  withEnv({ PI_PLUGIN_DATA: undefined, CLAUDE_PLUGIN_DATA: "/x/data/codex-openai" }, () => {
    assert.ok(state.resolveStateDir(makeRepo()).includes("pi-companion"));
  });
});

test("state keeps config, upserts jobs, prunes old jobs and survives corrupt files", () => {
  const dataDir = makeTempDir();
  withEnv({ PI_PLUGIN_DATA: dataDir }, () => {
    const repo = makeRepo();
    assert.ok(state.resolveStateDir(repo).startsWith(path.join(dataDir, "state")));
    state.setConfig(repo, "stopReviewGate", true);
    state.upsertJob(repo, { id: "job-1", status: "running" });
    state.upsertJob(repo, { id: "job-1", status: "completed" });
    assert.equal(state.listJobs(repo).length, 1);
    assert.equal(state.listJobs(repo)[0].status, "completed");
    assert.equal(state.getConfig(repo).stopReviewGate, true);

    const logFile = path.join(dataDir, "old.log");
    fs.writeFileSync(logFile, "x");
    state.writeJobFile(repo, "old", { id: "old" });
    state.upsertJob(repo, { id: "old", logFile, updatedAt: "2000-01-01T00:00:00.000Z" });
    state.updateState(repo, (current) => {
      current.jobs = current.jobs.map((job) => (job.id === "old" ? { ...job, updatedAt: "2000-01-01T00:00:00.000Z" } : job));
      for (let index = 0; index < 55; index += 1) {
        current.jobs.push({ id: `bulk-${index}`, updatedAt: new Date(Date.now() + index).toISOString() });
      }
    });
    assert.equal(state.listJobs(repo).length, 50);
    assert.equal(fs.existsSync(logFile), false);
    assert.equal(fs.existsSync(state.resolveJobFile(repo, "old")), false);

    fs.writeFileSync(state.resolveStateFile(repo), "{corrupt");
    assert.deepEqual(state.loadState(repo).jobs, []);
    assert.ok(state.generateJobId("x").startsWith("x-"));
    assert.deepEqual(state.readJobFile(state.writeJobFile(repo, "j", { id: "j" })), { id: "j" });
    assert.deepEqual(fs.readdirSync(state.resolveJobsDir(repo)).filter((f) => f.endsWith(".tmp")), []);
  });
});

test("withStateLock serializes updates and recovers stale locks", () => {
  const dataDir = makeTempDir();
  withEnv({ PI_PLUGIN_DATA: dataDir }, () => {
    const repo = makeRepo();
    const lockDir = `${state.resolveStateFile(repo)}.lock`;
    fs.mkdirSync(path.dirname(lockDir), { recursive: true });
    fs.mkdirSync(lockDir);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(lockDir, past, past);
    assert.equal(state.withStateLock(repo, () => "ran"), "ran");
    assert.equal(fs.existsSync(lockDir), false);
  });
});

test("concurrent processes do not lose state updates", async () => {
  const dataDir = makeTempDir();
  const repo = makeRepo();
  const script = `import { upsertJob } from ${JSON.stringify(pluginLib("pi", "state.mjs"))};
for (let i = 0; i < 10; i += 1) upsertJob(process.argv[2], { id: process.argv[3] + "-" + i, status: "completed" });`;
  const file = path.join(dataDir, "writer.mjs");
  fs.writeFileSync(file, script);
  const { spawn } = await import("node:child_process");
  await Promise.all(
    ["a", "b", "c"].map(
      (name) =>
        new Promise((resolve) => {
          spawn(process.execPath, [file, repo, name], { env: { ...process.env, PI_PLUGIN_DATA: dataDir }, stdio: "ignore" }).on("close", resolve);
        })
    )
  );
  withEnv({ PI_PLUGIN_DATA: dataDir }, () => {
    assert.equal(state.listJobs(repo).length, 30);
  });
});

test("build output is current and every template placeholder is resolved", () => {
  const check = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "build.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  const marketplace = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  assert.deepEqual(marketplace.plugins.map((p) => p.name), BACKENDS.map((id) => `cc-${id}`));
  assert.deepEqual(marketplace.plugins.map((p) => p.source), BACKENDS.map((id) => `./plugins/cc-${id}`));
  for (const id of BACKENDS) {
    const root = path.join(REPO_ROOT, "plugins", `cc-${id}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, `cc-${id}`);
    // Every slash command and subagent reference uses the plugin's cc- namespace.
    for (const file of fs.readdirSync(path.join(root, "commands"))) {
      const text = fs.readFileSync(path.join(root, "commands", file), "utf8");
      assert.doesNotMatch(text, new RegExp(`(^|[\\s\`"(])/?${id}:`, "m"), `${id}/commands/${file} uses the old namespace`);
    }
    JSON.parse(fs.readFileSync(path.join(root, "hooks", "hooks.json"), "utf8"));
    for (const dir of ["commands", "agents", "skills"]) {
      const files = fs.readdirSync(path.join(root, dir), { recursive: true }).filter((f) => f.endsWith(".md"));
      for (const file of files) {
        const text = fs.readFileSync(path.join(root, dir, file), "utf8");
        assert.ok(!/\{\{[A-Z_]+\}\}/.test(text), `${id}/${dir}/${file} has an unresolved placeholder`);
        assert.ok(!/codex/i.test(text), `${id}/${dir}/${file} still mentions codex`);
      }
    }
    assert.ok(fs.existsSync(path.join(root, "agents", `${id}-rescue.md`)));
    // Rescue is read-only unless the user typed --write: no prompt may tell the forwarder otherwise.
    for (const file of [path.join("agents", `${id}-rescue.md`), path.join("skills", `${id}-cli-runtime`, "SKILL.md"), path.join("commands", "rescue.md")]) {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      assert.doesNotMatch(text, /Default to (a )?write-capable/i, file);
      assert.match(text, /literal `--write` flag|never add it yourself/, file);
    }
    assert.ok(fs.existsSync(path.join(root, "skills", `${id}-cli-runtime`, "SKILL.md")));
    assert.match(fs.readFileSync(path.join(root, "scripts", "lib", "backend.mjs"), "utf8"), new RegExp(`backends/${id}\\.mjs`));
  }
});

test("pi packages are pi-<id>, carry the gate prompt and leave out Claude Code-only files", () => {
  for (const id of ["agy", "devin"]) {
    const root = path.join(REPO_ROOT, "pi-packages", `pi-${id}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    assert.equal(manifest.name, `pi-${id}`);
    assert.deepEqual(manifest.pi.extensions, ["./extensions/index.mjs"]);
    assert.ok(fs.existsSync(path.join(root, "prompts", "stop-review-gate.md")));
    assert.ok(fs.existsSync(path.join(root, "lib", "review-gate.mjs")));
    for (const ccOnly of ["state.mjs", "job-control.mjs", "tracked-jobs.mjs", "claude-transfer.mjs"]) {
      assert.ok(!fs.existsSync(path.join(root, "lib", ccOnly)), `${id}: ${ccOnly}`);
    }
    const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(readme), `${id}: unresolved placeholder`);
    assert.match(readme, new RegExp(`/${id}-setup --enable-review-gate`));
  }
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, "pi-packages", "pi-pi")), "no pi package for the pi backend");
});

test("build helpers detect drift and render effort hints", async () => {
  const build = await import(path.join(REPO_ROOT, "scripts", "build.mjs"));
  const a = makeTempDir();
  const b = makeTempDir();
  fs.writeFileSync(path.join(a, "same.txt"), "1");
  fs.writeFileSync(path.join(b, "same.txt"), "1");
  fs.writeFileSync(path.join(a, "changed.txt"), "1");
  fs.writeFileSync(path.join(b, "changed.txt"), "2");
  fs.writeFileSync(path.join(a, "only-a.txt"), "1");
  fs.writeFileSync(path.join(b, "only-b.txt"), "1");
  assert.deepEqual(build.diffTrees(a, b).sort(), ["missing: only-a.txt", "stale: changed.txt", "unexpected: only-b.txt"]);
  assert.deepEqual(build.diffTrees(path.join(a, "nope"), path.join(b, "nope")), []);
  const devin = (await import(pluginLib("devin", "backends/devin.mjs"))).default;
  const vars = build.templateVars(devin, "1.2.3");
  assert.equal(vars.EFFORT_ARG_HINT, "");
  assert.match(vars.EFFORT_HINT, /not supported/);
  const pi = (await import(pluginLib("pi", "backends/pi.mjs"))).default;
  assert.match(build.templateVars(pi, "1").EFFORT_ARG_HINT, /--effort <off\|minimal/);
});

test("job history pruning never drops queued or running jobs", async () => {
  const { pruneJobs } = await import(pluginLib("pi", "state.mjs"));
  const finished = Array.from({ length: 60 }, (_, i) => ({ id: `done-${i}`, status: "completed", updatedAt: `2026-12-11T00:${String(i).padStart(2, "0")}:00Z` }));
  const running = { id: "long-runner", status: "running", updatedAt: "2026-12-01T00:00:00Z" };
  const queued = { id: "waiting", status: "queued", updatedAt: "2026-12-01T00:00:01Z" };
  const kept = pruneJobs([running, queued, ...finished]);
  assert.equal(kept.length, 50);
  assert.ok(kept.some((job) => job.id === "long-runner"));
  assert.ok(kept.some((job) => job.id === "waiting"));
  assert.ok(kept.some((job) => job.id === "done-59"), "newest finished kept");
  assert.ok(!kept.some((job) => job.id === "done-0"), "oldest finished dropped");
});

test("stored results of failed runs keep the failure next to partial output", async () => {
  const { renderStoredJobResult } = await import(pluginLib("pi", "render.mjs"));
  const job = { id: "task-1", status: "failed", title: "Pi Task" };
  const text = renderStoredJobResult(job, { threadId: "s1", result: { status: 1, rawOutput: "half an answer", error: "Pi did not finish before the time limit." } });
  assert.match(text, /^Pi did not finish \(failed\): Pi did not finish before the time limit\./);
  assert.match(text, /Partial output:\n\nhalf an answer/);
  assert.match(text, /pi --session s1/);
  const ok = renderStoredJobResult({ id: "task-2", status: "completed" }, { result: { status: 0, rawOutput: "full answer" } });
  assert.equal(ok, "full answer\n");
  const cancelled = renderStoredJobResult({ id: "task-3", status: "cancelled", errorMessage: "Cancelled by user." }, { result: { rawOutput: "partial" } });
  assert.match(cancelled, /did not finish \(cancelled\): Cancelled by user\./);
});

test("inline option values keep every '=' after the first", async () => {
  const { parseArgs } = await import(pluginLib("pi", "args.mjs"));
  const { options } = parseArgs(["--base=feature=one", "--cwd=/work/project=v2", "--json=false"], {
    valueOptions: ["base", "cwd"],
    booleanOptions: ["json"]
  });
  assert.equal(options.base, "feature=one");
  assert.equal(options.cwd, "/work/project=v2");
  assert.equal(options.json, false);
});

test("the termination hook never resurrects a job that SessionEnd already removed", async () => {
  const repo = makeRepo();
  const dataDir = makeTempDir();
  process.env.PI_PLUGIN_DATA = dataDir;
  try {
    const { runTrackedJob } = await import(pluginLib("pi", "tracked-jobs.mjs"));
    const { terminationHooks } = await import(pluginLib("pi", "runner.mjs"));
    const { listJobs, updateState, writeJobFile, resolveJobFile } = await import(pluginLib("pi", "state.mjs"));
    let release;
    const job = { id: "task-term-1", workspaceRoot: repo, title: "t", sessionId: "s1" };
    const pending = runTrackedJob(job, () => new Promise((resolve) => (release = resolve)), {});
    await waitFor(() => terminationHooks.size > 0 && listJobs(repo).some((entry) => entry.id === job.id));

    // An active job is finalised as cancelled by the hook.
    for (const hook of terminationHooks) {
      hook("SIGTERM");
    }
    assert.equal(listJobs(repo).find((entry) => entry.id === job.id).status, "cancelled");

    // Simulate SessionEnd removing the job, then a late hook run: nothing comes back.
    updateState(repo, (state) => {
      state.jobs = state.jobs.filter((entry) => entry.id !== job.id);
    });
    fs.rmSync(resolveJobFile(repo, job.id), { force: true });
    for (const hook of terminationHooks) {
      hook("SIGTERM");
    }
    assert.equal(listJobs(repo).some((entry) => entry.id === job.id), false);
    assert.equal(fs.existsSync(resolveJobFile(repo, job.id)), false);
    assert.ok(writeJobFile);
    release({ exitStatus: 0, payload: {}, rendered: "" });
    await pending;
    assert.equal(terminationHooks.size, 0, "hook unregistered after the run");
  } finally {
    delete process.env.PI_PLUGIN_DATA;
  }
});
