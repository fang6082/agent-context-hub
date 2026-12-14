import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, selectResumeMethod } from "../src/smoke.mjs";

test("selectResumeMethod prefers resume and falls back to load", () => {
  assert.equal(selectResumeMethod({ sessionCapabilities: { resume: {} }, loadSession: true }), "session/resume");
  assert.equal(selectResumeMethod({ sessionCapabilities: {}, loadSession: true }), "session/load");
  assert.equal(selectResumeMethod({ sessionCapabilities: {} }), null);
});

test("parseArgs requires agent and workspace and parses timeout", () => {
  const options = parseArgs(["--agent", "dsh", "--workspace", "/tmp/demo", "--timeout", "5000"]);
  assert.equal(options.agent, "dsh");
  assert.equal(options.workspace, "/tmp/demo");
  assert.equal(options.timeoutMs, 5000);
  assert.throws(() => parseArgs(["--agent", "dsh"]), /--workspace are required/);
});
