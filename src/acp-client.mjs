import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { resolveAgentLaunch, SUPPORTED_AGENTS } from "./agents.mjs";
import { buildContextPackage } from "./context.mjs";

const CLIENT_INFO = { name: "agent-context-hub", version: "0.1.0" };

function errorHint(agent, error) {
  if (error?.code === -32000 && agent === "kimi") {
    return "Kimi Code CLI 尚未登录。请在终端运行 kimi，输入 /login 完成登录后重试。";
  }
  if (error?.code === -32000) {
    return `${agent} 要求先完成认证，请在对应工具中登录后重试。`;
  }
  if (/Insufficient Balance/i.test(error?.message ?? "")) {
    return "当前模型路由余额不足。请为账户充值，或在对应工具中切换到有余额的模型后重试。";
  }
  return error?.message ?? String(error);
}

class ConversationRuntime {
  constructor(manager, conversation) {
    this.manager = manager;
    this.conversationId = conversation.id;
    this.agent = conversation.agent;
    this.cwd = conversation.workspacePath;
    this.sessionId = conversation.agent_session_id ?? null;
    this.capabilities = null;
    this.child = null;
    this.connection = null;
    this.ctx = null;
    this.pendingPermissions = new Map();
    this.busy = false;
    this.dead = false;
  }

  async start() {
    const launch = resolveAgentLaunch(this.agent);
    this.child = spawn(launch.command, launch.args, {
      cwd: this.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.on("data", (chunk) => {
      this.manager.emit(this.conversationId, "agent_stderr", { text: chunk.toString().slice(-500) });
    });
    this.child.on("exit", (code, signal) => {
      this.dead = true;
      this.manager.emit(this.conversationId, "agent_exit", { code, signal });
    });
    this.child.on("error", (error) => {
      this.dead = true;
      this.manager.emit(this.conversationId, "agent_exit", { error: error.message });
    });

    const stream = ndJsonStream(Writable.toWeb(this.child.stdin), Readable.toWeb(this.child.stdout));
    const app = client({ name: CLIENT_INFO.name })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (params.sessionId === this.sessionId) {
          this.manager.emit(this.conversationId, "session_update", params.update);
        }
      })
      .onRequest(methods.client.session.requestPermission, ({ params, requestId }) => {
        return new Promise((resolvePromise) => {
          this.pendingPermissions.set(String(requestId), resolvePromise);
          this.manager.emit(this.conversationId, "permission_request", {
            requestId: String(requestId),
            sessionId: params.sessionId,
            toolCall: params.toolCall,
            options: params.options,
          });
        });
      });

    this.connection = app.connect(stream);
    this.ctx = this.connection.agent;

    const init = await this.ctx.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    });
    this.capabilities = init.agentCapabilities ?? {};
    return init;
  }

  async ensureSession() {
    if (this.sessionId && this.capabilities?.sessionCapabilities?.resume) {
      try {
        const resumed = await this.ctx.request(methods.agent.session.resume, {
          sessionId: this.sessionId,
          cwd: this.cwd,
          mcpServers: [],
        });
        if (resumed?.configOptions || resumed?.modes) {
          this.manager.onRuntimeInfo(this.conversationId, {
            configOptions: resumed.configOptions ?? null,
            modes: resumed.modes ?? null,
          });
        }
        return { resumed: true, sessionId: this.sessionId };
      } catch {
        this.sessionId = null;
      }
    }
    if (this.sessionId && this.capabilities?.loadSession) {
      try {
        const loaded = await this.ctx.request(methods.agent.session.load, {
          sessionId: this.sessionId,
          cwd: this.cwd,
          mcpServers: [],
        });
        if (loaded?.configOptions || loaded?.modes) {
          this.manager.onRuntimeInfo(this.conversationId, {
            configOptions: loaded.configOptions ?? null,
            modes: loaded.modes ?? null,
          });
        }
        return { resumed: true, sessionId: this.sessionId };
      } catch {
        this.sessionId = null;
      }
    }

    const created = await this.ctx.request(methods.agent.session.new, {
      cwd: this.cwd,
      mcpServers: [],
    });
    this.sessionId = created.sessionId;
    this.manager.onSessionId(this.conversationId, this.sessionId);
    this.manager.onRuntimeInfo(this.conversationId, {
      configOptions: created.configOptions ?? null,
      modes: created.modes ?? null,
    });
    await this.applyPersistedModel(created.configOptions);
    return { resumed: false, sessionId: this.sessionId };
  }

  async applyPersistedModel(configOptions) {
    const conversation = this.manager.getConversation(this.conversationId);
    if (!conversation?.model || !Array.isArray(configOptions)) return;
    const modelConfig = configOptions.find(
      (option) => option.type === "select" && (option.category === "model" || option.id === "model"),
    );
    if (!modelConfig || modelConfig.currentValue === conversation.model) return;
    try {
      await this.setConfigOption(modelConfig.id, conversation.model);
    } catch {
      // Agent rejected the persisted model; keep its default.
    }
  }

  async setConfigOption(configId, value) {
    const response = await this.ctx.request(methods.agent.session.setConfigOption, {
      sessionId: this.sessionId,
      configId,
      value,
    });
    const options = response?.configOptions ?? null;
    if (options) {
      this.manager.onRuntimeInfo(this.conversationId, { configOptions: options });
    }
    return options;
  }

  resolvePermission(requestId, outcome) {
    const resolver = this.pendingPermissions.get(String(requestId));
    if (!resolver) return false;
    this.pendingPermissions.delete(String(requestId));
    resolver({ outcome });
    return true;
  }

  async cancel() {
    if (!this.sessionId) return;
    await this.ctx.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  async dispose() {
    for (const resolvePermission of this.pendingPermissions.values()) {
      resolvePermission({ outcome: { outcome: "cancelled" } });
    }
    this.pendingPermissions.clear();
    if (this.sessionId && this.capabilities?.sessionCapabilities?.close && this.ctx) {
      try {
        await this.ctx.request(methods.agent.session.close, { sessionId: this.sessionId });
      } catch {
        // Best effort teardown.
      }
    }
    this.connection?.close();
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.stdin?.end();
      const child = this.child;
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      }, 4000).unref();
    }
    this.dead = true;
  }
}

