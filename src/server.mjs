import { createServer } from "node:http";
import { readFile, stat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.mjs";
import { AgentManager, conversationContextPackage } from "./acp-client.mjs";
import { startModelSync, defaultDesktopHome, defaultDshHome } from "./sync-models.mjs";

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
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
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

export function createHubServer({ db = openDatabase(process.env.HUB_DB), agentManager } = {}) {
  const subscribers = new Map();
  const turns = new Map();

  const broadcast = (conversationId, type, payload) => {
    const set = subscribers.get(conversationId);
    if (!set) return;
    const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) res.write(frame);
  };

  const manager =
    agentManager ??
    new AgentManager({
      onSessionId: (conversationId, sessionId) => {
        db.setAgentSessionId(conversationId, sessionId);
      },
      onRuntimeInfo: (conversationId, info) => {
        if (info?.configOptions) {
          db.setConversationConfigOptions(conversationId, info.configOptions);
          broadcast(conversationId, "config_update", { configOptions: info.configOptions });
        }
      },
      getConversation: (conversationId) => db.getConversation(conversationId),
      emit: (conversationId, type, payload) => {
        if (type === "session_update") {
          handleSessionUpdate(conversationId, payload);
          return;
        }
        if (type !== "agent_stderr") {
          db.addEvent({ conversationId, type, payload });
        }
        broadcast(conversationId, type, payload);
      },
    });

  // Track the assistant message being streamed per conversation.
  const streamingMessages = new Map();

  function handleSessionUpdate(conversationId, update) {
    broadcast(conversationId, "session_update", update);
    if (update?.sessionUpdate === "config_option_update") {
      db.mergeConversationConfigOption(conversationId, update);
      broadcast(conversationId, "config_update", { option: update });
      return;
    }
    if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      const messageId = streamingMessages.get(conversationId);
      if (messageId) {
        db.appendMessageContent(messageId, update.content.text);
      }
      return;
    }
    if (update?.sessionUpdate && update.sessionUpdate !== "agent_message_chunk") {
      db.addEvent({ conversationId, type: "session_update", payload: update });
    }
  }

  async function runTurn(conversationRow, text, { archive = false } = {}) {
    const workspace = db.getWorkspace(conversationRow.workspace_id);
    const conversation = { ...conversationRow, workspacePath: workspace.path };

    const userMessage = archive
      ? null
      : db.addMessage({ conversationId: conversation.id, role: "user", content: text });
    const assistant = db.addMessage({
      conversationId: conversation.id,
      role: archive ? "summary" : "assistant",
      content: "",
      status: "streaming",
    });
    streamingMessages.set(conversation.id, assistant.id);
    broadcast(conversation.id, "turn_start", {
      userMessage,
      assistantId: assistant.id,
      archive,
    });

    const controller = new AbortController();
    turns.set(conversation.id, controller);
    try {
      let contextText = null;
      if (conversation.needs_context && !archive) {
        const items = db.listContextItems(workspace.id);
        contextText = conversationContextPackage({
          workspace,
          items,
          task: conversation.title,
          userMessage: text,
        });
      }

      const promptText = archive
        ? "请把本次工作整理为一份任务摘要，包含：目标、关键决定、完成内容、未完成事项、下次继续建议。只输出摘要正文，不要调用工具。"
        : text;

      const { stopReason } = await manager.prompt({
        conversation,
        text: promptText,
        context: contextText,
        signal: controller.signal,
      });

      db.clearNeedsContext(conversation.id);
      const final = db.db.prepare("SELECT content FROM messages WHERE id = ?").get(assistant.id);
      db.setMessage(assistant.id, { status: stopReason === "cancelled" ? "cancelled" : "done" });

      if (archive) {
        db.addContextItem({
          workspaceId: workspace.id,
          kind: "task_summary",
          content: final?.content || "（Agent 未返回摘要内容）",
        });
        db.setConversationStatus(conversation.id, "archived");
        db.renameConversation(
          conversation.id,
          conversation.title.endsWith("（已归档）") ? conversation.title : `${conversation.title}（已归档）`,
        );
      }

      broadcast(conversation.id, "turn_end", {
        assistantId: assistant.id,
        status: stopReason,
        archive,
      });
    } catch (error) {
      const partial = db.db.prepare("SELECT content FROM messages WHERE id = ?").get(assistant.id);
      db.setMessage(assistant.id, {
        status: "error",
        content: (partial?.content ?? "") + `${partial?.content ? "\n\n" : ""}⚠️ ${error.message}`,
      });
      broadcast(conversation.id, "turn_error", { assistantId: assistant.id, message: error.message });
    } finally {
      streamingMessages.delete(conversation.id);
      turns.delete(conversation.id);
    }
  }

  const routes = [
    ["GET", /^\/api\/fs\/browse$/, async (req) => {
      const url = new URL(req.url, "http://localhost");
      const home = homedir();
      let target = url.searchParams.get("path") || home;
      try {
        target = await realpath(target);
        const info = await stat(target);
        if (!info.isDirectory()) throw new Error("not-directory");
      } catch {
        throw httpError(400, "目录不存在或不可访问");
      }
      const entries = await readdir(target, { withFileTypes: true });
      const directories = entries
        .filter((entry) => {
          if (!entry.isDirectory()) return false;
          if (entry.name.startsWith(".")) return false;
          return true;
        })
        .map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200);
      return json200({
        path: target,
        parent: dirname(target),
        home,
        directories,
      });
    }],
    ["GET", /^\/api\/workspaces$/, async () => json200(db.listWorkspaces())],
    ["POST", /^\/api\/workspaces$/, async (req, _res, body) => {
      if (!body?.path || !body?.name) throw httpError(400, "需要 name 和 path");
      let path;
      try {
        path = await realpath(body.path);
        if (!(await stat(path)).isDirectory()) throw new Error("not-directory");
      } catch {
        throw httpError(400, "path 不存在或不是目录");
      }
      const row = db.addWorkspace({ name: body.name, path });
      return json201(row);
    }],
    ["DELETE", /^\/api\/workspaces\/(?<id>[^/]+)$/, async (_req, _res, _body, { id }) => {
      db.deleteWorkspace(id);
      return json204();
    }],
    ["GET", /^\/api\/workspaces\/(?<id>[^/]+)\/conversations$/, async (_req, _res, _body, { id }) =>
      json200(db.listConversations(id))],
    ["POST", /^\/api\/workspaces\/(?<id>[^/]+)\/conversations$/, async (_req, _res, body, { id }) => {
      if (!db.getWorkspace(id)) throw httpError(404, "工作区不存在");
      if (!body?.title || !body?.agent) throw httpError(400, "需要 title 和 agent");
      return json201(db.addConversation({ workspaceId: id, title: body.title, agent: body.agent }));
    }],
    ["GET", /^\/api\/workspaces\/(?<id>[^/]+)\/context$/, async (_req, _res, _body, { id }) =>
      json200(db.listContextItems(id))],
    ["POST", /^\/api\/workspaces\/(?<id>[^/]+)\/context$/, async (_req, _res, body, { id }) => {
      if (!body?.kind || !body?.content) throw httpError(400, "需要 kind 和 content");
      return json201(db.addContextItem({ workspaceId: id, kind: body.kind, content: body.content, pinned: body.pinned }));
    }],
    ["PATCH", /^\/api\/context\/(?<id>[^/]+)$/, async (_req, _res, body, { id }) => {
      db.updateContextItem(id, body ?? {});
      return json204();
    }],
    ["DELETE", /^\/api\/context\/(?<id>[^/]+)$/, async (_req, _res, _body, { id }) => {
      db.deleteContextItem(id);
      return json204();
    }],
    ["GET", /^\/api\/conversations\/(?<id>[^/]+)$/, async (_req, _res, _body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      let configOptions = [];
      try {
        configOptions = conversation.config_options ? JSON.parse(conversation.config_options) : [];
      } catch {
        configOptions = [];
      }
      return json200({
        conversation: { ...conversation, config_options: configOptions },
        messages: db.listMessages(id),
        events: db.listEvents(id),
      });
    }],
    ["DELETE", /^\/api\/conversations\/(?<id>[^/]+)$/, async (_req, _res, _body, { id }) => {
      await manager.closeSession(id);
      db.deleteConversation(id);
      return json204();
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/messages$/, async (_req, _res, body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      if (!body?.text?.trim()) throw httpError(400, "消息不能为空");
      if (turns.has(id)) throw httpError(409, "该会话正在执行任务");
      runTurn(conversation, body.text.trim()).catch((error) => {
        broadcast(id, "turn_error", { message: error.message });
      });
      return json202({ started: true });
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/cancel$/, async (_req, _res, _body, { id }) => {
      turns.get(id)?.abort();
      await manager.cancel(id);
      return json202({ cancelled: true });
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/agent$/, async (_req, _res, body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      if (!body?.agent) throw httpError(400, "需要 agent");
      if (turns.has(id)) throw httpError(409, "任务执行中不能切换 Agent");
      await manager.switchAgent(conversation, body.agent);
      db.setConversationAgent(id, body.agent);
      broadcast(id, "agent_switched", { agent: body.agent });
      return json200(db.getConversation(id));
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/connect$/, async (_req, _res, _body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      if (turns.has(id)) throw httpError(409, "该会话正在执行任务");
      const workspace = db.getWorkspace(conversation.workspace_id);
      await manager.connect({ ...conversation, workspacePath: workspace.path });
      const updated = db.getConversation(id);
      let configOptions = [];
      try {
        configOptions = updated.config_options ? JSON.parse(updated.config_options) : [];
      } catch {
        configOptions = [];
      }
      return json200({ conversation: { ...updated, config_options: configOptions } });
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/config$/, async (_req, _res, body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      if (!body?.configId || body?.value === undefined) throw httpError(400, "需要 configId 和 value");
      if (turns.has(id)) throw httpError(409, "任务执行中不能切换配置");
      const workspace = db.getWorkspace(conversation.workspace_id);
      const options = await manager.setConfigOption(
        { ...conversation, workspacePath: workspace.path },
        body.configId,
        body.value,
      );
      if (options) {
        db.setConversationConfigOptions(id, options);
      }
      const modelOption = (options ?? []).find(
        (option) => option.type === "select" && (option.category === "model" || option.id === "model"),
      );
      if (modelOption) {
        db.setConversationModel(id, modelOption.currentValue);
      }
      broadcast(id, "config_update", { configOptions: options ?? db.getConversation(id).config_options });
      return json200({ configOptions: options });
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/archive$/, async (_req, _res, _body, { id }) => {
      const conversation = db.getConversation(id);
      if (!conversation) throw httpError(404, "会话不存在");
      if (turns.has(id)) throw httpError(409, "该会话正在执行任务");
      runTurn(conversation, "", { archive: true }).catch((error) => {
        broadcast(id, "turn_error", { message: error.message });
      });
      return json202({ started: true });
    }],
    ["POST", /^\/api\/conversations\/(?<id>[^/]+)\/permissions$/, async (_req, _res, body, { id }) => {
      if (!body?.requestId || !body?.decision) throw httpError(400, "需要 requestId 和 decision");
      const outcome =
        body.decision === "cancelled"
          ? { outcome: "cancelled" }
          : { outcome: "selected", optionId: body.decision };
      const ok = manager.resolvePermission(id, body.requestId, outcome);
      if (!ok) throw httpError(404, "权限请求不存在或已处理");
      return json200({ resolved: true });
    }],
    ["GET", /^\/api\/conversations\/(?<id>[^/]+)\/stream$/, async (req, res, _body, { id }) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write("event: connected\ndata: {}\n\n");
      let set = subscribers.get(id);
      if (!set) {
        set = new Set();
        subscribers.set(id, set);
      }
      set.add(res);
      req.on("close", () => {
        set.delete(res);
        if (set.size === 0) subscribers.delete(id);
      });
      return KEEP_OPEN;
    }],
  ];

  const json200 = (body) => ({ status: 200, body });
  const json201 = (body) => ({ status: 201, body });
  const json202 = (body) => ({ status: 202, body });
  const json204 = () => ({ status: 204, body: null });
  const KEEP_OPEN = Symbol("keep-open");

  // 自动把 DSH desktop profile 的模型提供商同步到 ACP profile，并监听后续变化。
  const modelSync = startModelSync({
    desktopHome: defaultDesktopHome(),
    dshHome: defaultDshHome(),
    onResync: async () => {
      // 配置变化后回收空闲的 Agent 运行时，让下次连接拿到新模型目录
      for (const [conversationId, runtime] of manager.runtimes ?? []) {
        if (!runtime.busy) {
          await runtime.dispose();
          manager.runtimes.delete(conversationId);
        }
      }
    },
  });

  async function serveStatic(req, res, pathname) {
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
          if (result === KEEP_OPEN) return;
          json(res, result.status, result.body);
          return;
        }
        throw httpError(404, "接口不存在");
      }
      if (req.method === "GET") {
        await serveStatic(req, res, url.pathname);
        return;
      }
      throw httpError(405, "方法不允许");
    } catch (error) {
      json(res, error.status ?? 500, { error: error.message });
    }
  });

  return {
    server,
    db,
    manager,
    async close() {
      modelSync.stop();
      await manager.disposeAll();
      server.close();
    },
    listen(port = PORT) {
      return new Promise((resolveListen) => {
        server.listen(port, "127.0.0.1", () => {
          resolveListen(server.address().port);
        });
      });
    },
  };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  const hub = createHubServer();
  const port = await hub.listen();
  console.log(`Agent Context Hub 已启动: http://127.0.0.1:${port}`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, async () => {
      await hub.close();
      process.exit(0);
    });
  }
}
