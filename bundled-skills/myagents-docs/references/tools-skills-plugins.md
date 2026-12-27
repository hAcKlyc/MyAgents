# 工具、Skills 与插件生态

## 选择哪种扩展方式

| 能力形态 | 适合什么 |
|---|---|
| MCP | 让模型在回合里调用结构化工具或访问外部服务 |
| Skill | 教 Agent 稳定地执行一套方法、流程或领域任务 |
| 官方 CLI Tool | MyAgents 内置、跨 Runtime 可调用的产品工具，例如图片理解 |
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

先在「技能与工具」中启用。使用「浏览器」需要先安装浏览器资源，安装完成后手动开启。全局可以同时开启「浏览器」和「Playwright 浏览器」，每个对话或任务只选其中一个。旧记录同时选中了两项时，请重新选择一个。右侧预览面板的登录和页面独立。

- **浏览器**默认显示窗口。每个对话有自己的标签页。交回、使用和关闭时会尝试保存 Cookie，本机其他对话和任务以后打开网页时可能复用登录。已打开的窗口不会同步登录变化，部分网站仍需重新登录。涉及账号的操作应先核对网页身份。
- 要亲自登录，先定位窗口并点「接管」，等界面确认后再操作。完成后交回 AI。多个窗口无法确认当前页面时，先确认目标标签。明确要求后台浏览时，AI 可以在首次导航选无头模式，仍能读取页面、填表和截图。改回有头需要关闭当前浏览器，未保存的表单会丢失。
- **Playwright 浏览器**自带工具程序，需要安装所选浏览器。缺省使用独立临时环境。指定持久目录时避免多个会话同时占用同一目录。设置页可主动检查浏览器，外接浏览器或持久配置只核对配置。
- 浏览器暂时不可用时，其他工作可以继续。页面丢失后要重新打开并获取新快照。提交结果或回包不确定时，先核对订单、回执等已有事实，避免再次提交。关闭本会话浏览器不会注销网站账户。
- 内置 Claude、托管 Codex 和 DSH 按会话配置接入，系统 Codex 和 Antigravity 受版本与原生工具配置限制。系统 Claude Code CLI 沿用自身工具配置。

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

## 官方 CLI 工具

### MyAgents 官方 CLI

`myagents` 是产品管理入口，用于查询和操作 Provider、MCP、Task、Agent、Space 等能力。

### 官方图片理解

当主模型不能直接看图、但用户在「技能与工具 → 工具」配置并启用了图片理解时，Agent 可以把当前 Workspace 内图片交给读图模型分析。只接受本地工作区图片，不把 URL 或凭据路径当输入。

### 本地文档与音视频附件

AnyDoc 可离线转换本地文档/OCR，使用 `/myagents-anydoc`。`/myagents-speech-recognition` 可异步转写当前 Workspace 中的单个音频或视频附件，查询/等待/取消并取得带时间戳结果；它不录制会议，也不等于音频 Record 的播放器或说话人编辑。

### 桌面操作

macOS/Windows 随应用提供 Cuse Skill 与桌面操作 CLI，可在全局 Skills 启停。是否启用、系统权限和当前平台支持需现场确认；普通用户不应为此寻找已移除的内置 Cuse MCP。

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
- “媒体路径出现在文本里就算附件成功”：还要能在工具结果中打开或预览真实文件。
