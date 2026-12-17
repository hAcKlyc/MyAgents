# 实验门控与功能入口诊断

使用场景：功能入口、设置项、Runtime、CLI 工具注册表或 Team Space 看不到。

先读 `/myagents-docs/references/settings-safety.md`。实验功能不可见通常是正常门控；只有满足门控后仍不出现才进入 Bug 诊断。

## 总原则

- 实验室开关需要用户在可见 UI 中主动开启，不通过 config 或内部 store 绕过。
- 区分“当前构建不包含能力”“实验开关关闭”“现场 readiness 不满足”“入口 render 异常”。
- 开关打开后，涉及 prompt/Skill/Runtime discovery 的能力可能需要新消息或新 Session；导航入口应按各自产品契约出现。

## 侧栏、技能与工作区

- 先检查侧栏与「更多 → 自定义侧栏」。记录与自动化任务是独立页面。Team AI 入口需要「设置 → 关于 → 实验室 → Team AI 面板」，关闭入口不停止渠道或任务。个人主对话需要 Agent 助理模式，团队 Agent 没有这个入口。
- 从「技能与工具 → 技能」查看全局来源，从目标 Agent 设置看项目专属、来自全局和局部开关。用 `myagents skill list --workspace "<目标工作区绝对路径>" --verbose --json` 查安装目录与配置。`runtimeAvailability` 仍来自调用会话，核实实际加载要回到出错会话。
- 区分全局停用、项目停用、同名项目技能、缺失 `SKILL.md`、冲突副本和运行环境未刷新。必选系统技能不能关闭，缺失或被阻挡时可能阻止启动。保留用户原件，不自行删除重名目录、改版本戳或强行覆盖。小助理本地指令与全局系统技能分开同步，确认应用版本、启动同步结果及新对话加载情况。

## Agent 运行环境

- 当前发行版直接开放 Agent Runtime 选择；不要求旧 `multiAgentRuntime` 实验开关。
- 通用设置 → Agent 功能设置选择默认 Claude Agent SDK / DeepSeek Harness；Agent 明确选择与已有 Session identity 优先。
- 选项不可用时区分 Provider 约束、DSH 资源、系统 CLI 安装/登录、Managed Codex readiness；不能只改旧字段。按 `runtime.md` 说明进程探测的影响后再查运行环境。

```bash
myagents runtime list --json
myagents agent show <agent-id> --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "runtimeSource|defaultIntegratedRuntime|integrated-dsh|managed-provider|codex-sub" | tail -120
```

## CLI 工具注册表

- 设置：设置 → 关于 → 实验室 → CLI 工具注册表
- 字段：`cliToolRegistryEnabled`，默认关闭
- 关闭时用户 CLI Tool 与 `tool-creator` 不注入；稳定内置 `myagents` CLI 不受影响

```bash
myagents tool --help
```

若关闭，help 只显示开启指引属于正常行为。开启后当前 Session 仍看不到工具描述时，再核对 Session 刷新边界和 tool registry sync。

## 协作空间 / Team Space

协作空间有两层入口可用性：

1. 当前 Tauri 构建必须包含 Space capability；不包含时设置会显示不可用原因。
2. 隐藏开发者开关 `teamSpaceDevGate` 只有显式 false 才关闭，默认开启；旧 `teamSpaceEnabled` 不再控制入口。配置加载完成后从侧栏「更多 → 协作空间」进入。

```bash
myagents space list --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "\\[space\\]|Team Space|space_build_capability|teamSpaceDevGate|not enabled in this build|requires a Tauri build" | tail -160
```

- build capability 不可用：这是发行构建能力边界，不应写 config 强开。
- capability 与开关均满足但侧栏/页面仍不出现：转 `frontend-render.md`。
- 入口出现但登录、数据或操作失败：转 `cloud-space.md`。

## Agent 网络与外部调用

- 侧栏「AgentNet 多设备组网」提供官方网络，目标设备需同账号、入网、在线且开放 Agent。调用方无需为主动请求开放自身。自部署网络另查开发者设置「AgentNet 多网络（实验性）」。发现不完整或连接异常转 `agent-network.md`。
- 外部终端/AI 使用 CLI 需要「设置 → 外部调用」主动授权，默认关闭；App 内 Agent 的调用上下文由产品注入。401/403 先查调用来源、公开命令范围与授权状态，不读取或输出内部 token。

## 回答与验证

说明具体是哪一层门控、UI 入口和正常生效时机。如果用户当前目标可用稳定能力完成，可以给替代路径，但不要擅自开启实验功能。用户手动开启后，从原入口验证；仅看到字段变为 true 不算 UI 已恢复。
