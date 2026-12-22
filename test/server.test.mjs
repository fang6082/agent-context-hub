import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../src/server.mjs";
import { openDatabase } from "../src/db.mjs";

function fakeManager(calls) {
  return {
    async prompt({ conversation, text, context, attachments }) {
      calls.push({ conversationId: conversation.id, text, context, attachments });
      return { stopReason: "end_turn" };
    },
    async switchAgent() {},
    async cancel() {},
    resolvePermission() { return false; },
    async closeSession() {},
    async disposeAll() {},
  };
}

async function withHub(fn) {
  const calls = [];
  const hub = createHubServer({
    db: openDatabase(":memory:"),
    agentManager: fakeManager(calls),
  });
  const port = await hub.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base, calls, hub);
  } finally {
    await hub.close();
  }
}

async function post(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function get(base, path) {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json() };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("waitFor timed out");
}

test("fs browse API lists directories and rejects invalid paths", async () => {
  await withHub(async (base) => {
    const home = await get(base, "/api/fs/browse");
    assert.equal(home.status, 200);
    assert.ok(Array.isArray(home.body.directories));
    assert.ok(home.body.path.length > 0);
    assert.ok(home.body.directories.every((dir) => !dir.name.startsWith(".")));

    const dir = await realpath(mkdtempSync(join(tmpdir(), "hub-browse-")));
    const sub = await get(base, `/api/fs/browse?path=${encodeURIComponent(dir)}`);
    assert.equal(sub.status, 200);
    assert.equal(sub.body.path, dir);

    const missing = await get(base, "/api/fs/browse?path=/definitely/missing/path");
    assert.equal(missing.status, 400);
  });
});

test("workspace, conversation, context, and turn flow over HTTP", async () => {
  await withHub(async (base, calls, hub) => {
    const dir = mkdtempSync(join(tmpdir(), "hub-ws-"));

    const workspace = await post(base, "/api/workspaces", { name: "demo", path: dir });
    assert.equal(workspace.status, 201);
    const workspaceId = workspace.body.id;

    const badWorkspace = await post(base, "/api/workspaces", { name: "x", path: "/definitely/missing" });
    assert.equal(badWorkspace.status, 400);

    const context = await post(base, `/api/workspaces/${workspaceId}/context`, {
      kind: "constraint",
      content: "不要修改公开 API",
      pinned: true,
    });
    assert.equal(context.status, 201);
    const items = await get(base, `/api/workspaces/${workspaceId}/context`);
    assert.equal(items.body.length, 1);

    const conversation = await post(base, `/api/workspaces/${workspaceId}/conversations`, {
      title: "第一个任务",
      agent: "dsh",
    });
    assert.equal(conversation.status, 201);
    const conversationId = conversation.body.id;

    const message = await post(base, `/api/conversations/${conversationId}/messages`, { text: "你好" });
    assert.equal(message.status, 202);

    await waitFor(() => calls.length === 1);
    assert.ok(calls[0].context.includes("不要修改公开 API"), "first turn carries workspace context");
    assert.ok(calls[0].context.includes("第一个任务"));

    await waitFor(async () => {
      const detail = await get(base, `/api/conversations/${conversationId}`);
      const messages = detail.body.messages;
      return messages.length === 2 && messages[1].status === "done";
    });

    const detail = await get(base, `/api/conversations/${conversationId}`);
    assert.equal(detail.body.messages[0].role, "user");
    assert.equal(detail.body.messages[0].content, "你好");
    assert.equal(detail.body.conversation.needs_context, 0);

    // Second turn must not repeat the context package.
    await post(base, `/api/conversations/${conversationId}/messages`, { text: "继续" });
    await waitFor(() => calls.length === 2);
    assert.equal(calls[1].context, null);

    // Switch agent resets context injection.
    const switched = await post(base, `/api/conversations/${conversationId}/agent`, { agent: "kimi" });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.agent, "kimi");
    assert.equal(switched.body.agent_session_id, null);
    assert.equal(switched.body.needs_context, 1);

    const denied = await post(base, `/api/conversations/${conversationId}/permissions`, {
      requestId: "nope",
      decision: "cancelled",
    });
    assert.equal(denied.status, 404);

    hub.db.deleteConversation(conversationId);
  });
});

test("memory API lists, searches, and fetches collected conversations", async () => {
  const { openMemoryStore } = await import("../src/collect/store.mjs");
  const memoryStore = openMemoryStore(":memory:");
  memoryStore.saveConversation({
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

  const hub = createHubServer({
    db: openDatabase(":memory:"),
    agentManager: fakeManager([]),
    memoryStore,
  });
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

    const watcher = await get(base, "/api/memory/watcher");
    assert.equal(watcher.body.running, false);
  } finally {
    await hub.close();
  }
});

test("attachments can be uploaded, referenced by path, downloaded, and sent with a message", async () => {
  await withHub(async (base, calls, hub) => {
    const dir = mkdtempSync(join(tmpdir(), "hub-attach-"));
    const workspace = await post(base, "/api/workspaces", { name: "attach-demo", path: dir });
    const workspaceId = workspace.body.id;
    const conversation = await post(base, `/api/workspaces/${workspaceId}/conversations`, {
      title: "附件测试",
      agent: "dsh",
    });
    const conversationId = conversation.body.id;

    // 上传一个文本文件（二进制 body + x-file-name）
    const upload = await fetch(`${base}/api/conversations/${conversationId}/attachments`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-file-name": encodeURIComponent("说明.md"),
      },
      body: "hello attachment",
    });
    assert.equal(upload.status, 201);
    const uploaded = await upload.json();
    assert.equal(uploaded.name, "说明.md");
    assert.equal(uploaded.size, 16);

    // 下载内容一致
    const download = await fetch(`${base}/api/attachments/${uploaded.id}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "hello attachment");

    // 路径引用附件
    const localFile = join(dir, "notes.txt");
    await import("node:fs/promises").then((fs) => fs.writeFile(localFile, "from path"));
    const byPath = await post(base, `/api/conversations/${conversationId}/attachments/path`, { path: localFile });
    assert.equal(byPath.status, 201);
    assert.equal(byPath.body.name, "notes.txt");

    const missing = await post(base, `/api/conversations/${conversationId}/attachments/path`, { path: "/no/such/file" });
    assert.equal(missing.status, 400);

    // 带附件发送消息：无文本也允许
    const sent = await post(base, `/api/conversations/${conversationId}/messages`, {
      text: "",
      attachmentIds: [uploaded.id, byPath.body.id],
    });
    assert.equal(sent.status, 202);
    await waitFor(() => calls.length === 1);
    assert.equal(calls[0].attachments.length, 2);
    assert.ok(calls[0].attachments.some((item) => item.name === "说明.md"));

    // 消息详情里带附件元数据
    await waitFor(async () => {
      const detail = await get(base, `/api/conversations/${conversationId}`);
      const userMessage = detail.body.messages.find((m) => m.role === "user");
      return userMessage?.attachmentDetails?.length === 2;
    });
  });
});
