#!/usr/bin/env node
/**
 * 极简 MCP Server（stdio, JSON-RPC）：把记忆库暴露给所有支持 MCP 的 AI 工具。
 * 工具：memory_search / memory_fetch / memory_recent
 */
import { createInterface } from "node:readline";
import { openMemoryStore } from "./collect/store.mjs";

const store = openMemoryStore(process.env.MEMORY_DB);

const TOOLS = [
  {
    name: "memory_search",
    description: "跨所有 AI 工具搜索历史对话记忆（Claude Code、Codex、Cursor、DSH、Kimi 等）。用于找回之前聊过的内容、方案、决定。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词" },
        app: { type: "string", description: "可选：限定来源（claude/codex/cursor/dsh/kimi）" },
        limit: { type: "number", description: "最多返回几条，默认 10" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_fetch",
    description: "读取一段历史对话的完整内容。参数 id 来自 memory_search 或 memory_recent 的结果。",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "会话 id，如 claude:e0ab55b0-..." } },
      required: ["id"],
    },
  },
  {
    name: "memory_recent",
    description: "列出最近在各 AI 中进行的对话，用于了解用户最近在做什么。",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "可选：限定来源" },
        limit: { type: "number", description: "默认 10" },
      },
    },
  },
];

function text(text) {
  return { content: [{ type: "text", text }] };
}

function callTool(name, args) {
  if (name === "memory_search") {
    const rows = store.search(String(args.query ?? ""), { app: args.app, limit: args.limit ?? 10 });
    if (!rows.length) return text("没有找到相关记忆。");
    return text(rows.map((row) =>
      `[${row.app}] ${row.title ?? "(无标题)"}\nid: ${row.id}\n时间: ${row.ts ? new Date(row.ts).toLocaleString("zh-CN") : "-"}\n摘要: ${row.snippet}`,
    ).join("\n\n"));
  }
  if (name === "memory_fetch") {
    const data = store.fetchConversation(String(args.id ?? ""));
    if (!data) return text("找不到该会话。请先用 memory_search 或 memory_recent 获取 id。");
    const lines = data.messages.map((message) => {
      const role = message.role === "user" ? "用户" : "AI";
      return `【${role}】${message.content}`;
    });
    return text(`# ${data.conversation.title ?? data.conversation.id}\n来源: ${data.conversation.app} · ${data.conversation.project ?? "-"}\n\n${lines.join("\n\n")}`);
  }
  if (name === "memory_recent") {
    const rows = store.recent({ app: args.app, limit: args.limit ?? 10 });
    if (!rows.length) return text("记忆库为空。先运行采集：npm run memory:scan");
    return text(rows.map((row) =>
      `[${row.app}] ${row.title ?? "(无标题)"} · ${row.message_count} 条消息\nid: ${row.id} · ${new Date(row.updated_at).toLocaleString("zh-CN")}`,
    ).join("\n\n"));
  }
  throw Object.assign(new Error(`unknown tool: ${name}`), { code: -32602 });
}

const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

rl.on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = frame;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-context-hub-memory", version: "0.1.0" },
        },
      });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      send({ jsonrpc: "2.0", id, result: callTool(params?.name, params?.arguments ?? {}) });
    } else if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    }
    // notifications（如 notifications/initialized）无 id，不回包
  } catch (error) {
    if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: error.code ?? -32603, message: error.message } });
    }
  }
});
