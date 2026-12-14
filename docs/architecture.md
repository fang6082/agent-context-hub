# 架构设计（草案）

## 1. 设计目标

第一版只解决四件事：

1. 用户可以选择工作区并创建聊天会话；
2. 工作台可以调用受支持的 Agent，并接收结构化返回；
3. 工作台可以保存消息、任务状态和 Agent 子会话映射；
4. 用户切换 Agent 时，工作台可以显式传递当前工作区的相关上下文。

自动任务路由、多 Agent 并发协作、云同步和语义记忆均不属于第一版。

## 2. 核心原则

### 2.1 工作台拥有跨 Agent 上下文

Agent 子会话用于继续该 Agent 的执行，不作为跨工具记忆的唯一来源。工作台保存自己的会话、消息和上下文项目，避免某个 Agent 会话损坏或无法恢复时丢失全部工作记录。

### 2.2 协议适配与上下文管理分离

- **Agent 适配层**负责进程生命周期、协议握手、能力查询、消息发送、流式事件、权限请求和取消；
- **上下文层**负责选择工作区资料、组织上下文包、保存结果和生成摘要。

ACP 是第一批接入方式，但架构不假设所有 Agent 都支持 ACP。

### 2.3 能力驱动 UI

连接 Agent 后先执行初始化并记录能力。恢复会话、列出历史、图片输入、终端反向调用等功能，只有 Agent 明确支持时才在界面中启用。

## 3. 逻辑组件

```text
工作台界面
  ├─ 工作区管理
  ├─ 会话管理
  ├─ 消息与工具状态展示
  └─ 权限与错误处理
          │
          ▼
应用服务层
  ├─ Workspace / Conversation Service
  ├─ Agent Session Manager
  ├─ Context Builder
  └─ Local Repository（MVP 使用 SQLite）
          │
          ▼
Agent Adapter Layer
  ├─ ACP Client
  │    ├─ DSH
  │    └─ Kimi Code CLI
  └─ Future Adapters
```

## 4. 最小数据模型

### Workspace

- `id`
- `name`
- `path`
- `created_at`
- `updated_at`

### Conversation

- `id`
- `workspace_id`
- `title`
- `status`
- `created_at`
- `updated_at`

### AgentSession

- `id`
- `conversation_id`
- `agent_kind`
- `agent_session_id`
- `cwd`
- `capabilities`
- `status`

同一工作台会话可以在切换 Agent 后关联多个子会话，但任何时刻只指定一个当前执行 Agent。

### Message

- `id`
- `conversation_id`
- `role`
- `content`
- `status`
- `agent_session_id`
- `created_at`

### ContextItem

- `id`
- `workspace_id`
- `kind`：`workspace_summary`、`decision`、`task_summary`、`constraint`
- `content`
- `source_conversation_id`
- `pinned`
- `created_at`
- `updated_at`

## 5. 会话执行流程

1. 用户选择工作区和 Agent；
2. 工作台启动或复用对应 Agent 进程，并完成初始化；
3. 新建会话时传入工作区目录，保存返回的子会话 ID；
4. 用户发送消息，工作台保存输入并调用 Agent；
5. 工作台持续接收消息、工具进度、权限请求和错误；
6. 本轮结束后保存最终状态，而不是只保存最后一段文本；
7. 需要切换 Agent 时，由 Context Builder 生成新的上下文包，再创建或恢复目标 Agent 会话。

## 6. 可靠性与安全边界

- 处理进程退出、超时、认证失败、协议错误和用户取消；
- 默认显示敏感命令和文件修改的权限请求；
- 不通过 GUI 自动化绕过官方接口限制；
- 不把凭据写入消息库或日志；
- 第一版不允许多个 Agent 默认并发修改同一工作区；
- 恢复失败时允许“携带摘要创建新会话”，不能伪装成已恢复原会话。
