import { renderMarkdown } from "./markdown.js";

const $ = (id) => document.getElementById(id);

const state = {
  workspace: null,
  conversation: null,
  eventSource: null,
  turnActive: false,
  workspaces: [],
  paletteIndex: 0,
  paletteItems: [],
  pendingAttachments: [],
  uploading: 0,
};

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

function effectiveTheme() {
  const theme = currentTheme();
  if (theme !== "system") return theme;
  return themeMedia.matches ? "light" : "dark";
}

for (const button of $("theme-switcher").querySelectorAll("button")) {
  button.onclick = () => applyTheme(button.dataset.themeValue);
}
themeMedia.addEventListener("change", () => {
  if (currentTheme() === "system") applyTheme("system");
});
applyTheme(currentTheme());

/* ---------- API ---------- */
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

/* ---------- UI helpers ---------- */
function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

function agentLabel(agent) {
  return { dsh: "DSH", kimi: "KIMI" }[agent] ?? agent.toUpperCase();
}

function toast(text, kind = "info", duration = 4000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("toasts").append(el);
  setTimeout(() => el.remove(), duration);
}

function confirmDialog(text) {
  return new Promise((resolve) => {
    const dialog = $("confirm-dialog");
    $("confirm-text").textContent = text;
    $("confirm-ok").onclick = () => { dialog.close(); resolve(true); };
    $("confirm-cancel").onclick = () => { dialog.close(); resolve(false); };
    dialog.onclose = () => resolve(false);
    dialog.showModal();
  });
}

function setSseStatus(online) {
  const el = $("sse-status");
  el.className = online ? "status-online" : "status-offline";
  el.textContent = online ? " 已连接" : " 未连接";
}

/* ---------- Workspaces ---------- */
async function loadWorkspaces() {
  state.workspaces = await api("/api/workspaces");
  const list = $("workspace-list");
  list.innerHTML = "";
  for (const workspace of state.workspaces) {
    const li = document.createElement("li");
    li.className = "item" + (state.workspace?.id === workspace.id ? " active" : "");
    li.innerHTML = `<span class="item-icon">⬡</span><span class="item-body"><span class="name">${escapeHtml(workspace.name)}</span><span class="sub">${escapeHtml(workspace.path)}</span></span>`;
    li.onclick = () => selectWorkspace(workspace);
    li.append(deleteButton(async () => {
      if (!(await confirmDialog(`删除工作区「${workspace.name}」？其中的所有会话和上下文也会一并删除。`))) return;
      await api(`/api/workspaces/${workspace.id}`, { method: "DELETE" });
      if (state.workspace?.id === workspace.id) {
        state.workspace = null;
        state.conversation = null;
        closeStream();
        renderChat(null);
        $("status-agent").textContent = "";
        $("context-panel").hidden = true;
      }
      await Promise.all([loadWorkspaces(), loadConversations()]);
      toast("工作区已删除", "ok");
    }));
    list.append(li);
  }
}

async function selectWorkspace(workspace) {
  state.workspace = workspace;
  state.conversation = null;
  closeStream();
  renderChat(null);
  $("status-agent").textContent = "";
  await Promise.all([loadWorkspaces(), loadConversations(), loadContextPanel()]);
}

/* ---------- Conversations ---------- */
async function loadConversations() {
  const list = $("conversation-list");
  list.innerHTML = "";
  $("conversation-add").hidden = !state.workspace;
  $("context-toggle").hidden = !state.workspace;
  if (!state.workspace) return;
  const conversations = await api(`/api/workspaces/${state.workspace.id}/conversations`);
  for (const conversation of conversations) {
    const li = document.createElement("li");
    li.className = "item" + (state.conversation?.id === conversation.id ? " active" : "");
    li.innerHTML = `<span class="item-icon">◈</span><span class="item-body"><span class="name">${escapeHtml(conversation.title)}</span><span class="sub">${agentLabel(conversation.agent)} · ${conversation.status.toUpperCase()}</span></span>`;
    li.onclick = () => selectConversation(conversation.id);
    li.append(deleteButton(async () => {
      if (!(await confirmDialog(`删除会话「${conversation.title}」？消息记录将一并删除。`))) return;
      await api(`/api/conversations/${conversation.id}`, { method: "DELETE" });
      if (state.conversation?.id === conversation.id) {
        state.conversation = null;
        closeStream();
        renderChat(null);
        $("status-agent").textContent = "";
      }
      await loadConversations();
      toast("会话已删除", "ok");
    }));
    list.append(li);
  }
}

