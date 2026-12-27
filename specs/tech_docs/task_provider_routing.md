# Task Provider Routing

> Task 是定时自动化与任务中心执行的唯一持久化实体；Cron 仅保留兼容接口与命令名。本文定义 Task、Session 与 Provider 配置的作用域边界、校验不变量、MCP 三态以及新 Session 初始化路由规则。Task 状态机、调度器、Trigger、评论、Legacy 迁移全表与 Goal 边界见 [`task_center.md`](task_center.md)。

## 1. 三层配置作用域

```text
Agent / Workspace 配置
  -> 未来新 Session 的实时模板

Session 配置快照
  -> 单个对话会话的持久化执行身份与配置

Task 配置
  -> 新建执行 Session 的初始化覆盖策略
  -> + 每轮 Task 执行的权限策略
```

核心原则：

1. **已有 Session 只服从自身配置快照**：Task 投递到已有或预选的 Session 时，Runtime、Provider、模型、推理强度与 MCP 全部继承该 Session 当前状态。
2. **Task 覆盖仅在新建时生效**：`new-session` 每次新建执行 Session 时应用；`single-session` 仅在其专属 Session 首次创建时应用。
3. **禁止单轮临时覆盖再回滚**：Task 与用户、Goal 及其他入口可能并发使用同一 Session，临时改写再恢复会产生竞态。
4. **权限是每轮执行策略**。不改写 Session 的 Runtime 身份。普通未指定权限的执行沿用目标 Runtime 的最高权限规则。`task wake` 和 `task create` 显式绑定已有会话时，宿主先核对目标可见性，按权限等级比较来源与目标，保存两者允许范围内的权限。可显式收紧。执行时再按目标会话当前权限与保存上限取较低者，无法验证则拒绝派发。重新选择会话且未显式修改权限时保留原任务上限，跨 Runtime 按等级映射。Rust 在锁内复核修改所依据的会话、Runtime 和权限快照。
5. **Goal 独立于 Task 路由**：Goal 属于当前 Session，始终跟随该 Session 配置，不读取 Task 路由（Goal 边界见 [`task_center.md`](task_center.md) §8）。

## 2. 持久化边界与校验不变量

### 存储字段边界

| 分类 | 内容 |
| --- | --- |
| `TaskStore` 保存 | `runtime` / `runtimeConfig`、内置/集成 Runtime 的 `providerId + model`、`permissionMode`、`mcpEnabledServers` 三态覆盖 |
| `TaskStore` 禁止保存 | `apiKey`、`baseUrl`、`auth token` 或解析后的 `ProviderEnv`；目标 Session 的配置副本；Goal 配置 |

`providerId` 仅表达持久化路由意图，真实凭据在创建新内置或 DSH Session 时由 Sidecar 从最新 `config.json` 实时解析，确保密钥轮换无需重存 Task。

### Provider / Runtime 校验不变量

Rust `validate_task_execution_routing()` 在所有 create、update 与启动迁移入口统一把关（Node 侧仅作 CLI 早期提示与 dry-run 校验，不能替代合并后状态校验）：

| 校验条件 | 处理结果 |
| --- | --- |
| 指定了 `providerId` 但缺少 `model` | 拒绝 |
| 外部 Runtime（Claude Code / Codex / Antigravity）与内置 `providerId` 同时出现 | 拒绝 |
| 指定了 `providerId` 但未指定 `runtime` | Rust 保存时按目标 Provider 自动绑定：官方 Anthropic API/订阅绑定 `builtin`（Claude Agent SDK）；通用 API 供应商跟随工作区内置引擎偏好（工作区选外部或托管环境时使用构建默认 Claude Agent SDK，开发者的新工作区初始值不参与任务路由）；未知、禁用或协议不兼容供应商直接拒绝 |
| `runtimeConfig.source = 'managed-provider'` 且 `runtime !== 'codex'` | 拒绝 |
| `runtime = 'dsh'` 显式 `source` 不是 `integrated`，或其他 Runtime 声明 `integrated` | 拒绝 |
| 历史 Cron 携带旧 `provider_env` 凭据快照 | 不复制凭据；迁移后标记 `Blocked` 要求用户重选 |

外部 Runtime 自行管理 Provider，Task 仅保存该 Runtime 支持的模型与参数。Cron 兼容更新入口在同一 Task control 锁内先对合并后的路由配置做无写入校验，确认任务空闲且计划仍可启用后提交差量。更新启用中的计划无需先停再重启，冲突或校验失败时保留原计划。

### MCP 三态覆盖

| `mcpEnabledServers` 取值 | 新 Session 初始化语义 |
| --- | --- |
| 缺失 / `None` | 跟随 Agent / 工作区当前有效 MCP |
| `[]` | 显式不启用任何 MCP |
| `[id, ...]` | 仅启用指定 MCP 列表 |

删除某个自定义 MCP 配置时，仅从列表中移除该 ID；若列表变空仍保留 `[]`（表示显式空集合），唯有显式调用 `clearMcpOverride` 才恢复为跟随 Agent。

