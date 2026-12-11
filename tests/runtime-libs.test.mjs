import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { git, isAlive, makeRepo, makeTempDir, pluginLib, waitFor } from "./helpers.mjs";

const { runBackendProcess, resolveRunTimeoutMs, DEFAULT_RUN_TIMEOUT_MS } = await import(pluginLib("pi", "runner.mjs"));
const { terminateProcessTree, stripAnsi, formatCommandFailure, binaryAvailable, runCommandChecked } = await import(pluginLib("pi", "process.mjs"));
const { collectReviewContext, resolveReviewTarget, resolveGitDir, detectDefaultBranch, getWorkingTreeState, formatUntrackedFile, splitNul } = await import(pluginLib("pi", "git.mjs"));

// ------------------------------------------------------------------ runner

test("runBackendProcess streams lines, passes stdin and reports exit codes", async () => {
  const lines = [];
  let spawnedPid = null;
  const result = await runBackendProcess({
    command: process.execPath,
    args: ["-e", "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{process.stdout.write('a\\n\\nb:'+d+'\\ntail');process.stderr.write('warn');process.exit(4)})"],
    stdin: "IN",
    onLine: (line) => lines.push(line),
    onSpawn: (pid) => {
      spawnedPid = pid;
    }
  });
  assert.deepEqual(lines, ["a", "b:IN", "tail"]);
  assert.equal(result.exitCode, 4);
  assert.equal(result.stderr, "warn");
  assert.equal(result.timedOut, false);
  assert.ok(Number.isInteger(spawnedPid));
});

test("runBackendProcess survives throwing line handlers and works without one", async () => {
  const result = await runBackendProcess({
    command: process.execPath,
    args: ["-e", "console.log('x')"],
    onLine: () => {
      throw new Error("bad handler");
    }
  });
  assert.equal(result.exitCode, 0);
  const quiet = await runBackendProcess({ command: process.execPath, args: ["-e", "console.log('y')"] });
  assert.equal(quiet.stdout.trim(), "y");
});

test("runBackendProcess kills the whole process group on timeout", async () => {
  let pid = null;
  const result = await runBackendProcess({
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
    timeoutMs: 300,
    onSpawn: (value) => {
      pid = value;
    }
  });
  assert.equal(result.timedOut, true);
  await waitFor(() => !isAlive(pid));
});

test("runBackendProcess stops the child when the abort signal fires, without hijacking SIGINT", async () => {
  const sigintBefore = process.listenerCount("SIGINT");
  const controller = new AbortController();
  let pid = null;
  const pending = runBackendProcess({
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
    signal: controller.signal,
    forwardSignals: false,
    onSpawn: (value) => {
      pid = value;
    }
  });
  assert.equal(process.listenerCount("SIGINT"), sigintBefore, "embedded hosts keep their own SIGINT");
  await waitFor(() => pid);
  controller.abort();
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false);
  await waitFor(() => !isAlive(pid));

  const already = new AbortController();
  already.abort();
  const early = await runBackendProcess({ command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], signal: already.signal });
  assert.equal(early.aborted, true);
});

test("runBackendProcess reports spawn errors", async () => {
  const missing = await runBackendProcess({ command: "/nonexistent/binary-xyz" });
  assert.ok(missing.spawnError);
  const thrown = await runBackendProcess({
    command: "x",
    spawnImpl: () => {
      throw new Error("spawn exploded");
    }
  });
  assert.match(thrown.spawnError.message, /spawn exploded/);
});

test("resolveRunTimeoutMs honours overrides and env", () => {
  assert.equal(resolveRunTimeoutMs({}), DEFAULT_RUN_TIMEOUT_MS);
  assert.equal(resolveRunTimeoutMs({ REVIEW_PLUGIN_TIMEOUT_MS: "1234" }), 1234);
  assert.equal(resolveRunTimeoutMs({ REVIEW_PLUGIN_TIMEOUT_MS: "nope" }), DEFAULT_RUN_TIMEOUT_MS);
  assert.equal(resolveRunTimeoutMs({}, 99), 99);
});

// ------------------------------------------------------------------ process

test("terminateProcessTree falls back from group to process and handles missing pids", () => {
  const calls = [];
  const groupFails = terminateProcessTree(123, {
    platform: "darwin",
    killImpl: (pid, signal) => {
      calls.push([pid, signal]);
      if (pid < 0) {
        throw Object.assign(new Error("no group"), { code: "ESRCH" });
      }
    }
  });
  assert.deepEqual(groupFails, { attempted: true, delivered: true, method: "process" });
  assert.deepEqual(calls, [[-123, "SIGTERM"], [123, "SIGTERM"]]);

  const gone = terminateProcessTree(5, {
    platform: "linux",
    killImpl: () => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    }
  });
  assert.equal(gone.delivered, false);
  assert.throws(
    () =>
      terminateProcessTree(5, {
        platform: "linux",
        killImpl: () => {
          throw Object.assign(new Error("perm"), { code: "EPERM" });
        }
      }),
    /perm/
  );
  assert.equal(terminateProcessTree(Number.NaN).attempted, false);
  assert.equal(terminateProcessTree(9, { platform: "linux", signal: "SIGKILL", killImpl: () => {} }).method, "process-group");
});