function deleteButton(onDelete) {
  const button = document.createElement("button");
  button.className = "item-delete";
  button.textContent = "✕";
  button.title = "删除";
  button.onclick = async (event) => {
    event.stopPropagation();
    try {
      await onDelete();
    } catch (error) {
      toast(error.message, "error");
    }
  };
  return button;
}

async function selectConversation(id) {
  const data = await api(`/api/conversations/${id}`);
  state.conversation = data.conversation;
  state.pendingAttachments = [];
  renderAttachmentStrip();
  $("status-agent").textContent = `${agentLabel(data.conversation.agent)} · ${data.conversation.id.slice(0, 8)}`;
  renderChat(data);
  await loadConversations();
  openStream(id);
  // 打开会话即建立 Agent 连接，让模型等配置选择器立即可用
  if (!Array.isArray(data.conversation.config_options) || data.conversation.config_options.length === 0) {
    try {
      const connected = await api(`/api/conversations/${id}/connect`, { method: "POST" });
      state.conversation = connected.conversation;
      renderConfigSelects(connected.conversation);
    } catch (error) {
      toast(error.message, "error", 6000);
    }
  }
}

/* ---------- Chat rendering ---------- */
function renderChat(data) {
  const has = Boolean(data);
  $("chat-header").hidden = !has;
  $("messages").hidden = !has;
  $("composer-wrap").hidden = !has;
  $("empty-state").hidden = has;
  if (!has) return;

  $("chat-title").textContent = data.conversation.title;
  $("chat-agent").textContent = agentLabel(data.conversation.agent);
  $("agent-switch").value = data.conversation.agent;
  renderConfigSelects(data.conversation);

  const box = $("messages");
  box.innerHTML = "";
  for (const message of data.messages) box.append(renderMessage(message));
  scrollBottom();
}

/* ---------- Model / config selectors ---------- */
function flattenConfigOptions(option) {
  const flat = [];
  for (const entry of option.options ?? []) {
    if (entry && Array.isArray(entry.options)) {
      flat.push(...entry.options);
    } else if (entry) {
      flat.push(entry);
    }
  }
  return flat;
}

function renderConfigSelects(conversation) {
  const box = $("config-selects");
  box.innerHTML = "";
  const options = Array.isArray(conversation.config_options) ? conversation.config_options : [];
  for (const option of options) {
    if (option.type !== "select") continue;
    const values = flattenConfigOptions(option);
    if (values.length === 0) continue;
    const select = document.createElement("select");
    select.className = "config-select";
    select.title = option.description || option.name;
    for (const value of values) {
      const opt = document.createElement("option");
      opt.value = value.value;
      opt.textContent = value.name ?? value.value;
      select.append(opt);
    }
    select.value = option.currentValue;
    select.onchange = () => changeConfigOption(conversation.id, option.id, select.value, option.name);
    box.append(select);
  }
}

async function changeConfigOption(conversationId, configId, value, label) {
  try {
    await api(`/api/conversations/${conversationId}/config`, {
      method: "POST",
      body: { configId, value },
    });
    toast(`${label ?? "配置"}已切换`, "ok");
  } catch (error) {
    toast(error.message, "error");
    await refreshMessages();
  }
}

function renderMessage(message) {
  const div = document.createElement("div");
  div.className = `message ${message.role}${message.status === "error" ? " error" : ""}${message.status === "streaming" ? " streaming" : ""}`;
  div.dataset.id = message.id;

  const content = document.createElement("div");
  content.className = "message-body";
  div.append(content);
  setMessageContent(div, message.content || "");

  const attachments = message.attachmentDetails ?? [];
  if (attachments.length) {
    div.append(renderAttachmentList(attachments));
  }

  if (message.status && message.status !== "done" && message.status !== "streaming") {
    const status = document.createElement("span");
    status.className = "status";
    status.textContent = { cancelled: "■ 已停止", error: "✕ 出错" }[message.status] ?? message.status;
    div.append(status);
  }
  return div;
}

