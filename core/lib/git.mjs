import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 192 * 1024;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", args, { cwd, ...options, shell: false });
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      const name = remoteHead.replace("refs/remotes/origin/", "");
      // A fresh clone that checked out a feature branch has origin/main but no local main.
      const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
      return local.status === 0 ? name : `origin/${name}`;
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

/** NUL-separated path lists: with core.quotePath (the default) newline output escapes non-ASCII names. */
export function splitNul(output) {
  return String(output ?? "").split("\0").filter(Boolean);
}

export function getWorkingTreeState(cwd) {
  const staged = splitNul(gitChecked(cwd, ["diff", "--cached", "--name-only", "-z"]).stdout);
  const unstaged = splitNul(gitChecked(cwd, ["diff", "--name-only", "-z"]).stdout);
  const untracked = splitNul(gitChecked(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwdInput, options = {}) {
  // Work from the repository root: from a subdirectory, `git ls-files --others` only
  // sees that subtree, which would make a dirty tree look clean.
  const cwd = ensureGitRepository(cwdInput);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trim() ? body.trim() : "(none)", ""].join("\n");
}

export function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    stat = fs.lstatSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  }
  if (stat.isSymbolicLink()) {
    // Like git, review the link itself; never follow it (it may point outside the repo).
    let target = "";
    try {
      target = fs.readlinkSync(absolutePath);
    } catch {
      target = "(unreadable)";
    }
    return `### ${relativePath}\n(symlink to ${target}; target not read)`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  let buffer;
  try {
    buffer = fs.readFileSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

function describeUntrackedFile(cwd, relativePath) {
  try {
    const stat = fs.lstatSync(path.join(cwd, relativePath));
    if (stat.isSymbolicLink()) {
      return `- ${relativePath} (symlink)`;
    }
    return stat.isDirectory() ? `- ${relativePath} (directory)` : `- ${relativePath} (${stat.size} bytes)`;
  } catch {
    return `- ${relativePath} (unreadable)`;
  }
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout.trim();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff"]).stdout;
    const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat"]).stdout.trim();
    // Summary mode: names and sizes only; the bodies are in the spill file.
    const untrackedBody = state.untracked.map((file) => describeUntrackedFile(cwd, file)).join("\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = splitNul(gitChecked(cwd, ["diff", "--name-only", "-z", comparison.commitRange]).stdout);
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildCollectionGuidance({ inline, spillFile, contentBytes }) {
  if (inline) {
    return "Use the repository context below as primary evidence.";
  }
  return [
    `The full review input (${contentBytes} bytes) is too large to inline, so the context below is only a summary.`,
    `The complete diff and untracked file contents are saved at: ${spillFile}`,
    "Read that file with your file-reading tool (in chunks if needed) before finalizing findings, and read the changed source files for surrounding context.",
    "Do not modify that file or any other file."
  ].join("\n");
}

/**
 * A cheap fingerprint of the working tree (status, tracked diff, untracked file sizes and
 * mtimes). Used to notice a "read-only" run that changed files anyway. Returns null when
 * git cannot report the tree.
 */
export function worktreeFingerprint(cwd) {
  const status = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.status !== 0) {
    return null;
  }
  const hash = crypto.createHash("sha256").update(status.stdout);
  const diff = git(cwd, ["diff", "HEAD", "--no-ext-diff", "--binary"], { maxBuffer: 256 * 1024 * 1024 });
  hash.update(diff.status === 0 ? diff.stdout : "(no HEAD)");
  // The index separately: staging-only changes (`git apply --cached` on an "MM" file, or
  // re-staging an edit before the first commit) leave status and the HEAD diff unchanged.
  for (const args of [["diff", "--cached", "--no-ext-diff", "--binary"], ["diff", "--no-ext-diff", "--binary"]]) {
    hash.update("\0");
    hash.update(git(cwd, args, { maxBuffer: 256 * 1024 * 1024 }).stdout);
  }
  for (const file of splitNul(git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout)) {
    try {
      const stat = fs.lstatSync(path.join(cwd, file));
      hash.update(`\0${file}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      hash.update(`\0${file}:gone`);
    }
  }
  return hash.digest("hex");
}

/** The empty tree's id in this repository's hash format (sha1 or sha256). */
export function emptyTreeId(cwd) {
  const result = git(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function currentHead(cwd) {
  const head = git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return head.status === 0 ? head.stdout.trim() : null;
}

/** worktreeFingerprint plus HEAD, so commits made meanwhile count as changes too. */
export function repoStateFingerprint(cwd) {
  const tree = worktreeFingerprint(cwd);
  if (tree === null) {
    return null;
  }
  return `${currentHead(cwd) ?? "(no commits)"}:${tree}`;
}

export function resolveGitDir(cwd) {
  return gitChecked(cwd, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
}

function writeSpillFile(repoRoot, spillDirName, content) {
  const dir = path.join(resolveGitDir(repoRoot), spillDirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `review-input-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.md`);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

/**
 * Collects the review input. The full diff is always gathered; it is inlined in the
 * prompt when it fits `maxInlineBytes`, and otherwise written to a file under the
 * repository git dir (never tracked, never in the working tree) for the reviewer to read.
 * Reviewers run read-only and may not have a shell, so they cannot rely on running git.
 */
export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineBytes = normalizeMaxInlineDiffBytes(options.maxInlineBytes);
  let full;
  let summary;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    full = collectWorkingTreeContext(repoRoot, state, { includeDiff: true });
    summary = () => collectWorkingTreeContext(repoRoot, state, { includeDiff: false });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    full = collectBranchContext(repoRoot, target.baseRef, { includeDiff: true, comparison });
    summary = () => collectBranchContext(repoRoot, target.baseRef, { includeDiff: false, comparison });
  }

  const contentBytes = Buffer.byteLength(full.content, "utf8");
  const inline = contentBytes <= maxInlineBytes;
  let spillFile = null;
  let details = full;
  if (!inline) {
    spillFile = writeSpillFile(repoRoot, options.spillDirName ?? "review-input", full.content);
    details = summary();
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: full.changedFiles.length,
    diffBytes: contentBytes,
    inputMode: inline ? "inline-diff" : "spill-file",
    spillFile,
    collectionGuidance: buildCollectionGuidance({ inline, spillFile, contentBytes }),
    ...details
  };
}
