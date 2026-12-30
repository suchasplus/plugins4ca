#!/usr/bin/env node
// Generates the self-contained plugins/<id>/ directories from core/ + one backend adapter.
// Claude Code copies each plugin directory into its cache on install, so every plugin
// must carry its own copy of the shared runtime. Run `npm run build` after editing core/.
//   node scripts/build.mjs           regenerate plugins/ and the marketplace manifest
//   node scripts/build.mjs --check   fail if plugins/ is out of date (CI)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE = path.join(REPO_ROOT, "core");
export const BACKEND_IDS = ["pi", "agy", "devin"];
// Backends also shipped as pi packages (pi-packages/pi-<id>/): a pi package for the pi
// backend itself would be pointless.
export const PI_PACKAGE_IDS = ["agy", "devin"];
// Claude Code job-state and transcript files the pi extension does not use.
const PI_EXCLUDED = new Set(["state.mjs", "tracked-jobs.mjs", "job-control.mjs", "claude-transfer.mjs"]);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function render(template, vars) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      throw new Error(`Unknown template variable ${match}`);
    }
    return vars[key];
  });
}

function writeRendered(from, to, vars) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, render(fs.readFileSync(from, "utf8"), vars), "utf8");
}

export function templateVars(adapter, version) {
  const efforts = adapter.effortValues;
  return {
    ID: adapter.id,
    PLUGIN: adapter.id,
    NAME: adapter.displayName,
    BINARY: adapter.defaultBinary,
    VERSION: version,
    MODEL_HINT: adapter.modelHint,
    EFFORT_HINT: efforts
      ? `\`--effort\` accepts ${efforts.map((value) => `\`${value}\``).join(", ")} (${adapter.effortFlagHint}).`
      : `\`--effort\` is not supported: ${adapter.effortFlagHint}.`,
    EFFORT_ARG_HINT: efforts ? `[--effort <${efforts.join("|")}>] ` : "",
    LOGIN_EXAMPLE: adapter.loginHint,
    SETUP_ARG_HINT: adapter.supportsWorkspaceTrust ? " [--trust-workspace|--untrust-workspace]" : "",
    SETUP_EXTRA_RULES: adapter.supportsWorkspaceTrust
      ? `- \`--trust-workspace\` lets this plugin run ${adapter.displayName} in this repository without ${adapter.displayName}'s interactive workspace-trust prompt (it passes \`--respect-workspace-trust false\`). Only suggest it when a run failed because the workspace is untrusted, and say that it trusts the repository's own ${adapter.displayName} configuration.\n`
      : ""
  };
}

function copyRuntime(id, out, exclude = new Set()) {
  for (const entry of fs.readdirSync(path.join(CORE, "lib"))) {
    if (entry.endsWith(".mjs") && !exclude.has(entry)) {
      copyFile(path.join(CORE, "lib", entry), path.join(out, "scripts", "lib", entry));
    }
  }
  for (const backendFile of ["common.mjs", `${id}.mjs`]) {
    copyFile(path.join(CORE, "lib", "backends", backendFile), path.join(out, "scripts", "lib", "backends", backendFile));
  }
  for (const dir of ["prompts", "schemas"]) {
    for (const entry of fs.readdirSync(path.join(CORE, dir))) {
      copyFile(path.join(CORE, dir, entry), path.join(out, dir, entry));
    }
  }
}

// The public plugin name is the backend ID. Only the source directories
// need a host prefix because both marketplaces live in this repository.
function ccPluginDir(id) {
  return `cc-${id}`;
}

function codexPluginDir(id) {
  return `codex-${id}`;
}