test("terminateProcessTree uses taskkill on Windows", () => {
  const ok = terminateProcessTree(7, { platform: "win32", runCommandImpl: () => ({ status: 0, error: null, stdout: "", stderr: "" }) });
  assert.equal(ok.method, "taskkill");
  const missing = terminateProcessTree(7, { platform: "win32", runCommandImpl: () => ({ status: 128, error: null, stdout: "", stderr: "not found" }) });
  assert.equal(missing.delivered, false);
  const fallback = terminateProcessTree(7, {
    platform: "win32",
    runCommandImpl: () => ({ status: null, error: Object.assign(new Error("x"), { code: "ENOENT" }) }),
    killImpl: () => {}
  });
  assert.equal(fallback.method, "kill");
});

test("process helpers format failures and strip ANSI", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
  assert.equal(formatCommandFailure({ command: "git", args: ["x"], status: 1, signal: null, stderr: "bad", stdout: "" }), "git x: exit=1: bad");
  assert.equal(formatCommandFailure({ command: "git", args: [], status: null, signal: "SIGTERM", stderr: "", stdout: "out" }), "git: signal=SIGTERM: out");
  assert.equal(binaryAvailable("/nonexistent/zzz").available, false);
  assert.equal(binaryAvailable(process.execPath, ["-e", "process.exit(2)"]).available, false);
  assert.throws(() => runCommandChecked(process.execPath, ["-e", "process.exit(3)"]), /exit=3/);
});

// ------------------------------------------------------------------ git

test("small working-tree diffs are inlined in the review context", () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "new.txt"), "untracked content\n");
  const target = resolveReviewTarget(repo, {});
  assert.equal(target.mode, "working-tree");
  const context = collectReviewContext(repo, target, { spillDirName: "pi-review" });
  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.spillFile, null);
  assert.match(context.content, /other\.balance \+= amount/);
  assert.match(context.content, /untracked content/);
  assert.match(context.collectionGuidance, /primary evidence/);
  assert.deepEqual(context.changedFiles, ["bank.py", "new.txt"]);
});

test("large diffs spill to a file inside the git dir and only a summary is inlined", () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, "bank.py"), `${"x = 1\n".repeat(4000)}`);
  const context = collectReviewContext(repo, resolveReviewTarget(repo, {}), { spillDirName: "pi-review", maxInlineBytes: 1000 });
  assert.equal(context.inputMode, "spill-file");
  assert.ok(context.spillFile.startsWith(path.join(resolveGitDir(repo), "pi-review")));
  assert.match(fs.readFileSync(context.spillFile, "utf8"), /x = 1/);
  assert.ok(!context.content.includes("x = 1\nx = 1"));
  assert.match(context.collectionGuidance, /too large to inline/);
  assert.match(context.collectionGuidance, new RegExp(context.spillFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(git(repo, ["status", "--short"]).trim(), "M bank.py");
});

