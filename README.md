<h1 align="center">
  <a href="https://myagents.io"><img src="src-tauri/icons/128x128.png" alt="MyAgents" width="48" valign="middle" /></a>&nbsp;MyAgents
</h1>

<p align="center">
  <a href="https://github.com/hAcKlyc/MyAgents/stargazers"><img src="https://img.shields.io/github/stars/hAcKlyc/MyAgents?style=flat&amp;label=%E2%98%85&amp;color=c29445" alt="GitHub stars" /></a>
  <a href="https://github.com/hAcKlyc/MyAgents/releases/latest"><img src="https://img.shields.io/github/v/release/hAcKlyc/MyAgents?style=flat&amp;color=3b82f6" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-16a34a?style=flat" alt="License: Apache-2.0" /></a>
  <a href="https://myagents.io"><img src="https://img.shields.io/badge/macOS_13%2B_%7C_Windows_10%2B-18181b?style=flat" alt="macOS 13+ | Windows 10+" /></a>
  <img src="https://img.shields.io/badge/Tauri_2_%2B_Rust-ea580c?style=flat" alt="Built with Tauri 2 and Rust" />
</p>

<p align="center">
  <strong>中文</strong> · <a href="README.en.md">English</a> · <a href="https://myagents.io">官网与下载</a> · <a href="https://github.com/hAcKlyc/MyAgents/releases">Releases</a> · <a href="bundled-skills/myagents-docs/references/product-overview.md">使用文档</a> · <a href="CONTRIBUTING.md">贡献指南</a>
</p>

<h3 align="center">免费开源、本地优先的个人 AI 助理工作台与自主任务系统</h3>

<p align="center">
  基于 Tauri 2 + Rust 原生构建，macOS / Windows 双击即用，零 Node.js 或 Docker 配置。<br/>
  <strong>你持续提出方向，Agent 并行推进，你作出关键决策。</strong>安装 MyAgents，赋予你的电脑以智能。
</p>

<p align="center">
  <a href="https://myagents.io"><strong>下载 MyAgents</strong></a> &nbsp;·&nbsp; <a href="#3-分钟快速开始"><strong>3 分钟快速开始 →</strong></a> &nbsp;·&nbsp; <a href="#适用场景速查"><strong>我能用它做什么？</strong></a>
</p>

<p align="center">
  <img src="specs/assets/readme/v062-launch.webp" alt="MyAgents v0.6 桌面工作台：统一对话与记录入口、权限控制、多运行环境与模型选择" width="960" />
</p>

---

## 为什么选择 MyAgents

市面上的 Agent 工具往往在两个极端徘徊：要么是只为写代码设计的重型多 Worktree IDE，要么是难配置、后台空转烧 Token、缺乏桌面协作界面的极客命令行助理。MyAgents 走中间那条务实的路：

- **面向全领域日常，而不止写代码**：写方案、做研究、处理本地文档、盯日常事务与软件开发共用一个轻量原生工作台。
- **变化才叫醒，平时零 Token 空转**：用本地命令条件检测先做廉价判断，命中条件才唤醒 AI，告别定时轮询白烧额度。
- **桌面深度协作 + 手机 IM 统一主对话**：桌面端与微信、飞书、钉钉、Telegram 等常用消息软件共用一条主对话，随时接着聊。
- **Apache-2.0 宽松开源，不锁模型不锁引擎**：同一工作台自由切换多种 Agent 运行环境并一键接续上下文，工作区、记忆与产物全部留在你自己的电脑上。

---

## 核心能力

<table>
<tr>
<td width="50%" valign="middle">

### 变化才叫醒，平时零 Token 空转

把需要持续盯着的事务交给 **Task**（单次定时、固定周期、Cron）。开启**本地命令检测（Command Detector）**后，系统到点只跑你的轻量本地脚本，**只有检测到变化才唤醒 AI 执行**，没变化时完全安静、不消耗模型额度。在 Agent 助理工作区中，任务结果还会自动回报主对话。