function buildCodexPlugin({ id, adapter }, outRoot, version) {
  const out = path.join(outRoot, codexPluginDir(id));
  const shared = templateVars(adapter, version);
  const vars = {
    ...shared,
    CODEX_DATA_DIR: codexPluginDir(id),
    REVIEWER: id === "agy" ? "Antigravity (agy)" : adapter.displayName,
    WEB_OPTION: id === "devin" ? "[--no-web] " : "",
    WEB_SETUP: id === "devin" ? " [--no-web|--web]" : "",
    REVIEW_HINT: id === "devin"
      ? "Leave web search at Devin's default unless the user asks to disable it. For a single review without web search, pass `--no-web` before the focus separator and keep it on any follow-up review. For a repository-wide preference including the Stop gate, use `setup --no-web`. Restore the default with `setup --web`. Devin still receives the code for inference."
      : `Use \`--model\` for ${adapter.modelHint}. ${shared.EFFORT_HINT}`,
    TRUST_HINT: adapter.supportsWorkspaceTrust
      ? ` Trusting the workspace lets ${adapter.displayName} load the repository's configuration without its usual trust prompt. Prefer interactive trust in ${adapter.displayName}.`
      : ""
  };
  fs.rmSync(out, { recursive: true, force: true });
  const exclude = new Set(["claude-transfer.mjs"]);
  if (id !== "pi") {
    exclude.add("pi-read-guard.mjs");
  }
  copyRuntime(id, out, exclude);
  copyFile(path.join(CORE, "companion.mjs"), path.join(out, "scripts", "companion.mjs"));
  writeRendered(path.join(CORE, "codex", "backend.mjs"), path.join(out, "scripts", "lib", "backend.mjs"), vars);
  copyFile(path.join(CORE, "codex", "review-hook.mjs"), path.join(out, "scripts", "review-hook.mjs"));
  const templates = path.join(CORE, "templates", "codex");
  for (const file of listFiles(templates)) {
    writeRendered(path.join(templates, file), path.join(out, file), vars);
  }
  for (const legal of ["LICENSE", "NOTICE"]) {
    copyFile(path.join(REPO_ROOT, legal), path.join(out, legal));
  }
}

function buildCodexMarketplace() {
  return {
    name: "plugin4review",
    interface: { displayName: "plugin4review" },
    plugins: BACKEND_IDS.map((id) => ({
      name: id,
      source: { source: "local", path: `./plugins/${codexPluginDir(id)}` },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: "Developer Tools"
    }))
  };
}

export async function buildPlugin(id, outRoot, version) {
  const adapter = (await import(pathToFileURL(path.join(CORE, "lib", "backends", `${id}.mjs`)).href)).default;
  const out = path.join(outRoot, ccPluginDir(id));
  const vars = templateVars(adapter, version);
  fs.rmSync(out, { recursive: true, force: true });

  for (const script of ["companion.mjs", "session-lifecycle-hook.mjs", "stop-review-gate-hook.mjs"]) {
    copyFile(path.join(CORE, script), path.join(out, "scripts", script));
  }
  copyRuntime(id, out);
  fs.writeFileSync(
    path.join(out, "scripts", "lib", "backend.mjs"),
    `// Generated by scripts/build.mjs: selects the ${adapter.displayName} adapter for this plugin.\nexport { default } from "./backends/${id}.mjs";\n`,
    "utf8"
  );
  const templates = path.join(CORE, "templates");
  for (const entry of fs.readdirSync(path.join(templates, "commands"))) {
    writeRendered(path.join(templates, "commands", entry), path.join(out, "commands", entry), vars);
  }
  writeRendered(path.join(templates, "agents", "rescue.md"), path.join(out, "agents", `${id}-rescue.md`), vars);
  for (const skill of fs.readdirSync(path.join(templates, "skills"))) {
    writeRendered(path.join(templates, "skills", skill, "SKILL.md"), path.join(out, "skills", `${id}-${skill}`, "SKILL.md"), vars);
  }
  writeRendered(path.join(templates, "hooks.json"), path.join(out, "hooks", "hooks.json"), vars);
  writeRendered(path.join(templates, "plugin.json"), path.join(out, ".claude-plugin", "plugin.json"), vars);
  for (const legal of ["LICENSE", "NOTICE"]) {
    copyFile(path.join(REPO_ROOT, legal), path.join(out, legal));
  }
  return { id, adapter, out };
}