function setMessageContent(messageEl, text) {
  const body = messageEl.querySelector(".message-body");
  if (!body) return;
  body.classList.add("markdown-body");
  body.innerHTML = renderMarkdown(text);
}

function renderAttachmentList(attachments) {
  const wrap = document.createElement("div");
  wrap.className = "attachment-list";
  for (const attachment of attachments) {
    const isImage = attachment.mime_type?.startsWith("image/");
    if (isImage) {
      const link = document.createElement("a");
      link.href = `/api/attachments/${attachment.id}`;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.className = "attachment-thumb";
      const img = document.createElement("img");
      img.src = `/api/attachments/${attachment.id}`;
      img.alt = attachment.name;
      img.loading = "lazy";
      link.append(img);
      wrap.append(link);
    } else {
      const link = document.createElement("a");
      link.className = "attachment-chip";
      link.href = `/api/attachments/${attachment.id}`;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.innerHTML = `<span class="file-icon">▤</span><span class="file-name">${escapeHtml(attachment.name)}</span><span class="file-size">${formatSize(attachment.size)}</span>`;
      wrap.append(link);
    }
  }
  return wrap;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function scrollBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
}

function setTurnUi() {
  $("send-button").disabled = state.turnActive || state.uploading > 0;
  $("cancel-button").hidden = !state.turnActive;
}

function appendChip(text, warn = false) {
  const chip = document.createElement("div");
  chip.className = "event-chip" + (warn ? " warn" : "");
  chip.textContent = text;
  $("messages").append(chip);
  scrollBottom();
}

/* ---------- Attachments ---------- */
async function uploadFile(file) {
  if (!state.conversation) {
    toast("请先打开一个会话", "error");
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    toast(`${file.name} 超过 25MB 上限`, "error");
    return;
  }
  state.uploading += 1;
  setTurnUi();
  const placeholder = { id: `pending-${Date.now()}-${Math.random()}`, name: file.name, pending: true, size: file.size };
  state.pendingAttachments.push(placeholder);
  renderAttachmentStrip();
  try {
    const response = await fetch(`/api/conversations/${state.conversation.id}/attachments`, {
      method: "POST",
      headers: {
        "content-type": file.type || "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
      },
      body: file,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `上传失败 (${response.status})`);
    }
    const row = await response.json();
    state.pendingAttachments = state.pendingAttachments.filter((item) => item.id !== placeholder.id);
    state.pendingAttachments.push(row);
    renderAttachmentStrip();
  } catch (error) {
    state.pendingAttachments = state.pendingAttachments.filter((item) => item.id !== placeholder.id);
    renderAttachmentStrip();
    toast(error.message, "error");
  } finally {
    state.uploading -= 1;
    setTurnUi();
  }
}

async function addPathAttachment(path) {
  if (!state.conversation) {
    toast("请先打开一个会话", "error");
    return;
  }
  try {
    const row = await api(`/api/conversations/${state.conversation.id}/attachments/path`, {
      method: "POST",
      body: { path },
    });
    state.pendingAttachments.push(row);
    renderAttachmentStrip();
    toast("已添加路径引用", "ok");
  } catch (error) {
    toast(error.message, "error");
  }
}

function renderAttachmentStrip() {
  const strip = $("attachment-strip");
  const items = state.pendingAttachments;
  strip.innerHTML = "";
  strip.hidden = items.length === 0;
  for (const item of items) {
    const chip = document.createElement("div");
    chip.className = "pending-attachment" + (item.pending ? " pending" : "");
    const isImage = item.mime_type?.startsWith("image/");
    if (isImage && !item.pending) {
      chip.innerHTML = `<img src="/api/attachments/${item.id}" alt="">`;
    } else {
      chip.innerHTML = `<span class="file-icon">▤</span>`;
    }
    const label = document.createElement("span");
    label.className = "pending-name";
    label.textContent = item.name;
    chip.append(label);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pending-remove";
    remove.textContent = "✕";
    remove.title = "移除";
    remove.onclick = () => {
      state.pendingAttachments = state.pendingAttachments.filter((other) => other.id !== item.id);
      renderAttachmentStrip();
      setTurnUi();
    };
    chip.append(remove);
    strip.append(chip);
  }
}

