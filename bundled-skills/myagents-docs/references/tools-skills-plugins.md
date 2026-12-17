# 工具、Skills 与插件生态

## 选择哪种扩展方式

| 能力形态 | 适合什么 |
|---|---|
| MCP | 让模型在回合里调用结构化工具或访问外部服务 |
| Skill | 教 Agent 稳定地执行一套方法、流程或领域任务 |
| 官方 CLI Tool | MyAgents 内置、跨 Runtime 可调用的产品工具，例如图片理解 |
| 用户 CLI Tool | 用户封装的本地非交互命令，注册后进入 Agent 可发现能力（实验室） |
| Claude Plugin | 一包包含 Skills、Agents、MCP、Hooks 等 Claude 生态组件 |
| OpenClaw Plugin | 给 Agent Channel 增加新的 IM 平台或渠道能力 |
| Generative UI Widget | 让 Agent 按产品协议输出图表、仪表盘、交互卡或 SVG 视觉内容 |

这些概念可以组合，但不要把它们当成同一种安装包。

## MCP

从侧栏「技能与工具 → 工具」管理连接。MyAgents 支持 STDIO、HTTP、SSE 类型的 MCP，也带有若干预置或内置能力。MCP 可以在全局启用，也可以针对 Workspace 启用。

典型使用过程：

1. 添加 server 定义或选择预置 MCP。
2. 配置必要的环境变量、URL、headers 或 OAuth。
3. 核对全局启用状态、Agent 的新对话配置和目标会话实际勾选的工具。
4. 做一次连接测试。
5. 在支持该工具的运行环境里发下一条消息，检查实际可用工具。

`enabled` 不等于 OAuth token 仍有效；远程 MCP 登录问题要单独检查授权状态。MCP test 会实际启动或连接服务，属于 active probe。

Claude Agent SDK、托管 Codex 以及本机 Codex 与 Antigravity 的会话追加项可显示失败原因，按工具状态在空闲时重连失败 MCP；重连不等于修改全局配置，也不需要先删除整个 Session。

外部 Runtime 不一定消费 MyAgents MCP，具体见 `models-providers-runtimes.md`。

### 应用托管浏览器与 Playwright

「浏览器」是应用管理 Chromium、登录 Cookie 与 Session 隔离的工具，独立于普通 Playwright MCP 和右侧浏览器预览面板。全局可以同时启用两种工具，具体对话按需互斥选择，避免重复暴露浏览器能力。

托管浏览器在成功工具调用及关闭边界自动保存 Cookie，不需要 Agent 调用存储工具；localStorage、IndexedDB 不保证跨 Session 恢复。普通 Playwright preset 遵循自身配置，不能用托管浏览器的登录承诺解释它。

## Skills

Skill 是给 Agent 的可复用工作方法，核心是 `SKILL.md`，还可以带 references、scripts 和 assets。MyAgents 支持：

- 系统 Skill：随应用版本维护，用户不应把它当普通个人 Skill 修改
- 用户级 Skill：各工作区可引用，允许为单个 Agent 停用
- 项目级 Skill：只在当前 Workspace 可用
- Claude Plugin 内的 Skill：随该 Plugin 启用
- Cloud Space 共享 Skill：从 Space 发布或安装到本地

在「技能与工具 → 技能」管理全局技能。在 Agent 设置里区分「项目专属」和「来自全局」。在这里单独停用只影响当前 Agent，编辑或删除全局原件会影响所有引用它的工作区。系统技能由应用维护，标有「始终启用」的必选项不能停用。同名项目技能优先，停用它不会自动改用同名全局版本。修改前先核对所选工作区和内容来源。

Skill 可从 GitHub 仓库、支持的压缩包或本地来源安装。安装成功不必然代表当前 Session 已重新加载它；新 Session 或下一次合适的 Session 重启后最可靠。

如果用户需要把一段稳定流程沉淀下来，应选择 Skill；如果只是一次性执行，不必为了复用而强行创建 Skill。

