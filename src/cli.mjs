#!/usr/bin/env node
/**
 * 记忆采集 CLI：
 *   node src/cli.mjs scan [app...]     扫描采集（全部或指定来源）
 *   node src/cli.mjs watch             常驻监听，边聊边同步
 *   node src/cli.mjs search <关键词>   跨所有 AI 全文搜索
 *   node src/cli.mjs recent [app]      最近会话
 *   node src/cli.mjs fetch <id>        查看某段完整对话
 *   node src/cli.mjs stats             采集统计
 */
import { openMemoryStore } from "./collect/store.mjs";
import { scanSources, SOURCES } from "./collect/scanner.mjs";
import { startWatcher } from "./collect/watcher.mjs";

const [command, ...args] = process.argv.slice(2);
const store = openMemoryStore(process.env.MEMORY_DB);

const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "-");

switch (command) {
  case "scan": {
    const report = await scanSources(store, { apps: args.length ? args : undefined });
    for (const [app, result] of Object.entries(report)) {
      console.log(`${app.padEnd(8)} 扫描 ${result.scanned ?? 0} / 共 ${result.total ?? "-"} 个文件，入库 ${result.saved ?? 0} 个会话`);
    }
    break;
  }
  case "watch": {
    console.log("监听中（Ctrl+C 停止）…");
    startWatcher(store, {
      onSync: (app, result) => {
        if (result?.saved > 0) console.log(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${app} 同步 ${result.saved} 个会话`);
      },
    });
    break;
  }
  case "search": {
    const query = args.join(" ");
    if (!query) throw new Error("用法：search <关键词>");
    const results = store.search(query);
    for (const row of results) {
      console.log(`\n[${row.app}] ${row.title ?? "(无标题)"}`);
      console.log(`  ${row.id} · ${fmtTime(row.ts)}`);
      console.log(`  ${row.snippet}`);
    }
    console.log(`\n共 ${results.length} 条`);
    break;
  }
  case "recent": {
    const rows = store.recent({ app: args[0] });
    for (const row of rows) {
      console.log(`[${row.app}] ${row.title ?? "(无标题)"}\n  ${row.id} · ${fmtTime(row.updated_at)} · ${row.message_count} 条消息`);
    }
    break;
  }
  case "fetch": {
    const id = args[0];
    const data = store.fetchConversation(id);
    if (!data) throw new Error(`找不到会话：${id}（用 search/recent 查看 id）`);
    console.log(`# ${data.conversation.title ?? data.conversation.id}`);
    console.log(`来源：${data.conversation.app} · ${data.conversation.project ?? "-"}\n`);
    for (const message of data.messages) {
      const role = message.role === "user" ? "你" : message.role === "assistant" ? "AI" : message.role;
      console.log(`--- ${role} (${fmtTime(message.ts)}) ---\n${message.content}\n`);
    }
    break;
  }
  case "stats": {
    const stats = store.stats();
    console.log(`会话 ${stats.conversations} 个 · 消息 ${stats.messages} 条`);
    for (const row of stats.byApp) {
      console.log(`  ${row.app.padEnd(8)} 会话 ${row.conversations} · 消息 ${row.messages}`);
    }
    break;
  }
  default:
    console.log(`用法：node src/cli.mjs <scan|watch|search|recent|fetch|stats>
来源：${Object.keys(SOURCES).join(", ")}`);
}