/* ---------- SSE stream ---------- */
function openStream(conversationId) {
  closeStream();
  const source = new EventSource(`/api/conversations/${conversationId}/stream`);
  state.eventSource = source;
  source.onopen = () => setSseStatus(true);
  source.onerror = () => setSseStatus(false);

  source.addEventListener("turn_start", (event) => {
    const data = JSON.parse(event.data);
    state.turnActive = true;
    state.currentAssistantId = data.assistantId;
    state.streamBuffer = "";
    state.streamImages = [];
    setTurnUi();
    if (data.userMessage) $("messages").append(renderMessage(data.userMessage));
    $("messages").append(renderMessage({
      id: data.assistantId,
      role: data.archive ? "summary" : "assistant",
      content: "",
      status: "streaming",
    }));
    renderAttachmentStrip();
    scrollBottom();
  });

  source.addEventListener("session_update", (event) => {
    const update = JSON.parse(event.data);
    const messageEl = document.querySelector(`.message[data-id="${state.currentAssistantId}"]`);

    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content?.type === "text") {
        state.streamBuffer += update.content.text;
        if (messageEl) {
          setMessageContent(messageEl, state.streamBuffer);
          scrollBottom();
        }
        return;
      }
      if (update.content?.type === "image" && messageEl) {
        const img = document.createElement("img");
        img.className = "md-image";
        img.src = `data:${update.content.mimeType};base64,${update.content.data}`;
        img.alt = "Agent 图片";
        messageEl.append(img);
        scrollBottom();
        return;
      }
      return;
    }
    appendChip(describeUpdate(update));
  });

  source.addEventListener("turn_end", async () => {
    state.turnActive = false;
    setTurnUi();
    await refreshMessages();
    await loadConversations();
  });

  source.addEventListener("turn_error", async (event) => {
    state.turnActive = false;
    setTurnUi();
    const data = JSON.parse(event.data);
    toast(data.message, "error", 7000);
    await refreshMessages();
  });

  source.addEventListener("permission_request", (event) => {
    showPermissionDialog(state.conversation.id, JSON.parse(event.data));
  });

  source.addEventListener("config_update", async () => {
    const data = await api(`/api/conversations/${state.conversation.id}`);
    state.conversation = data.conversation;
    renderConfigSelects(data.conversation);
  });

  source.addEventListener("agent_exit", (event) => {
    const data = JSON.parse(event.data);
    toast(`Agent 进程已退出（code: ${data.code ?? "?"}），下次发送时自动重启`, "error", 6000);
  });
}

function closeStream() {
  state.eventSource?.close();
  state.eventSource = null;
  state.turnActive = false;
  setTurnUi();
  setSseStatus(false);
}

function describeUpdate(update) {
  const kind = update.sessionUpdate;
  if (kind === "tool_call") return `⚙ ${update.title ?? update.toolCallId ?? "tool"}`;
  if (kind === "tool_call_update") return `⚙ ${update.status ?? "update"}`;
  if (kind === "plan") return "▤ 计划更新";
  return kind ?? "update";
}

async function refreshMessages() {
  if (!state.conversation) return;
  const data = await api(`/api/conversations/${state.conversation.id}`);
  state.conversation = data.conversation;
  renderChat(data);
}

/* ---------- Permission dialog ---------- */
function showPermissionDialog(conversationId, request) {
  const dialog = $("permission-dialog");
  $("permission-title").textContent = request.toolCall?.title ?? "Agent 请求权限";
  $("permission-detail").textContent = JSON.stringify(request.toolCall?.rawInput ?? request.toolCall, null, 2);
  const box = $("permission-options");
  box.innerHTML = "";
  const decide = async (decision) => {
    dialog.close();
    await api(`/api/conversations/${conversationId}/permissions`, {
      method: "POST",
      body: { requestId: request.requestId, decision },
    }).catch((error) => toast(error.message, "error"));
  };
  for (const option of request.options ?? []) {
    const button = document.createElement("button");
    button.textContent = option.name ?? option.optionId;
    button.onclick = () => decide(option.optionId);
    box.append(button);
  }
  const cancel = document.createElement("button");
  cancel.className = "cancel";
  cancel.textContent = "拒绝";
  cancel.onclick = () => decide("cancelled");
  box.append(cancel);
  dialog.showModal();
}

