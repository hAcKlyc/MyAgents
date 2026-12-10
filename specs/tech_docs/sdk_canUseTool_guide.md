# Builtin Claude 工具权限架构

本文说明内置 Claude Agent SDK（`builtin`）中工具可见性、`canUseTool` 回调与 hook 如何共同构成 MyAgents 的权限边界。Integrated DSH 与外部 Runtime 分别由对应 `session-engine` adapter 与原生协议控制，不复用本文回调。

修改权限实现前，须先核对当前安装的 SDK 定义：

- `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`
- `node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts`
- 对应原生包实现及 [Claude Agent SDK TypeScript 参考](https://code.claude.com/docs/en/agent-sdk/typescript)

## 可见性不等于授权

三层职责严格分离，不可互相替代：

| 层次 | 实现位置 | 回答的问题 |
| --- | --- | --- |
| 工具可见性 | `tools`、`allowedTools`、`disallowedTools`、MCP map | 模型能否看见或发起该工具调用 |
| 权限策略 | `canUseTool`、Session 授权、用户确认卡片 | 当前调用是否获得许可 |
| 硬约束门禁 | `PreToolUse` / `PermissionRequest` 等 hook | 绕过常规权限回调的路径是否仍然安全 |

Prompt 文案与工具简介只帮助模型选择工具，不构成权限控制。用户关闭某个 MCP server 后，所有放行路径都必须重新检查当前有效 MCP 集合，防止旧的 Session 授权绕过启用开关。

## 权限模式映射

Query 创建时将产品权限模式映射为 SDK 模式：

| MyAgents 模式 | SDK 模式 | 语义 |
| --- | --- | --- |
| `auto` | `acceptEdits` | 自动允许编辑，其余调用按产品策略判断 |
| `plan` | `plan` | 仅允许规划期只读工具 |
| `fullAgency` | `bypassPermissions` | 用户显式选择的最大权限 |
| `custom` | `default` | 逐项按规则与人工确认放行 |

Query 创建时启用 `allowDangerouslySkipPermissions`，使运行中会话可以切换到 `bypassPermissions`。这也意味着不能假定 SDK 必然调用 `canUseTool`，所有不可违背的安全约束都必须落在全模式触发的 hook 中。

## `canUseTool` 返回约定

SDK 的 `PermissionResult` 将 `updatedInput` 定义为可选，MyAgents 在放行时始终显式回传：

```ts
{
  behavior: 'allow',
  updatedInput: input,
}
```

`AskUserQuestion` 等需要补全参数的工具返回更新后的 `input`，普通放行原样回传。拒绝时返回面向模型可读的 `message`；控制转移类工具在用户取消时额外设置 `interrupt: true`，避免模型将取消当成普通工具错误继续执行。具体字段与 hook 输出格式以已安装 `sdk.d.ts` 为准。

## 硬约束门禁

### Plan 模式

SDK 在无需宿主确认的路径上可能跳过 `canUseTool`。产品级只读保证与权限切换竞态由 `PreToolUse` 结合 `src/server/utils/plan-mode-gate.ts` 共享策略统一拦截：

- 同时检查 hook 入参的 `permission_mode` 与 Sidecar 内存态，任一指示为 `plan` 即按只读模式处理，消除异步切换窗口；
- 非只读工具一律校验失败即拒绝；
- `canUseTool` 与 `PreToolUse` 共用同一份策略，禁止各维护一套名单。

### 无交互渠道与工作 Agent

`AskUserQuestion`、`EnterPlanMode`、`ExitPlanMode` 等依赖原生卡片的工具，在不支持原生交互的 IM / Agent Channel 上通过工具可见性与 `PreToolUse` 双重拦截，并提示模型改用普通文本沟通，杜绝发出无人能响应的挂起请求。

Builtin 工作 Agent（Worker Agent）从 Session 的 `workerOrigin` 继承无人值守约束：Query 配置 `permissionPrompts: 'none'`，并由 `PreToolUse` 拒绝所有需要原生 UI 的工具；即使在桌面打开其 Chat Tab 也不解除该约束。其他 Runtime 的同类处理见 [工作 Agent 创建与运行](session_architecture.md#工作-agent-出生与运行)。

### 后台子 Agent

`run_in_background` 子 Agent 的受控工具由 SDK `PermissionRequest` hook 决定，未必经过前台 `canUseTool`。处理链路如下：

- `src/server/utils/background-agent-permission.ts` 提供纯策略判定；
- Query 精确任务表核实 `agent_id` 是否属于仍在运行的后台任务；
- `PermissionRequest` hook 先校验 MCP 启用状态，再继承允许的授权或应用后台策略。

无法确认后台身份时直接透传，让 SDK 维持默认拒绝，绝不猜测为前台调用或自动放行。

## MCP 来源校验与单次审批约束

SDK `canUseTool.mcpServer` 与 hook `mcp_server` 提供工具来源事实：

- 只有 `source: 'sdk'` 且属于当前 Query 已安装集合的上下文注入 MCP 才可走内置信任入口；同名 plugin / project / dynamic 或缺失来源的服务不可继承信任。
- MCP Session 授权按工具名、原服务名与 `source` 隔离；启用状态仍受全局与会话 MCP 策略约束。`PreToolUse` 在 `bypassPermissions` 下同样拦截已禁用服务和冒用保留名。
- 插件 MCP 的启用由当前 Query 的 `Options.plugins` 管理，不套用独立用户 MCP 列表，仍需经过常规审批与 Plan 门禁。

桌面端产品 CLI 自动放行仅适用于未携带单次审批约束的调用。`defaultToNo` 与 `suppressAlwaysAllowRule` 保存在 `pendingPermissions` 并经 SSE 与 REST 重放同步至 Chat / Companion：

- 受约束请求不复用普通 Session 授权，也不因同名请求级联批准；
- 启用 `suppressAlwaysAllowRule` 时前端隐藏「总是允许」按钮，服务端同样拒绝 `always_allow`（保留待处理请求供重新选择）；
- 启用 `defaultToNo` 时初始焦点落在拒绝按钮，不提供单键允许快捷键；显式 `fullAgency` / headless 策略保持原语义。

## 用户确认生命周期与 `AskUserQuestion`

### 挂起状态与中断清理

`pendingPermissions`、`pendingAskUserQuestions` 与 plan 交互表代表 Query 正在等待人工操作，**严禁设置固定墙钟超时**：

- 用户可能长时间阅读或切走窗口，无响应 watchdog 必须将待确认交互视为合法等待；
- 待确认请求仅在用户回答/取消、SDK `AbortSignal`、显式停止或 Query 关闭时的 `finally` 清理阶段结束，且所有终态路径必须解除监听并防止迟到回执命中新 Query；
- Abort 处理器必须先确认条目仍在挂起再拒绝 `AbortError`，防止用户作答与 SDK abort 交错时产生双份 `tool_result`。

### `AskUserQuestion`

`handleAskUserQuestion()` 依次完成：校验问题与选项大小 → 生成 `requestId` 并广播至支持的界面 → 注册可中止挂起项 → 接收前端或原生渠道卡片回答 → 将索引键转换为 SDK 要求的「问题文本键」→ 通过 `updatedInput.answers` 交回 SDK。

用户取消返回拒绝并置 `interrupt: true`；当前宿主不支持原生卡片时直接拒绝并提示模型改用普通文本。Chat 与 Companion 表单仅在后端明确返回 `success = true` 时移除卡片（失败保留用户已填答案并提示重试），旧请求回执不得清空新问题。Permission 卡片与 `AskUserQuestion` 卡片属于两套独立协议，不可混用数据结构或响应接口。

## SSE 事件同步

新增权限、问答或 Plan 事件时必须同步更新：

1. Sidecar 广播端；
2. 前端 `src/renderer/api/SseConnection.ts` 事件白名单（漏配会被静默丢弃）；
3. Tab / 浮球 / Channel 对应状态处理逻辑；
4. 响应接口与中断清理逻辑；
5. Session 切换、组件卸载与断线重连恢复。

## 修改与验证清单

调整权限逻辑时至少验证：

- 产品模式到 SDK 模式的完整映射；
- 放行结果始终携带正确的 `updatedInput`；
- `canUseTool` 被跳过时，Plan 硬约束仍拦截写工具；
- 后台 `PermissionRequest` 在已确认身份、未知身份、MCP 禁用与授权继承下的行为；
- `AskUserQuestion` 答案键转换、取消、abort 与作答/中断竞态；
- 待确认交互不触发无响应超时，且 Query 各退出路径均能完整清理；
- 无原生卡片支持的渠道不遗留悬空请求；
- SSE 白名单与各界面消费正常。
