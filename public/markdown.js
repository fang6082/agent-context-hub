/**
 * 极简 Markdown 渲染器（无外部依赖）。
 * 安全策略：先整体转义 HTML，再只生成受控标签；链接/图片 URL 经过白名单校验。
 */

const SAFE_URL = /^(https?:\/\/|data:image\/|\/api\/attachments\/|mailto:|#)/i;

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeUrl(url) {
  const trimmed = String(url ?? "").trim();
  if (!trimmed) return null;
  return SAFE_URL.test(trimmed) ? trimmed : null;
}

function renderInline(text) {
  let out = escapeHtml(text);

  // 行内代码优先，避免其中内容被后续规则改写
  const codes = [];
  out = out.replace(/`([^`\n]+)`/g, (_match, code) => {
    codes.push(code);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });

  // 图片 ![alt](url)
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, url) => {
    const safe = safeUrl(url);
    if (!safe) return escapeHtml(match);
    return `<img class="md-image" src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}" loading="lazy">`;
  });

  // 链接 [text](url)
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, url) => {
    const safe = safeUrl(url);
    if (!safe) return escapeHtml(match);
    return `<a href="${escapeHtml(safe)}" target="_blank" rel="noreferrer noopener">${label}</a>`;
  });

  // 强调
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");

  // 还原行内代码
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_match, index) => `<code>${codes[Number(index)]}</code>`);
  return out;
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

export function renderMarkdown(source) {
  const text = String(source ?? "").replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  const html = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    // 围栏代码块
    const fence = line.match(/^\s*```(\S*)\s*$/);
    if (fence) {
      const lang = fence[1] || "text";
      const buffer = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        buffer.push(lines[index]);
        index += 1;
      }
      index += 1; // 跳过结束围栏
      const code = escapeHtml(buffer.join("\n"));
      html.push(
        `<div class="md-code" data-lang="${escapeHtml(lang)}">` +
          `<div class="md-code-head"><span class="md-lang">${escapeHtml(lang)}</span>` +
          `<button type="button" class="md-copy" data-copy>复制</button></div>` +
          `<pre><code>${code}</code></pre></div>`,
      );
      continue;
    }

    // 标题
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length + 1; // h2..h5（h1 留给会话标题）
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    // 分隔线
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      html.push("<hr>");
      index += 1;
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      const buffer = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        buffer.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      html.push(`<blockquote>${renderMarkdown(buffer.join("\n"))}</blockquote>`);
      continue;
    }

    // 表格
    if (
      /\|/.test(line) &&
      index + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s:|-]*$/.test(lines[index + 1]) &&
      /-/.test(lines[index + 1])
    ) {
      const header = splitTableRow(line);
      index += 2;
      const rows = [];
      while (index < lines.length && /\|/.test(lines[index]) && lines[index].trim()) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
      }
      const head = header.map((cell) => `<th>${renderInline(cell)}</th>`).join("");
      const body = rows
        .map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join("")}</tr>`)
        .join("");
      html.push(`<div class="md-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`);
      continue;
    }

    // 列表
    const listMatch = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[2]);
      const items = [];
      while (index < lines.length) {
        const item = lines[index].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (!item || /\d+\./.test(item[2]) !== ordered) break;
        items.push(`<li>${renderInline(item[3])}</li>`);
        index += 1;
      }
      const tag = ordered ? "ol" : "ul";
      html.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    // 空行
    if (!line.trim()) {
      index += 1;
      continue;
    }

    // 段落（连续非空行合并）
    const buffer = [];
    while (index < lines.length && lines[index].trim() && !/^\s*(```|#{1,4}\s|>|\s*[-*+]\s|\s*\d+\.\s)/.test(lines[index])) {
      buffer.push(lines[index]);
      index += 1;
    }
    html.push(`<p>${renderInline(buffer.join("\n")).replaceAll("\n", "<br>")}</p>`);
  }

  return html.join("\n");
}