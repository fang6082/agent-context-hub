import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../public/markdown.js";

test("renders fenced code with language and copy button", () => {
  const html = renderMarkdown("```js\nconst a = 1 < 2;\n```");
  assert.match(html, /class="md-code"/);
  assert.match(html, /data-lang="js"/);
  assert.match(html, /class="md-copy"/);
  assert.match(html, /const a = 1 &lt; 2;/, "code must be escaped");
});

test("renders headings, lists, tables and inline styles", () => {
  const html = renderMarkdown("## 标题\n\n- 一\n- 二\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n**粗** 和 `代码`");
  assert.match(html, /<h3>标题<\/h3>/);
  assert.match(html, /<ul><li>一<\/li><li>二<\/li><\/ul>/);
  assert.match(html, /<th>a<\/th>/);
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<code>代码<\/code>/);
});

test("renders safe images and rejects javascript urls", () => {
  const ok = renderMarkdown("![图](/api/attachments/abc)");
  assert.match(ok, /<img class="md-image" src="\/api\/attachments\/abc"/);

  const bad = renderMarkdown("[点我](javascript:alert(1))");
  assert.doesNotMatch(bad, /href="javascript:/);
});

test("escapes raw html to prevent injection", () => {
  const html = renderMarkdown('<img src=x onerror="alert(1)">');
  assert.doesNotMatch(html, /onerror="alert/);
  assert.match(html, /&lt;img/);
});