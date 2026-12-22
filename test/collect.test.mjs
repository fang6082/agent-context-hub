import test from "node:test";
import assert from "node:assert/strict";
import { ADAPTERS } from "../src/collect/adapters.mjs";
import { openMemoryStore } from "../src/collect/store.mjs";

test("claude adapter extracts user/assistant messages and skips sidechains", () => {
  assert.deepEqual(
    ADAPTERS.claude({ type: "user", message: { role: "user", content: "你好" }, timestamp: "2026-04-10T06:20:27.759Z" }),
    { role: "user", content: "你好", ts: Date.parse("2026-04-10T06:20:27.759Z") },
  );
  const assistant = ADAPTERS.claude({
    type: "assistant",
    message: { content: [{ type: "text", text: "回复" }, { type: "tool_use", name: "Bash" }] },
  });
  assert.match(assistant.content, /回复/);
  assert.match(assistant.content, /\[工具调用\] Bash/);
  assert.equal(ADAPTERS.claude({ type: "assistant", isSidechain: true, message: { content: "x" } }), null);
  assert.equal(ADAPTERS.claude({ type: "queue-operation" }), null);
});

test("codex adapter handles response_item messages and session_meta", () => {
  const msg = ADAPTERS.codex({
    type: "response_item",
    timestamp: "2026-11-04T02:36:48Z",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "修个 bug" }] },
  });
  assert.equal(msg.role, "user");
  assert.equal(msg.content, "修个 bug");
  assert.equal(ADAPTERS.codex({ type: "session_meta", payload: {} }), null);
});

test("cursor adapter reads transcript message blocks", () => {
  const msg = ADAPTERS.cursor({ role: "user", message: { content: [{ type: "text", text: "看文件" }] } });
  assert.deepEqual(msg, { role: "user", content: "看文件", ts: undefined });
});

test("store saves idempotently and full-text search works", () => {
  const store = openMemoryStore(":memory:");
  const base = {
    app: "claude",
    sourceId: "s1",
    title: "测试",
    project: "/tmp/x",
    sourcePath: "/tmp/x/s1.jsonl",
    startedAt: 1,
    updatedAt: 2,
    messages: [
      { role: "user", content: "杭州地铁的数据看板怎么做", ts: 1 },
      { role: "assistant", content: "可以用 ECharts 做线路图", ts: 2 },
    ],
  };
  store.saveConversation(base);
  store.saveConversation({ ...base, title: "测试（改）" });
  assert.equal(store.stats().conversations, 1);
  assert.equal(store.stats().messages, 2);

  const hits = store.search("杭州地铁");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "claude:s1");
  assert.match(hits[0].snippet, /杭州地铁/);

  const full = store.fetchConversation("claude:s1");
  assert.equal(full.messages.length, 2);
  assert.equal(full.conversation.title, "测试（改）");
});

test("store search tolerates special characters", () => {
  const store = openMemoryStore(":memory:");
  store.saveConversation({
    app: "dsh", sourceId: "s9", title: "t", project: "/x", sourcePath: "/x", startedAt: 1, updatedAt: 1,
    messages: [{ role: "user", content: "hello", ts: 1 }],
  });
  assert.doesNotThrow(() => store.search('"带引号*的"'));
});
