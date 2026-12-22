# Agent Context Hub

> **项目状态：Early Prototype（早期原型）**。仓库包含设计文档、一个可运行的本地工作台（工作区/会话/上下文管理 + ACP 调用），以及 ACP 冒烟验证器。

An early-stage, open-source workbench for managing coding-agent workspaces and sessions while sharing curated context across agents.

## 快速开始

```bash
npm install
npm start
# 打开 http://127.0.0.1:4317
```

在界面中：添加工作区（本地目录）→ 新建会话（选择 DSH 或 Kimi Code CLI）→ 开始聊天。切换 Agent 时，工作台会自动携带当前工作区的上下文。

前置条件：

- **Kimi Code CLI**：需先安装并登录（终端运行 `kimi`，输入 `/login`）；
- **DSH**：需安装 DeepSeek Harness（Desktop 或 CLI），ACP profile 使用的模型路由需要有可用额度。

DSH 模型目录会**自动同步**：服务启动时把 desktop profile 里的模型提供商写入 ACP profile，并监听配置变化实时更新，无需手动操作。你在 DSH 图形界面添加模型后，新会话会自动出现对应选项。

数据保存在本地 `data/hub.sqlite`（已 gitignore）。其他命令：`npm run check`（语法检查 + 测试）、`npm run smoke`（ACP 链路冒烟验证）。

## 项目目标

Agent Context Hub 希望成为一个统一的 Agent 工作台，帮助用户：

- 管理本地工作区和聊天会话；
- 通过标准协议调用编程 Agent，并接收流式结果；
- 在切换 Agent 时，把当前工作区的相关上下文显式传递给新 Agent；
- 保存任务结果、重要决定和会话映射，减少重复解释。

它首先是一个**可靠的工作台和上下文管理者**，而不是试图取代所有 Agent 的“超级智能体”。

## 计划中的最小可行版本（MVP）

- 工作区添加、查看和移除；
- 聊天会话创建、列表、继续和关闭；
- 手动选择 Agent，不做自动路由；
- 基于 ACP 的会话创建、消息发送、流式返回和取消；
- 文件修改、命令执行等工具状态及权限请求展示；
- 使用 SQLite 保存工作区、会话、消息和 Agent 子会话 ID；
- 基于“工作区摘要 + 重要决定 + 最近任务摘要”的上下文共享。

## 第一批适配对象

- DeepSeek Harness（DSH）；
- Kimi Code CLI。

Kimi Desktop 与 Kimi Code CLI 是不同的接入对象。只有 GUI、且没有官方可编程接口的应用，不纳入第一批适配范围，也不计划通过模拟鼠标键盘进行控制。

## 上下文共享原则

1. **工作台是上下文的权威来源**：子 Agent 的会话是执行状态，不是跨工具记忆的替代品。
2. **共享提炼后的上下文，不默认复制全部聊天**：每次只携带当前任务需要的资料。
3. **保存来源和会话映射**：需要追溯时，可以回到原始 Agent 会话或归档文件。
4. **能力显式协商**：恢复会话、历史列表、图片输入等功能不能假定所有 Agent 都支持。
5. **默认本地、最小权限**：云端同步和自动语义检索不是 MVP 的前置条件。

## 跨 AI 记忆采集（新增）

本地采集各家 AI 的历史对话到统一记忆库，支持全文搜索，并通过 MCP 暴露给所有 AI 工具：

```bash
npm run memory:scan            # 扫描采集（Claude Code / Codex / Cursor / DSH / Kimi Code）
npm run memory:watch           # 常驻监听，边聊边同步
npm run memory:search -- 关键词  # 跨所有 AI 搜索
npm run memory:recent          # 最近会话
node src/cli.mjs fetch <id>    # 查看完整对话
npm run memory:mcp             # 启动 MCP server（供各 AI 工具接入）
```

MCP 接入示例（DSH / Claude Code / Cursor 等支持 MCP 的工具通用）：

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

工具：`memory_search`（跨 AI 搜索）、`memory_fetch`（读完整对话）、`memory_recent`（最近动态）。

详见：[架构设计](docs/architecture.md) · [工作区上下文共享](docs/context-sharing.md) · [ACP 冒烟验证](docs/acp-verification.md) · [贡献指南](CONTRIBUTING.md)

## 非目标

- 不保证兼容所有 Agent 或所有历史会话；
- 不通过 GUI 自动化控制没有官方接口的桌面应用；
- 不在 MVP 中实现多 Agent 并发修改同一工作区；
- 不把完整聊天记录无筛选地发送给每个 Agent；
- 不默认上传用户对话、代码或凭据到云端。

## 路线图

- [x] 完成 ACP 客户端技术验证：工作区、会话、消息、返回、取消与恢复（握手与 DSH 会话创建/关闭已实测；Kimi 需先登录，DSH prompt 受账户余额限制，详见[验证记录](docs/acp-verification.md)）；
- [ ] 实现工作区和会话管理的最小界面；
- [ ] 实现 DSH 与 Kimi Code CLI 适配；
- [ ] 实现工作区级上下文包和任务摘要；
- [ ] 根据实际使用结果评估自动摘要、检索和更多适配器。

## 许可证

[MIT](LICENSE)
