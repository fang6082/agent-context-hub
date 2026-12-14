import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SUPPORTED_AGENTS = ["dsh", "kimi"];

export function resolveAgentLaunch(agent, env = process.env) {
  if (agent === "kimi") {
    const defaultBinary = join(homedir(), ".kimi-code", "bin", "kimi");
    return {
      command: env.KIMI_CODE_BIN || (existsSync(defaultBinary) ? defaultBinary : "kimi"),
      args: ["acp"],
      env: { ...env },
    };
  }

  if (agent === "dsh") {
    if (env.DSH_NODE_EXECUTABLE && env.DSH_INSTALL_DIR) {
      return {
        command: env.DSH_NODE_EXECUTABLE,
        args: [join(env.DSH_INSTALL_DIR, "lib", "bin.js"), "--profile", "acp"],
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      };
    }

    return {
      command: env.DSH_BIN || "dsh",
      args: ["--profile", "acp"],
      env: { ...env },
    };
  }

  throw new Error(`Unsupported agent "${agent}". Expected one of: ${SUPPORTED_AGENTS.join(", ")}`);
}
