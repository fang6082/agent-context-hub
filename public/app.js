const $ = (id) => document.getElementById(id);

const state = {
  workspace: null,
  conversation: null,
  eventSource: null,
  turnActive: false,
};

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

function agentLabel(agent) {
  return { dsh: "DSH", kimi: "Kimi Code CLI" }[agent] ?? agent;
}

async function loadWorkspaces() {
  const workspaces = await api("/api/workspaces");
  const list = $("workspace-list");
  list.innerHTML = "";
  for (const workspace of workspaces) {
    const li = document.createElement("li");
    li.className = "item" + (state.workspace?.id === workspace.id ? " active" : "");
    li.innerHTML = `<div>${escapeHtml(workspace.name)}</div><div class="sub">${escapeHtml(workspace.path)}</div>`;
    li.onclick = () => selectWorkspace(workspace);
    list.append(li);
  }
}

async function selectWorkspace(workspace) {
  state.workspace = workspace;
  state.conversation = null;
  closeStream();
  renderChat(null);
  await loadWorkspaces();
  await loadConversations();
  await loadContextPanel();
}

async function loadConversations() {
  const list = $("conversation-list");
  list.innerHTML = "";
  $("conversation-form").hidden = !state.workspace;
  $("context-toggle").hidden = !state.workspace;
  if (!state.workspace) return;
  const conversations = await api(`/api/workspaces/${state.workspace.id}/conversations`);
  for (const conversation of conversations) {
    const li = document.createElement("li");
    li.className = "item" + (state.conversation?.id === conversation.id ? " active" : "");
    li.innerHTML = `<div>${escapeHtml(conversation.title)}</div><div class="sub">${agentLabel(conversation.agent)} · ${conversation.status}</div>`;
    li.onclick = () => selectConversation(conversation.id);
    list.append(li);
  }
}

async function selectConversation(id) {
  const data = await api(`/api/conversations/${id}`);
  state.conversation = data.conversation;
  renderChat(data);
  await loadConversations();
  openStream(id);
}

function renderChat(data) {
  const has = Boolean(data);
  $("chat-header").hidden = !has;
  $("messages").hidden = !has;
  $("message-form").hidden = !has;
  $("empty-state").hidden = has;
  if (!has) return;

  $("chat-title").textContent = data.conversation.title;
  $("chat-agent").textContent = agentLabel(data.conversation.agent);
  $("agent-switch").value = data.conversation.agent;

  const box = $("messages");
  box.innerHTML = "";
  for (const message of data.messages) {
    box.append(renderMessage(message));
  }
  box.scrollTop = box.scrollHeight;
}

function renderMessage(message) {
  const div = document.createElement("div");
  div.className = `message ${message.role}${message.status === "error" ? " error" : ""}`;
  div.dataset.id = message.id;
  div.textContent = message.content || (message.status === "streaming" ? "…" : "");
  if (message.status && message.status !== "done") {
    const status = document.createElement("span");
    status.className = "status";
    status.textContent = { streaming: "正在生成…", cancelled: "已停止", error: "出错" }[message.status] ?? message.status;
    div.append(status);
  }
  return div;
}

function openStream(conversationId) {
  closeStream();
  const source = new EventSource(`/api/conversations/${conversationId}/stream`);
  state.eventSource = source;

  source.addEventListener("turn_start", (event) => {
    const data = JSON.parse(event.data);
    state.turnActive = true;
    setTurnUi();
    if (data.userMessage) {
      $("messages").append(renderMessage(data.userMessage));
    }
    const assistant = renderMessage({ id: data.assistantId, role: data.archive ? "summary" : "assistant", content: "", status: "streaming" });
    $("messages").append(assistant);
    scrollBottom();
  });

  source.addEventListener("session_update", (event) => {
    const update = JSON.parse(event.data);
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      const last = $("messages").lastElementChild;
      if (last?.classList.contains("message")) {
        last.firstChild.textContent += update.content.text;
        scrollBottom();
      }
      return;
    }
    const chip = document.createElement("div");
    chip.className = "event-chip";
    chip.textContent = describeUpdate(update);
    $("messages").append(chip);
    scrollBottom();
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
    showError(data.message);
    await refreshMessages();
  });

  source.addEventListener("permission_request", (event) => {
    showPermissionDialog(state.conversation.id, JSON.parse(event.data));
  });

  source.addEventListener("agent_exit", (event) => {
    const data = JSON.parse(event.data);
    showError(`Agent 进程已退出（code: ${data.code ?? "?"}）。下次发送时会自动重启。`);
  });
}

function closeStream() {
  state.eventSource?.close();
  state.eventSource = null;
  state.turnActive = false;
  setTurnUi();
}