export class AgentManager {
  constructor({ emit, onSessionId, onRuntimeInfo, getConversation }) {
    this.runtimes = new Map();
    this.emit = emit;
    this.onSessionId = onSessionId ?? (() => {});
    this.onRuntimeInfo = onRuntimeInfo ?? (() => {});
    this.getConversation = getConversation ?? (() => null);
  }

  async ensure(conversation) {
    const existing = this.runtimes.get(conversation.id);
    if (existing && !existing.dead && existing.agent === conversation.agent) {
      return existing;
    }
    if (existing) {
      await existing.dispose();
      this.runtimes.delete(conversation.id);
    }
    if (!SUPPORTED_AGENTS.includes(conversation.agent)) {
      throw new Error(`不支持的 Agent：${conversation.agent}`);
    }
    const runtime = new ConversationRuntime(this, {
      ...conversation,
      workspacePath: conversation.workspacePath,
    });
    this.runtimes.set(conversation.id, runtime);
    try {
      await runtime.start();
    } catch (error) {
      this.runtimes.delete(conversation.id);
      await runtime.dispose();
      throw new Error(errorHint(conversation.agent, error));
    }
    return runtime;
  }

  /**
   * Run one prompt turn. Streams events through emit(). Returns final text.
   * attachments: [{ name, path, mimeType, dataBase64? }] — 图片在 Agent 声明
   * 支持时走 image 块，否则一律降级为 resource_link（Agent 可读取的路径引用）。
   */
  async prompt({ conversation, text, context, attachments = [], signal }) {
    const runtime = await this.ensure(conversation);
    if (runtime.busy) {
      throw new Error("该会话正在执行任务，请先等待完成或点击停止。");
    }
    runtime.busy = true;
    try {
      await runtime.ensureSession();
      const promptText = context ? `${context}\n\n${text}` : text;
      const blocks = [{ type: "text", text: promptText }];
      const imageOk = runtime.capabilities?.promptCapabilities?.image === true;
      for (const attachment of attachments) {
        const isImage = attachment.mimeType?.startsWith("image/");
        if (isImage && imageOk && attachment.dataBase64) {
          blocks.push({ type: "image", data: attachment.dataBase64, mimeType: attachment.mimeType });
        } else {
          blocks.push({
            type: "resource_link",
            uri: `file://${attachment.path}`,
            name: attachment.name,
            mimeType: attachment.mimeType ?? null,
            size: attachment.size ?? null,
          });
        }
      }
      const response = await runtime.ctx.request(
        methods.agent.session.prompt,
        { sessionId: runtime.sessionId, prompt: blocks },
        signal ? { cancellationSignal: signal, stopWaitingOnCancel: false } : undefined,
      );
      return { stopReason: response.stopReason };
    } catch (error) {
      if (error instanceof RequestError && error.code === -32800) {
        return { stopReason: "cancelled" };
      }
      throw new Error(errorHint(conversation.agent, error));
    } finally {
      runtime.busy = false;
    }
  }

  /**
   * Eagerly start the agent process and create/resume its session so that
   * config selectors (model, reasoning effort, …) are available before the
   * first prompt.
   */
  async connect(conversation) {
    const runtime = await this.ensure(conversation);
    return runtime.ensureSession();
  }

  async setConfigOption(conversation, configId, value) {
    const runtime = await this.ensure(conversation);
    if (!runtime.sessionId) {
      await runtime.ensureSession();
    }
    return runtime.setConfigOption(configId, value);
  }

  async switchAgent(conversation, agent) {
    const existing = this.runtimes.get(conversation.id);
    if (existing) {
      await existing.dispose();
      this.runtimes.delete(conversation.id);
    }
    this.onSessionId(conversation.id, null);
  }

  async cancel(conversationId) {
    const runtime = this.runtimes.get(conversationId);
    if (runtime?.sessionId) {
      await runtime.cancel();
    }
  }

  resolvePermission(conversationId, requestId, outcome) {
    const runtime = this.runtimes.get(conversationId);
    return runtime ? runtime.resolvePermission(requestId, outcome) : false;
  }

  async closeSession(conversationId) {
    const runtime = this.runtimes.get(conversationId);
    if (runtime) {
      await runtime.dispose();
      this.runtimes.delete(conversationId);
    }
  }

  async disposeAll() {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.dispose()));
    this.runtimes.clear();
  }
}

export function conversationContextPackage({ workspace, items, task, userMessage }) {
  const byKind = (kind) => items.filter((item) => item.kind === kind);
  return buildContextPackage({
    workspaceName: workspace.name,
    workspaceSummary: byKind("workspace_summary").map((item) => item.content).join("\n"),
    currentTask: task,
    userMessage,
    constraints: byKind("constraint").map((item) => item.content),
    decisions: byKind("decision").filter((item) => item.pinned).map((item) => item.content),
    recentTaskSummaries: byKind("task_summary").slice(0, 3).map((item) => item.content).reverse(),
  }).text;
}
