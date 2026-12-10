# Claude Plugin 加载架构

> 本文描述 Claude Plugin 的安装、启用和向各 Runtime 的适配链路。MyAgents 管理插件目录与启用状态：内置 Claude Agent SDK（`builtin`）直接接收本地插件目录；托管 Codex（`Managed Codex`）与 Integrated DSH 则通过共享的产品扩展发现链路，将支持的组件转换为各自原生协议。

## 系统边界

Claude Plugin 与 OpenClaw Plugin 是两套独立体系：

| 体系 | 用途 | CLI / API 入口 | 负责模块 |
|------|------|----------------|----------|
| Claude Plugin | Claude 协议的 Skills、Commands、Agents、MCP、Hooks 等组件 | CLI：`myagents cc-plugin *`（经 `/api/admin/cc-plugin/*`）；Renderer / Sidecar：`/api/cc-plugin/*` | Node Plugin Store + `AppConfig` |
| OpenClaw Plugin | Agent Channel 的第三方渠道适配器 | CLI：`myagents plugin *`（经 `/api/admin/plugin/*`）；Rust 管理接口：`/api/plugin/*` | Rust Plugin Bridge 生命周期 |

内置 Claude Agent SDK 路径不解析插件内部组件，也不复制 SDK 的 manifest、Hook 或 MCP 语义；MyAgents 只校验受控安装目录并向 SDK 传递 `{ type: 'local', path }`。托管 Codex 与 Integrated DSH 采用显式适配路径：各自的扩展编译器从可信安装目录读取组件，并逐项报告 `converted`、`unsupported` 或 `conflict`。

## 状态归属与启用模型

安装清单和全局可见性保存在 `config.json` 中：

- `AppConfig.plugins`：已安装插件及其目录元数据；
- `AppConfig.enabledPlugins`：全局开关，关闭后任何工作区均不可启用；
- `AppConfig.pluginConfigs`：插件级配置。

实际参与某个工作区或 Session 的插件由第二层状态决定：

- 优先读取 `Agent.enabledPluginIds`，缺失时回退到 `Project.enabledPluginIds`；
- 对话内修改通过 `/api/cc-plugin/session-enable` 进入 `SessionEngine.updateEnabledPluginIds()`，更新当前 Product Session 的独立配置；
- Plugin Store 与 Session 的启用快照是唯一数据源，SDK 初始化结果只作为当次运行实例的诊断快照，不反向回写配置。

内置 CLI 的 `cc-plugin install` 会安装插件并开启全局开关，`cc-plugin enable/disable` 管理全局可用性。可通过 `cc-plugin list` 查看完整插件 ID，通过 `agent show <agentId>` 查看 Agent 当前选择。以下命令用于替换该 Agent 未来新会话的默认插件名单（传 `'[]'` 表示清空）：

```sh
myagents agent set <agentId> enabledPluginIds '["my-plugin@local"]'
```