## 官方与用户 CLI Tool

### MyAgents 官方 CLI

`myagents` 是产品管理入口，用于查询和操作 Provider、MCP、Task、Agent、Space 等能力。它不是用户 CLI Tool 注册表的一部分。

### 官方图片理解

当主模型不能直接看图、但用户在「技能与工具 → 工具」配置并启用了图片理解时，Agent 可以把当前 Workspace 内图片交给读图模型分析。只接受本地工作区图片，不把 URL 或凭据路径当输入。

### 本地文档与音视频附件

AnyDoc 可离线转换本地文档/OCR，使用 `/myagents-anydoc`。`/myagents-speech-recognition` 可异步转写当前 Workspace 中的单个音频或视频附件，查询/等待/取消并取得带时间戳结果；它不录制会议，也不等于音频 Record 的播放器或说话人编辑。

### 桌面操作

macOS/Windows 随应用提供 Cuse Skill 与桌面操作 CLI，可在全局 Skills 启停。是否启用、系统权限和当前平台支持需现场确认；普通用户不应为此寻找已移除的内置 Cuse MCP。

### 用户 CLI Tool（实验室）

用户可以把符合 Agent-CLI 契约的非交互工具注册到 MyAgents。启用后，新 Session 能看到工具描述并从 PATH 调用。该能力受「设置 → 关于 → 实验室 → CLI 工具注册表」控制；关闭时不会自动发现或管理用户工具，但官方 `myagents` CLI 不受影响。

适合：已经有稳定命令，希望多个 Runtime 和工作区都能调用。复杂的模型工具协议或持续服务更适合 MCP。

## 两种 Plugin

### Claude Plugin

从「技能与工具 → 插件」管理全局插件，另核对 Agent 默认选择和当前会话选择。遵循 Anthropic Claude Plugin 目录协议，可以包含 Skills、Agents、MCP 和 Hooks。MyAgents 在 Claude Agent SDK 中提供这套集成；DSH 与托管 Codex 可接入其中支持的产品扩展组件，具体 admission 以现场列表为准，不能保证整包 Hooks/Agents 等都有同等能力。启停后按 Runtime 的扩展更新边界生效。系统 Claude Code/Codex 自己管理其插件，不自动读取这里的 Claude Plugin。

### OpenClaw Plugin

用于 IM/Channel 生态，例如微信、QQ 等社区适配器。它有自己的安装、登录和 Channel 在线状态，不为普通 Chat 注入 Claude Plugin 组件。

## 工具产物与富媒体

工具生成的图片、音频、PDF 等会用统一的附件形式展示，不需要用户为不同工具寻找不同入口。常见结果：

- 媒体画廊直接出现在工具结果后
- 产物保存到 Workspace 的 `myagents_files/<tool>/`
- 外部 Runtime 保存原始文件，再由当前 Session 安全引用

附件可能先显示“处理中”，再异步更新为真实文件。大文件会保存为可引用文件，而不是把完整内容直接塞进 Session 历史。

## Generative UI Widget

当用户要求图表、流程图、交互计算器、Dashboard 或 SVG 插画时，Agent应先读取对应 Widget module 的当前输出契约，再生成 `<generative-ui-widget>` 内容。它是渲染协议，不是 MCP，也不代表把一个长期应用部署上线。

## 常见误解

- “装了 Skill 就多了一个可执行程序”：不一定。Skill 可以只是方法说明。
- “Plugin 都是 IM 插件”：Claude Plugin 与 OpenClaw Channel Plugin 是两套体系。
- “MCP 刚启用，当前正在生成的回复就能调用”：不会 retroactive 改变已经开始的回合。
- “CLI 工具注册表关了，`myagents` 也不能用”：官方 CLI 始终可用。
- “媒体路径出现在文本里就算附件成功”：还要能在工具结果中打开或预览真实文件。
