import { watch } from "node:fs";
import { existsSync } from "node:fs";
import { scanSources, SOURCES } from "./scanner.mjs";

/**
 * 常驻监听：各来源目录一变化就做增量扫描。
 * fs.watch 事件本身不保证可靠（macOS 上可能丢失），所以叠加一个低频兜底轮询。
 */
export function startWatcher(store, { onSync, intervalMs = 30000 } = {}) {
  const timers = new Map();
  const triggers = [];

  const schedule = (app, file) => {
    const key = `${app}:${file ?? "*"}`;
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(async () => {
        const report = await scanSources(store, { apps: [app] });
        onSync?.(app, report[app]);
      }, 800),
    );
  };

  for (const [app, source] of Object.entries(SOURCES)) {
    if (!existsSync(source.root)) continue;
    try {
      const watcher = watch(source.root, { recursive: true }, (_event, filename) => {
        if (filename && filename.endsWith(source.suffix)) schedule(app, filename);
      });
      triggers.push(watcher);
    } catch (error) {
      console.error(`[watch] ${app} 监听失败: ${error.message}`);
    }
  }

  const poll = setInterval(() => {
    scanSources(store).catch(() => {});
  }, intervalMs);
  poll.unref();

  return {
    stop() {
      for (const watcher of triggers) watcher.close();
      for (const timer of timers.values()) clearTimeout(timer);
      clearInterval(poll);
    },
  };
}
