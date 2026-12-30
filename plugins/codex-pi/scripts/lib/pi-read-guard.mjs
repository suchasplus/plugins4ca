import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

/**
 * pi extension loaded (with `-e`) into read-only pi runs. It blocks read/grep/find/ls calls
 * whose path resolves outside the allowed roots (the repository and its git dir), so a
 * prompt-injected reviewer cannot read ~/.ssh or other files and leak them in its answer.
 * The roots come from PI_REVIEW_READ_ROOTS (a JSON array). Without them every call is
 * blocked: the guard fails closed.
 */

export const READ_ROOTS_ENV = "PI_REVIEW_READ_ROOTS";
const GUARDED_TOOLS = new Set(["read", "grep", "find", "ls"]);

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

/** Resolves a tool path the way pi does: strips a leading "@", expands "~", then cwd. */
export function resolveToolPath(target, cwd, home = os.homedir()) {
  let value = String(target ?? ".").trim() || ".";
  if (value.startsWith("@")) {
    value = value.slice(1);
  }
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) {
    value = path.join(home, value.slice(1));
  }
  return realPathLoose(path.resolve(cwd, value));
}

export function isInside(target, root) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function parseRoots(raw) {
  try {
    const roots = JSON.parse(raw ?? "");
    return Array.isArray(roots) ? roots.filter((root) => typeof root === "string" && root).map((root) => realPathLoose(root)) : [];
  } catch {
    return [];
  }
}

/** Returns a block result for a tool call that leaves the roots, or undefined to allow it. */
export function checkToolCall(event, { roots, cwd, home } = {}) {
  if (!GUARDED_TOOLS.has(event?.toolName)) {
    return undefined;
  }
  const target = resolveToolPath(event.input?.path, cwd, home);
  if (roots.length > 0 && roots.some((root) => isInside(target, root))) {
    return undefined;
  }
  return {
    block: true,
    reason: `Read-only review: ${target} is outside the repository and cannot be read. Use paths inside the repository only.`
  };
}

export default function readGuard(pi) {
  const roots = parseRoots(process.env[READ_ROOTS_ENV]);
  pi.on("tool_call", (event, ctx) => checkToolCall(event, { roots, cwd: ctx?.cwd ?? process.cwd() }));
}
