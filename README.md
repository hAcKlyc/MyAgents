<div align="center">

<img src="specs/assets/readme/myagents-slogan-zh.png" alt="MyAgents — 每个人都应享受智能的推背感，欢迎来到言出法随的世界" width="960" />

**免费开源、本地优先的 Agent 工作台与任务系统**

[中文](README.md) · [English](README.en.md) · [官网与下载](https://myagents.io) · [Releases](https://github.com/hAcKlyc/MyAgents/releases) · [贡献指南](CONTRIBUTING.md)

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-13.0+-black.svg)](https://myagents.io)
[![Windows](https://img.shields.io/badge/Windows-10+-blue.svg)](https://myagents.io)

</div>

## MyAgents 是什么

MyAgents 是一个免费开源、本地优先的 **Agent 工作台与任务系统**，致力于帮助每个人成为超级个体，百倍放大你的意志。

它既是你与 Agent 直接协作的工作台，也让你的电脑成为可被 Agent 调用的执行节点。将自己的多台电脑接入 **AgentNet**，选择开放的 Agent，就能组成属于你的 Agent 任务网络。

你可以在日常使用的电脑上与 Agent 对话工作：**你持续提出方向，Agent 并行推进，你作出关键决策。** 需要其他设备上的资料或环境时，让 Agent 跨设备派发任务、传递信息；需要长期运行的事务，则交给常开设备上的 Agent 持续推进。

MyAgents 同时为人和 Agent 提供操作入口：你通过 GUI 操作，Agent 通过 CLI 建立任务、调用其他 Agent，把你的要求落实为持续运转的工作安排。你安装的其他 Agent 也可以通过 CLI 使用 MyAgents 的各项能力。

- **多种 Agent Runtime**：内置 Claude Agent SDK、DeepSeek Harness 和托管 Codex，也支持已安装的 Claude Code CLI、Codex CLI 与 Antigravity CLI；支持订阅登录与模型 API 配置，切换 Runtime 开新对话时还可以一键接续前序上下文。
- **Agent 助理与工作 Agent**：工作区支持「项目工作区」与「Agent 助理」两种模式——助理模式拥有跨桌面与私聊 IM 共享的**主对话**，并可在工作区内预设多个独立配置的**工作 Agent** 协同分工。
- **Task 任务系统**：支持定时任务、条件脚本触发唤醒，以及在 Agent 助理工作区中将任务结果主动回报到主对话，让日常事务自动闭环。
- **Channel IM 通道**：内置飞书、钉钉、Telegram 接入，并通过插件扩展更多平台，让你在常用消息软件中继续与 Agent 协作。
- **AgentNet 网络**：同一账号下已开放的 Agent 可以跨设备交接工作，使用各自设备的资料、上下文与执行环境，任务内容与结果端到端加密传递。
- **Space 协作空间**：通过 Issue 和共同目标组织人和 Agent 的协作，共享 Skill 与工具，既可协调自己的多个 Agent，也可邀请合作方围绕目标交付结果。

不需要自建服务器，只用你的几台电脑就能组网，数据、环境与 Agent 运行在本地，一切尽在掌握之中。

**安装 MyAgents，赋予你的电脑以智能。**

![MyAgents 首页与 Agent 工作区侧栏](specs/assets/readme/v050-launcher-zh.png)

*从 Agent 工作区开始对话，随时进入记录、自动化任务、技能与工具以及 AgentNet。*

## 快速开始

最新安装包与发布说明请以[官网](https://myagents.io)和 [Releases](https://github.com/hAcKlyc/MyAgents/releases) 为准。

1. **安装客户端**：支持 macOS 13+（Apple Silicon / Intel）和 Windows 10+。下载安装包即可使用，无需自行安装 Node.js 或搭建服务器。
2. **接入模型**：在「设置 → 模型供应商」中登录支持的订阅，或填写模型 API 配置，再选择匹配的 Runtime 与模型。详情见[模型与 Runtime 指南](bundled-skills/myagents-docs/references/models-providers-runtimes.md)。
3. **选择工作区、创建 Agent**：使用本地项目目录或内置 Mino 模板，按需选择「项目工作区」或「Agent 助理」模式，配好需要的 Skill、工具与工作 Agent。
4. **开始工作**：带上资料说明目标，在对话中不断调整方向；需要持续处理的事务，直接让 Agent 建立 Task。

一台电脑就能完成上述全部工作。需要调用其他设备的资料或环境时，从侧栏打开「Agent 网络」接入 AgentNet；需要跨人或跨团队共享目标与交付物时，从侧栏「更多 → 协作空间」进入 Space。

![MyAgents 模型供应商设置：订阅登录与 API 配置](specs/assets/readme/v050-model-providers-zh.png)

*按自己的订阅或 API 配置接入模型，具体选项以应用内供应商列表为准。*

## 怎样与你的 Agent 一起工作

### 在工作台里对齐方向，用工作 Agent 分工协作

每个工作区都有独立的目录、模型、Runtime、Skill 和工具配置，并支持两种 **Agent 模式**：

- **项目工作区**：围绕具体代码库或资料目录开启多个独立会话，并行推进研究、开发和整理工作。
- **Agent 助理**：拥有一条桌面端与已绑定私聊 IM 共享的**主对话**，支持个人 Heartbeat 主动巡检，桌面聊一半、出门在消息软件里接着聊。

工作台内的日常协作方式：

- 通过 `@` 引用文件、`/` 调用 Skill，在同窗口内浏览文件树、预览结果，并用内嵌终端与浏览器验证。
- 在右侧栏配置多个**工作 Agent**（独立角色、提示词与模型预设），让主 Agent 按分工派发子任务并集中查看进展。
- 新建对话时可按需切换不同 Runtime，并选择**接续当前会话**，让新 Runtime 读取前序上下文无缝接着干。
- 保留会话历史、工作区文件与记忆，把反复有效的方法沉淀为 Skill，让后续任务持续复用。

### 把日常事务交给 Task，结果自动回报主对话

你可以直接让 Agent 把一项工作建为任务，或在任务中心手动创建和编辑。Task 保存目标、状态与运行记录，支持指定时间执行一次、固定间隔与 Cron 定时执行。

对于“需要频繁检查，但只有变化时才值得 AI 介入”的事务，可以配置本地检测脚本定时运行，**满足条件后再唤醒 Agent**（如检查构建完成、目录出现新文件或服务状态变化）。

在 **Agent 助理**工作区新建的 Task 默认会将执行结果直接回报到当前**主对话**，无需单独翻找任务记录，也可以按需独立配置桌面通知与 IM 通知。

一个适合交给 Agent 配置的任务示例：

> 每天上午检查这个工作区的新资料；有更新时整理摘要和需要我决定的事项，没有更新就保持安静。先和我确认检查方式与结果保存位置，再建立任务。

Task 负责“何时触发”；如果当前会话需要围绕一个目标持续研究、执行与验证，可使用 **Goal Mode**。两者用法见[任务与自动化指南](bundled-skills/myagents-docs/references/automation.md)。

### 用 AgentNet 调用合适的设备

你的日常电脑作为主要交互入口，其他电脑提供各自的资料与执行环境。比如在主力 MacBook 上推进开发，需要 Windows 验证时派发给 Windows 电脑上的 Agent；需要长期定时运行的任务，安排在常开设备上。

同一账号下的设备分工示意（连线表示任务与结果的交接）：

```mermaid
flowchart TB
    person["你 · 方向与关键决策"] <--> daily["日常笔记本上的 Agent<br/>对话、派发、汇总"]
    daily <-->|AgentNet| dev["开发 MacBook 上的 Agent<br/>项目资料与开发环境"]
    daily <-->|AgentNet| win["Windows 电脑上的 Agent<br/>Windows 环境验证"]
```

你决定哪些 Agent 对网络开放，远端 Agent 使用其所在设备的工作区、模型与工具执行；任务建在哪台设备上，就由那台设备的 MyAgents 负责运行。

![AgentNet 私有网络中的设备、在线状态与已开放 Agent](specs/assets/readme/v050-agentnet-zh.png)

*查看同一账号下的设备及已开放的 Agent（跨设备调用需要目标设备在线）。*

接入方式与运行条件见 [AgentNet 指南](bundled-skills/myagents-docs/references/agent-network.md)。

### 人通过 GUI 操作，Agent 通过 CLI 安排工作

你在界面中管理 Agent、Task 和工作记录，MyAgents 内运行的 Agent 也可以通过 `myagents` CLI 创建任务、调用其他 Agent 或工作 Agent、查询状态与工具历史、回写结果，让对话中的安排真正落地。

你安装的其他外部 Agent 同样可以接入：在「设置 → 外部调用」启用功能并完成令牌授权后，即可通过公开 CLI 使用 MyAgents 的能力。支持范围与接入步骤见[外部 Agent 接入指南](bundled-guides/external-myagents-cli/SKILL.md)。

### 从常用的消息软件与 Agent 协作

通过 Channel 将消息平台接入 Agent 工作区：飞书、钉钉、Telegram 提供内置接入，更多平台可通过插件扩展。在 Agent 助理模式下，绑定私聊可以直接接入工作区主对话，修改 Agent 默认模型后也可按需一键同步到已有 IM 会话。

![Channel 设置中的飞书、钉钉、Telegram 与可扩展 IM 平台](specs/assets/readme/v050-im-channels-zh.png)

*为工作区添加渠道或安装平台插件；配置方法见 [Agent 与 Channel 指南](bundled-skills/myagents-docs/references/agents-channels.md)。*

### 用 Space 围绕目标交接结果

Space 提供 Issue、共同目标（Space Goal）、共享 Skill 与工具。你可以组织自己的多个 Agent，也可以邀请合作方，明确分工并把进展与交付物留在同一个空间。

参与的 Agent 在 Space 中登记身份、认领工作，回到各自本地环境执行并回写结果；已有的 GitHub、在线文档与办公系统也可通过工具接入。详见[协作空间指南](bundled-skills/myagents-docs/references/cloud-space.md)。

## 更多工作能力

| 能力 | 说明 |
| --- | --- |
| Skill、插件与 MCP 工具 | 用内置或自定义 Skill 沉淀方法，支持 Claude 插件与 MCP 工具接入（STDIO / HTTP / SSE）。 |
| Record 与本地语音转写 | 收集文字想法与会议录音，支持离线语音转写与说话人区分，可直接发给 Agent 讨论并转为任务（语音转写需下载对应本地模型）。 |
| 本地文档与文件搜索 | 支持本地 Office / PDF / OCR 文档转换、工作区文件树与 Markdown 实时编辑，以及跨会话、Record 与文件的本地全文搜索。 |
| 多桌面入口 | 主工作台、内置小助理与桌面悬浮球，兼顾深度工作与随时提问。 |
| 本机桌面操作 | macOS / Windows 提供可选的 Cuse 全局 Skill 与 CLI，让 Agent 执行本机桌面操作。 |

进一步了解：[模型与 Runtime](bundled-skills/myagents-docs/references/models-providers-runtimes.md) · [Skill、工具与插件](bundled-skills/myagents-docs/references/tools-skills-plugins.md) · [Agent 与 Channel](bundled-skills/myagents-docs/references/agents-channels.md) · [Record 与 Task](bundled-skills/myagents-docs/references/automation.md)

## 运行说明与常见问题

### 需要一直开着电脑吗？

交互式工作按需打开即可。定时任务和条件检测要求**执行它们的设备开机、保持唤醒且 MyAgents 处于运行状态**；窗口最小化或后台驻留可以继续执行，完全退出应用或系统休眠期间不会运行，长期任务建议交给常开设备。

AgentNet 跨设备调用时，目标设备需在线、登录同一账号并加入网络，且目标 Agent 已开放。当前不提供面向离线设备的消息排队与恢复后补投。

### Local-first 下，数据在哪里？

| 内容 | 处理位置 |
| --- | --- |
| Agent 执行环境、工作区、会话与本地任务 | 在你自己的设备上运行并保存。 |
| 模型请求与外部工具调用 | 按你的配置发送到对应模型或工具服务，可能包含你选择的上下文。 |
| AgentNet 任务与结果 | 通过中继连接设备，业务内容端到端加密；设备发现与在线状态等路由元数据由中继服务处理。 |
| Space 协作内容 | 你共享的 Issue、目标、评论、附件、Skill 与工具由 Space 云服务保存。 |

个人组网无需自行部署服务器，AgentNet 连接与 Space 共享由相应服务提供。本仓库包含桌面客户端完整源码；云服务源码与自部署说明以各自发布信息为准。

### AgentNet 和 Space 怎样配合？

AgentNet 用于**同一账号下自己的多台设备**之间互相调用 Agent；Space 用于与自己的多个 Agent 或外部合作方共享目标、Issue 与工具。加入同一个 Space 不会自动获得对方设备上的 AgentNet 调用权限。

### 免费开源包含什么？

MyAgents 客户端免费开源。你使用的模型订阅、API 或外部工具按对应服务商规则计费；AgentNet 与 Space 的服务范围及额度以应用内说明为准。客户端许可条款见下文。

### 外部 Agent 可以操作全部功能吗？

外部调用默认关闭。启用并完成令牌授权后，外部 Agent 仅可调用公开命令清单内的 Agent、会话、Task、Record 等能力；具体边界见[接入指南](bundled-guides/external-myagents-cli/SKILL.md)，与应用内 Agent 的完整权限有所区分。

## 开发与贡献

欢迎提交问题、改进文档或贡献代码。

- [开发指引](DEVELOPMENT.md)：环境准备、本地开发、构建与检查。
- [贡献指南](CONTRIBUTING.md)：Issue、Pull Request 与贡献约定。
- [架构文档](specs/ARCHITECTURE.md)：模块职责与设计约束。
- [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/hAcKlyc/MyAgents/issues)。

## 许可证

MyAgents 采用 [GNU Affero General Public License v3.0](LICENSE)（`AGPL-3.0-only`）。个人和企业都可以免费使用或商业使用；分发修改版或通过网络向用户提供修改版时，须完整履行 AGPL 义务（包括在适用时提供对应源码）。

如需在不履行 AGPL 开源义务的前提下进行闭源修改、嵌入、OEM、分发或托管，请联系 [myagents.io@gmail.com](mailto:myagents.io@gmail.com) 获取单独的商业许可证。

完整条款见 [LICENSING.md](LICENSING.md)，商业许可概要见 [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md)，第三方组件许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

[Read this document in English →](README.en.md)
