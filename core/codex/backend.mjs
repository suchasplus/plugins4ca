// Installed as scripts/lib/backend.mjs. Keep Codex's opt-ins and jobs separate
// from Claude Code, even if Codex is started from a Claude Code shell.
import os from "node:os";
import path from "node:path";
import adapter from "./backends/{{ID}}.mjs";

const commandPrefix = "${{PLUGIN}}:review ";

export default {
  ...adapter,
  commandPrefix,
  reviewOnly: true,
  supportsWebControl: adapter.id === "devin",
  loginHint: adapter.loginHint.replace("`!", "`"),
  dataDir(env) {
    return env[`CODEX_${adapter.id.toUpperCase()}_PLUGIN_DATA`] || path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "{{CODEX_DATA_DIR}}");
  },
  buildRun(request) {
    if (request.write) {
      throw new Error("The Codex reviewer cannot run write tasks.");
    }
    return adapter.buildRun({ ...request, write: false, setupCommand: commandPrefix + "setup" });
  }
};
