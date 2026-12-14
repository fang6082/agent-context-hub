const DEFAULT_MAX_CHARS = 8000;

function requireText(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function normalizeItems(items, field) {
  if (!Array.isArray(items)) {
    throw new TypeError(`${field} must be an array`);
  }
  return items.map((item, index) => {
    if (typeof item === "string" && item.trim().length > 0) {
      return item;
    }
    if (item && typeof item === "object" && typeof item.content === "string" && item.content.trim().length > 0) {
      return item;
    }
    throw new TypeError(`${field}[${index}] must be a non-empty string or an object with content`);
  });
}

/**
 * Build a bounded workspace context package for an ACP prompt.
 * Oldest task summaries are dropped first, then oldest decisions. Constraints
 * and the current task are never silently dropped.
 */
export function buildContextPackage(input) {
  const maxChars = input.maxChars ?? DEFAULT_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new TypeError("maxChars must be a positive integer");
  }

  const contextPackage = {
    workspace: {
      name: requireText(input.workspaceName, "workspaceName"),
      summary: input.workspaceSummary ?? "",
    },
    currentTask: requireText(input.currentTask, "currentTask"),
    userMessage: requireText(input.userMessage, "userMessage"),
    constraints: normalizeItems(input.constraints ?? [], "constraints"),
    decisions: normalizeItems(input.decisions ?? [], "decisions"),
    recentTaskSummaries: normalizeItems(input.recentTaskSummaries ?? [], "recentTaskSummaries"),
  };

  const serialize = () => JSON.stringify(contextPackage, null, 2);

  while (contextPackage.recentTaskSummaries.length > 0 && serialize().length > maxChars) {
    contextPackage.recentTaskSummaries.shift();
  }
  while (contextPackage.decisions.length > 0 && serialize().length > maxChars) {
    contextPackage.decisions.shift();
  }

  const json = serialize();
  if (json.length > maxChars) {
    throw new RangeError(`Required context exceeds maxChars (${json.length} > ${maxChars})`);
  }

  return {
    package: contextPackage,
    text: `<agent-context-hub>\n${json}\n</agent-context-hub>`,
  };
}
