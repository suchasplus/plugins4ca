import fs from "node:fs";
import path from "node:path";

import { formatUntrackedFile, splitNul } from "./git.mjs";
import { runCommand } from "./process.mjs";

/**
 * Evidence of what the previous Claude turn changed, for the stop-time review gate.
 * Reviewers run read-only and may have no shell (pi, agy), so the hook must hand them
 * the diff itself rather than expect them to run git.
 */

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
// Tools that cannot change files. Anything else (Agent/Task delegation, MCP tools, skills,
// new tools) is treated conservatively as "may have changed files".
const READ_ONLY_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "ToolSearch",
  "AskUserQuestion",
  "BashOutput",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ExitPlanMode",
  "EnterPlanMode"
]);
export const DEFAULT_EVIDENCE_MAX_BYTES = 160 * 1024;

function isRealUserPrompt(entry) {
  if (entry?.type !== "user" || entry.isMeta || entry.isSidechain) {
    return false;
  }
  const content = entry.message?.content;
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  return Array.isArray(content) && content.some((part) => part?.type === "text");
}

/** True when the turn may have changed files beyond its direct Edit/Write calls. */
export function mayHaveIndirectChanges(activity) {
  return Boolean(activity?.usedShell || activity?.otherTools?.length);
}

/**
 * Reads a Claude Code transcript (JSONL) and returns what the last turn (everything after
 * the last real user prompt) did: { files: absolute paths edited, usedShell }.
 * Returns null when the transcript is missing or unreadable.
 */
export function readLastTurnActivity(transcriptPath, cwd = process.cwd()) {
  if (!transcriptPath) {
    return null;
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }
  const entries = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Skip a partially written line.
    }
  }
  let start = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isRealUserPrompt(entries[index])) {
      start = index;
      break;
    }
  }
  if (start === -1) {
    return null;
  }
  const files = new Set();
  let usedShell = false;
  const otherTools = new Set();
  const startedAt = typeof entries[start].timestamp === "string" ? entries[start].timestamp : null;
  for (const entry of entries.slice(start + 1)) {
    if (entry?.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content)) {
      continue;
    }
    for (const part of entry.message.content) {
      if (part?.type !== "tool_use") {
        continue;
      }
      if (EDIT_TOOLS.has(part.name)) {
        const target = part.input?.file_path ?? part.input?.notebook_path;
        if (typeof target === "string" && target) {
          files.add(path.resolve(cwd, target));
        }
      } else if (SHELL_TOOLS.has(part.name)) {
        usedShell = true;
      } else if (!READ_ONLY_TOOLS.has(part.name)) {
        otherTools.add(String(part.name));
      }
    }
  }
  return { files: [...files], usedShell, otherTools: [...otherTools], startedAt };
}

/** realpath that tolerates missing files: resolves the nearest existing ancestor. */
export function realPathLoose(file) {
  let current = path.resolve(file);
  const tail = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(file);
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function git(cwd, args) {
  // Paths come from the transcript: never let a shell (the Windows default) interpret them.
  const result = runCommand("git", args, { cwd, shell: false });
  return result.status === 0 ? result.stdout : null;
}

function capText(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let cut = text.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) {
    cut = cut.slice(0, -1);
  }
  return `${cut}\n\n[Evidence truncated at ${maxBytes} bytes. Read the listed files for the rest.]`;
}

function diffAgainstHead(repoRoot, paths = []) {
  const scope = paths.length > 0 ? ["--", ...paths] : [];
  return (
    git(repoRoot, ["diff", "HEAD", "--no-ext-diff", ...scope]) ??
    // No commits yet: fall back to index + worktree.
    [git(repoRoot, ["diff", "--cached", "--no-ext-diff", ...scope]), git(repoRoot, ["diff", "--no-ext-diff", ...scope])]
      .filter(Boolean)
      .join("\n")
  );
}

/**
 * Paths whose index differs from both HEAD and the worktree, from `git status --porcelain=v1 -z`.
 * A rename or copy entry ("R" or "C") is followed by a separate NUL-terminated entry holding
 * the original path; both paths are returned so `git diff --cached` can pair the rename.
 */
export function partlyStagedPaths(porcelain) {
  const entries = splitNul(porcelain);
  const paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const renamed = entry[0] === "R" || entry[0] === "C";
    const original = renamed ? entries[(index += 1)] : null;
    if (entry.length > 3 && entry[0] !== " " && entry[1] !== " ") {
      paths.push(entry.slice(3));
      if (original) {
        paths.push(original);
      }
    }
  }
  return paths;
}

