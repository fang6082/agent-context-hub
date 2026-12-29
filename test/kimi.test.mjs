import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ADAPTERS } from "../src/collect/adapters.mjs";
import { openMemoryStore } from "../src/collect/store.mjs";
import { loadKimiConversationMeta, scanKimiDesktop } from "../src/collect/kimi.mjs";

test("kimi adapter keeps user/assistant text and skips tools and task notifications", () => {
  assert.deepEqual(
    ADAPTERS.kimi({
      ts: "2026-12-28T23:36:53.986Z",
      role: "user",
      content: "帮我改一下故障修",
      meta: { sessionId: "conv-a", messageId: "0:user:0", sourceType: "kimi-code:user:text" },
    }),
    { role: "user", content: "帮我改一下故障修", ts: Date.parse("2026-12-28T23:36:53.986Z") },
  );
  assert.equal(
    ADAPTERS.kimi({ ts: "2026-12-28T23:37:00Z", role: "tool", content: "Todo list updated", meta: { sourceType: "kimi-code:assistant:tool-result" } }),
    null,
  );
  assert.equal(
    ADAPTERS.kimi({ ts: "2026-12-28T23:37:00Z", role: "user", content: "<notification id=\"task:1\">done</notification>" }),
    null,
  );
  // 兼容旧的 timestamp 字段格式
  assert.equal(ADAPTERS.kimi({ role: "assistant", content: "好", timestamp: 1700000000000 }).ts, 1700000000000);
});

function writeTranscript(root, day, sessionId, records) {
  const dir = join(root, "days", day);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

function row(ts, role, content, conversationKey, extraMeta = {}) {
  return {
    ts, role, content,
    meta: {
      sessionId: "conv-a",
      conversationKey,
      messageId: `${Math.floor(Date.parse(ts) % 10)}:${role}:0`, // 故意模拟真实数据里重复的 messageId
      sourceType: role === "tool" ? "kimi-code:assistant:tool-result" : `kimi-code:${role}:text`,
      ...extraMeta,
    },
  };
}

test("scanKimiDesktop merges multi-day files, dedupes overlaps, uses sqlite titles, and rescans group on change", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kimi-collect-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const root = join(tmp, "daimon", "agents", "main", "memory", "transcripts");
  const ck = "agent:main:main:conversation:ck-1";
  const day1 = [
    row("2026-12-10T01:00:00Z", "user", "第一天的问题", ck),
    row("2026-12-10T01:01:00Z", "tool", "工具输出", ck),
    row("2026-12-10T01:02:00Z", "assistant", "第一天的回答", ck),
  ];
  const day2 = [
    // 跨天边界重复的一条（ts/role/content 完全相同，但 messageId 规则也相同）
    row("2026-12-10T01:02:00Z", "assistant", "第一天的回答", ck),
    row("2026-12-11T02:00:00Z", "user", "<notification>后台完成</notification>", ck),
    row("2026-12-11T02:05:00Z", "user", "第二天追问", ck),
    row("2026-12-11T02:06:00Z", "assistant", "第二天回答", ck),
  ];
  writeTranscript(root, "2026-12-10", "conv-a", day1);
  writeTranscript(root, "2026-12-11", "conv-a", day2);

  // 造一个最小 conversations.sqlite 提供标题与工作目录
  const dbPath = join(tmp, "conversations.sqlite");
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`CREATE TABLE conversations (
    conversation_key TEXT PRIMARY KEY,
    kernel_session_id TEXT,
    title TEXT,
    workspace_path TEXT,
    created_at_ms INTEGER,
    updated_at_ms INTEGER
  )`);
  rawDb.prepare("INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)")
    .run(ck, "conv-a", "故障修设计讨论", "/Users/zhu/Documents/杭州地铁相关工作", 1, 2);
  rawDb.close();

  const meta = loadKimiConversationMeta({ dbPath });
  const store = openMemoryStore(":memory:");

  const r1 = await scanKimiDesktop(store, { root, meta });
  assert.deepEqual(r1, { scanned: 2, saved: 1, total: 2 });
  assert.equal(store.stats().conversations, 1);
  assert.equal(store.stats().messages, 4); // 1 用户 + 1 AI + 1 追问 + 1 回答，跨天重复和 tool/通知已剔除

  const convId = `kimi:${ck}`;
  const full1 = store.fetchConversation(convId);
  assert.equal(full1.conversation.title, "故障修设计讨论");
  assert.equal(full1.conversation.project, "/Users/zhu/Documents/杭州地铁相关工作");
  assert.deepEqual(full1.messages.map((m) => m.content), ["第一天的问题", "第一天的回答", "第二天追问", "第二天回答"]);

  // 第二次扫描：mtime 未变，整组跳过
  const r2 = await scanKimiDesktop(store, { root, meta });
  assert.deepEqual(r2, { scanned: 0, saved: 0, total: 2 });

  // 只改第二天文件 → 整组重读合并，不能丢第一天的消息
  const f2 = join(root, "days", "2026-12-11", "conv-a.jsonl");
  writeTranscript(root, "2026-12-11", "conv-a", [...day2, row("2026-12-11T03:00:00Z", "assistant", "补充的新回答", ck)]);
  const future = new Date(Date.now() + 10_000);
  utimesSync(f2, future, future);

  const r3 = await scanKimiDesktop(store, { root, meta });
  assert.equal(r3.saved, 1);
  const full3 = store.fetchConversation(convId);
  assert.equal(full3.messages.length, 5);
  assert.equal(full3.messages.at(-1).content, "补充的新回答");
  assert.ok(store.search("第一天的问题", { app: "kimi" }).length > 0, "FTS 索引重写后仍可搜到第一天内容");
});

test("scanKimiDesktop falls back to titles json and derived title when sqlite is unavailable", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "kimi-fallback-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const root = join(tmp, "daimon", "agents", "main", "memory", "transcripts");
  const ck1 = "ck-json-1";
  writeTranscript(root, "2026-12-29", "conv-x", [row("2026-12-29T01:00:00Z", "user", "有 JSON 标题的对话", ck1)]);
  writeTranscript(root, "2026-12-29", "conv-y", [row("2026-12-29T01:00:00Z", "user", "没有配置标题时使用首条用户消息作为标题", "ck-missing")]);
  const titlesPath = join(tmp, "conversation-titles.json");
  writeFileSync(titlesPath, JSON.stringify({ [ck1]: "JSON 标题" }));

  const meta = loadKimiConversationMeta({ dbPath: join(tmp, "missing.sqlite"), titlesPath });
  const store = openMemoryStore(":memory:");
  await scanKimiDesktop(store, { root, meta });

  assert.equal(store.fetchConversation(`kimi:${ck1}`).conversation.title, "JSON 标题");
  assert.equal(store.fetchConversation("kimi:ck-missing").conversation.title, "没有配置标题时使用首条用户消息作为标题");
});
