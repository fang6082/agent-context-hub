# ACP 冒烟验证

`src/smoke.mjs` 是一个最小的 ACP 客户端验证器，用于验证以下链路：

1. `initialize` 协议握手与能力协商；
2. 在指定工作区执行 `session/new` 创建会话，保存子会话 ID；
3. `session/prompt` 发送携带工作区上下文包的消息并接收返回；
4. 按 Agent 声明的能力执行 `session/resume`（或回退 `session/load`）；
5. 恢复后再次发送跟进消息；
6. `session/close` 关闭会话。

验证器**永远不会批准权限请求**（统一返回 `cancelled`），不会替你执行敏感操作。每次运行都会在工作区内生成一份本地记录（默认 `.acp-smoke/`，已被 `.gitignore` 忽略），其中包含每一步的状态、耗时、错误和收到的更新摘要。

## 运行方式

```bash
npm install
npm run smoke -- --agent dsh --workspace /absolute/path/to/workspace
npm run smoke -- --agent kimi --workspace /absolute/path/to/workspace
```

常用参数见 `npm run smoke -- --help`。

DSH 需要访问自己的 profile 目录。若在工作区沙箱中运行，可使用工作区本地的 `DSH_HOME`（例如符号链接账号文件），或直接在普通终端中运行。

## 当前实测结果（2026-12-14）

| Agent | 版本 | initialize | session/new | prompt | resume | close |
|---|---|---|---|---|---|---|
| Kimi Code CLI | 2.10.0 | ✅ | ⛔ 返回 `Authentication required`，需先 `kimi` → `/login` | 未执行 | 未执行 | 未执行 |
| DSH（Desktop，ACP profile） | 0.2.2-rc.5 | ✅ | ✅ | ⛔ 模型路由返回 `Insufficient Balance`（账户余额问题，非协议问题） | 未执行 | ✅ |

结论：两个 Agent 的 ACP 握手均已实测通过；DSH 的会话创建与关闭已实测通过。剩余的 prompt/resume 验证分别被 Kimi 登录状态和 DSH 账户余额阻断，解除阻断后重新运行同一命令即可完成全链路验证。

## 已知限制

- 不同 Agent 声明的能力不同（例如 DSH 未声明 `loadSession`，Kimi 声明了完整会话能力集合），验证器按能力选择恢复方式或跳过；
- 验证记录可能包含工作区路径和提示词，属于本地调试文件，不应提交；
- 该验证器不是工作台 UI，只是协议链路的冒烟测试。