export function piPackageName(id) {
  return `pi-${id}`;
}

export function piTemplateVars(adapter, version) {
  const notes = adapter.safetyNotes ?? [];
  return {
    ...templateVars(adapter, version),
    PI_PACKAGE_NAME: piPackageName(adapter.id),
    BINARY_ENV: adapter.binaryEnv,
    SETUP_PI_HINT: adapter.supportsWorkspaceTrust ? "; add --trust-workspace if the CLI refuses an untrusted repo" : "",
    SETUP_PI_TABLE: adapter.supportsWorkspaceTrust ? "; `--trust-workspace` / `--untrust-workspace` toggle the per-repo opt-in" : "",
    SAFETY_NOTES: notes.length > 0 ? notes.map((note) => `- ${note}`).join("\n") : "- Reviews always run read-only."
  };
}

/** Builds pi-packages/pi-<id>/: a self-contained pi package around core/pi/extension.mjs. */
export async function buildPiPackage(id, outRoot, version) {
  const adapter = (await import(pathToFileURL(path.join(CORE, "lib", "backends", `${id}.mjs`)).href)).default;
  const out = path.join(outRoot, piPackageName(id));
  fs.rmSync(out, { recursive: true, force: true });

  copyFile(path.join(CORE, "pi", "extension.mjs"), path.join(out, "extensions", "index.mjs"));
  for (const entry of fs.readdirSync(path.join(CORE, "lib"))) {
    if (entry.endsWith(".mjs") && !PI_EXCLUDED.has(entry)) {
      copyFile(path.join(CORE, "lib", entry), path.join(out, "lib", entry));
    }
  }
  for (const backendFile of ["common.mjs", `${id}.mjs`]) {
    copyFile(path.join(CORE, "lib", "backends", backendFile), path.join(out, "lib", "backends", backendFile));
  }
  fs.writeFileSync(
    path.join(out, "lib", "backend.mjs"),
    `// Generated by scripts/build.mjs: selects the ${adapter.displayName} adapter for this package.\nexport { default } from "./backends/${id}.mjs";\n`,
    "utf8"
  );
  for (const dir of ["prompts", "schemas"]) {
    for (const entry of fs.readdirSync(path.join(CORE, dir))) {
      if (!PI_EXCLUDED.has(entry)) {
        copyFile(path.join(CORE, dir, entry), path.join(out, dir, entry));
      }
    }
  }
  writeRendered(path.join(CORE, "templates", "pi", "README.md"), path.join(out, "README.md"), piTemplateVars(adapter, version));
  const manifest = {
    name: piPackageName(id),
    version,
    description: `Use ${adapter.displayName} (${adapter.defaultBinary} CLI) from pi to review code or delegate tasks.`,
    type: "module",
    license: "Apache-2.0",
    keywords: ["pi-package", "code-review", id],
    engines: { node: ">=18.18.0" },
    pi: { extensions: ["./extensions/index.mjs"] }
  };
  fs.writeFileSync(path.join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  for (const legal of ["LICENSE", "NOTICE"]) {
    copyFile(path.join(REPO_ROOT, legal), path.join(out, legal));
  }
  return { id, adapter, out };
}

export function buildMarketplace(plugins, version) {
  return {
    name: "plugin4review",
    owner: { name: "plugin4review" },
    metadata: {
      description: "Claude Code plugins that delegate code review and tasks to local agent CLIs (pi, Antigravity, Devin).",
      version
    },
    plugins: plugins.map(({ id, adapter }) => ({
      name: id,
      description: `Use ${adapter.displayName} (${adapter.defaultBinary} CLI) from Claude Code to review code or delegate tasks.`,
      version,
      author: { name: "plugin4review" },
      source: `./plugins/${ccPluginDir(id)}`
    }))
  };
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full)];
  });
}