## 3. 路由执行边界

调度器经兼容接口 `POST /cron/execute-sync`（不传递 `providerEnv`、`providerIntent` 或反向引用）将执行请求发往 Node Sidecar：

1. `src/server/routes/scheduled-turns.ts` 仅负责 JSON 解析、参数校验与 HTTP 响应映射，不包含 Runtime 分支；
2. `src/server/session-engine/task-turn-orchestrator.ts` 负责 Task 的 Session 准备、派发门禁、reminder/exit 处理与终态判定；
3. `SessionEngine` selector 选定 `builtin` / `integrated`（DSH）/ `external` adapter，由对应 adapter 的 `prepareScheduledTurn()` 绑定 Session 并应用原生初始配置；
4. 对已有 Session，若 Node 无法切换到请求指定的 Session，必须校验失败即拒绝，严禁退回「当前碰巧打开的 Session」；
5. `dispatchOrigin` 仅作来源审计，不切换 Prompt 或执行器；首轮接收回调（`onDispatched`）仅在队列实际接纳后触发，回执写盘失败由终态阶段幂等补齐，不重放已接收轮次。

## 4. 新 Session 初始化与 DSH / Provider 路由解析

新建执行 Session 按以下优先级解析配置：

1. Task 显式指定的 `runtime` / `providerId` / `model` / `mcpEnabledServers` 覆盖；
2. 缺失字段跟随 Agent / 工作区当前配置；
3. Claude Agent SDK（`builtin`）与 Integrated DSH 的 `providerId` 在 Sidecar 从最新 `config.json` 解析连接参数与凭据；
4. 生成 Session 元数据与配置快照——此后该 Session 独立拥有配置，Agent 或 Task 后续修改不会隐式回写（若需调整专属 `single-session` 基线，须经既有 Session 配置更新入口显式修改）。

关键解析细节：

- **可诊断错误来源**：凭据或路由解析失败时，`SessionEngine` 附带来源指引（Task 覆盖指向 `myagents task update`、新会话继承指向对应 Agent、已有会话指向其冻结快照），该来源只用于错误文案渲染，不新增持久化字段；Provider 禁用时不自动切换或回退其他 Provider。
- **DSH 路由与模型字段归一化**：DSH Task 的入队与首次原生启动共用冻结后的 Provider 路由与本地凭据校验（无效模型、禁用 Provider、缺 API key 或失效订阅返回 `configuration_failed`；代理连接与 OAuth 刷新在实际运行期处理）。保存时模型统一归入产品路由字段；若历史记录仅含 `runtimeConfig.model` 则在新建会话时并入，若两处冲突则报错要求重选。无具体模型的普通 Provider 模板优先选取有效目录中的用户首选模型。
- **Legacy Cron 路由迁移**：启动迁移时保留可验证的 `providerId + model`、完整模型的订阅身份、MCP 三态与权限，剥离外部 Runtime 上无意义的内置 Provider 字段，拒迁旧凭据快照（转 `Blocked`）。完整迁移表见 [`task_center.md`](task_center.md) §5。

## 5. 禁止项

| 禁止做法 | 风险 | 正确做法 |
| --- | --- | --- |
| 在 Task/Cron 存储中持久化凭据环境变量 | 泄密且密钥轮换失效 | 仅存 `providerId + model`，创建 Session 时实时解析 |
| 每次触发覆盖已有 Session 配置 | 与用户/Goal 并发冲突，冲掉用户设置 | 已有 Session 继承自身快照 |
| Task 同时持有外部 Runtime 与内置 `providerId` | 路由语义冲突 | 由 `validate_task_execution_routing()` 拒绝 |
| 按 `/cron/execute-sync` 历史路径名把业务放回 CronTask | 产生双数据源 | 业务统一归 `TaskStore` 与 `TaskApplication` |
| 让 Goal 复制或读取 Task 路由配置 | 破坏作用域隔离 | Goal 始终跟随当前 Session |

## 6. 关键文件

- `src-tauri/src/task.rs`：Task 持久化 schema、`validate_task_execution_routing()` 与事务变更
- `src-tauri/src/task_application.rs`：Task 创建、更新、启停与删除应用层入口
- `src-tauri/src/task_scheduler.rs` / `task_execution.rs`：调度器与 Session/Sidecar 执行编排
- `src-tauri/src/sidecar/cron_execute.rs`：Rust → Node 同步传输层
- `src/server/routes/scheduled-turns.ts`：`/cron/execute-sync` 请求校验与响应映射
- `src/server/session-engine/task-turn-orchestrator.ts`：定时轮次生命周期协调
- `src/server/session-engine/selector.ts`、`builtin-adapter.ts`、`external-adapter.ts`：Runtime 分流与 `prepareScheduledTurn()`（DSH 使用 `external-adapter` 的 `integrated` 实例）
- `src/server/utils/admin-config.ts`：Provider 配置与凭据解析
- `src/renderer/components/task-center/editors/TaskAdvancedConfigEditor.tsx`：前端路由与高级配置编辑器