/* ---------- Context panel ---------- */
async function loadContextPanel() {
  if (!state.workspace) {
    $("context-panel").hidden = true;
    return;
  }
  const items = await api(`/api/workspaces/${state.workspace.id}/context`);
  const list = $("context-list");
  list.innerHTML = "";
  const kindLabel = { workspace_summary: "简介", constraint: "约束", decision: "决定", task_summary: "摘要" };
  for (const item of items) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="kind">[${kindLabel[item.kind] ?? item.kind}]</span>${item.pinned ? '<span class="pinned">★</span>' : ""}${escapeHtml(item.content.slice(0, 140))}`;
    const del = document.createElement("button");
    del.textContent = "✕";
    del.onclick = async (event) => {
      event.stopPropagation();
      await api(`/api/context/${item.id}`, { method: "DELETE" });
      await loadContextPanel();
    };
    li.append(del);
    list.append(li);
  }
}

/* ---------- Command palette (⌘K) ---------- */
function openPalette() {
  const dialog = $("palette-dialog");
  $("palette-input").value = "";
  renderPalette("");
  dialog.showModal();
  $("palette-input").focus();
}

function renderPalette(filter) {
  const list = $("palette-list");
  list.innerHTML = "";
  const items = [];
  for (const workspace of state.workspaces) {
    if (match(workspace.name + workspace.path, filter)) {
      items.push({ type: "workspace", label: workspace.name, sub: workspace.path, run: () => selectWorkspace(workspace) });
    }
  }
  if (state.workspace) {
    for (const li of $("conversation-list").children) {
      const name = li.querySelector(".name")?.textContent ?? "";
      if (match(name, filter)) {
        items.push({ type: "conversation", label: name, sub: "会话", run: () => li.click() });
      }
    }
  }
  state.paletteItems = items.slice(0, 12);
  state.paletteIndex = 0;
  state.paletteItems.forEach((item, index) => {
    const li = document.createElement("li");
    li.innerHTML = `<div>${escapeHtml(item.label)}</div><div class="p-sub">${item.type === "workspace" ? "工作区" : "会话"} · ${escapeHtml(item.sub)}</div>`;
    if (index === 0) li.classList.add("selected");
    li.onclick = () => {
      $("palette-dialog").close();
      item.run();
    };
    list.append(li);
  });
}

function match(text, filter) {
  return text.toLowerCase().includes(filter.toLowerCase());
}

$("palette-input").addEventListener("input", (event) => renderPalette(event.target.value));
$("palette-input").addEventListener("keydown", (event) => {
  const items = state.paletteItems;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    state.paletteIndex = (state.paletteIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    [...$("palette-list").children].forEach((li, i) => li.classList.toggle("selected", i === state.paletteIndex));
  }
  if (event.key === "Enter" && items[state.paletteIndex]) {
    $("palette-dialog").close();
    items[state.paletteIndex].run();
  }
});

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openPalette();
  }
});

/* ---------- Workspace directory picker ---------- */
let nameTouched = false;

async function browseDirectories(path) {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return api(`/api/fs/browse${query}`);
}

function renderBrowseList(data) {
  $("browse-path").value = data.path;
  $("browse-up").dataset.path = data.parent;
  const list = $("browse-list");
  list.innerHTML = "";
  if (data.directories.length === 0) {
    const empty = document.createElement("li");
    empty.className = "browse-empty";
    empty.textContent = "（没有子目录）";
    list.append(empty);
    return;
  }
  for (const dir of data.directories) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="dir-icon">▸</span>${escapeHtml(dir.name)}`;
    li.onclick = () => navigateBrowse(dir.path);
    list.append(li);
  }
}

async function navigateBrowse(path) {
  try {
    renderBrowseList(await browseDirectories(path));
  } catch (error) {
    toast(error.message, "error");
  }
}

$("browse-button").onclick = async () => {
  $("browse-dialog").showModal();
  await navigateBrowse($("ws-path").value || null);
};