该命令经标准 Agent 配置写入路径保存未来 Session 的默认选择，并同步关联的 Project。已有 Session 继续沿用自身快照；桌面 Agent 设置可通过 [显式同步](im_integration_architecture.md#43-session-配置与默认变更) 将变更应用到符合条件的 IM 会话。全局关闭的插件仍可保留在默认名单中。

所有 `AppConfig` 写入都必须经过 `withConfigLock`，在锁内重新读取并合并磁盘内容，防止使用过期的 Renderer 状态覆盖其他写入方。

## 模块布局

```text
src/server/plugins/
├── url-resolver.ts   source URL / owner-repo / zip / file 解析
├── fetcher.ts        拉取并生成受限 ExtractedTree
├── manifest.ts       plugin.json 与展示用组件清单
├── installer.ts      plugin / multi-plugin / marketplace 探测与写盘准备
└── store.ts          inspect、install、uninstall、toggle、list 与配置锁

src/shared/types/plugin.ts
src/server/runtimes/managed-codex/extensions/
```

## 探测与安装

Renderer 安装前先调用 `POST /api/cc-plugin/inspect`。`inspectPluginSource()` 只执行解析和拉取，不写磁盘，返回以下模式之一：

| `mode` | 当前行为 |
|--------|----------|
| `plugin` | 直接进入单插件安装 |
| `multi-plugin` | 展示候选项，用户选择后逐个携带 `subPath` 安装 |
| `marketplace` | 识别 marketplace 结构，但不直接安装整个仓库，要求指定单插件子目录 |
| `no-plugin` | 返回可展示的校验错误 |

批量安装由 Renderer 串行调用 `POST /api/cc-plugin/install`。每次安装都会重新解析 `source` 与 `subPath`，按以下顺序执行：

```text
resolvePluginUrl
  → fetchPluginTree
  → analysePluginTree
  → 校验 manifest 与目标名称
  → 清理目标位置的悬空软链接（broken symlink）
  → 受限写入 staging / 安装目录
  → withConfigLock 提交 PluginEntry 与 enabledPlugins
```

安装链路不得依赖用户系统安装的 Node。远端拉取复用公共 URL / SSRF 安全策略，归档展开复用受限树与 Zip-Slip 防护；安装提交阶段负责清理悬空软链接、校验 staging 目录，并在配置锁内完成目录重命名与配置发布。每次向 SDK、托管 Codex 或 Integrated DSH 传递插件目录前，均执行 `lstat + realpath` 规范路径校验：若目录在安装后被替换为符号链接，校验失败即拒绝执行，绝不把可疑路径交给 Runtime。

插件最终存放路径如下：

```text
~/.myagents/
├── config.json
└── plugins/
    ├── <plugin-name>/
    │   ├── .claude-plugin/plugin.json
    │   ├── skills/
    │   ├── agents/
    │   ├── commands/
    │   ├── .mcp.json
    │   └── hooks/
    └── data/<sanitized-id>/
```

插件以当前用户权限运行。安装界面必须明确提示其具备执行代码、启动 MCP 进程或触发 Hook 的能力；普通卸载不附带超出当前 API 定义的插件数据清理行为。

## 各 Runtime 适配路径

### 内置 Claude Agent SDK（`builtin`）

`agent-session.ts` 构造 Query 选项时按以下顺序确定启用列表：当前 Session 已有配置快照时直接使用快照，否则通过 `getDefaultEnabledPluginIdsForWorkspace()` 从 Agent / Project 读取默认值。随后 `getEnabledPluginSdkConfigs()` 结合全局开关过滤并对安装目录执行规范路径校验，将本地插件配置传入 `Options.plugins`。Query 使用 `pluginDelivery: initialize`，通过 SDK 初始化消息下发插件路径，避免多插件或长路径触及 Windows 命令行长度上限。

插件变更无法原地修改正在运行的 SDK Query。内置适配器会在安全边界重启或预热新实例，让后续 Query 加载新集合；正在执行的轮次按既有的延迟重启（deferred restart）协议正常完成。

### 托管 Codex（`Managed Codex`）

`runtime='codex'` 且 `runtimeSource='managed-provider'` 时，由托管 Codex 扩展编译器从已启用插件的规范安装目录读取组件：

- Skills、Commands、Agents 按 `project > user > plugin` 优先级合并；
- MCP 按 server ID 独立合并并报告冲突；
- manifest 声明的相对路径必须落在该插件目录内部；
- Hooks、LSP、monitors、bin、SSE MCP 以及无法准确映射的 Agent 字段逐项标记为 `unsupported`；
- 单个组件失败既不能伪装成整包成功，也不能阻断其余可转换组件。

其他 `system-cli` 外部 Runtime 不消费 MyAgents 管理的 Claude Plugin 扩展。

### Integrated DSH

DSH 与托管 Codex 共享产品能力清单、插件组件发现逻辑与宿主分发器，由 `integrated-runtimes/dsh/extension-compiler.ts` 生成原生声明。当前支持 Skills、Commands、MCP 与宿主工具；宿主虽会生成 Agent 描述，但当前 DSH 尚无角色编译器，对应组件返回 `unsupported`；插件 Hooks、LSP 等不可表达组件同样保留逐项诊断，不伪装生效。最终可用状态由 DSH 原生切换与目录回读确认，宿主不自建 DSH 工具或子 Agent 循环。详细边界见 [DSH 集成指南](myagents_dsh_integrated_runtime.md#6-prompt-与扩展)。

## Slash 命令菜单合并

对话输入框的 Slash 菜单合并两类快照：

1. **本地静态 Commands 与 Skills**：启动页由 Rust `cmd_list_slash_commands` 扫描；对话页使用 `/api/project-capabilities` 返回的已启用快照。
2. **SDK 动态命令**：内置 Claude Agent SDK 的 `initializationResult().commands` 与 `commands_changed.commands`。Sidecar 通过 `chat:slash-commands` SSE 事件下发全量替换快照（空数组同样有效）。

SDK 可能同时返回同名的内置命令与插件或项目命令。Sidecar 依据 SDK 的 `builtin` 标记保留内置项，确保菜单描述与输入 `/name` 后的实际行为一致；命令别名由 SDK 解析。

本地静态命令优先级更高，SDK 仅补充同名项之外的条目，不覆盖 Renderer 客户端动作或本地自定义命令。Renderer 不直接扫描插件目录来推导 SDK 命令。托管 Codex 由扩展编译器在轮次开始时展开插件命令，不消费这条 SSE 事件。

在 `pending-* → UUID` 补同步阶段，若 Tab 内部已采纳同一个真实 Session ID，则保留当前 SDK 命令快照；切换到新发布的会话或改为外部 Runtime 时清空旧快照。普通历史切换遵循 [Session 架构](session_architecture.md) 的打开规则。

## 事件与缓存失效

| 事件名 | 语义 |
|--------|------|
| `plugin:install-progress` | 单次安装的有界阶段进度与简短错误摘要 |
| `plugins:changed` | install、uninstall、全局启停或工作区启用变更后的失效通知 |
| `chat:slash-commands` | 当前内置 Claude Agent SDK 实例的 Slash 命令全量快照 |

上述事件必须同时登记在 Node SSE 优先级表与 Renderer JSON 事件白名单中。`plugins:changed` 只触发客户端重读磁盘配置，绝不携带完整的 `AppConfig` 副本充当第二状态源。

## 关键不变量

- `/api/plugin/*` 与 `/api/admin/plugin/*` 仅属于 OpenClaw Plugin；Claude Plugin 端点统一使用 `/api/cc-plugin/*`（Renderer / Sidecar）和 `/api/admin/cc-plugin/*`（CLI Admin）。
- Plugin Store 是安装与启用状态的唯一数据源，SDK 的 `system/init.plugins` 结果不回写 Store。
- 所有安装源必须经过 SSRF、归档路径与大小限制校验；目标目录必须防御悬空软链接与安装后软链接替换。
- Session 级插件配置变更统一经 `SessionEngine` 适配器生效，路由处理器不得自行按 Runtime 分支。
- 新增 SSE 事件必须同时注册发送端优先级与前端白名单。
- 暂不支持的 marketplace 直接安装、项目级 settings、userConfig、原地升级或未知来源类型必须明确报错，不残留半成品目录，也不隐式读取 Claude Code 用户配置。