/** Renders the evidence block for the stop-gate prompt. */
export function buildTurnEvidence(repoRoot, activity, { maxBytes = DEFAULT_EVIDENCE_MAX_BYTES } = {}) {
  const sections = [];
  if (!activity) {
    sections.push(
      "The previous turn's transcript could not be read, so this is the whole working tree. It may include uncommitted changes from earlier turns; review only what the previous response says it changed.",
      "## git status",
      git(repoRoot, ["status", "--short", "--untracked-files=all"])?.trim() || "(clean)",
      "## Diff against HEAD",
      diffAgainstHead(repoRoot).trim() || "(none)"
    );
    return capText(sections.join("\n\n"), maxBytes);
  }

  const files = activity.files ?? [];
  const inRepo = [];
  const outside = [];
  // Compare real paths: transcripts may name /var/... while git reports /private/var/...
  const realRoot = realPathLoose(repoRoot);
  for (const file of files) {
    const relative = path.relative(realRoot, realPathLoose(file));
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      inRepo.push(relative);
    } else {
      outside.push(file);
    }
  }

  if (activity.gitOnly) {
    sections.push("Only Git snapshots are available. The tools used and authorship of individual changes are unknown.");
  } else if (files.length === 0) {
    sections.push("The previous turn made no direct file edits (no Edit/Write/MultiEdit/NotebookEdit calls).");
  } else {
    sections.push(`Files the previous turn edited directly:\n${files.map((file) => `- ${file}`).join("\n")}`);
  }
  if (outside.length > 0) {
    sections.push(`Edited files outside this repository (not shown): ${outside.join(", ")}`);
  }
  if (inRepo.length > 0) {
    const untracked = new Set(
      (git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...inRepo]) ?? "").split("\0").filter(Boolean)
    );
    const tracked = inRepo.filter((file) => !untracked.has(file));
    sections.push(
      "## Diff of those files against HEAD",
      "(This can also contain earlier uncommitted changes to the same files.)",
      (tracked.length > 0 ? diffAgainstHead(repoRoot, tracked).trim() : "") || "(no tracked changes; the edits may have been reverted)"
    );
    if (untracked.size > 0) {
      sections.push("## New files", [...untracked].map((file) => formatUntrackedFile(repoRoot, file)).join("\n\n"));
    }
  }
  const indirect = activity.gitOnly || mayHaveIndirectChanges(activity);
  if (indirect && (activity.baseHead || activity.startedAt)) {
    // Commits made during the turn leave a clean tree. Hosts that saw the turn start (pi)
    // pass HEAD as it was then; otherwise recover it from the reflog by the turn's start time.
    const baseline = activity.baseHead || git(repoRoot, ["rev-parse", "--verify", "--quiet", `HEAD@{${activity.startedAt}}`])?.trim();
    const head = git(repoRoot, ["rev-parse", "HEAD"])?.trim();
    if (baseline && head && baseline !== head) {
      sections.push(
        "## Commits made during the previous turn",
        git(repoRoot, ["log", "--oneline", ...(git(repoRoot, ["cat-file", "-t", baseline])?.trim() === "tree" ? [head] : [`${baseline}..${head}`])])?.trim() || "(none)",
        "## Diff of those commits",
        git(repoRoot, ["diff", "--no-ext-diff", baseline, head])?.trim() || "(none)"
      );
    }
  }
  if (indirect) {
    // Shell commands (patch scripts, sed, formatters) leave no Edit/Write record, so show
    // every other uncommitted change too: the reviewer may have no git of its own.
    const shown = new Set(inRepo);
    const changed = splitNul(git(repoRoot, ["diff", "HEAD", "--name-only", "-z"]) ?? git(repoRoot, ["diff", "--name-only", "-z"]) ?? "").filter(
      (file) => !shown.has(file)
    );
    const newFiles = splitNul(git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]) ?? "").filter((file) => !shown.has(file));
    sections.push(
      activity.gitOnly
        ? "Current working tree (may include earlier or concurrent changes). Git status:"
        : `The previous turn also ran shell commands or other tools${activity.otherTools?.length ? ` (${activity.otherTools.join(", ")})` : ""}, which may have changed other files. These are all other uncommitted changes (some may predate the previous turn). Current git status:`,
      git(repoRoot, ["status", "--short", "--untracked-files=all"])?.trim() || "(clean)"
    );
    if (changed.length > 0) {
      sections.push("## Other uncommitted changes against HEAD", diffAgainstHead(repoRoot, changed).trim() || "(none)");
    }
    // A diff against HEAD shows the worktree only. Where the index differs from both HEAD
    // and the worktree (status "MM", "AM"), show the staged version too: a reviewer
    // without git could not see it otherwise.
    const partlyStaged = partlyStagedPaths(git(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]));
    if (partlyStaged.length > 0) {
      sections.push(
        "## Staged changes of partly staged files (index against HEAD)",
        git(repoRoot, ["diff", "--cached", "--no-ext-diff", "--", ...partlyStaged])?.trim() || "(none)"
      );
    }
    if (newFiles.length > 0) {
      sections.push("## Other new files", newFiles.map((file) => formatUntrackedFile(repoRoot, file)).join("\n\n"));
    }
  }
  return capText(sections.join("\n\n"), maxBytes);
}
