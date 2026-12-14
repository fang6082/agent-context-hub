import { spawn } from "node:child_process";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { resolveAgentLaunch } from "./agents.mjs";
import { buildContextPackage } from "./context.mjs";

const DEFAULT_PROMPT = "只回复 ACP_SMOKE_OK，不要调用任何工具，不要修改文件。";
const DEFAULT_FOLLOW_UP = "只回复 ACP_RESUME_OK，不要调用任何工具，不要修改文件。";

export function selectResumeMethod(capabilities) {
  if (capabilities?.sessionCapabilities?.resume) {
    return methods.agent.session.resume;
  }
  if (capabilities?.loadSession) {
    return methods.agent.session.load;
  }
  return null;
}

function serializeError(error) {
  return {
    name: error?.name ?? "Error",
    message: error?.message ?? String(error),
    ...(error?.code !== undefined ? { code: error.code } : {}),
    ...(error?.data !== undefined ? { data: error.data } : {}),
  };
}

function summarizeUpdate(notification) {
  const update = notification?.update ?? {};
  const summary = { sessionUpdate: update.sessionUpdate ?? "unknown" };
  if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
    summary.text = update.content.text;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    summary.toolCallId = update.toolCallId;
    summary.status = update.status;
    summary.title = update.title;
  }
  return summary;
}

async function runStep(record, name, operation, summarize) {
  const startedAt = Date.now();
  try {
    const result = await operation();
    record.steps.push({
      name,
      status: "passed",
      durationMs: Date.now() - startedAt,
      ...(summarize ? { summary: summarize(result) } : {}),
    });
    return result;
  } catch (error) {
    record.steps.push({
      name,
      status: "failed",
      durationMs: Date.now() - startedAt,
      error: serializeError(error),
    });
    throw error;
  }
}

function requestOptions(timeoutMs) {
  return {
    cancellationSignal: AbortSignal.timeout(timeoutMs),
    stopWaitingOnCancel: true,
  };
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.stdin?.end();
  const exited = await new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
  }
}

