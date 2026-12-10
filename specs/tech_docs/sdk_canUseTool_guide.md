# Builtin Claude 工具权限架构

本文描述 Builtin Claude Agent SDK 的工具可见性、`canUseTool` 与 hooks 如何共同形成 MyAgents 权限边界。Integrated DSH 与 External Runtime 由 `session-engine` adapter 和各 Runtime 原生协议拥有，不复用本文回调。

SDK 类型与行为必须先核对当前安装的：

- `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`；
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts`；
- 对应 native package / SDK 实现及 [Claude Agent SDK TypeScript 参考](https://code.claude.com/docs/en/agent-sdk/typescript)。

## 可见性不等于授权

三层职责不能互换：

| 层 | Owner | 回答的问题 |
| --- | --- | --- |
| Tool surface | `tools`、`allowedTools`、`disallowedTools`、MCP map | 模型能否看见或调用这个名字 |
| Permission policy | `canUseTool`、session grants、用户卡片 | 当前调用是否允许 |
| Hard invariant | `PreToolUse` / `PermissionRequest` 等 hook | 绕过普通 permission resolver 的路径是否仍安全 |

Prompt 或 tool description 只帮助模型选择工具，不构成权限控制。MCP server 被用户关闭后，所有允许路径都必须重新检查 effective MCP set，不能让旧的 session grant 绕过 enablement。

## Permission mode 映射

MyAgents 在 Query 创建时把产品模式映射到 SDK mode：

| MyAgents | SDK | 语义 |
| --- | --- | --- |
| `auto` | `acceptEdits` | 编辑自动接受，其它调用按产品 policy |
| `plan` | `plan` | 只允许规划期安全 surface |
| `fullAgency` | `bypassPermissions` | 用户明确选择的最大权限 |
| `custom` | `default` | 逐项规则和确认 |

`allowDangerouslySkipPermissions` 在 Query birth 时开启，使 live Session 能切到 `bypassPermissions`。这也意味着不能假设 SDK 一定调用 `canUseTool`；hard invariant 必须放在所有 mode 都执行的 hook。

## canUseTool 返回契约

SDK 的 `PermissionResult` 将 `updatedInput` 定义为可选字段。MyAgents 返回允许结果时始终传入该字段：

```ts
{
  behavior: 'allow',
  updatedInput: input
}
```

AskUserQuestion 等会改变输入的工具返回补全后的 input，普通允许原样回传。拒绝返回用户可理解的 `message`；控制转移工具在用户取消时使用 `interrupt: true`，防止模型把取消当作普通 tool error 后继续执行。

不要从旧示例猜 SDK shape，类型字段和 hook output 以已安装 `sdk.d.ts` 为准。

## Hard gates

### Plan mode

SDK 可在无需宿主确认的路径跳过 `canUseTool`。产品的只读保证和权限切换竞态由 `PreToolUse` 使用 `src/server/utils/plan-mode-gate.ts` 的共享策略裁决。

有效 mode 同时观察 hook 的 `permission_mode` 与 Sidecar 的 live mirror；任一表示 plan 都按 plan 处理，以关闭切换期间的异步窗口。非只读工具 fail closed。`canUseTool` 与 hook 共用同一 policy，不能各维护一份名单。

### 不支持交互的 Channel

AskUserQuestion、EnterPlanMode、ExitPlanMode 等需要原生 UI 的工具，在不支持 native card 的 IM / Channel 上由 tool visibility 与 `PreToolUse` 双重阻止，并提示模型改用普通文本。不能发出无人能够回答的 permission request。

Builtin 工作 Agent 从 Session 的 `workerOrigin` 获取无人值守策略：Query 设置 `permissionPrompts: 'none'`，并由 `PreToolUse` 拒绝需要原生 UI 的工具。打开其 Chat Tab 不改变这个执行约束。其它 Runtime 的同类处理见 [工作 Agent 出生与运行](session_architecture.md#工作-agent-出生与运行)。

### Background sub-agent

`run_in_background` sub-agent 的 gated tool 由 SDK `PermissionRequest` hook 决策，不保证经过前台 `canUseTool`。当前 owner 为：

- `src/server/utils/background-agent-permission.ts`：pure policy；
- Query exact-task registry：确认 `agent_id` 是否属于仍在运行的 background task；
- `PermissionRequest` hook：检查 MCP enablement，再继承允许 grant 或应用 background policy。

无法确认 background identity 时 passthrough，让 SDK 保持默认拒绝方向；不能猜测为前台或自动放行。

## 用户确认 lifecycle

SDK `canUseTool.mcpServer` 与 hook `mcp_server` 是工具服务来源的事实。只有 `source: sdk` 且处于当前 Query 已安装集合的 context-injected MCP 才能走应用内置信任入口；同名 plugin/project/dynamic 或缺失来源不能继承。MCP Session grant 按工具名、server 原名和 source 隔离；enablement 仍由原 MCP policy 裁决。PreToolUse 在 bypass 下同样阻止禁用服务和冒用保留名。

插件 MCP 的启用由当前 Query 的 `Options.plugins` 管理，不套用独立的用户 MCP 选择列表；仍需经过普通审批和 plan gate，也不能凭同名获得内置信任。桌面的产品 CLI 自动放行只适用于未携带以下单次约束的调用。

`defaultToNo` / `suppressAlwaysAllowRule` 是单次审批约束，保存在 `pendingPermissions` 并通过 SSE、REST replay 投影到 Chat/Companion。受约束请求不复用普通 Session grant 或同名请求级联批准；禁止持久放行时 UI 隐藏该选项，server 也拒绝 `always_allow`（保留请求供重新作答）。`defaultToNo` 把初始焦点落在拒绝按钮，不增加单键允许快捷方式。显式 fullAgency/headless 产品策略保持既有语义。

`pendingPermissions`、`pendingAskUserQuestions` 与 plan interaction map 表示 Query 正在等待用户。它们没有 wall-clock timeout：

- 用户可能长时间阅读或切走应用；
- inactivity watchdog 必须把 pending human interaction 视为合法停顿；
- 请求由用户回答/取消、SDK AbortSignal、停止执行或 Query 退役时的 finally drain 结束。

不要给 permission promise 增加任意分钟数 timer。真正需要的边界是所有 terminal path 都能清理 map、解除 listener，并且 late response 不能命中新 Query。

Abort handler 必须先确认 entry 仍 pending，再 reject `AbortError`。如果用户回答与 SDK abort 交错，不能先 resolve deny 再让 SDK生成第二个 `tool_result`。

## AskUserQuestion

`handleAskUserQuestion()` 负责：

1. 验证 questions、options 和字段大小；
2. 生成 request ID 并广播到支持的 UI；
3. 注册 abort-aware pending entry；
4. 接收 renderer / native Channel card 的答案；
5. 把 index-keyed UI 答案投影为当前 SDK 读取的 question-text keys；
6. 通过 `updatedInput.answers` 交回 SDK。

用户取消返回 deny + interrupt。当前 host 不支持 native card 时 fail closed，并要求模型用普通文本询问；不能把 request 丢到没有 response route 的 event bus。

Chat 与 Companion 的问答表单保留 `requestId` 和提交 Promise。只有后端明确 `success=true` 才移除对应卡片；失败保留答案、显示错误并恢复操作。旧 request 的回执不能清新问题，取消也必须走对应的产品响应入口。

Permission card 与 AskUserQuestion card 是两种协议：前者回答 allow/deny，后者返回结构化答案。不得复用 payload shape 或 response endpoint。

## SSE 与 UI 投影

新增权限、问答或 plan 事件时必须同步：

- Sidecar broadcaster；
- Renderer `SseConnection` event allowlist；
- Tab / Floating / Channel 对应 reducer；
- response API 与 abort cleanup；
- Session 切换、unmount 和 reconnect 行为。

只在 server emit 一个新 event 会被前端白名单静默丢弃。

## 修改与验证

改权限逻辑时至少验证：

- 每个产品 mode 到 SDK mode 的映射；
- allow 都携带正确 `updatedInput`；
- plan hard gate 在 `canUseTool` 被跳过时仍拒绝写工具；
- background `PermissionRequest` 的 confirmed / unknown identity、MCP disabled 和 grant；
- AskUserQuestion answer mapping、cancel、abort 与 response/abort race；
- pending interaction 不触发 inactivity failure，所有 Query terminal path 会 drain；
- 不支持 native interaction 的 Channel 不产生悬空请求；
- SSE allowlist 和各 UI surface 能消费对应事件。