$("browse-up").onclick = () => navigateBrowse($("browse-up").dataset.path);
$("browse-home").onclick = async () => navigateBrowse((await browseDirectories()).home);
$("browse-path").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    navigateBrowse($("browse-path").value);
  }
});
$("browse-cancel").onclick = () => $("browse-dialog").close();

$("browse-select").onclick = () => {
  const path = $("browse-path").value;
  $("ws-path").value = path;
  if (!nameTouched) {
    $("ws-name").value = path.split("/").filter(Boolean).at(-1) ?? path;
  }
  $("ws-create").disabled = false;
  $("browse-dialog").close();
};

$("ws-name").addEventListener("input", () => {
  nameTouched = $("ws-name").value.trim().length > 0;
});

/* ---------- Workspace / conversation dialogs ---------- */
$("workspace-add").onclick = () => {
  $("ws-name").value = "";
  $("ws-path").value = "";
  $("ws-create").disabled = true;
  nameTouched = false;
  $("workspace-dialog").showModal();
};
$("ws-cancel").onclick = () => $("workspace-dialog").close();

$("ws-create").onclick = async () => {
  try {
    await api("/api/workspaces", {
      method: "POST",
      body: { name: $("ws-name").value.trim(), path: $("ws-path").value.trim() },
    });
    $("workspace-dialog").close();
    await loadWorkspaces();
    toast("工作区已添加（路径已锁定，不可修改）", "ok");
  } catch (error) {
    toast(error.message, "error");
  }
};

let dialogAgent = "dsh";
for (const card of document.querySelectorAll(".agent-card")) {
  card.onclick = () => {
    dialogAgent = card.dataset.agent;
    for (const other of document.querySelectorAll(".agent-card")) {
      other.classList.toggle("selected", other === card);
    }
  };
}
document.querySelector('.agent-card[data-agent="dsh"]').classList.add("selected");

$("conversation-add").onclick = () => {
  $("conv-title").value = "";
  $("conversation-dialog").showModal();
  setTimeout(() => $("conv-title").focus(), 50);
};
$("conv-cancel").onclick = () => $("conversation-dialog").close();

$("conv-create").onclick = async () => {
  const title = $("conv-title").value.trim();
  if (!title) {
    toast("请填写任务标题", "error");
    return;
  }
  try {
    const conversation = await api(`/api/workspaces/${state.workspace.id}/conversations`, {
      method: "POST",
      body: { title, agent: dialogAgent },
    });
    $("conversation-dialog").close();
    await loadConversations();
    await selectConversation(conversation.id);
  } catch (error) {
    toast(error.message, "error");
  }
};
$("conv-title").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    $("conv-create").click();
  }
});

$("message-form").onsubmit = async (event) => {
  event.preventDefault();
  const input = $("message-input");
  const text = input.value.trim();
  const ready = state.pendingAttachments.filter((item) => !item.pending);
  if ((!text && ready.length === 0) || state.turnActive || state.uploading > 0) return;
  input.value = "";
  autoResize(input);
  const attachmentIds = ready.map((item) => item.id);
  state.pendingAttachments = [];
  renderAttachmentStrip();
  try {
    await api(`/api/conversations/${state.conversation.id}/messages`, {
      method: "POST",
      body: { text, attachmentIds },
    });
  } catch (error) {
    toast(error.message, "error");
  }
};

function autoResize(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = Math.min(textarea.scrollHeight, 160) + "px";
}

/* ---------- Attachment inputs: button, drag & drop, paste ---------- */
$("attach-button").onclick = () => $("attach-input").click();

$("attach-input").onchange = async (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  for (const file of files) await uploadFile(file);
};

let dragDepth = 0;
function isFileDrag(event) {
  return [...(event.dataTransfer?.types ?? [])].includes("Files");
}

