import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_session_id TEXT,
  model TEXT,
  config_options TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  needs_context INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_conversation ON attachments(conversation_id);
CREATE INDEX IF NOT EXISTS idx_conversations_workspace ON conversations(workspace_id);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_context_workspace ON context_items(workspace_id);
CREATE INDEX IF NOT EXISTS idx_events_conversation ON events(conversation_id);
`;

const now = () => new Date().toISOString();

export function openDatabase(file = resolve("data", "hub.sqlite")) {
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // 上次服务中断遗留的 streaming 消息标记为错误，避免界面永远卡在“正在生成”
  db.prepare("UPDATE messages SET status = 'error' WHERE status = 'streaming'").run();
  // 旧库迁移：补充后加的列（已存在则忽略错误）
  for (const column of ["model TEXT", "config_options TEXT"]) {
    try {
      db.exec(`ALTER TABLE conversations ADD COLUMN ${column}`);
    } catch {
      // Column already exists.
    }
  }
  try {
    db.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
  } catch {
    // Column already exists.
  }

  const insertWorkspace = db.prepare(
    "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  );
  const insertConversation = db.prepare(
    "INSERT INTO conversations (id, workspace_id, title, agent, status, needs_context, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 1, ?, ?)",
  );
  const insertMessage = db.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertContext = db.prepare(
    "INSERT INTO context_items (id, workspace_id, kind, content, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (conversation_id, type, payload, created_at) VALUES (?, ?, ?, ?)",
  );

  return {
    db,
    listWorkspaces() {
      return db.prepare("SELECT * FROM workspaces ORDER BY created_at").all();
    },
    getWorkspace(id) {
      return db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id);
    },
    addWorkspace({ name, path }) {
      const ts = now();
      const row = { id: randomUUID(), name, path, created_at: ts, updated_at: ts };
      insertWorkspace.run(row.id, row.name, row.path, ts, ts);
      return row;
    },
    deleteWorkspace(id) {
      db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
    },
    listConversations(workspaceId) {
      return db
        .prepare("SELECT * FROM conversations WHERE workspace_id = ? ORDER BY updated_at DESC")
        .all(workspaceId);
    },
    getConversation(id) {
      return db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
    },
    addConversation({ workspaceId, title, agent }) {
      const ts = now();
      const row = {
        id: randomUUID(),
        workspace_id: workspaceId,
        title,
        agent,
        agent_session_id: null,
        status: "active",
        created_at: ts,
        updated_at: ts,
      };
      insertConversation.run(row.id, row.workspace_id, row.title, row.agent, ts, ts);
      return row;
    },
    setConversationAgent(id, agent) {
      db.prepare(
        "UPDATE conversations SET agent = ?, agent_session_id = NULL, needs_context = 1, updated_at = ? WHERE id = ?",
      ).run(agent, now(), id);
    },
    setAgentSessionId(id, agentSessionId) {
      db.prepare("UPDATE conversations SET agent_session_id = ? WHERE id = ?").run(agentSessionId, id);
    },
    setConversationConfigOptions(id, options) {
      db.prepare("UPDATE conversations SET config_options = ? WHERE id = ?").run(
        options ? JSON.stringify(options) : null,
        id,
      );
    },
    mergeConversationConfigOption(id, option) {
      const row = db.prepare("SELECT config_options FROM conversations WHERE id = ?").get(id);
      let options = [];
      try {
        options = row?.config_options ? JSON.parse(row.config_options) : [];
      } catch {
        options = [];
      }
      const index = options.findIndex((existing) => existing.id === option.id);
      if (index >= 0) {
        options[index] = option;
      } else {
        options.push(option);
      }
      db.prepare("UPDATE conversations SET config_options = ? WHERE id = ?").run(JSON.stringify(options), id);
    },
    setConversationModel(id, model) {
      db.prepare("UPDATE conversations SET model = ? WHERE id = ?").run(model, id);
    },
    setConversationStatus(id, status) {
      db.prepare("UPDATE conversations SET status = ?, updated_at = ? WHERE id = ?").run(status, now(), id);
    },
    clearNeedsContext(id) {
      db.prepare("UPDATE conversations SET needs_context = 0 WHERE id = ?").run(id);
    },
    renameConversation(id, title) {
      db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(title, now(), id);
    },
    deleteConversation(id) {
      db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    },
    listMessages(conversationId) {
      return db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid")
        .all(conversationId);
    },
    addMessage({ conversationId, role, content = "", status = "done", attachments = null }) {
      const row = { id: randomUUID(), conversation_id: conversationId, role, content, status, created_at: now() };
      insertMessage.run(row.id, row.conversation_id, row.role, row.content, row.status, row.created_at);
      if (attachments) {
        db.prepare("UPDATE messages SET attachments = ? WHERE id = ?").run(JSON.stringify(attachments), row.id);
        row.attachments = JSON.stringify(attachments);
      }
      return row;
    },
    addAttachment({ conversationId, name, path, mimeType, size }) {
      const row = {
        id: randomUUID(),
        conversation_id: conversationId,
        name,
        path,
        mime_type: mimeType,
        size,
        created_at: now(),
      };
      db.prepare(
        "INSERT INTO attachments (id, conversation_id, name, path, mime_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(row.id, row.conversation_id, row.name, row.path, row.mime_type, row.size, row.created_at);
      return row;
    },
    getAttachment(id) {
      return db.prepare("SELECT * FROM attachments WHERE id = ?").get(id);
    },
    listAttachments(ids) {
      if (!ids?.length) return [];
      const marks = ids.map(() => "?").join(",");
      return db.prepare(`SELECT * FROM attachments WHERE id IN (${marks})`).all(...ids);
    },
    appendMessageContent(id, chunk) {
      db.prepare("UPDATE messages SET content = content || ? WHERE id = ?").run(chunk, id);
    },
    setMessage(id, { content, status }) {
      if (content !== undefined) {
        db.prepare("UPDATE messages SET content = ? WHERE id = ?").run(content, id);
      }
      if (status !== undefined) {
        db.prepare("UPDATE messages SET status = ? WHERE id = ?").run(status, id);
      }
    },
    listContextItems(workspaceId) {
      return db
        .prepare("SELECT * FROM context_items WHERE workspace_id = ? ORDER BY pinned DESC, created_at DESC")
        .all(workspaceId);
    },
    addContextItem({ workspaceId, kind, content, pinned = false }) {
      const ts = now();
      const row = { id: randomUUID(), workspace_id: workspaceId, kind, content, pinned: pinned ? 1 : 0, created_at: ts, updated_at: ts };
      insertContext.run(row.id, row.workspace_id, row.kind, row.content, row.pinned, ts, ts);
      return row;
    },
    updateContextItem(id, { content, pinned }) {
      if (content !== undefined) {
        db.prepare("UPDATE context_items SET content = ?, updated_at = ? WHERE id = ?").run(content, now(), id);
      }
      if (pinned !== undefined) {
        db.prepare("UPDATE context_items SET pinned = ?, updated_at = ? WHERE id = ?").run(pinned ? 1 : 0, now(), id);
      }
    },
    deleteContextItem(id) {
      db.prepare("DELETE FROM context_items WHERE id = ?").run(id);
    },
    addEvent({ conversationId, type, payload }) {
      insertEvent.run(conversationId, type, JSON.stringify(payload), now());
    },
    listEvents(conversationId, limit = 200) {
      return db
        .prepare("SELECT * FROM events WHERE conversation_id = ? ORDER BY id DESC LIMIT ?")
        .all(conversationId, limit)
        .map((row) => ({ ...row, payload: JSON.parse(row.payload) }))
        .reverse();
    },
  };
}
