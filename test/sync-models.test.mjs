import test from "node:test";
import assert from "node:assert/strict";
import { extractLlmEntries, mergeManagedSection } from "../src/sync-models.mjs";

const DESKTOP_PATCH = `# comment
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 1
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: moonshotai-cn
    model: kimi-k3
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      moonshotai-cn:
        models:
          - id: kimi-k3
- id: vision-router
  config:
    providers:
      - provider: codearts
`;

test("extractLlmEntries keeps only LLM-related entries", () => {
  const entries = extractLlmEntries(DESKTOP_PATCH);
  assert.match(entries, /agent-default-model/);
  assert.match(entries, /llm-pi-ai/);
  assert.match(entries, /vision-router/);
  assert.doesNotMatch(entries, /ui-settings-general/);
});

test("mergeManagedSection replaces factory default and is idempotent", () => {
  const factory = "# comment\n[]\n";
  const entries = extractLlmEntries(DESKTOP_PATCH);
  const merged = mergeManagedSection(factory, entries);
  assert.match(merged, /BEGIN agent-context-hub managed sync/);
  assert.match(merged, /moonshotai-cn/);
  assert.doesNotMatch(merged, /\[\]/);

  const again = mergeManagedSection(merged, entries);
  assert.equal(again, merged, "second merge is idempotent");

  const updated = mergeManagedSection(merged, "- id: llm-pi-ai\n  changed: true");
  assert.match(updated, /changed: true/);
  assert.doesNotMatch(updated, /moonshotai-cn/);
});

test("mergeManagedSection preserves user content outside markers", () => {
  const entries = extractLlmEntries(DESKTOP_PATCH);
  const first = mergeManagedSection("", entries);
  const userEdit = `${first}- id: my-own-entry\n  keep: true\n`;
  const remerged = mergeManagedSection(userEdit, entries);
  assert.match(remerged, /my-own-entry/);
});