export function diffTrees(expectedDir, actualDir) {
  const expected = listFiles(expectedDir).sort();
  const actual = listFiles(actualDir).sort();
  const problems = [];
  for (const file of new Set([...expected, ...actual])) {
    const a = path.join(expectedDir, file);
    const b = path.join(actualDir, file);
    if (!fs.existsSync(b)) {
      problems.push(`missing: ${file}`);
    } else if (!fs.existsSync(a)) {
      problems.push(`unexpected: ${file}`);
    } else if (!fs.readFileSync(a).equals(fs.readFileSync(b))) {
      problems.push(`stale: ${file}`);
    }
  }
  return problems;
}

async function main() {
  const check = process.argv.includes("--check");
  const version = readJson(path.join(REPO_ROOT, "package.json")).version;
  const outRoot = check ? fs.mkdtempSync(path.join(os.tmpdir(), "plugin4review-build-")) : path.join(REPO_ROOT, "plugins");

  const built = [];
  for (const id of BACKEND_IDS) {
    built.push(await buildPlugin(id, outRoot, version));
  }
  for (const plugin of built) {
    buildCodexPlugin(plugin, outRoot, version);
  }
  const codexMarketplace = `${JSON.stringify(buildCodexMarketplace(), null, 2)}\n`;
  const codexMarketplacePath = path.join(REPO_ROOT, ".agents", "plugins", "marketplace.json");
  const piOutRoot = check ? path.join(outRoot, "__pi-packages") : path.join(REPO_ROOT, "pi-packages");
  for (const id of PI_PACKAGE_IDS) {
    await buildPiPackage(id, piOutRoot, version);
  }
  const marketplace = `${JSON.stringify(buildMarketplace(built, version), null, 2)}\n`;
  const marketplacePath = path.join(REPO_ROOT, ".claude-plugin", "marketplace.json");

  const pluginDirs = BACKEND_IDS.flatMap((id) => [codexPluginDir(id), ccPluginDir(id)]);
  if (check) {
    const problems = [
      ...pluginDirs.flatMap((name) =>
        diffTrees(path.join(outRoot, name), path.join(REPO_ROOT, "plugins", name)).map((line) => `plugins/${name}: ${line}`)
      ),
      ...PI_PACKAGE_IDS.flatMap((id) =>
        diffTrees(path.join(piOutRoot, piPackageName(id)), path.join(REPO_ROOT, "pi-packages", piPackageName(id))).map((line) => `pi-packages/${piPackageName(id)}: ${line}`)
      )
    ];
    if (!fs.existsSync(marketplacePath) || fs.readFileSync(marketplacePath, "utf8") !== marketplace) {
      problems.push(".claude-plugin/marketplace.json: stale");
    }
    if (!fs.existsSync(codexMarketplacePath) || fs.readFileSync(codexMarketplacePath, "utf8") !== codexMarketplace) {
      problems.push(".agents/plugins/marketplace.json: stale");
    }
    fs.rmSync(outRoot, { recursive: true, force: true });
    if (problems.length > 0) {
      process.stderr.write(`Generated plugins are out of date. Run \`npm run build\`.\n${problems.join("\n")}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write("Generated plugins are up to date.\n");
    return;
  }

  fs.mkdirSync(path.dirname(marketplacePath), { recursive: true });
  fs.writeFileSync(marketplacePath, marketplace, "utf8");
  fs.mkdirSync(path.dirname(codexMarketplacePath), { recursive: true });
  fs.writeFileSync(codexMarketplacePath, codexMarketplace, "utf8");
  const names = [...pluginDirs.map((name) => `plugins/${name}`), ...PI_PACKAGE_IDS.map((id) => `pi-packages/${piPackageName(id)}`)];
  process.stdout.write(`Built ${names.join(", ")} (v${version}).\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
