import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT,
  project TEXT,
  source_path TEXT NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(app, source_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts INTEGER,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, seq);
CREATE TABLE IF NOT EXISTS scan_state (
  path TEXT PRIMARY KEY,
  marker INTEGER NOT NULL,
  mtime INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content, conversation_id UNINDEXED, role UNINDEXED,
  tokenize = 'trigram'
);
`;

/**
 * 采集库存储：统一模型 + FTS5 全文索引。
 * 只存“采集来的对话”，SQLite 本地文件（默认 data/memory.sqlite）。
 */
export function openMemoryStore(file = process.env.MEMORY_DB ?? resolve(REPO_ROOT, "data", "memory.sqlite")) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);

  const upsertConversation = db.prepare(`
    INSERT INTO conversations (id, app, source_id, title, project, source_path, started_at, updated_at, message_count)
    VALUES (@id, @app, @sourceId, @title, @project, @sourcePath, @startedAt, @updatedAt, @messageCount)
    ON CONFLICT(app, source_id) DO UPDATE SET
      title = COALESCE(excluded.title, conversations.title),
      updated_at = MAX(conversations.updated_at, excluded.updated_at),
      message_count = excluded.message_count,
      source_path = excluded.source_path
  `);
  const deleteMessages = db.prepare("DELETE FROM messages WHERE conversation_id = ?");
  const deleteFts = db.prepare("DELETE FROM messages_fts WHERE conversation_id = ?");
  const insertMessage = db.prepare(
    "INSERT INTO messages (conversation_id, role, content, ts, seq) VALUES (?, ?, ?, ?, ?)",
  );
  const insertFts = db.prepare(
    "INSERT INTO messages_fts (rowid, content, conversation_id, role) VALUES (?, ?, ?, ?)",
  );

  return {
    db,
    /** 幂等写入一个会话的全部消息（重写该会话，适配器输出什么存什么） */
    saveConversation({ app, sourceId, title, project, sourcePath, startedAt, updatedAt, messages }) {
      const id = `${app}:${sourceId}`;
      db.exec("BEGIN");
      try {
        upsertConversation.run({
          id, app, sourceId, title: title ?? null, project: project ?? null,
          sourcePath, startedAt: startedAt ?? null, updatedAt, messageCount: messages.length,
        });
        deleteMessages.run(id);
        deleteFts.run(id);
        messages.forEach((message, index) => {
          const result = insertMessage.run(id, message.role, message.content, message.ts ?? null, index);
          insertFts.run(result.lastInsertRowid, message.content, id, message.role);
        });
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return id;
    },
    getScanState(path) {
      return db.prepare("SELECT * FROM scan_state WHERE path = ?").get(path);
    },
    setScanState(path, marker, mtime) {
      db.prepare(
        "INSERT INTO scan_state (path, marker, mtime) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET marker = excluded.marker, mtime = excluded.mtime",
      ).run(path, marker, mtime);
    },
    search(query, { app, limit = 20 } = {}) {
      const safe = query.replaceAll(/["*]/g, " ").trim();
      if (!safe) return [];
      // trigram 分词要求至少 3 个字符；更短的词走 LIKE 兜底
      if ([...safe].length < 3) {
        const like = `%${safe}%`;
        const whereApp = app ? "AND c.app = ?3" : "";
        const params = app ? [safe, like, app, limit] : [safe, like, limit];
        return db.prepare(`
          SELECT c.id, c.app, c.title, c.project, c.updated_at,
                 substr(m.content, MAX(1, instr(m.content, ?1) - 40), 120) AS snippet,
                 m.role, m.ts
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE m.content LIKE ?2 ${whereApp}
          ORDER BY m.ts DESC LIMIT ?${app ? "4" : "3"}
        `).all(...params);
      }
      const where = app ? "AND c.app = ?" : "";
      const params = app ? [safe, app, limit] : [safe, limit];
      return db.prepare(`
        SELECT c.id, c.app, c.title, c.project, c.updated_at,
               snippet(messages_fts, 0, '…', '…', ' ', 24) AS snippet,
               m.role, m.ts
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        JOIN conversations c ON c.id = messages_fts.conversation_id
        WHERE messages_fts MATCH ? ${where}
        ORDER BY bm25(messages_fts) LIMIT ?
      `).all(...params);
    },
    fetchConversation(id) {
      const conversation = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
      if (!conversation) return null;
      const messages = db
        .prepare("SELECT role, content, ts, seq FROM messages WHERE conversation_id = ? ORDER BY seq")
        .all(id);
      return { conversation, messages };
    },
    recent({ app, limit = 10 } = {}) {
      const where = app ? "WHERE app = ?" : "";
      const params = app ? [app, limit] : [limit];
      return db.prepare(
        `SELECT id, app, title, project, updated_at, message_count FROM conversations ${where} ORDER BY updated_at DESC LIMIT ?`,
      ).all(...params);
    },
    stats() {
      return {
        conversations: db.prepare("SELECT COUNT(*) AS n FROM conversations").get().n,
        messages: db.prepare("SELECT COUNT(*) AS n FROM messages").get().n,
        byApp: db.prepare(
          "SELECT app, COUNT(*) AS conversations, SUM(message_count) AS messages FROM conversations GROUP BY app ORDER BY messages DESC",
        ).all(),
      };
    },
  };
}
