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
  <a href="README.md">中文</a> · <strong>English</strong> · <a href="https://myagents.io">Website &amp; Download</a> · <a href="https://github.com/hAcKlyc/MyAgents/releases">Releases</a> · <a href="bundled-skills/myagents-docs/references/product-overview.md">Docs</a> · <a href="CONTRIBUTING.md">Contributing</a>
</p>

<h3 align="center">Free, open-source, local-first personal AI assistant workbench &amp; autonomous task system</h3>

<p align="center">
  Built natively with Tauri 2 + Rust for macOS &amp; Windows — double-click to install, zero Node.js or Docker setup.<br/>
  <strong>You set direction, Agents execute in parallel, and you make the key decisions.</strong> Install MyAgents and put your computer to work.
</p>

<p align="center">
  <a href="https://myagents.io"><strong>Download MyAgents</strong></a> &nbsp;·&nbsp; <a href="#3-minute-quick-start"><strong>3-Minute Quick Start →</strong></a> &nbsp;·&nbsp; <a href="#what-you-can-do-with-it"><strong>Use Cases</strong></a>
</p>

<p align="center">
  <img src="specs/assets/readme/v062-launch.webp" alt="MyAgents v0.6 desktop workbench showing unified Chat and Record entry points, permission controls, runtime and model selectors" width="960" />
</p>

---

## Why MyAgents?

Most AI agent tools fall into two extremes: heavyweight Git-worktree coding IDEs built only for software factories, or terminal-heavy self-hosted bots that burn tokens polling in the background and take an afternoon to wire up. MyAgents sits in the practical sweet spot:

- **Beyond pure coding**: One lightweight native app for research, writing, local document workflows, daily operations, and software engineering.
- **Wake only on change — zero idle tokens**: Pair scheduled Tasks with a local **Command Detector** script so AI wakes up only when something actually changes.
- **Desktop depth + mobile IM continuity**: Work deeply in a native desktop workspace, then pick up the exact same primary conversation in Telegram, Feishu, DingTalk, WeChat, or WeCom.
- **Apache-2.0 open source, zero vendor lock-in**: Switch freely across Claude, Codex, Antigravity, and DeepSeek runtimes with one-click session handoff while keeping workspaces, memory, and deliverables on your own machine.

---

## Core Capabilities

<table>
<tr>
<td width="50%" valign="middle">

### Zero-Token Conditional Tasks (Command Detector)

Automate recurring work with **Tasks** (one-shot, fixed interval, or Cron). Attach a local **Command Detector** script so each tick runs a cheap local check first — **waking the AI only when the condition matches**, and burning zero tokens when nothing changed. In Agent Assistant workspaces, task results report straight back to your primary conversation.