window.addEventListener("dragenter", (event) => {
  if (!isFileDrag(event) || !state.conversation) return;
  event.preventDefault();
  dragDepth += 1;
  $("drop-overlay").hidden = false;
});
window.addEventListener("dragover", (event) => {
  if (!isFileDrag(event) || !state.conversation) return;
  event.preventDefault();
});
window.addEventListener("dragleave", (event) => {
  if (!isFileDrag(event) || !state.conversation) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $("drop-overlay").hidden = true;
});
window.addEventListener("drop", async (event) => {
  if (!isFileDrag(event) || !state.conversation) return;
  event.preventDefault();
  dragDepth = 0;
  $("drop-overlay").hidden = true;

  const droppedText = event.dataTransfer.getData("text/uri-list") || event.dataTransfer.getData("text/plain");
  const files = [...(event.dataTransfer.files ?? [])];
  if (files.length) {
    for (const file of files) await uploadFile(file);
    return;
  }
  // 没有文件对象但带有路径文本：作为路径引用添加
  const guessPath = droppedText
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("/") || line.startsWith("file://"));
  if (guessPath) {
    await addPathAttachment(guessPath.replace(/^file:\/\//, ""));
  }
});

$("message-input").addEventListener("paste", async (event) => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (!files.length) return;
  event.preventDefault();
  for (const file of files) await uploadFile(file);
});

// 代码块「复制」按钮（事件委托）
$("messages").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button) return;
  const code = button.closest(".md-code")?.querySelector("code")?.textContent ?? "";
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = "已复制";
    setTimeout(() => {
      button.textContent = "复制";
    }, 1500);
  } catch {
    toast("复制失败，请手动选择文本", "error");
  }
});

$("message-input").addEventListener("input", (event) => autoResize(event.target));
$("message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("message-form").requestSubmit();
  }
});

$("cancel-button").onclick = async () => {
  await api(`/api/conversations/${state.conversation.id}/cancel`, { method: "POST" }).catch(() => {});
};

$("agent-switch").onchange = async (event) => {
  const agent = event.target.value;
  try {
    const conversation = await api(`/api/conversations/${state.conversation.id}/agent`, {
      method: "POST",
      body: { agent },
    });
    state.conversation = conversation;
    $("chat-agent").textContent = agentLabel(agent);
    $("status-agent").textContent = `${agentLabel(agent)} · ${conversation.id.slice(0, 8)}`;
    toast(`已切换为 ${agentLabel(agent)}，下次发送自动携带工作区上下文`, "ok");
  } catch (error) {
    event.target.value = state.conversation.agent;
    toast(error.message, "error");
  }
};

$("archive-button").onclick = async () => {
  if (!(await confirmDialog("让当前 Agent 生成本次任务摘要，并归档到工作区上下文？"))) return;
  try {
    await api(`/api/conversations/${state.conversation.id}/archive`, { method: "POST" });
    toast("归档任务已开始", "ok");
  } catch (error) {
    toast(error.message, "error");
  }
};

$("context-toggle").onclick = () => {
  $("context-panel").hidden = !$("context-panel").hidden;
};

$("context-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    await api(`/api/workspaces/${state.workspace.id}/context`, {
      method: "POST",
      body: {
        kind: $("context-kind").value,
        content: $("context-content").value.trim(),
        pinned: $("context-pinned").checked,
      },
    });
    $("context-content").value = "";
    $("context-pinned").checked = false;
    await loadContextPanel();
  } catch (error) {
    toast(error.message, "error");
  }
};

/* ---------- Memory library view ---------- */
const memoryState = { app: "", query: "", selected: null };

function switchView(view) {
  document.querySelectorAll("#view-switcher button").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  $("app").hidden = view !== "workbench";
  $("memory-view").hidden = view !== "memory";
  if (view === "memory") loadMemoryView();
}

for (const button of document.querySelectorAll("#view-switcher button")) {
  button.onclick = () => switchView(button.dataset.view);
}

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
}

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

async function loadMemoryView() {
  await Promise.all([loadMemoryList(), loadMemoryStats(), refreshWatcherButton()]);
}

await loadWorkspaces();

// 深链：?view=memory 打开记忆库；?conversation=<id> 直接打开指定会话
{
  const params = new URLSearchParams(location.search);
  if (params.get("view") === "memory") switchView("memory");
  const deepConversation = params.get("conversation");
  if (deepConversation) {
    try {
      const data = await api(`/api/conversations/${deepConversation}`);
      const workspace = state.workspaces.find((item) => item.id === data.conversation.workspace_id);
      if (workspace) {
        await selectWorkspace(workspace);
        await selectConversation(deepConversation);
      }
    } catch {
      // 会话不存在时忽略，停留在首页
    }
  }
}
