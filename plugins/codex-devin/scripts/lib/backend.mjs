// Installed as scripts/lib/backend.mjs. Keep Codex's opt-ins and jobs separate
// from Claude Code, even if Codex is started from a Claude Code shell.
import os from "node:os";
import path from "node:path";
import devin from "./backends/devin.mjs";

const commandPrefix = "$codex-devin:review ";

export default {
  ...devin,
  commandPrefix,
  reviewOnly: true,
  loginHint: "Run `devin auth login` in your terminal, then rerun setup.",
  dataDir(env) {
    return env.CODEX_DEVIN_PLUGIN_DATA || path.join(env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "codex-devin");
  },
  buildRun(request) {
    if (request.write) {
      throw new Error("The Codex reviewer cannot run write tasks.");
    }
    return devin.buildRun({ ...request, write: false, setupCommand: commandPrefix + "setup" });
  }
};