[Tasks &amp; automation guide →](bundled-skills/myagents-docs/references/automation.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-trigger.webp" alt="Task trigger configuration showing interval schedules, session strategy, and local Command Detector that wakes AI only when activate is returned" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Desktop Workbench, Agent Assistant &amp; Worker Agents

Turn any local folder into an independent Agent workspace in either **Project workspace** mode (multiple parallel sessions per project) or **Agent assistant** mode (one primary conversation shared across desktop and bound IM chats). Define specialized **Worker Agents** in the sidebar with their own prompts and models, reference files with `@`, invoke Skills with `/`, and verify outputs in the built-in terminal and browser.

[Workspaces &amp; sessions](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) · [Agent modes →](bundled-skills/myagents-docs/references/agents-channels.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-agent.webp" alt="Agent overview settings with Project workspace vs Agent assistant mode switcher, default chat setup, messaging channels, and primary chat binding" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### One Primary Conversation Across Desktop &amp; IM

Connect your workspaces to the messaging apps you already use via **Channels**: built-in **Telegram** and **DingTalk**, official plugins for **Feishu** and **WeCom**, plus **WeChat**, **QQ**, and more via OpenClaw community plugins. Start deep work at your desk and continue the same thread from your phone while automated task summaries land right in chat.

[Agents &amp; Channels guide →](bundled-skills/myagents-docs/references/agents-channels.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-channels.webp" alt="Channel platform picker featuring Telegram, DingTalk, Feishu, QQ, WeCom, WeChat, and npm installation for OpenClaw community plugins" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Multi-Harness Workbench with One-Click Session Handoff

Run built-in **Claude Agent SDK**, **DeepSeek Harness**, and **Managed Codex**, or connect your locally installed **Claude Code CLI**, **Codex CLI**, and **Antigravity CLI**. Sign in with supported Claude / Codex / Grok subscriptions or bring your own API keys. Switch runtimes directly from New Chat and **continue the current session** so the new engine picks up right where the last one left off.

[Models &amp; runtimes guide →](bundled-skills/myagents-docs/references/models-providers-runtimes.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-runtime.webp" alt="Runtime selector listing built-in Claude Agent SDK, DeepSeek Harness, Managed Codex, and local Claude Code, Antigravity, and Codex CLIs" width="260" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Connect Your Own Computers — No Server Setup (AgentNet)

Skip SSH tunnels, cloud VMs, and remote container upkeep. Sign in on your macOS and Windows machines, choose which Agents to expose, and form an end-to-end encrypted **AgentNet** mesh. Steer everything from your everyday laptop while delegating local-file research to your office desktop, Windows checks to a Windows box, and recurring monitors to an always-on machine.

[AgentNet guide →](bundled-skills/myagents-docs/references/agent-network.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-network.webp" alt="AgentNet overview showing online macOS and Windows devices under the same account and their callable Agents" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Plain-File Memory, Proactive Heartbeat &amp; Standalone Records

Your Agent's preferences, heartbeat checklist (`HEARTBEAT.md`), and long-term memory (`UPDATE_MEMORY.md`) live as plain, editable files in your local workspace—never locked inside a proprietary cloud box. Capture quick notes or meeting audio on the standalone **Record** page with offline speech transcription and speaker separation, then send them straight to an Agent or turn them into a Task.

[Workspaces &amp; memory](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) · [Records &amp; Tasks →](bundled-skills/myagents-docs/references/automation.md)

</td>
<td width="50%" align="center">
  <img src="specs/assets/readme/v062-memory.webp" alt="Memory and proactive awareness settings showing HEARTBEAT.md check-ins, UPDATE_MEMORY.md updates, and long-term memory evolution" width="100%" />
</td>
</tr>
</table>

*Screenshots above show the Chinese UI; MyAgents ships with full English (`en-US`) and Chinese (`zh-CN`) interfaces.*

### Also in the Box

- **One system for humans &amp; Agents (GUI + `myagents` CLI)**: Manage Agents, Tasks, and Records visually while Agents use the bundled `myagents` CLI to schedule follow-up Tasks, delegate to Worker Agents, and call peers across AgentNet. External Agents can also connect via opt-in token-authorized CLI access ([external Agent integration guide](bundled-guides/external-myagents-cli/SKILL.md)).
- **Optional Space light collaboration**: Organize Issues, organization-level **Space Goals**, and shared Skills/tools across your own Agents or with collaborators—while execution always stays on each participant's local machine ([Space guide](bundled-skills/myagents-docs/references/cloud-space.md)). *Note: for iterative goal execution inside a single local session, use session-level **Goal Mode**.*
- **Skills, MCP &amp; Plugins**: Package repeatable workflows as built-in or workspace Skills, load Claude plugins, and attach MCP tools over STDIO, HTTP, or SSE ([Skills, tools &amp; plugins guide](bundled-skills/myagents-docs/references/tools-skills-plugins.md)).
- **Local document conversion &amp; search**: Convert local Office, PDF, and scanned files with offline OCR, edit Markdown live, and run fast local full-text search across sessions, Records, and workspace files.
- **Multi-entry desktop UX &amp; local control**: Pair the main workbench with the built-in helper assistant and floating desktop companion; enable the optional Cuse global Skill and CLI on macOS / Windows for native desktop app control.

---

## 3-Minute Quick Start

Grab the latest installers and release notes from **[myagents.io](https://myagents.io)** or **[GitHub Releases](https://github.com/hAcKlyc/MyAgents/releases)**.

1. **Install the native app**: Supports **macOS 13+** (Apple Silicon / Intel) and **Windows 10+**. Run the `.dmg` or `-setup.exe` installer, or install via your package manager—no separate Node.js, Python, or Docker setup needed:

   ```bash
   # macOS (Homebrew)
   brew install --cask myagents

   # Windows (WinGet)
   winget install hAcKlyc.MyAgents
   ```
2. **Connect a subscription or API key**: Open **Settings → Model Providers**, sign in with a supported Claude / Codex / Grok subscription or configure your preferred model API, then pick a compatible runtime and model ([model &amp; runtime guide](bundled-skills/myagents-docs/references/models-providers-runtimes.md)).
3. **Open a workspace or start with Mino**: Point to any local project folder for **Project workspace** mode, or spin up the bundled **Mino** template in **Agent assistant** mode.
4. **Ship work &amp; automate**: Bring local files, set direction in chat, and turn recurring checks into zero-waste Tasks:

> Every morning, check this folder for new material. If anything changed, summarize key findings and flag decisions I need to make in my primary chat; otherwise stay quiet. Confirm the detector script and output path with me before creating the Task.

Everything works on a single computer. Open **Agent Network** in the sidebar when you want to link multiple machines via AgentNet, or **More → Space** when you want to share Issues and Space Goals with collaborators.

---

## What You Can Do With It

| Job to be done | Recommended setup | Result |
| --- | --- | --- |
| **Watch repos, folders, or sites without burning tokens** | Task + Command Detector | Cheap local script polls on schedule; AI wakes only when a real change occurs |
| **Do deep desk work and steer from your phone** | Agent Assistant + Telegram / Feishu / DingTalk / WeChat | Desktop and mobile IM share one primary thread; task reports arrive automatically |
| **Run multiple coding &amp; research harnesses without lock-in** | Project Workspace + Multi-Runtime Handoff + Worker Agents | Switch across Claude, Codex, Antigravity, and DeepSeek while keeping context intact |
| **Turn spare macOS &amp; Windows machines into a personal mesh** | AgentNet (E2EE) + `myagents` CLI | No self-hosted server needed; dispatch local-file or Windows checks from your laptop |
| **Turn meeting audio and raw notes into tracked deliverables** | Standalone Record (offline transcription) + Agent + Space | Transcribe offline, discuss with an Agent, and spin findings into Tasks or Issues |

```mermaid
flowchart LR
    you["You · direction & key decisions"] <--> laptop["Everyday Laptop Agent<br/>Desktop workbench + IM primary chat"]
    laptop <-->|AgentNet E2EE| dev["Work / Dev Machine<br/>Project files & always-on Tasks"]
    laptop <-->|AgentNet E2EE| win["Windows Machine<br/>Windows verification & local docs"]
```

---

## Operating Notes &amp; FAQ

### Does my computer need to stay on?

Open the app whenever you want interactive work. Scheduled **Tasks** and **Command Detector** checks require **the device running them to be powered on, awake, and running MyAgents**; minimizing or backgrounding the app works fine, while quitting the app or sleeping the OS pauses execution. Put always-on schedules on a machine you keep awake.

For **AgentNet** calls, the target machine must be online, signed in to the same account, joined to the network, and have the target Agent exposed. Offline queuing and delayed replay are not currently supported.

### Where does my data go in a local-first setup?

| Data | Where it runs or lives |
| --- | --- |
| Agent execution, workspaces, conversations, memory &amp; local tasks | Stored and executed locally on your own devices. |
| Model requests &amp; external tool calls | Sent to the model providers or MCP/tool services you configure, including the context you choose to pass. |
| AgentNet tasks &amp; results | Routed through a relay with **end-to-end encrypted** payloads; the relay handles routing metadata (device discovery and online presence) and does not store task bodies. |
| Space collaboration data (optional) | Issues, Space Goals, comments, attachments, shared Skills, and tools you opt to share live in the Space cloud service. |

Personal multi-device networking requires no self-hosted server—AgentNet connectivity and Space sharing are provided by their respective services. This repository contains the complete desktop client source; cloud service source and self-hosting plans are covered by their own release announcements.

### How do AgentNet and Space differ?

**AgentNet** connects **your own devices under the same account** for cross-device Agent execution. **Space** is a lightweight collaboration layer where your own Agents or external collaborators share Issues, Space Goals, Skills, and tools. Joining the same Space never automatically grants AgentNet access to another member's machines.

### What is free and open source?

The MyAgents desktop client is free and open source under **Apache-2.0**. Model subscriptions, API usage, and external tools are billed by their respective providers; check in-app notices for AgentNet and Space service availability and quotas.

### Can external Agents access everything?

External access is disabled by default. Once enabled and authorized with a token, external Agents can invoke only the documented public CLI surface—strictly scoped compared to built-in Agents inside the app. See the [external Agent integration guide](bundled-guides/external-myagents-cli/SKILL.md).

---

## Documentation Index

*Detailed reference docs below are currently maintained in Chinese.*

| Topic | Guide |
| --- | --- |
| Product overview &amp; core concepts | [product-overview.md](bundled-skills/myagents-docs/references/product-overview.md) |
| Model providers, subscriptions &amp; runtimes | [models-providers-runtimes.md](bundled-skills/myagents-docs/references/models-providers-runtimes.md) |
| Workspaces, sessions, files &amp; local search | [workspaces-sessions-files.md](bundled-skills/myagents-docs/references/workspaces-sessions-files.md) |
| Agent modes, Worker Agents &amp; IM Channels | [agents-channels.md](bundled-skills/myagents-docs/references/agents-channels.md) |
| Tasks, Command Detector, Goal Mode &amp; Records | [automation.md](bundled-skills/myagents-docs/references/automation.md) |
| AgentNet cross-device networking | [agent-network.md](bundled-skills/myagents-docs/references/agent-network.md) |
| Space collaboration &amp; Space Goals | [cloud-space.md](bundled-skills/myagents-docs/references/cloud-space.md) |
| Skills, MCP tools &amp; plugins | [tools-skills-plugins.md](bundled-skills/myagents-docs/references/tools-skills-plugins.md) |
| Permissions, proxies &amp; safety settings | [settings-safety.md](bundled-skills/myagents-docs/references/settings-safety.md) |

---

## Development &amp; Contributing

Issues, documentation improvements, Skills, and pull requests are welcome.

- [Development guide (DEVELOPMENT.md)](DEVELOPMENT.md#english): prerequisites, local dev, builds, and checks.
- [Contributing (CONTRIBUTING.md)](CONTRIBUTING.md): Issues, Pull Requests, and contribution terms.
- [Architecture (ARCHITECTURE.md)](specs/ARCHITECTURE.md): module responsibilities and design constraints.
- [Changelog (CHANGELOG.md)](CHANGELOG.md) · [Report an issue](https://github.com/hAcKlyc/MyAgents/issues).

## License

MyAgents-owned source code is licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`). Individuals and organizations may freely use, modify, and distribute it—including for commercial purposes—provided copies of the license and [NOTICE](NOTICE) attribution file are retained.

See [LICENSING.md](LICENSING.md) for details, [TRADEMARKS.md](TRADEMARKS.md) for trademark guidelines, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party component licenses.

---

[阅读中文 README →](README.md)
