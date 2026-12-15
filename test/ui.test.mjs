import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

const WORKSPACE = { id: "w1", name: "demo", path: "/tmp/demo" };
const CONVERSATION = {
  id: "c1",
  workspace_id: "w1",
  title: "测试会话",
  agent: "dsh",
  status: "active",
  needs_context: 0,
  config_options: [{ id: "model", type: "select", category: "model", name: "Model", currentValue: "m1", options: [{ value: "m1", name: "m1" }] }],
};
const MESSAGES = [
  { id: "m1", conversation_id: "c1", role: "user", content: "你好", status: "done", created_at: "t" },
  { id: "m2", conversation_id: "c1", role: "assistant", content: "你好，有什么可以帮你？", status: "done", created_at: "t" },
];

function makeFetch(log) {
  return async (path) => {
    log.push(path);
    const payload = (() => {
      if (path === "/api/workspaces") return [WORKSPACE];
      if (path === `/api/workspaces/${WORKSPACE.id}/conversations`) return [CONVERSATION];
      if (path === `/api/conversations/${CONVERSATION.id}`) {
        return { conversation: CONVERSATION, messages: MESSAGES, events: [] };
      }
      if (path === `/api/workspaces/${WORKSPACE.id}/context`) return [];
      throw new Error(`unexpected fetch: ${path}`);
    })();
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  };
}

class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.listeners = {};
    setTimeout(() => this.onopen?.(), 0);
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  close() {}
}

let bootCount = 0;

async function boot(url = "http://127.0.0.1:4317/") {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.localStorage = window.localStorage;
  globalThis.location = window.location;
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  const fetchLog = [];
  globalThis.fetch = makeFetch(fetchLog);
  window.fetch = globalThis.fetch;
  globalThis.EventSource = FakeEventSource;
  window.EventSource = FakeEventSource;
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  bootCount += 1;
  await import(`../public/app.js?boot=${bootCount}`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { window, fetchLog };
}

test("deep link ?conversation= opens the conversation directly", async () => {
  const { window } = await boot("http://127.0.0.1:4317/?conversation=c1");
  const { document } = window;
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(document.getElementById("empty-state").hidden, true);
  assert.equal(document.getElementById("messages").hidden, false);
  assert.equal(document.getElementById("composer-wrap").hidden, false);
  assert.equal(document.getElementById("chat-title").textContent, "测试会话");
  assert.equal(document.querySelectorAll("#messages .message").length, 2);
});

test("clicking a conversation shows chat header, messages, and input form", async () => {
  const { window } = await boot();
  const { document } = window;

  // 初始：空状态可见，聊天区隐藏
  assert.equal(document.getElementById("empty-state").hidden, false);
  assert.equal(document.getElementById("messages").hidden, true);
  assert.equal(document.getElementById("composer-wrap").hidden, true);

  // 选择工作区，再点击会话
  document.querySelector("#workspace-list .item").click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  document.querySelector("#conversation-list .item").click();
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(document.getElementById("empty-state").hidden, true, "empty state must hide");
  assert.equal(document.getElementById("chat-header").hidden, false, "chat header must show");
  assert.equal(document.getElementById("messages").hidden, false, "messages must show");
  assert.equal(document.getElementById("composer-wrap").hidden, false, "composer must show");

  const rendered = document.querySelectorAll("#messages .message");
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0].textContent.includes("你好"), true);
  assert.equal(rendered[1].textContent.includes("有什么可以帮你"), true);

  // 模型选择器渲染
  assert.equal(document.querySelectorAll("#config-selects select").length, 1);
});
