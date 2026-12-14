import test from "node:test";
import assert from "node:assert/strict";
import { buildContextPackage } from "../src/context.mjs";

test("buildContextPackage keeps required fields and drops oldest optional items first", () => {
  const longSummary = "summary ".repeat(80);
  const result = buildContextPackage({
    workspaceName: "demo",
    workspaceSummary: "A small workspace",
    currentTask: "continue the task",
    userMessage: "hello",
    constraints: ["do not change public APIs"],
    decisions: ["old decision", "new decision"],
    recentTaskSummaries: [longSummary, "new summary"],
    maxChars: 650,
  });

  assert.equal(result.package.workspace.name, "demo");
  assert.equal(result.package.currentTask, "continue the task");
  assert.equal(result.package.userMessage, "hello");
  assert.deepEqual(result.package.constraints, ["do not change public APIs"]);
  assert.deepEqual(result.package.recentTaskSummaries, ["new summary"]);
  assert.match(result.text, /^<agent-context-hub>\n/);
  assert.match(result.text, /\n<\/agent-context-hub>$/);
});

test("buildContextPackage rejects oversized required context", () => {
  assert.throws(
    () => buildContextPackage({
      workspaceName: "demo",
      currentTask: "task",
      userMessage: "x".repeat(1000),
      maxChars: 100,
    }),
    /Required context exceeds maxChars/,
  );
});