test("branch review targets diff against the detected default branch", () => {
  const repo = makeRepo({ dirty: false });
  git(repo, ["checkout", "-q", "-b", "feature"]);
  fs.writeFileSync(path.join(repo, "feature.py"), "print('hi')\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "feature"]);
  assert.equal(detectDefaultBranch(repo), "main");
  const target = resolveReviewTarget(repo, {});
  assert.equal(target.mode, "branch");
  const context = collectReviewContext(repo, target);
  assert.match(context.content, /print\('hi'\)/);
  assert.match(context.summary, /against main/);
  const explicit = resolveReviewTarget(repo, { base: "main" });
  assert.equal(explicit.explicit, true);
  const spilled = collectReviewContext(repo, explicit, { maxInlineBytes: 10 });
  assert.equal(spilled.inputMode, "spill-file");
  assert.equal(resolveReviewTarget(repo, { scope: "working-tree" }).mode, "working-tree");
  assert.equal(resolveReviewTarget(repo, { scope: "branch" }).baseRef, "main");
  assert.throws(() => resolveReviewTarget(repo, { scope: "staged" }), /Unsupported review scope/);
  assert.equal(getWorkingTreeState(repo).isDirty, false);
});

test("review target requires a git repository", () => {
  assert.throws(() => resolveReviewTarget(makeTempDir(), {}), /Git repository/);
});

test("untracked symlinks are described, never followed (no content outside the repo leaks)", () => {
  const repo = makeRepo();
  const secretDir = makeTempDir();
  fs.writeFileSync(path.join(secretDir, "credentials"), "aws_secret_access_key=TOPSECRET\n");
  fs.symlinkSync(path.join(secretDir, "credentials"), path.join(repo, "creds-link"));
  fs.symlinkSync(path.join(secretDir, "missing"), path.join(repo, "dangling"));
  const context = collectReviewContext(repo, resolveReviewTarget(repo, {}));
  assert.doesNotMatch(context.content, /TOPSECRET/);
  assert.match(context.content, /### creds-link\n\(symlink to .*credentials; target not read\)/);
  assert.match(context.content, /### dangling\n\(symlink to /);
  assert.match(formatUntrackedFile(repo, "no-such-file"), /unreadable/);
});

test("non-ASCII file names are read through NUL-separated git output", () => {
  const repo = makeRepo({ dirty: false });
  fs.writeFileSync(path.join(repo, "转账.py"), "def 转账():\n    return 'NEW_CONTENT'\n");
  const state = getWorkingTreeState(repo);
  assert.deepEqual(state.untracked, ["转账.py"]);
  const context = collectReviewContext(repo, resolveReviewTarget(repo, {}));
  assert.match(context.content, /NEW_CONTENT/);
  assert.doesNotMatch(context.content, /unreadable/);
  assert.deepEqual(splitNul("a\0b c\0"), ["a", "b c"]);
});

test("origin/HEAD without a local default branch resolves to the remote ref", () => {
  const origin = makeRepo({ dirty: false });
  const clone = makeTempDir("p4r-clone-");
  git(clone, ["clone", "-q", origin, "."]);
  git(clone, ["checkout", "-q", "-b", "feature"]);
  git(clone, ["branch", "-q", "-D", "main"]);
  assert.equal(detectDefaultBranch(clone), "origin/main");
  fs.writeFileSync(path.join(clone, "bank.py"), "changed\n");
  git(clone, ["-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qam", "feature work"]);
  const target = resolveReviewTarget(clone, {});
  assert.equal(target.baseRef, "origin/main");
  assert.match(collectReviewContext(clone, target).content, /feature work/);

  const withLocal = makeTempDir("p4r-clone-");
  git(withLocal, ["clone", "-q", origin, "."]);
  assert.equal(detectDefaultBranch(withLocal), "main");
});

test("spill-mode summaries list untracked files without their bodies", () => {
  const repo = makeRepo({ dirty: false });
  for (let i = 0; i < 12; i += 1) {
    fs.writeFileSync(path.join(repo, `new-${i}.txt`), `UNTRACKED_BODY_${i}\n${"x".repeat(20000)}\n`);
  }
  const context = collectReviewContext(repo, resolveReviewTarget(repo, {}), { spillDirName: "pi-review", maxInlineBytes: 10000 });
  try {
    assert.equal(context.inputMode, "spill-file");
    assert.doesNotMatch(context.content, /UNTRACKED_BODY_/);
    assert.match(context.content, /- new-0\.txt \(\d+ bytes\)/);
    assert.ok(Buffer.byteLength(context.content) < 5000, "summary stays small");
    assert.match(fs.readFileSync(context.spillFile, "utf8"), /UNTRACKED_BODY_11/);
  } finally {
    fs.rmSync(context.spillFile, { force: true });
  }
});

test("default review scope sees untracked files outside the current subdirectory", () => {
  const repo = makeRepo({ dirty: false });
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "tracked.py"), "x = 1\n");
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "src"]);
  fs.mkdirSync(path.join(repo, "docs"));
  fs.writeFileSync(path.join(repo, "docs", "new.md"), "OTHER_DIR_NEW_FILE\n");
  const target = resolveReviewTarget(path.join(repo, "src"), {});
  assert.equal(target.mode, "working-tree");
  assert.match(collectReviewContext(path.join(repo, "src"), target).content, /OTHER_DIR_NEW_FILE/);
});

