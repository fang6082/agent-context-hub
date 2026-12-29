/**
 * 各家会话文件的行 → 统一消息模型的适配器。
 * 全部“宽容解析”：不认识的行直接跳过，绝不让一条异常数据中断整个文件。
 *
 * 统一输出：{ role: "user"|"assistant"|"tool", content: string, ts?: number }
 */

function textOfBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block?.type === "input_text" && typeof block.text === "string") parts.push(block.text);
    else if (block?.type === "output_text" && typeof block.text === "string") parts.push(block.text);
    else if (block?.type === "tool_use") parts.push(`[工具调用] ${block.name ?? ""}`);
    else if (block?.type === "tool_result") {
      const inner = textOfBlocks(block.content);
      if (inner) parts.push(`[工具结果] ${inner.slice(0, 500)}`);
    } else if (block?.type === "image") parts.push("[图片]");
  }
  return parts.join("\n").trim();
}

function toTs(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Claude Code: ~/.claude/projects/<proj>/*.jsonl */
export function adaptClaudeLine(line) {
  if (line.type !== "user" && line.type !== "assistant") return null;
  if (line.isSidechain === true) return null;
  const content = textOfBlocks(line.message?.content);
  if (!content) return null;
  return { role: line.type, content, ts: toTs(line.timestamp) };
}

/** Codex: ~/.codex/sessions/yyyy/mm/dd/rollout-*.jsonl */
export function adaptCodexLine(line) {
  if (line.type === "response_item" && line.payload?.type === "message") {
    const role = line.payload.role === "user" ? "user" : "assistant";
    const content = textOfBlocks(line.payload.content);
    if (!content) return null;
    return { role, content, ts: toTs(line.timestamp) };
  }
  if (line.type === "user_message" && typeof line.payload?.message === "string") {
    return { role: "user", content: line.payload.message, ts: toTs(line.timestamp) };
  }
  return null;
}

/** Cursor: ~/.cursor/projects/<proj>/agent-transcripts/<id>/*.jsonl */
export function adaptCursorLine(line) {
  const role = line.role === "user" ? "user" : line.role === "assistant" ? "assistant" : null;
  if (!role) return null;
  let content = textOfBlocks(line.message?.content ?? line.content);
  if (!content) return null;
  // Cursor 用户消息包裹 <timestamp>…</timestamp> 与 <user_query>…</user_query>，剥掉便于阅读与搜索
  content = content
    .replace(/^\s*<timestamp>[\s\S]*?<\/timestamp>\s*/, "")
    .replace(/^\s*<user_query>\s*/, "")
    .replace(/\s*<\/user_query>\s*$/, "")
    .trim();
  if (!content) return null;
  return { role, content, ts: undefined };
}

/** DSH: sessions/<proj>/<id>/session.v4.jsonl.zstd（解压后的每一行是一个事件） */
export function adaptDshLine(line) {
  if (line.type === "user/message") {
    const content = textOfBlocks(line.data?.content);
    return content ? { role: "user", content, ts: toTs(line.time) } : null;
  }
  if (line.type === "assistant/message") {
    // data.message.content 里 reasoning 块跳过，只取 text
    const blocks = line.data?.message?.content ?? [];
    const texts = Array.isArray(blocks)
      ? blocks.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text)
      : [];
    const content = texts.join("\n").trim();
    return content ? { role: "assistant", content, ts: toTs(line.time) } : null;
  }
  return null;
}

/**
 * Kimi Desktop 本地转录（memory/transcripts/days/<日期>/conv-*.jsonl）：
 * 每行形如 { ts, role, content, meta: { sessionId, conversationKey, sourceType, messageId } }。
 * 只保留人说的 user 和 AI 正式回复的 assistant 文本，跳过工具结果与后台任务通知。
 */
export function adaptKimiLine(line) {
  const role = line.role === "user" ? "user" : line.role === "assistant" ? "assistant" : null;
  if (!role) return null;
  const sourceType = line.meta?.sourceType ?? line.sourceType ?? "";
  if (typeof sourceType === "string" && sourceType.endsWith(":tool-result")) return null;
  const content = textOfBlocks(line.content ?? line.message?.content);
  if (!content) return null;
  if (role === "user" && content.trimStart().startsWith("<notification")) return null;
  return { role, content, ts: toTs(line.ts ?? line.timestamp) };
}

export const ADAPTERS = {
  claude: adaptClaudeLine,
  codex: adaptCodexLine,
  cursor: adaptCursorLine,
  dsh: adaptDshLine,
  kimi: adaptKimiLine,
};
