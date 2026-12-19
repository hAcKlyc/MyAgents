# Runtime 诊断

使用场景：DeepSeek Harness / Codex / Claude Code / Antigravity CLI 不工作；终端能用但 MyAgents 里不行；Runtime 的模型、权限、MCP、登录或代理异常。

先读 `/myagents-docs/references/models-providers-runtimes.md` 确认 Provider / Model / Runtime 与 `runtimeSource` 的产品边界。

## Ground truth

- 内置 Claude Agent SDK 为 `runtime=builtin`，通常无 `runtimeSource`。DeepSeek Harness 为 `runtime=dsh`、`runtimeSource=integrated`，不要求系统 CLI 或系统 Node，使用所选 Provider 的模型目录。
- `system-cli`：用户系统安装和登录的 Claude Code / Codex CLI / Antigravity CLI。Runtime 选择直接开放，旧 `multiAgentRuntime` 不再控制；Gemini 已移除。
- `managed-provider`：由 Provider 管理的 Runtime，典型是 `codex-sub`，由 Provider readiness 与 Managed Codex 状态控制。
- `codex/system-cli` 与 `codex/managed-provider` 都显示 `runtime=codex`，但登录、Runtime Home、MCP、版本和恢复身份不同；必须保留 `runtimeSource`。
- 本机 Codex 和 Antigravity CLI 保留原生 MCP，可追加本次会话选中的兼容项。遇 `MCP_NATIVE_NAME_CONFLICT` 或 `MCP_NATIVE_INVENTORY_UNAVAILABLE` 时先查原生名称与清单读取，不能覆盖原生配置。
- managed-provider Codex 启动 app-server 时，会尝试注入当前 Workspace 中安全且兼容的 MyAgents MCP；builtin/in-process、不支持的传输或不安全配置会被跳过。
- 不同 Runtime 动态声明自己的 model 与 permission mode，不能套用 builtin 值域。
- 外部 Runtime 的 env/proxy/PATH 可能与交互式终端不同，`codex --version` 只能证明终端路径的一小段。

## 按需检查

先看原会话信息和已有日志。`runtime list` 与 `describe` 会探测版本或查询实时状态，缓存未命中时可能启动本机进程（如 Codex app-server）。先说明影响，仅查相关运行环境。

```bash
myagents runtime list --json
myagents runtime describe codex --json
myagents runtime describe dsh --json
myagents agent list --json
myagents agent show <agent-id> --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "MYAGENTS_RUNTIME|integrated-dsh|external-session|external-runtime|runtime_diagnostics|RuntimeDiagnostics|runtimeSource|managed-provider|managed-codex|codex-sub|Codex|app-server|envPolicy|mcp|admission" | tail -200
```

先确认：当前 Session ID、Provider、runtime、runtimeSource、model、permission mode、Workspace。不要把 Agent 默认配置直接当作已有 Session 的实际身份。

`myagents diagnose runtime dsh --json` 查当前环境的 DSH 资源和有效配置。原对话的扩展加载和已用模型要回到原现场核实。检查本机 CLI 时，先看启动页运行环境菜单的安装指引、实际检测路径、版本与更新状态。探测到可执行文件不证明登录或协议可用。

Antigravity CLI 先核对本机 `agy`、登录、ACP 初始化和模型目录。桌面模型选择器在部分非认证错误后可提示使用旧快照，CLI、IM 和任务仍可能实时查询失败。旧的 `antigravity-sub` 订阅已下线，独立 CLI 仍可使用。

## system-cli Codex active probe

```bash
myagents runtime diagnose codex --workspacePath <absolute-workspace-path> --json
```

它会启动短命 Codex app-server，并读取 Codex 自己看到的 auth、experimental features、MCP server status、apps 与 effective env。执行前说明会启动进程并触发 Codex 侧检查。

该结果只证明 `codex/system-cli` 路径。对 `codex-sub` / `runtimeSource=managed-provider`，应看 Provider readiness、Managed Codex 版本/安装/订阅登录和对应 Session 日志，不能拿 system-cli probe 代替。

## 判断要点

- system-cli 未安装或探测不到：按 `runtime list/describe` 的 recovery hint 处理，检查 PATH 与 CLI 自身启动。
- Runtime 选项缺失：确认发行构建、Provider constraint 与 readiness，不建议打开已移除的实验开关。
- DSH 不健康：先看资源校验、协议/进程 stage、当前 Provider 与 effective 配置；`diagnose runtime dsh` 为按需读取，不创建新 Session。Anthropic 官方与 Codex 订阅分别固定 SDK / Managed Codex，不通过改默认引擎绕过。
- system-cli auth 不健康：让用户用 Runtime 自己的登录入口恢复；MyAgents 不伪造其登录态。
- managed-provider 不健康：查 `[managed-codex]`、订阅状态、Provider readiness 与 `runtimeSource=managed-provider`，不要要求用户修系统 Codex Home。
- 本机 Codex 的原生 MCP 和 apps 看 `runtime diagnose codex`。会话追加项另查目标会话的工具状态和重连结果，临时诊断进程无法代替该会话。
- managed-provider MCP 缺失：先确认它是否属于允许注入的 Workspace MCP，再查 app-server 启动参数与 skip 原因；不能笼统归因给 Codex 自有配置。
- `effectiveEnv.proxyPolicy=terminal` 但 proxy 为空：说明探测到的终端环境没有这些变量，不足以证明 MyAgents 漏注入。
- `No conversation found` / 空成功：保留 Session runtime identity，转 `session-sidecar.md` 查错误恢复或分流。

## 修复边界

- 调整 Agent runtime/model/permission 前先 `agent show` 与 `runtime describe`，并说明是改变默认值还是当前/后续 Session。
- 不猜模型名，不直接改 Runtime Home 或凭据文件。
- 修复后从用户原入口新发一轮，核对实际 Session 的 runtimeSource、本轮执行结果和工具状态；仅 `runtime list` 变绿不算完成。