export async function runSmoke(options) {
  const workspace = await realpath(options.workspace);
  if (!(await stat(workspace)).isDirectory()) {
    throw new Error(`Workspace is not a directory: ${workspace}`);
  }

  const context = buildContextPackage({
    workspaceName: options.workspaceName ?? workspace.split("/").filter(Boolean).at(-1),
    workspaceSummary: options.context ?? "ACP smoke workspace",
    currentTask: "验证 ACP 会话、返回、上下文传递和会话恢复",
    userMessage: options.prompt ?? DEFAULT_PROMPT,
    decisions: ["测试代号：CONTEXT_HUB_SMOKE"],
  });

  const outputDir = resolve(options.outputDir ?? ".acp-smoke");
  await mkdir(outputDir, { recursive: true });
  const runId = `${new Date().toISOString().replaceAll(":", "-")}-${options.agent}-${Math.random().toString(16).slice(2, 8)}`;
  const recordPath = resolve(outputDir, `${runId}.json`);
  const record = {
    runId,
    agent: options.agent,
    workspace,
    status: "running",
    startedAt: new Date().toISOString(),
    context: context.package,
    steps: [],
    updates: [],
    permissions: [],
  };

  const launch = resolveAgentLaunch(options.agent);
  const child = spawn(launch.command, launch.args, {
    cwd: workspace,
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });
  const spawnFailure = new Promise((_, reject) => {
    child.once("error", reject);
  });

  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  let activeText = "";
  const app = client({ name: "agent-context-hub-smoke" })
    .onNotification(methods.client.session.update, (handlerContext) => {
      const summary = summarizeUpdate(handlerContext.params);
      record.updates.push(summary);
      if (summary.text) {
        activeText += summary.text;
      }
    })
    .onRequest(methods.client.session.requestPermission, (handlerContext) => {
      record.permissions.push({
        sessionId: handlerContext.params.sessionId,
        title: handlerContext.params.toolCall?.title,
        decision: "cancelled",
      });
      return { outcome: { outcome: "cancelled" } };
    });

  const save = async () => {
    record.finishedAt = new Date().toISOString();
    if (stderrTail.trim()) {
      record.stderrTail = stderrTail.trim();
    }
    await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  };

  try {
    await Promise.race([
      app.connectWith(stream, async (ctx) => {
        const init = await runStep(
          record,
          "initialize",
          () => ctx.request(
            methods.agent.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
              clientInfo: { name: "agent-context-hub-smoke", version: "0.0.0" },
            },
            requestOptions(options.timeoutMs),
          ),
          (response) => ({
            protocolVersion: response.protocolVersion,
            agentInfo: response.agentInfo,
            capabilities: response.agentCapabilities,
          }),
        );

        const created = await runStep(
          record,
          "session/new",
          async () => {
            const response = await ctx.request(
              methods.agent.session.new,
              { cwd: workspace, mcpServers: [] },
              requestOptions(options.timeoutMs),
            );
            record.sessionId = response.sessionId;
            return response;
          },
          (response) => ({ sessionId: response.sessionId }),
        );
        const sessionId = created.sessionId;

        try {
          activeText = "";
          await runStep(
            record,
            "prompt:first",
            () => ctx.request(
              methods.agent.session.prompt,
              { sessionId, prompt: [{ type: "text", text: context.text }] },
              requestOptions(options.timeoutMs),
            ),
            (response) => ({ stopReason: response.stopReason, text: activeText }),
          );

          const resumeMethod = selectResumeMethod(init.agentCapabilities);
          if (!resumeMethod) {
            record.steps.push({ name: "session/resume", status: "skipped", reason: "Agent does not advertise resume or load" });
            record.steps.push({ name: "prompt:follow-up", status: "skipped", reason: "Resume is unavailable" });
          } else {
            await runStep(
              record,
              resumeMethod === methods.agent.session.load ? "session/load" : "session/resume",
              () => ctx.request(
                resumeMethod,
                { sessionId, cwd: workspace, mcpServers: [] },
                requestOptions(options.timeoutMs),
              ),
            );

            activeText = "";
            await runStep(
              record,
              "prompt:follow-up",
              () => ctx.request(
                methods.agent.session.prompt,
                {
                  sessionId,
                  prompt: [{ type: "text", text: options.followUp ?? DEFAULT_FOLLOW_UP }],
                },
                requestOptions(options.timeoutMs),
              ),
              (response) => ({ stopReason: response.stopReason, text: activeText }),
            );
          }
        } finally {
          if (init.agentCapabilities?.sessionCapabilities?.close) {
            try {
              await runStep(
                record,
                "session/close",
                () => ctx.request(
                  methods.agent.session.close,
                  { sessionId },
                  requestOptions(Math.min(options.timeoutMs, 15000)),
                ),
              );
            } catch (error) {
              record.closeError = serializeError(error);
            }
          }
        }
      }),
      spawnFailure,
    ]);
    record.status = record.closeError ? "failed" : "passed";
  } catch (error) {
    record.status = "failed";
    record.error = serializeError(error);
  } finally {
    await save();
    await stopChild(child);
  }

  return { ...record, recordPath };
}

export function parseArgs(argv) {
  const options = {
    agent: null,
    workspace: null,
    prompt: DEFAULT_PROMPT,
    followUp: DEFAULT_FOLLOW_UP,
    context: "",
    timeoutMs: 120000,
    outputDir: ".acp-smoke",
    help: false,
  };
  const valueFlags = new Map([
    ["--agent", "agent"],
    ["--workspace", "workspace"],
    ["--prompt", "prompt"],
    ["--follow-up", "followUp"],
    ["--context", "context"],
    ["--timeout", "timeoutMs"],
    ["--output-dir", "outputDir"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    const key = valueFlags.get(flag);
    if (!key) {
      throw new Error(`Unknown argument: ${flag}`);
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    options[key] = key === "timeoutMs" ? Number(value) : value;
    index += 1;
  }

  if (options.help) {
    return options;
  }
  if (!options.agent || !options.workspace) {
    throw new Error("--agent and --workspace are required");
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error("--timeout must be a positive number of milliseconds");
  }
  return options;
}

function usage() {
  return `Usage:
  npm run smoke -- --agent <dsh|kimi> --workspace <absolute-path> [options]

Options:
  --prompt <text>       First prompt (includes the workspace context package)
  --follow-up <text>    Prompt sent after session/resume or session/load
  --context <text>      Workspace summary included in the context package
  --timeout <ms>        Per-request timeout, default 120000
  --output-dir <path>   Session record directory, default .acp-smoke
  -h, --help            Show this help

The verifier never approves permission requests. Records are written locally and
must not be committed when they contain private prompts or paths.
`;
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(usage());
      return;
    }
    const record = await runSmoke(options);
    process.stdout.write(`${JSON.stringify({
      status: record.status,
      agent: record.agent,
      sessionId: record.sessionId,
      steps: record.steps,
      error: record.error,
      recordPath: record.recordPath,
    }, null, 2)}\n`);
    process.exitCode = record.status === "passed" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage()}`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  await main();
}