[任务与自动化指南 →](bundled-skills/myagents-docs/references/automation.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-trigger.webp" alt="MyAgents 自动化任务：固定周期调度、会话策略与本地命令检测（仅返回 activate 时唤醒 AI）" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 桌面工作台 + Agent 助理与工作 Agent

每个本地文件夹都是独立 Agent 工作区，按需切换**项目工作区**（按事项开多会话并行推进）或 **Agent 助理**（桌面与私聊 IM 共用一条主对话）。在侧栏预设多个角色与模型各异的**工作 Agent**，让主 Agent 自动分工派活；工作区内直接 `@` 引用文件、`/` 调用 Skill，并用内嵌终端与浏览器现场验收。

[工作区与会话指南](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) · [Agent 模式指南 →](bundled-skills/myagents-docs/references/agents-channels.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-agent.webp" alt="Agent 设置总览：项目工作区与 Agent 助理模式切换、新对话配置、消息渠道与主对话绑定" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 手机与桌面同一条主对话

通过 **Channel** 把 Agent 接到你每天都在用的消息软件：内置 **Telegram、钉钉**，官方插件直连 **飞书、企业微信**，并支持通过 OpenClaw 社区插件接入 **微信、QQ** 等更多平台。电脑上聊一半的深度工作，出门直接在手机私聊里接着推进，定时任务回报也会按需推送过来。

[Agent 与 Channel 指南 →](bundled-skills/myagents-docs/references/agents-channels.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-channels.webp" alt="Channel 平台选择：Telegram、钉钉、飞书、QQ、企业微信、微信与 OpenClaw 社区插件安装" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 多 Harness 统一工作台，切换引擎一键接续

内置 **Claude Agent SDK**、**DeepSeek Harness** 与**托管 Codex**，同时直连本机已安装的 **Claude Code CLI**、**Codex CLI** 与 **Antigravity CLI**。兼容 Claude / Codex / Grok 订阅登录及主流国内外模型 API。开新对话随时切换运行环境，并可一键**接续当前会话**，把前序上下文平滑带给新引擎。

[模型与 Runtime 指南 →](bundled-skills/myagents-docs/references/models-providers-runtimes.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-runtime.webp" alt="运行环境选择器：内置 Claude Agent SDK、DeepSeek Harness、托管 Codex 及本机 Claude Code、Antigravity、Codex CLI" width="260" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 单机好用，多台旧电脑免服务器组网（AgentNet）

无需折腾 SSH、买云服务器或维护远程容器。在你的多台 macOS / Windows 电脑上登录同一账号，按需开放指定 Agent，即可组成端到端加密的 **AgentNet** 任务网络：在主力笔记本上发指令，让公司电脑调资料、让 Windows 测试机跑验证、让常开旧电脑值守定时任务。

[AgentNet 指南 →](bundled-skills/myagents-docs/references/agent-network.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-network.webp" alt="AgentNet 局域网络：同账号多台 macOS 与 Windows 设备在线状态与已开放 Agent 一览" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 纯文本长期记忆、主动心跳与独立记录

Agent 的人格、偏好与长期记忆直接以可读可改的纯文本文件（`HEARTBEAT.md`、`UPDATE_MEMORY.md` 等）保存在本地工作区中，随对话自动提炼进化，不锁在黑盒云端。独立 **Record（记录）** 页面随时收集碎片想法与会议录音，支持离线语音转写与说话人区分，一键交给 Agent 整理或转为 Task。

[工作区与记忆](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) · [Record 与 Task →](bundled-skills/myagents-docs/references/automation.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-memory.webp" alt="记忆与主动感知设置：心跳感知 HEARTBEAT.md、记忆更新 UPDATE_MEMORY.md 与长期记忆进化" width="100%" />
</td>
</tr>
</table>

### 更多开箱即用的能力

- **一套能力，人和 Agent 共用（GUI + `myagents` CLI）**：你在界面里管 Agent、Task 和 Record，Agent 也能通过内置 `myagents` CLI 自建任务、派发工作 Agent、跨设备呼叫 AgentNet。开启「外部调用」并授权令牌后，外部 AI 工具也可调用公开 CLI 能力（[外部 Agent 接入指南](bundled-guides/external-myagents-cli/SKILL.md)）。
- **Space 轻协作空间（可选）**：围绕 Issue、组织级共同目标（**Space Goal**）、共享 Skill 与工具组织你的多个 Agent 或邀请合作方交接结果，执行始终留在各自本地客户端完成（[协作空间指南](bundled-skills/myagents-docs/references/cloud-space.md)）。注：单个会话内的持续循环推进请使用会话级 **Goal Mode**，两者边界清晰。
- **Skills、MCP 与插件生态**：用内置或自定义 Skill 沉淀可复用方法，支持 Claude 插件与 MCP 工具接入（STDIO / HTTP / SSE）（[Skill、工具与插件指南](bundled-skills/myagents-docs/references/tools-skills-plugins.md)）。
- **本地文档转换与全文搜索**：支持本地 Office / PDF / 扫描件离线 OCR 转换、Markdown 实时编辑，以及跨会话、Record 与工作区文件的本地全文检索。
- **多桌面入口与本机操作**：主工作台之外提供内置小助理与桌面伴随悬浮窗；macOS / Windows 还提供可选的 Cuse 全局 Skill 与 CLI 执行本机桌面操作。

---

## 3 分钟快速开始

最新安装包与更新记录以 **[官网 myagents.io](https://myagents.io)** 和 **[GitHub Releases](https://github.com/hAcKlyc/MyAgents/releases)** 为准。

1. **下载安装**：支持 **macOS 13+**（Apple Silicon / Intel）与 **Windows 10+**。下载对应 `.dmg` 或 `-setup.exe` 双击安装，或直接使用包管理器安装（无需预装 Node.js、Python 或 Docker）：

   ```bash
   # macOS (Homebrew)
   brew install --cask myagents

   # Windows (WinGet)
   winget install hAcKlyc.MyAgents
   ```
2. **接入模型或订阅**：打开「设置 → 模型供应商」，登录 Claude / Codex / Grok 等支持的订阅，或填入 DeepSeek 等国内外模型 API Key，再选匹配的 Runtime 与模型（[模型与 Runtime 指南](bundled-skills/myagents-docs/references/models-providers-runtimes.md)）。
3. **打开工作区或启用 Mino 助理**：选择你的任意本地文件夹作为「项目工作区」，或直接用内置 **Mino** 模板开启「Agent 助理」模式。
4. **开始交付与自动化**：带上本地文件提出目标，过程里随时纠正方向；遇到重复检查或周期任务，直接对 Agent 说：

> 每天上午检查这个目录有没有新资料；有更新时帮我整理摘要和待决策项并回报主对话，没有更新就保持安静。先和我确认检测脚本和输出位置，再建 Task。

一台电脑即可用齐全部核心功能；需要跨设备协作时，在侧栏打开「Agent 网络」接入 AgentNet；需要跨人共享目标与 Issue 时，进入「更多 → 协作空间」使用 Space。

---

## 适用场景速查

| 你想解决什么事 | 推荐组合 | 效果 |
| --- | --- | --- |
| **持续盯网页、目录、仓库或服务，又不想白烧 Token** | Task + 本地命令检测（Command Detector） | 脚本周期巡检零额度消耗，命中变化才唤醒 AI 分析并推送结果 |
| **桌面做重度研究/写作，出门用手机继续指挥** | Agent 助理模式 + 飞书 / 微信 / 钉钉 / Telegram Channel | 手机与电脑共享同一条主对话，长任务结果自动回报到聊天里 |
| **多引擎写代码、做 Review、避免被单一订阅锁死** | 项目工作区 + 多 Harness 切换（一键接续上下文）+ 工作 Agent | 按任务在 Claude / Codex / Antigravity / DeepSeek 间切换，不丢前序脉络 |
| **把家里/公司/Windows 测试机串成个人执行集群** | AgentNet（同账号端到端加密）+ `myagents` CLI | 不用自建服务器，主力机一句指令跨系统调资料、跑验证、收结果 |
| **会议录音与碎片灵感直接变成可执行交付物** | 独立 Record（离线转写）+ 工作区 Agent + Space（可选） | 本地离线转文字，一键转交 Agent 提炼行动项或创建跟踪任务 |

```mermaid
flowchart LR
    you["你 · 方向与关键决策"] <--> laptop["主力笔记本 Agent<br/>桌面工作台 + 手机 IM 主对话"]
    laptop <-->|AgentNet E2EE| dev["开发机 / 办公电脑<br/>项目资料与常驻 Task"]
    laptop <-->|AgentNet E2EE| win["Windows 电脑<br/>Windows 环境验证与文档处理"]
```

---

## 运行说明与常见问题

### 需要一直开着电脑吗？

交互式对话随用随开即可。定时任务（Task）与本地命令检测要求**执行该任务的设备保持开机、未休眠且 MyAgents 处于运行状态**；窗口最小化或后台驻留均可正常触发，完全退出应用或系统休眠期间会暂停运行。长期值守任务建议放在常开设备上。

AgentNet 跨设备调用时，目标设备需在线、登录同一账号、加入网络且对应 Agent 已开放；当前不提供面向离线设备的排队补投。

### Local-first 下，我的数据存在哪里？

| 数据类型 | 处理与存储位置 |
| --- | --- |
| Agent 执行环境、工作区文件、会话历史、记忆与本地任务 | 保存在你自己的设备上，直接在本地执行。 |
| 模型推理请求与外部工具调用 | 按你的配置发往所选模型供应商或外部 MCP / 工具服务，可能包含你主动提供的上下文。 |
| AgentNet 跨设备任务与结果 | 经中继服务连接设备，任务正文与结果**端到端加密**；中继仅处理设备发现与在线状态等路由元数据，不落盘业务正文。 |
| Space 协作内容（可选） | 你主动共享的 Issue、Space Goal、评论、附件、Skill 与工具保存在 Space 云服务。 |

个人跨设备组网无需自己部署服务器，AgentNet 连接与 Space 共享由对应服务提供。本仓库包含桌面客户端完整源码；云服务源码与自部署安排以各自发布说明为准。

### AgentNet 和 Space 有什么区别？

**AgentNet** 连接**同一账号下你自己的多台设备**，让本机 Agent 跨设备分工；**Space** 是按人加入的轻协作空间，用于组织自己的多个 Agent 或邀请外部合作方共享 Issue、Space Goal 与工具。加入同一个 Space 不会自动获得对方设备的 AgentNet 调用权限。

### 免费开源包含什么？怎么计费？

MyAgents 客户端本身免费且以 **Apache-2.0** 开源。你配置的模型订阅、API Key 或第三方工具按对应服务商规则计费；AgentNet 与 Space 的服务范围及额度以应用内说明为准。

### 外部 Agent 可以操作我的全部功能吗？

外部调用默认关闭。手动开启并完成令牌授权后，外部 Agent 仅能调用公开命令清单内的能力，与应用内 Agent 的完整权限明确隔离。详见[外部 Agent 接入指南](bundled-guides/external-myagents-cli/SKILL.md)。

---

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 产品全貌与核心对象 | [product-overview.md](bundled-skills/myagents-docs/references/product-overview.md) |
| 模型供应商、订阅与多 Runtime | [models-providers-runtimes.md](bundled-skills/myagents-docs/references/models-providers-runtimes.md) |
| 工作区、会话、文件与全文搜索 | [workspaces-sessions-files.md](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) |
| Agent 模式、工作 Agent 与 IM Channel | [agents-channels.md](bundled-skills/myagents-docs/references/agents-channels.md) |
| Task 定时任务、本地命令检测、Goal Mode 与 Record | [automation.md](bundled-skills/myagents-docs/references/automation.md) |
| AgentNet 跨设备私有网络 | [agent-network.md](bundled-skills/myagents-docs/references/agent-network.md) |
| Space 轻协作与 Space Goal | [cloud-space.md](bundled-skills/myagents-docs/references/cloud-space.md) |
| Skills、MCP 工具与插件 | [tools-skills-plugins.md](bundled-skills/myagents-docs/references/tools-skills-plugins.md) |
| 权限、代理与安全设置 | [settings-safety.md](bundled-skills/myagents-docs/references/settings-safety.md) |

---

## 开发与贡献

欢迎提交 Issue、完善文档、分享 Skill 或贡献代码。

- [开发指引（DEVELOPMENT.md）](DEVELOPMENT.md)：环境准备、本地运行、构建与检查。
- [贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md)：Issue、Pull Request 与贡献规范。
- [架构文档（ARCHITECTURE.md）](specs/ARCHITECTURE.md)：模块职责与核心设计约束。
- [更新日志（CHANGELOG.md）](CHANGELOG.md) · [提交问题或建议](https://github.com/hAcKlyc/MyAgents/issues)。

## 许可证

MyAgents 自有代码采用 [Apache License 2.0](LICENSE)（`Apache-2.0`）开源许可。个人与企业均可自由免费使用、修改、分发及用于商业场景；再分发时请保留许可证副本与 [NOTICE](NOTICE) 归属声明。

完整说明见 [LICENSING.md](LICENSING.md)，商标规范见 [TRADEMARKS.md](TRADEMARKS.md)，第三方组件许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

[Read this README in English →](README.en.md)