function describeUpdate(update) {
  const kind = update.sessionUpdate;
  if (kind === "tool_call") return `工具调用：${update.title ?? update.toolCallId ?? ""}`;
  if (kind === "tool_call_update") return `工具更新：${update.status ?? ""}`;
  if (kind === "plan") return "计划更新";
  return kind ?? "更新";
}

async function refreshMessages() {
  if (!state.conversation) return;
  const data = await api(`/api/conversations/${state.conversation.id}`);
  state.conversation = data.conversation;
  renderChat(data);
}

function setTurnUi() {
  $("send-button").disabled = state.turnActive;
  $("cancel-button").hidden = !state.turnActive;
}

function scrollBottom() {
  const box = $("messages");
  box.scrollTop = box.scrollHeight;
}

function showError(text) {
  const chip = document.createElement("div");
  chip.className = "event-chip";
  chip.textContent = `⚠️ ${text}`;
  $("messages").append(chip);
  scrollBottom();
}

function showPermissionDialog(conversationId, request) {
  const dialog = $("permission-dialog");
  $("permission-title").textContent = request.toolCall?.title ?? "Agent 请求权限";
  $("permission-detail").textContent = JSON.stringify(request.toolCall?.rawInput ?? request.toolCall, null, 2);
  const optionsBox = $("permission-options");
  optionsBox.innerHTML = "";
  const decide = async (decision) => {
    dialog.close();
    await api(`/api/conversations/${conversationId}/permissions`, {
      method: "POST",
      body: { requestId: request.requestId, decision },
    });
  };
  for (const option of request.options ?? []) {
    const button = document.createElement("button");
    button.textContent = option.name ?? option.optionId;
    button.onclick = () => decide(option.optionId);
    optionsBox.append(button);
  }
  const cancel = document.createElement("button");
  cancel.className = "cancel";
  cancel.textContent = "拒绝";
  cancel.onclick = () => decide("cancelled");
  optionsBox.append(cancel);
  dialog.showModal();
}

async function loadContextPanel() {
  const panel = $("context-panel");
  if (!state.workspace) {
    panel.hidden = true;
    return;
  }
  const items = await api(`/api/workspaces/${state.workspace.id}/context`);
  const list = $("context-list");
  list.innerHTML = "";
  const kindLabel = { workspace_summary: "简介", constraint: "约束", decision: "决定", task_summary: "摘要" };
  for (const item of items) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="kind">[${kindLabel[item.kind] ?? item.kind}]</span>${item.pinned ? '<span class="pinned">📌</span>' : ""} ${escapeHtml(item.content.slice(0, 120))}`;
    const del = document.createElement("button");
    del.textContent = "删除";
    del.onclick = async (event) => {
      event.stopPropagation();
      await api(`/api/context/${item.id}`, { method: "DELETE" });
      await loadContextPanel();
    };
    li.append(del);
    list.append(li);
  }
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

$("workspace-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    await api("/api/workspaces", {
      method: "POST",
      body: { name: $("workspace-name").value.trim(), path: $("workspace-path").value.trim() },
    });
    event.target.reset();
    await loadWorkspaces();
  } catch (error) {
    alert(error.message);
  }
};

$("conversation-form").onsubmit = async (event) => {
  event.preventDefault();
  try {
    const conversation = await api(`/api/workspaces/${state.workspace.id}/conversations`, {
      method: "POST",
      body: {
        title: $("conversation-title").value.trim(),
        agent: $("conversation-agent").value,
      },
    });
    event.target.reset();
    await loadConversations();
    await selectConversation(conversation.id);
  } catch (error) {
    alert(error.message);
  }
};

$("message-form").onsubmit = async (event) => {
  event.preventDefault();
  const input = $("message-input");
  const text = input.value.trim();
  if (!text || state.turnActive) return;
  input.value = "";
  try {
    await api(`/api/conversations/${state.conversation.id}/messages`, {
      method: "POST",
      body: { text },
    });
  } catch (error) {
    showError(error.message);
  }
};

$("message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("message-form").requestSubmit();
  }
});

$("cancel-button").onclick = async () => {
  await api(`/api/conversations/${state.conversation.id}/cancel`, { method: "POST" });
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
    showError(`已切换为 ${agentLabel(agent)}，下次发送时将携带工作区上下文。`);
  } catch (error) {
    event.target.value = state.conversation.agent;
    alert(error.message);
  }
};

$("archive-button").onclick = async () => {
  if (!confirm("让当前 Agent 生成本次任务摘要，并归档到工作区上下文？")) return;
  try {
    await api(`/api/conversations/${state.conversation.id}/archive`, { method: "POST" });
  } catch (error) {
    alert(error.message);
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
    alert(error.message);
  }
};

await loadWorkspaces();