test("Windows .cmd shims are started through cmd.exe only with literal-safe arguments", async () => {
  const { planSpawn, resolveWindowsCommand } = await import(pluginLib("pi", "runner.mjs"));
  const files = new Set(["C:\\npm\\pi.cmd", "C:\\tools\\agy.exe", "C:\\Program Files\\Devin\\devin.cmd"]);
  const exists = (file) => files.has(file);
  const env = { PATH: "C:\\tools;C:\\npm", PATHEXT: ".EXE;.CMD" };
  assert.deepEqual(planSpawn("pi", ["--print"], { platform: "darwin" }), { command: "pi", args: ["--print"], shell: false });
  assert.equal(resolveWindowsCommand("pi", env, exists), "C:\\npm\\pi.cmd");
  assert.equal(resolveWindowsCommand("nothing", env, exists), null);
  assert.deepEqual(planSpawn("agy", ["--mode", "plan"], { platform: "win32", env, exists }), { command: "C:\\tools\\agy.exe", args: ["--mode", "plan"], shell: false });

  const shim = planSpawn("pi", ["--print", "--tools", "read,grep", "--model", "anthropic/claude-sonnet-5-5", "C:\\Users\\Jane Doe\\Temp\\p.md", ""], { platform: "win32", env, exists });
  assert.equal(shim.shell, true);
  assert.equal(shim.command, '"C:\\npm\\pi.cmd"');
  assert.deepEqual(shim.args.slice(-2), ['"C:\\Users\\Jane Doe\\Temp\\p.md"', '""']);
  for (const bad of ["x&calc", "a|b", "%PATH%", 'q"uote', "a^b", "line\nbreak", "!x!"]) {
    assert.throws(() => planSpawn("pi", ["--model", bad], { platform: "win32", env, exists }), /Refusing to pass/, bad);
  }
  const spaced = planSpawn("C:\\Program Files\\Devin\\devin.cmd", ["--print"], { platform: "win32", env, exists });
  assert.equal(spaced.command, '"C:\\Program Files\\Devin\\devin.cmd"');

  // A refused plan surfaces as a spawn error, never as a thrown exception.
  const refused = await runBackendProcess({
    command: "pi",
    args: ["--model", "x&calc"],
    spawnImpl: () => {
      throw new Error("not reached");
    }
  });
  assert.ok(refused.spawnError || refused.exitCode !== null);
});

test("a terminated companion escalates to SIGKILL and outlives a CLI that ignores SIGTERM", async () => {
  const { spawn } = await import("node:child_process");
  const runner = pluginLib("pi", "runner.mjs");
  const pidFile = path.join(makeTempDir(), "cli.pid");
  const cliCode = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const script = `
    import { runBackendProcess } from ${JSON.stringify(runner)};
    await runBackendProcess({ command: process.execPath, args: ["-e", ${JSON.stringify(cliCode)}] });
    console.log("RESOLVED_AFTER_SIGNAL");
  `;
  const companion = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  companion.stdout.on("data", (chunk) => (stdout += chunk));
  const exited = new Promise((resolve) => companion.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() })));
  const cliPid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
  const sentAt = Date.now();
  companion.kill("SIGTERM");
  const { signal, at } = await exited;
  assert.equal(signal, "SIGTERM");
  assert.ok(at - sentAt >= 2500, "companion waited for the grace period instead of exiting at once");
  assert.equal(isAlive(cliPid), false, "the SIGTERM-ignoring CLI was killed before the companion exited");
  assert.doesNotMatch(stdout, /RESOLVED_AFTER_SIGNAL/, "no work continues after termination");
});

test("processGroupAlive reports ESRCH as gone and EPERM as alive", async () => {
  const { processGroupAlive } = await import(pluginLib("pi", "runner.mjs"));
  const fail = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.equal(processGroupAlive(123, fail("ESRCH")), false);
  assert.equal(processGroupAlive(123, fail("EPERM")), true);
  let target = null;
  assert.equal(processGroupAlive(123, (pid) => (target = pid), "win32"), true);
  assert.equal(target, 123);
  processGroupAlive(123, (pid) => (target = pid), "linux");
  assert.equal(target, -123);
});

test("a cancel or timeout resolves only after the whole group is gone, even if the leader exits first", async () => {
  for (const mode of ["abort", "timeout"]) {
    const pidFile = path.join(makeTempDir(), "grandchild.pid");
    // The leader exits on SIGTERM; its detached-from-pipes grandchild ignores SIGTERM.
    const grandchild = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const leader = `const { spawn } = require("child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" }); setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runBackendProcess({
      command: process.execPath,
      args: ["-e", leader],
      signal: controller.signal,
      forwardSignals: false,
      timeoutMs: mode === "timeout" ? 800 : 60000
    });
    const grandchildPid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")));
    if (mode === "abort") {
      controller.abort();
    }
    const result = await pending;
    assert.equal(mode === "abort" ? result.aborted : result.timedOut, true, mode);
    assert.equal(isAlive(grandchildPid), false, `${mode}: grandchild killed before the run resolved`);
    assert.ok(Date.now() - startedAt >= 2500, `${mode}: waited out the grace period before SIGKILL`);
  }
});
