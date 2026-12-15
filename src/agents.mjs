import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultDesktopHome, defaultDshHome } from "./sync-models.mjs";

export const SUPPORTED_AGENTS = ["dsh", "kimi"];

const DESKTOP_APP = "/Applications/DSH Desktop.app";

function resolveDshDesktopLaunch(env) {
  const helper = join(
    DESKTOP_APP,
    "Contents/Frameworks/DSH Desktop Helper.app/Contents/MacOS/DSH Desktop Helper",
  );
  const installDir = join(DESKTOP_APP, "Contents/Resources/app.asar/node_modules/@deepseek-ai/dsh");
  if (!existsSync(helper) || !existsSync(installDir)) return null;
  return {
    command: helper,
    args: [join(installDir, "lib", "bin.js"), "--profile", "acp"],
    env: {
      ...env,
      ELECTRON_RUN_AS_NODE: "1",
      DSH_HOME: defaultDshHome(env),
      ...(defaultDesktopHome(env) ? { DSH_DESKTOP_HOME: defaultDesktopHome(env) } : {}),
    },
  };
}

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
        env: {
          ...env,
          ELECTRON_RUN_AS_NODE: "1",
          DSH_HOME: defaultDshHome(env),
        },
      };
    }

    const desktopLaunch = resolveDshDesktopLaunch(env);
    if (desktopLaunch) return desktopLaunch;

    return {
      command: env.DSH_BIN || "dsh",
      args: ["--profile", "acp"],
      env: { ...env },
    };
  }

  throw new Error(`Unsupported agent "${agent}". Expected one of: ${SUPPORTED_AGENTS.join(", ")}`);
}
