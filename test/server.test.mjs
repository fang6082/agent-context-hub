import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryServer } from "../src/server.mjs";
import { openMemoryStore } from "../src/collect/store.mjs";

async function get(base, path) {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function post(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test("memory server lists, searches, fetches, and reports watcher state", async () => {
  const store = openMemoryStore(":memory:");
  store.saveConversation({
    app: "cursor",
    sourceId: "abc",
    title: "雪景图片生成",
    project: "/tmp/x",
    sourcePath: "/tmp/x/abc.jsonl",
    startedAt: 1,
    updatedAt: 100,
    messages: [
      { role: "user", content: "帮我生成一张雪景的图片", ts: 1 },
      { role: "assistant", content: "好的，已生成冬夜雪景图", ts: 2 },
    ],
  });

  const hub = createMemoryServer({ store, autosync: false });
  const port = await hub.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const stats = await get(base, "/api/memory/stats");
    assert.equal(stats.body.conversations, 1);
    assert.equal(stats.body.messages, 2);

    const list = await get(base, "/api/memory/conversations");
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].title, "雪景图片生成");

    const hits = await get(base, `/api/memory/conversations?q=${encodeURIComponent("雪景")}`);
    assert.ok(hits.body.length >= 1);
    assert.ok(hits.body.every((hit) => hit.id === "cursor:abc"));

    const detail = await get(base, `/api/memory/conversations/${encodeURIComponent("cursor:abc")}`);
    assert.equal(detail.body.messages.length, 2);
    assert.equal(detail.body.messages[0].role, "user");

    const missing = await get(base, `/api/memory/conversations/${encodeURIComponent("cursor:nope")}`);
    assert.equal(missing.status, 404);

    const watcherBefore = await get(base, "/api/memory/watcher");
    assert.equal(watcherBefore.body.running, false);
    const started = await post(base, "/api/memory/watcher", { action: "start" });
    assert.equal(started.body.running, true);
    const stopped = await post(base, "/api/memory/watcher", { action: "stop" });
    assert.equal(stopped.body.running, false);
  } finally {
    await hub.close();
  }
});

test("memory server serves the page and rejects traversal", async () => {
  const hub = createMemoryServer({ store: openMemoryStore(":memory:"), autosync: false });
  const port = await hub.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /记忆库/);

    const traversal = await fetch(`${base}/../package.json`);
    assert.ok([400, 403, 404].includes(traversal.status));
  } finally {
    await hub.close();
  }
});
