import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemoryStore } from "./collect/store.mjs";
import { scanSources } from "./collect/scanner.mjs";
import { startWatcher } from "./collect/watcher.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const PORT = Number(process.env.PORT || 4317);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readBody(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, "请求体不是有效的 JSON");
  }
}

export function createMemoryServer({ store = openMemoryStore(process.env.MEMORY_DB), autosync = process.env.MEMORY_AUTOSYNC !== "0" } = {}) {
  let watcher = null;
  let scanning = false;

  const runScan = async () => {
    if (scanning) return { skipped: true };
    scanning = true;
    try {
      return await scanSources(store);
    } finally {
      scanning = false;
    }
  };

  const routes = [
    ["GET", /^\/api\/memory\/stats$/, async () => ({ status: 200, body: store.stats() })],
    ["GET", /^\/api\/memory\/conversations$/, async (req) => {
      const url = new URL(req.url, "http://localhost");
      const q = url.searchParams.get("q")?.trim();
      const app = url.searchParams.get("app") || undefined;
      const limit = Math.min(Number(url.searchParams.get("limit")) || 50, 200);
      return { status: 200, body: q ? store.search(q, { app, limit }) : store.recent({ app, limit }) };
    }],
    ["GET", /^\/api\/memory\/conversations\/(?<id>.+)$/, async (_req, _res, _body, { id }) => {
      const data = store.fetchConversation(decodeURIComponent(id));
      if (!data) throw httpError(404, "会话不存在");
      return { status: 200, body: data };
    }],
    ["POST", /^\/api\/memory\/scan$/, async () => ({ status: 200, body: await runScan() })],
    ["GET", /^\/api\/memory\/watcher$/, async () => ({ status: 200, body: { running: watcher !== null } })],
    ["POST", /^\/api\/memory\/watcher$/, async (_req, _res, body) => {
      if (body?.action === "start" && !watcher) {
        watcher = startWatcher(store);
      } else if (body?.action === "stop" && watcher) {
        watcher.stop();
        watcher = null;
      }
      return { status: 200, body: { running: watcher !== null } };
    }],
  ];

  async function serveStatic(res, pathname) {
    const file = pathname === "/" ? "index.html" : pathname.slice(1);
    const fullPath = normalize(join(PUBLIC_DIR, file));
    if (!fullPath.startsWith(PUBLIC_DIR)) throw httpError(403, "禁止访问");
    try {
      const content = await readFile(fullPath);
      res.writeHead(200, {
        "content-type": MIME[extname(fullPath)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      });
      res.end(content);
    } catch {
      throw httpError(404, "页面不存在");
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname.startsWith("/api/")) {
        for (const [method, pattern, handler] of routes) {
          if (method !== req.method) continue;
          const match = url.pathname.match(pattern);
          if (!match) continue;
          const body = method === "POST" || method === "PATCH" ? await readBody(req) : {};
          const result = await handler(req, res, body, match.groups ?? {});
          json(res, result.status, result.body);
          return;
        }
        throw httpError(404, "接口不存在");
      }
      if (req.method === "GET") {
        await serveStatic(res, url.pathname);
        return;
      }
      throw httpError(405, "方法不允许");
    } catch (error) {
      json(res, error.status ?? 500, { error: error.message });
    }
  });

  return {
    server,
    store,
    async close() {
      watcher?.stop();
      server.close();
    },
    listen(port = PORT) {
      return new Promise((resolveListen) => {
        server.listen(port, "127.0.0.1", () => {
          if (autosync) {
            // 启动即采集并常驻监听，无需手动操作
            runScan().catch((error) => console.error("[memory] startup scan failed:", error.message));
            if (!watcher) watcher = startWatcher(store);
          }
          resolveListen(server.address().port);
        });
      });
    },
  };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  const hub = createMemoryServer();
  const port = await hub.listen();
  console.log(`记忆库已启动: http://127.0.0.1:${port}`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      await hub.close();
      process.exit(0);
    });
  }
}
