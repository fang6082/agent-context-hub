# Agent Context Hub · 跨 AI 记忆库

> 把你在各家 AI 里的对话统一保存到本地，随时搜索查看，并通过 MCP 共享给所有 AI 工具。**数据 100% 只存在你自己的电脑上。**

![License](https://img.shields.io/badge/license-MIT-blue)

## 它能做什么

- **自动采集**：监听本机 Claude Code、Codex、Cursor、DSH、Kimi Desktop 的会话文件，新对话自动入库；
- **统一浏览**：一个界面翻看所有 AI 的历史对话，按来源筛选；
- **全文搜索**：跨全部 AI 秒搜任何聊过的内容（中文友好）；
- **完整保留**：消息原文、代码块、表格无损保存，随时回读；
- **MCP 共享**：任何支持 MCP 的 AI 工具接入后，都能查到你在其他 AI 里聊过什么；
- **本地优先**：SQLite 本地存储，断网可用，不传任何数据到网络。

## 快速开始

```bash
npm start
# 打开 http://127.0.0.1:4317
```

启动时会自动扫描一次并开启常驻监听，之后各家 AI 的新对话会自动出现在界面里。

## 界面操作

| 操作 | 位置 |
|---|---|
| 搜索全部记忆 | 左侧搜索框，输入即搜 |
| 按来源筛选 | 全部 / DSH / Cursor / Claude / Codex / Kimi 标签 |
| 查看完整对话 | 点击左侧任意会话 |
| 立即采集新对话 | 顶部「扫描」按钮 |
| 开关常驻监听 | 顶部「监听」按钮（默认已开启） |
| 切换主题 | 右下角：浅色 / 深色 / 随系统 |

## 命令行（可选）

```bash
npm run memory:scan            # 手动扫描
npm run memory:watch           # 常驻监听
npm run memory:search -- 关键词  # 搜索
npm run memory:recent          # 最近会话
node src/cli.mjs fetch <id>    # 查看完整对话
node src/cli.mjs stats         # 统计
```

## 让 AI 工具查到这些记忆（MCP）

在支持 MCP 的工具（DSH、Claude Code、Cursor 等）的配置中加入：

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-context-hub/src/mcp-server.mjs"]
    }
  }
}
```

提供三个工具：`memory_search`（跨 AI 搜索）、`memory_fetch`（读完整对话）、`memory_recent`（最近动态）。

## 数据来源与边界

| 来源 | 采集方式 |
|---|---|
| Claude Code | 读取 `~/.claude/projects/**/*.jsonl` |
| Codex | 读取 `~/.codex/sessions/**/*.jsonl` |
| Cursor | 读取 `~/.cursor/projects/*/agent-transcripts/*.jsonl` |
| DSH | 读取桌面端 sessions 目录（自研多帧 zstd 解码器） |
| Kimi Desktop | 读取本地 Agent 转录 `~/Library/Application Support/kimi-desktop/daimon-share/daimon/agents/main/memory/transcripts/days/**/*.jsonl`，跨天合并同一会话、过滤工具结果与后台通知，并从 `conversations.sqlite` 只读取真实标题和工作目录 |
| 网页 / 云端对话（Kimi 普通聊天、ChatGPT 等） | 数据在云端，本地无明文会话文件，暂不支持 |

采集全程**只读**各工具的本地文件，不修改、不删除任何原始数据。

## 开发

```bash
npm run check   # 语法检查 + 全部测试
npm test        # 只跑测试
```

## 许可证

[MIT](LICENSE)
