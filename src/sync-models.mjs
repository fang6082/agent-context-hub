import { existsSync, watch } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const KEEP_IDS = new Set([
  "agent-default-model",
  "llm-pi-ai",
  "llm-retry",
  "llm-deepseek-account",
  "llm-deepseek-api-key",
  "vision-router",
  "dsh-connect-workbuddy",
]);

const BEGIN = "# BEGIN agent-context-hub managed sync";
const END = "# END agent-context-hub managed sync";

export function extractLlmEntries(patchText) {
  const entries = [];
  let current = null;
  for (const line of patchText.split("\n")) {
    const match = line.match(/^- id:\s*(\S+)/);
    if (match) {
      if (current) entries.push(current);
      current = KEEP_IDS.has(match[1].replaceAll(/["']/g, "")) ? [line] : null;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) entries.push(current);
  return entries.map((lines) => lines.join("\n").replace(/\n+$/, "")).join("\n");
}

export function mergeManagedSection(existingText, entries) {
  const managed = `${BEGIN}\n${entries}\n${END}\n`;
  if (!entries.trim()) {
    return existingText ?? "";
  }
  if (!existingText || !existingText.trim()) {
    return managed;
  }
  const begin = existingText.indexOf(BEGIN);
  const end = existingText.indexOf(END);
  if (begin >= 0 && end > begin) {
    return existingText.slice(0, begin) + managed + existingText.slice(end + END.length + 1);
  }
  // 出厂默认补丁只有注释和空数组，直接整体替换
  const stripped = existingText.replace(/^#.*$/gm, "").trim();
  if (stripped === "[]" || stripped === "") {
    return managed;
  }
  return `${existingText.replace(/\n+$/, "")}\n\n${managed}`;
}

export function defaultDesktopHome(env = process.env, home = homedir()) {
  if (env.DSH_DESKTOP_HOME) return env.DSH_DESKTOP_HOME;
  const mac = join(home, "Library", "Application Support", "dsh-desktop", "harness");
  if (existsSync(mac)) return mac;
  return null;
}

export function defaultDshHome(env = process.env, home = homedir()) {
  if (env.DSH_HOME) return env.DSH_HOME;
  return defaultDesktopHome(env, home) ?? join(home, ".dsh");
}

export async function syncModels({ desktopPatch, targetPatch, log = console.log }) {
  if (!existsSync(desktopPatch)) return { synced: false, reason: "desktop patch not found" };
  const patchText = await readFile(desktopPatch, "utf8");
  const entries = extractLlmEntries(patchText);
  if (!entries.trim()) return { synced: false, reason: "no llm entries found" };
  const existing = existsSync(targetPatch) ? await readFile(targetPatch, "utf8") : "";
  const merged = mergeManagedSection(existing, entries);
  if (merged === existing) return { synced: false, reason: "already up to date" };
  await mkdir(dirname(targetPatch), { recursive: true });
  await writeFile(targetPatch, merged, "utf8");
  log(`[model-sync] synced desktop LLM providers -> ${targetPatch}`);
  return { synced: true };
}

/**
 * Sync once, then watch the desktop profile patch and re-sync automatically.
 * onResync is called after a change was written (e.g. to recycle runtimes).
 */
export function startModelSync({ desktopHome, dshHome, onResync, log = console.log }) {
  if (!desktopHome) {
    log("[model-sync] no DSH desktop profile found, auto-sync disabled");
    return { stop: () => {} };
  }
  const desktopPatch = join(desktopHome, "profiles", "desktop", "cordis.patch.yml");
  const targetPatch = join(dshHome, "profiles", "acp", "cordis.patch.yml");

  const run = async () => {
    try {
      const result = await syncModels({ desktopPatch, targetPatch, log });
      if (result.synced) onResync?.();
    } catch (error) {
      log(`[model-sync] failed: ${error.message}`);
    }
  };

  run();

  let timer = null;
  let watcher = null;
  try {
    watcher = watch(desktopPatch, () => {
      clearTimeout(timer);
      timer = setTimeout(run, 800);
    });
  } catch {
    log("[model-sync] desktop patch not watchable, only startup sync applied");
  }
  return {
    stop() {
      clearTimeout(timer);
      watcher?.close();
    },
  };
}
