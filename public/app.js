import { renderMarkdown } from "./markdown.js";

const $ = (id) => document.getElementById(id);

const memoryState = { app: "", query: "", selected: null };

/* ---------- Theme (浅色 / 深色 / 随系统) ---------- */
const themeMedia = window.matchMedia("(prefers-color-scheme: light)");

function currentTheme() {
  return document.documentElement.dataset.theme || "system";
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("hub-theme", theme);
  for (const button of $("theme-switcher").querySelectorAll("button")) {
    button.classList.toggle("active", button.dataset.themeValue === theme);
  }
}

for (const button of $("theme-switcher").querySelectorAll("button")) {
  button.onclick = () => applyTheme(button.dataset.themeValue);
}
themeMedia.addEventListener("change", () => {
  if (currentTheme() === "system") applyTheme("system");
});
applyTheme(currentTheme());

/* ---------- helpers ---------- */
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

function toast(text, kind = "info", duration = 4000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("toasts").append(el);
  setTimeout(() => el.remove(), duration);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `请求失败 (${response.status})`);
  }
  if (response.status === 204) return null;
  return response.json();
}

function fmtTime(ts) {
  return ts
    ? new Date(ts).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "";
}

/* ---------- 记忆库 ---------- */
async function loadMemoryStats() {
  try {
    const stats = await api("/api/memory/stats");
    $("memory-stats").textContent = `${stats.conversations} 个会话 · ${stats.messages} 条消息`;
  } catch {
    $("memory-stats").textContent = "";
  }
}

async function loadMemoryList() {
  const params = new URLSearchParams();
  if (memoryState.query) params.set("q", memoryState.query);
  if (memoryState.app) params.set("app", memoryState.app);
  const rows = await api(`/api/memory/conversations?${params}`);
  const list = $("memory-list");
  list.innerHTML = "";
  if (!rows.length) {
    const li = document.createElement("li");
    li.className = "browse-empty memory-none";
    li.textContent = memoryState.query ? "没有匹配的记忆" : "记忆库为空，点上方「扫描」采集";
    list.append(li);
    return;
  }
  for (const row of rows) {
    const li = document.createElement("li");
    li.className = "item memory-item" + (memoryState.selected === row.id ? " active" : "");
    li.innerHTML = `<span class="item-body"><span class="name">${escapeHtml(row.title ?? "(无标题)")}</span>
      <span class="sub">[${row.app}] ${row.message_count ?? ""}${row.message_count ? " 条 · " : ""}${fmtTime(row.updated_at ?? row.ts)}</span>
      ${row.snippet ? `<span class="memory-snippet">${escapeHtml(row.snippet)}</span>` : ""}</span>`;
    li.onclick = () => openMemoryConversation(row.id);
    list.append(li);
  }
}

async function openMemoryConversation(id) {
  memoryState.selected = id;
  const data = await api(`/api/memory/conversations/${encodeURIComponent(id)}`);
  $("memory-detail-head").hidden = false;
  $("memory-detail-title").textContent = data.conversation.title ?? "(无标题)";
  $("memory-detail-meta").textContent =
    `[${data.conversation.app}] ${data.conversation.project ?? ""} · ${data.messages.length} 条消息`;
  const box = $("memory-messages");
  box.innerHTML = "";
  for (const message of data.messages) {
    const div = document.createElement("div");
    div.className = `memory-msg ${message.role}`;
    const roleLabel = { user: "你", assistant: "AI", tool: "工具" }[message.role] ?? message.role;
    div.innerHTML = `<div class="memory-msg-role">${roleLabel}<span class="memory-msg-time">${fmtTime(message.ts)}</span></div>`;
    const body = document.createElement("div");
    body.className = "markdown-body";
    body.innerHTML = renderMarkdown(message.content);
    div.append(body);
    box.append(div);
  }
  box.scrollTop = 0;
  await loadMemoryList();
}

let memorySearchTimer = null;
$("memory-search").addEventListener("input", (event) => {
  clearTimeout(memorySearchTimer);
  memorySearchTimer = setTimeout(() => {
    memoryState.query = event.target.value.trim();
    loadMemoryList().catch(() => {});
  }, 300);
});

for (const chip of document.querySelectorAll("#memory-apps .app-chip")) {
  chip.onclick = () => {
    document.querySelectorAll("#memory-apps .app-chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    memoryState.app = chip.dataset.app;
    loadMemoryList().catch(() => {});
  };
}

$("memory-scan").onclick = async () => {
  const button = $("memory-scan");
  button.disabled = true;
  button.textContent = "扫描中…";
  try {
    const report = await api("/api/memory/scan", { method: "POST" });
    const saved = Object.values(report).reduce((sum, r) => sum + (r.saved ?? 0), 0);
    toast(`扫描完成，新入库 ${saved} 个会话`, "ok");
    await Promise.all([loadMemoryList(), loadMemoryStats()]);
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
    button.textContent = "扫描";
  }
};

async function refreshWatcherButton() {
  try {
    const { running } = await api("/api/memory/watcher");
    const button = $("memory-watch-toggle");
    button.textContent = running ? "监听中" : "监听";
    button.classList.toggle("watch-on", running);
  } catch { /* 忽略 */ }
}

$("memory-watch-toggle").onclick = async () => {
  try {
    const { running } = await api("/api/memory/watcher");
    const next = await api("/api/memory/watcher", {
      method: "POST",
      body: { action: running ? "stop" : "start" },
    });
    toast(next.running ? "已开始常驻监听新对话" : "已停止监听", "ok");
    await refreshWatcherButton();
  } catch (error) {
    toast(error.message, "error");
  }
};

await Promise.all([loadMemoryList(), loadMemoryStats(), refreshWatcherButton()]);
