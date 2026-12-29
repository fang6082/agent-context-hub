import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ADAPTERS } from "./adapters.mjs";

const HOME = homedir();
const KIMI_DESKTOP_SUPPORT = join(HOME, "Library", "Application Support", "kimi-desktop");
const DAIMON_DIR = join(KIMI_DESKTOP_SUPPORT, "daimon-share", "daimon");

/** Kimi Desktop（内置 daimon / kimi-code runtime）的本地 Agent 转录目录 */
export const KIMI_TRANSCRIPTS_ROOT = join(
  DAIMON_DIR, "agents", "main", "memory", "transcripts",
);

async function walkJsonl(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkJsonl(full, out);
    else if (entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out.sort();
}

/**
 * 读取界面会话的标题与工作目录（只读打开，绝不影响 Kimi Desktop 运行）。
 * 优先 conversations.sqlite，失败时退回 kimi-agent/conversation-titles.json。
 */
export function loadKimiConversationMeta({ dbPath, titlesPath } = {}) {
  const byConversationKey = new Map();
  const bySessionId = new Map();

  if (dbPath && existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare(
        "SELECT conversation_key, kernel_session_id, title, workspace_path, created_at_ms, updated_at_ms FROM conversations",
      ).all();
      for (const row of rows) {
        byConversationKey.set(row.conversation_key, row);
        if (row.kernel_session_id) bySessionId.set(row.kernel_session_id, row);
      }
    } catch {
      // 数据库被独占或损坏时忽略，走下面的 JSON 兜底
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  const titlesByKey = new Map();
  if (titlesPath && existsSync(titlesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(titlesPath, "utf8"));
      for (const [key, title] of Object.entries(parsed ?? {})) {
        if (typeof title === "string" && title.trim()) titlesByKey.set(key, title.trim());
      }
    } catch { /* ignore */ }
  }

  return { byConversationKey, bySessionId, titlesByKey };
}

function defaultMetaPaths(root) {
  // root 为 <daimon>/agents/main/memory/transcripts 时，上溯 4 级即 <daimon>
  const daimonDir = resolve(root, "..", "..", "..", "..");
  return {
    dbPath: join(daimonDir, "agents", "main", "sessions", "hosted-logical", "conversations.sqlite"),
    titlesPath: join(dirname(dirname(daimonDir)), "kimi-agent", "conversation-titles.json"),
  };
}

function deriveTitle(messages) {
  const firstUser = messages.find((message) => message.role === "user");
  if (!firstUser) return null;
  const clean = firstUser.content.replaceAll(/\s+/g, " ").trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

/**
 * 采集 Kimi Desktop 的本地 Agent 会话。
 *
 * 为什么按“会话组”而不是单文件采集：
 * 转录按天分目录保存（days/2026-12-10/conv-x.jsonl、days/2026-12-11/conv-x.jsonl），
 * 而 store.saveConversation 会整体重写一个会话的全部消息。若逐文件写入，后一天会覆盖前一天。
 * 因此同一 sessionId（即文件名前缀）的所有日期文件必须合并、排序、去重后一次性写入。
 */
export async function scanKimiDesktop(store, { root = KIMI_TRANSCRIPTS_ROOT, meta } = {}) {
  if (!existsSync(root)) return { scanned: 0, saved: 0, skipped: "not-found" };

  const metaIndex = meta ?? loadKimiConversationMeta(defaultMetaPaths(root));

  const files = await walkJsonl(root);
  // 同一 sessionId（文件名前缀）的文件归为一组
  const groups = new Map();
  for (const file of files) {
    const sessionId = basename(file, ".jsonl");
    if (!groups.has(sessionId)) groups.set(sessionId, []);
    groups.get(sessionId).push(file);
  }

  let scanned = 0;
  let saved = 0;

  for (const [sessionId, groupFiles] of groups) {
    const mtimes = new Map();
    let dirty = false;
    for (const file of groupFiles) {
      const info = await stat(file);
      const mtime = Math.floor(info.mtimeMs);
      mtimes.set(file, mtime);
      const previous = store.getScanState(file);
      if (!previous || previous.mtime !== mtime) dirty = true;
    }
    if (!dirty) continue;

    scanned += groupFiles.length;
    try {
      const parsedLines = [];
      for (const file of groupFiles) {
        const text = await readFile(file, "utf8");
        for (const raw of text.split("\n")) {
          if (!raw.trim()) continue;
          let line;
          try {
            line = JSON.parse(raw);
          } catch {
            continue;
          }
          const message = ADAPTERS.kimi(line);
          if (!message) continue;
          parsedLines.push({
            message,
            conversationKey: line.meta?.conversationKey ?? null,
          });
        }
      }

      // 按 conversationKey 分组（正常一个 sessionId 对应一个；兼容极端情况下一个 session 对应多个界面会话）
      const byConversation = new Map();
      for (const item of parsedLines) {
        const key = item.conversationKey ?? sessionId;
        if (!byConversation.has(key)) byConversation.set(key, []);
        byConversation.get(key).push(item.message);
      }

      for (const [conversationKey, rawMessages] of byConversation) {
        // 排序 + 组内精确去重（ts|role|content），不能用 messageId（它是轮次内序号，会重复）
        const sorted = [...rawMessages].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
        const seen = new Set();
        const messages = [];
        for (const message of sorted) {
          const fingerprint = `${message.ts ?? ""}|${message.role}|${message.content}`;
          if (seen.has(fingerprint)) continue;
          seen.add(fingerprint);
          messages.push(message);
        }
        if (messages.length === 0) continue;

        const row = metaIndex.byConversationKey.get(conversationKey)
          ?? metaIndex.bySessionId.get(sessionId)
          ?? null;
        const timestamps = messages.map((m) => m.ts).filter(Number.isFinite);
        const updatedAt = timestamps.length
          ? Math.max(...timestamps)
          : (row?.updated_at_ms ?? Date.now());
        const finalUpdatedAt = row?.updated_at_ms
          ? Math.min(Math.max(updatedAt, row.updated_at_ms), Date.now() + 60_000)
          : updatedAt;

        store.saveConversation({
          app: "kimi",
          sourceId: conversationKey,
          title: row?.title || metaIndex.titlesByKey.get(conversationKey) || deriveTitle(messages),
          project: row?.workspace_path ?? undefined,
          sourcePath: groupFiles[0],
          startedAt: timestamps.length ? Math.min(...timestamps) : row?.created_at_ms,
          updatedAt: finalUpdatedAt,
          messages,
        });
        saved += 1;
      }

      for (const file of groupFiles) {
        store.setScanState(file, 0, mtimes.get(file));
      }
    } catch (error) {
      console.error(`[collect] kimi 解析失败 ${sessionId}: ${error.message}`);
    }
  }

  return { scanned, saved, total: files.length };
}
