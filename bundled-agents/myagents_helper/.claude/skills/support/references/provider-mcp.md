# Provider、订阅登录与 MCP 诊断

使用场景：Provider/API Key/订阅登录/模型不可用、回复报错，或 MCP 工具不显示、启动/登录/握手失败。

正确概念与生效时机先读 `/myagents-docs/references/models-providers-runtimes.md` 和 `tools-skills-plugins.md`。

## Provider Ground truth

- Provider 的 authType、baseUrl、模型列表和上下文能力可能变化，现场 discovery 优先于静态印象。
- API Key Provider、Anthropic 订阅、Codex 订阅与 Grok OAuth 不是同一种认证路径。
- `anthropic-sub` 是 builtin Runtime 的 Anthropic 订阅 Provider。
- `codex-sub` 创建 `runtime=codex` + `runtimeSource=managed-provider` 的会话，不是用户系统 Codex CLI。
- `xai-sub` 是 Grok 订阅 Provider：OAuth 凭据由 Rust `GrokAuthManager` 持有，SDK Bridge / DSH 分别消费。SDK 的一次 401 恢复不能直接当作 DSH 同轮重放能力。
- `antigravity-sub` 已暂停且隐藏，旧记录中仍可能有 CLIProxy 信息。不要引导重新开通或刷新此订阅。另有独立的本机 Antigravity CLI，见 `runtime.md`。
- Token Dance 与 OpenCode Go 按模型声明路由；OpenCode Go 自定义模型没有唯一可信协议时需选择 Protocol，不反复用不同接口做隐式 fallback。
- `model verify` 发出真实请求，可能计费，成功后写入验证状态与时间。先确认目标、影响和用户授权。UI timeout 后日志仍可能出现更具体的服务端结果。

## Provider 取证

```bash
myagents model list
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "provider/verify|subscription/verify|auth error|401|403|429|verification|model_error|terminal_reason|anthropic-sub|codex-sub|xai-sub|antigravity-sub|cliproxy|opencode|managed-codex|grok-auth|entitlement|quota|usage credits" | tail -200
```

API Key Provider 需要现场复测时：

```bash
myagents model verify <provider-id> --json
myagents model verify <provider-id> --model <model-id> --json
```

订阅 Provider 先用设置页、`model list` 与日志看登录/readiness。只有精确 help 明确支持时才运行对应 verify；不要把“不接受 API Key verify”当成订阅失败。

## Provider 判断

- `401` / auth required：API Key 路径检查 Key；订阅路径检查对应登录态，不要混修。
- `403` / entitlement required：检查账号权益、模型访问、地区或订阅资格，不等同于凭据格式错误。
- `429`：限流或当前额度不可用；保留 retry 信息，不反复 verify 放大问题。
- `5xx` / network：供应商或链路暂不可用，结合代理与时间线判断。
- Anthropic 1M context 报错：优先查 entitlement / extra usage，不先改模型 ID 猜测。
- `codex-sub`：同时看 Provider readiness 与 `[managed-codex]`，保留 `runtimeSource`。
- `xai-sub`：查 `[grok-auth]` 的 login/refresh/entitlement/rate-limit 分类。不要读取 Grok credential store，也不要让用户提供 OAuth token。
- 旧订阅会话按界面选择可用供应商，若执行身份不兼容则新建对话，保留旧历史。
- “以前能用”：对比最近登录刷新、Provider/代理变化、供应商状态与实际失败时间。

## MCP Ground truth

- MCP 配置变化不会进入已经开始的回合。builtin Session 通常在下一条消息触发必要的配置应用；不要承诺所有变化都只能靠新建 Session。
- `mcp test` 会启动或连接 server；OAuth start 会打开外部授权，二者都是 active probe。
- 分别核对全局开关、目标 Agent 新对话默认、出错会话实际选择和当前连接状态。小助理的 `mcp show` 项目状态只反映自身。`enabled` 不代表 OAuth token 仍有效。
- 本机 Codex 与 Antigravity CLI 先分原生与会话追加的 MCP，再查 `runtime.md`。托管 Codex 有自己的兼容性筛选。

## MCP 取证

优先看下列摘要。`mcp list --json` 和 `mcp show` 的 URL、启动参数可能含凭据，即使 env 和 headers 已脱敏也不要直接输出。需要详情时在本地只提取必要字段。

```bash
myagents mcp list
myagents mcp oauth status <mcp-id> --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "\\[mcp\\]|MCP|mcp.*failed|command not found|oauth|tool_use|tool_result|managed-codex|runtimeSource" | tail -160
```

需要复现握手时，在说明影响后运行：

```bash
myagents mcp test <mcp-id> --json
```

判断要点：

- `command not found` 时核对命令和实际子进程 PATH。确认缺独立工具后按 `/tool-install` 处理。托管浏览器资源用产品下载入口，区分会话内工具、普通 Playwright 和右侧网页面板。
- 远程 timeout：查 URL、传输类型、代理、证书和服务端可达性。
- OAuth 过期：先用 status 证实，再经产品入口重新授权。
- 配置刚改、当前正在执行的回合看不到：属于回合边界；下一条消息后仍缺失再查 fingerprint/restart/Runtime 路径。
- tool result 已有但媒体不显示：转 `attachments.md`。

## 修复与验证

- 不读取或回显任何 Provider/MCP secret。
- 修改后既要核对配置状态，也要从原 Workspace/Runtime 发起真实一轮并观察目标模型或工具是否可用。
- 若只有某个 Runtime 失败，避免重置全局 Provider/MCP；沿该 Runtime 的 owner 修复。
