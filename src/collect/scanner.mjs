import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { ADAPTERS } from "./adapters.mjs";
import { decodeDshSessionLog } from "./dsh-zstd.mjs";
import { KIMI_TRANSCRIPTS_ROOT, scanKimiDesktop } from "./kimi.mjs";

const HOME = homedir();

/** 每个来源的根目录与文件发现方式（全部只读） */
export const SOURCES = {
  claude: { root: join(HOME, ".claude", "projects"), kind: "jsonl", suffix: ".jsonl" },
  codex: { root: join(HOME, ".codex", "sessions"), kind: "jsonl", suffix: ".jsonl" },
  cursor: { root: join(HOME, ".cursor", "projects"), kind: "jsonl-transcripts", suffix: ".jsonl" },
  dsh: {
    root: join(HOME, "Library", "Application Support", "dsh-desktop", "harness", "sessions"),
    kind: "zstd",
    suffix: ".jsonl.zstd",
  },
  kimi: { root: KIMI_TRANSCRIPTS_ROOT, kind: "kimi-transcripts", suffix: ".jsonl" },
};

async function walk(dir, suffix, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "subagents" || entry.name.startsWith(".")) continue;
      await walk(full, suffix, out);
    } else if (entry.name.endsWith(suffix)) {
      out.push(full);
    }
  }
  return out;
}

function deriveTitle(messages) {
  const firstUser = messages.find((message) => message.role === "user");
  if (!firstUser) return null;
  const clean = firstUser.content.replaceAll(/\s+/g, " ").trim();
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

function projectOf(app, filePath) {
  const root = SOURCES[app].root;
  const relative = filePath.slice(root.length + 1);
  const first = relative.split("/")[0] ?? "";
  // 目录名是编码后的项目路径，如 -Users-zhu-Documents-xxx
  return first.replaceAll("-", "/").replace(/^\/+/, "/") || first;
}

async function readLines(filePath, kind) {
  const buffer = await readFile(filePath);
  if (kind === "zstd") return decodeDshSessionLog(buffer); // DSH 多帧 zstd
  return buffer.toString("utf8").split("\n").filter(Boolean);
}

/** 解析一个会话文件，返回统一结构；解析不出消息则返回 null */
export async function parseSessionFile(app, filePath) {
  const adapter = ADAPTERS[app];
  const source = SOURCES[app];
  const lines = await readLines(filePath, source.kind);
  const messages = [];
  let startedAt;
  let sourceId = basename(filePath).replace(/\.jsonl(\.zstd)?$/, "");
  let project = projectOf(app, filePath);
  let title = null;

  for (const raw of lines) {
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    // DSH 头部行带权威 id/cwd；Codex 的 session_meta 同理
    if (line.type === "session" && line.id) {
      sourceId = line.id;
      if (line.cwd) project = line.cwd;
      startedAt = toTs(line.createdAt) ?? startedAt;
      continue;
    }
    if (line.type === "session_meta" && line.payload) {
      sourceId = line.payload.session_id ?? line.payload.id ?? sourceId;
      if (line.payload.cwd) project = line.payload.cwd;
      startedAt = toTs(line.payload.timestamp) ?? startedAt;
      continue;
    }
    const message = adapter(line);
    if (message) messages.push(message);
  }

  if (messages.length === 0) return null;
  title = deriveTitle(messages);
  const timestamps = messages.map((message) => message.ts).filter(Number.isFinite);
  return {
    app,
    sourceId,
    title,
    project,
    sourcePath: filePath,
    startedAt: startedAt ?? (timestamps.length ? Math.min(...timestamps) : undefined),
    updatedAt: timestamps.length ? Math.max(...timestamps) : Date.now(),
    messages,
  };
}

function toTs(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * 扫描指定（或全部）来源，幂等写入存储。
 * 以文件 mtime 做增量跳过；返回每个来源采集到的会话数。
 */
export async function scanSources(store, { apps } = {}) {
  const targets = apps?.length ? apps : Object.keys(SOURCES);
  const report = {};
  for (const app of targets) {
    const source = SOURCES[app];
    if (!source || !existsSync(source.root)) {
      report[app] = { scanned: 0, saved: 0, skipped: "not-found" };
      continue;
    }
    // Kimi 转录按天切分同一 session，必须按会话组跨文件合并，走专门采集器
    if (app === "kimi") {
      report[app] = await scanKimiDesktop(store, { root: source.root });
      continue;
    }
    let files = await walk(source.root, source.suffix);
    // Cursor 的对话在 agent-transcripts 子目录
    if (app === "cursor") files = files.filter((file) => file.includes("agent-transcripts"));
    let saved = 0;
    let scanned = 0;
    for (const file of files) {
      const info = await stat(file);
      const previous = store.getScanState(file);
      if (previous && previous.mtime === Math.floor(info.mtimeMs)) continue;
      scanned += 1;
      try {
        const parsed = await parseSessionFile(app, file);
        if (parsed) {
          store.saveConversation(parsed);
          saved += 1;
        }
        store.setScanState(file, 0, Math.floor(info.mtimeMs));
      } catch (error) {
        console.error(`[collect] ${app} 解析失败 ${file}: ${error.message}`);
      }
    }
    report[app] = { scanned, saved, total: files.length };
  }
  return report;
}
