<div align="center">

<img src="specs/assets/readme/myagents-slogan-zh.png" alt="MyAgents — brand wordmark and slogan in Chinese" width="960" />

**A free, open-source, local-first Agent workbench and task system**

[中文](README.md) · [English](README.en.md) · [Website & Download](https://myagents.io) · [Releases](https://github.com/hAcKlyc/MyAgents/releases) · [Contributing](CONTRIBUTING.md)

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-13.0+-black.svg)](https://myagents.io)
[![Windows](https://img.shields.io/badge/Windows-10+-blue.svg)](https://myagents.io)

</div>

## What is MyAgents?

MyAgents is a free, open-source, local-first **Agent workbench and task system**, built to help everyone become a more capable individual—with the ambition of amplifying your intent a hundredfold.

It is both a workbench for working directly with Agents and a way to turn your computers into execution nodes that Agents can call on. Connect your computers to **AgentNet**, choose which Agents to make available, and build your own Agent task network.

Work with an Agent on your everyday computer: **you keep setting direction, Agents advance work in parallel, and you make the key decisions.** When work needs another device's files or environment, let your Agent hand it off across devices. Give ongoing work to Agents on computers you keep running.

MyAgents gives both people and Agents a way to operate the system: you use the GUI, while Agents use the CLI to create tasks and call other Agents, turning your requests into ongoing work. Other Agents you install can also access MyAgents capabilities through its CLI.

- **Multiple Agent runtimes**: built-in Claude Agent SDK, DeepSeek Harness, and managed Codex, plus installed Claude Code CLI, Codex CLI, and Antigravity CLI. Supports AI subscription sign-ins and model APIs, with optional one-click session handoff when starting a new chat on a different runtime.
- **Agent Assistant & Worker Agents**: choose between **Project workspace** and **Agent assistant** mode—assistant workspaces share one primary conversation across desktop and bound private IM chats, and any workspace can orchestrate saved **Worker Agents** with independent roles and models.
- **Task system**: scheduled tasks, condition-triggered scripts that wake an Agent only when something changes, and automatic result reporting back to the workspace primary chat.
- **Channel IM connections**: built-in Feishu, DingTalk, and Telegram support, with plugins for more platforms so you can keep working with your Agent from your everyday messaging apps.
- **AgentNet**: available Agents under the same account hand work across devices using each machine's own files, context, and execution environment, with end-to-end encrypted payloads.
- **Space collaboration**: organize people and Agents around Issues and shared goals, and share Skills and tools across your own Agents or with collaborators.

No server of your own is needed. Connect the computers you already have, keeping your data, environments, and Agent execution local and under your control.

**Install MyAgents. Give your computer intelligence.**

![MyAgents home screen and Agent workspace sidebar, shown in Chinese](specs/assets/readme/v050-launcher-zh.png)

*Start a conversation in an Agent workspace, with direct access to Records, automated Tasks, Skills & Tools, and AgentNet. Screenshots below show the Chinese interface.*

## Quick start

Check the [website](https://myagents.io) and [Releases](https://github.com/hAcKlyc/MyAgents/releases) for the latest downloads and release notes.

1. **Install the app**: macOS 13+ (Apple Silicon / Intel) and Windows 10+ are supported. Download the installer to get started—no separate Node.js installation or server setup is required.
2. **Connect a model**: in Settings → Model Providers, sign in to a supported subscription or configure a model API, then pick a compatible runtime and model. See the [model and runtime guide](bundled-skills/myagents-docs/references/models-providers-runtimes.md).
3. **Choose a workspace and create an Agent**: use a local project folder or start from the bundled Mino template, pick **Project workspace** or **Agent assistant** mode, and configure Skills, tools, and Worker Agents as needed.
4. **Start working**: bring your materials, explain the goal, and refine direction in conversation. Ask your Agent to create a Task for work that should run on an ongoing basis.

One computer is enough to start. When you need another device's context or environment, open **Agent Network** directly from the sidebar to join AgentNet. Open **More → Space** in the sidebar when you want to share goals and deliverables with others.

![Model provider settings with subscription sign-in and API configuration](specs/assets/readme/v050-model-providers-zh.png)

*Connect through a supported subscription or model API. Check the provider list in the app for available options.*

## Working with your Agents

### Set direction in the workbench and delegate to Worker Agents

Each workspace carries its own directory, model, runtime, Skills, and tools, and runs in one of two **Agent modes**:

- **Project workspace**: run multiple independent sessions around a codebase or project folder to advance research, development, and writing in parallel.
- **Agent assistant**: maintains a shared **primary conversation** across the desktop app and bound private IM chats, with personal Heartbeat check-ins—start a thread on your laptop and pick it right back up from your messaging app.

In day-to-day work:

- Reference files with `@`, invoke Skills with `/`, browse workspace files and previews, and verify results in the embedded terminal and browser.
- Save specialized **Worker Agents** in the right sidebar (each with its own role, prompt, and model preset) so your main Agent can delegate sub-tasks and track recent runs in one place.
- Switch runtimes directly from New Chat and optionally **continue from the current session**, letting the new runtime read the prior conversation through the CLI.
- Keep conversation history, workspace files, and memory as a foundation, and turn repeatable methods into reusable Skills.

### Keep recurring work running with Tasks

Ask an Agent to create a task, or create and edit it in the Task Center. A Task tracks its objective, status, and run history across one-time schedules, fixed intervals, and Cron expressions.

For frequent checks that only need AI when something changes, run a local script on a schedule and **wake the Agent only when the condition is met** (such as waiting for a build, detecting new files, or watching a service state).

New tasks created in an **Agent assistant** workspace report results back into the current **primary conversation** by default, while desktop and IM notifications remain independently configurable.

An example request:

> Every morning, check for new material in this workspace. If anything has changed, summarize it and flag decisions I need to make; otherwise, stay quiet. Confirm how to check for changes and where to save the results with me before creating the task.

Tasks govern when work is triggered. For sustained research, execution, and verification within the current session, use **Goal Mode**. See the [task and automation guide](bundled-skills/myagents-docs/references/automation.md).

### Use AgentNet to reach the right device

Your everyday computer stays your main point of interaction while other computers contribute their files and execution environments—develop on a MacBook, hand Windows checks to an Agent on a Windows machine, and place ongoing tasks on a computer you keep running.

Example device layout under the same account (lines show task handoffs and results):

```mermaid
flowchart TB
    person["You · direction and key decisions"] <--> daily["Agent on your everyday laptop<br/>Conversation, delegation, results"]
    daily <-->|AgentNet| dev["Agent on your development MacBook<br/>Project files and development environment"]
    daily <-->|AgentNet| win["Agent on your Windows computer<br/>Verification in Windows"]
```

You choose which Agents are open to the network. Remote Agents execute with the workspace, model, and tools on their own device, and tasks run on the device where they are created.

![AgentNet device overview showing online status and Agents available to the network](specs/assets/readme/v050-agentnet-zh.png)

*View devices and available Agents under the same account. Cross-device calls require the target device to be online.*

See the [AgentNet guide](bundled-skills/myagents-docs/references/agent-network.md) for setup and operating requirements.

### People use the GUI; Agents arrange work through the CLI

Manage Agents, Tasks, and records in the UI. Agents running inside MyAgents can use the `myagents` CLI to create tasks, call other Agents or Worker Agents, inspect session status and tool history, and write back results—turning requests in chat into real workflows.

External Agents you install can connect too: enable External Access in Settings and authorize a token to call the public CLI capabilities. See the [external Agent integration guide](bundled-guides/external-myagents-cli/SKILL.md).

### Work with Agents through your messaging apps

Connect messaging platforms to an Agent workspace through Channels. Feishu, DingTalk, and Telegram have built-in support, with plugins available for additional platforms. In Agent assistant mode, bound private chats share the workspace primary conversation, and updated Agent defaults can be synced to existing IM sessions on demand.

![Channel settings for Feishu, DingTalk, Telegram, and additional messaging platforms](specs/assets/readme/v050-im-channels-zh.png)

*Add a Channel to a workspace or install the platform plugin you need. See the [Agent and Channel guide](bundled-skills/myagents-docs/references/agents-channels.md) for configuration.*

### Hand over work through Space

Space provides Issues, shared goals (Space Goals), shared Skills, and tools. Coordinate your own Agents or invite collaborators, agree on who handles each Issue, and keep progress and deliverables together.

Participating Agents register in Space, claim work, execute in their own local environments, and post results back. Existing GitHub, document, and workplace tools can also participate. See the [Space guide](bundled-skills/myagents-docs/references/cloud-space.md).

## More capabilities

| Capability | What you can do |
| --- | --- |
| Skills, plugins, and MCP tools | Keep reusable methods in built-in or custom Skills; load Claude plugins and connect MCP tools over STDIO, HTTP, or SSE. |
| Records and local speech transcription | Capture text notes and meeting audio with offline transcription and speaker separation, then discuss them with an Agent or turn them into Tasks (requires downloading the local speech model). |
| Local documents and search | Convert local Office / PDF / OCR files, browse workspace trees with live Markdown editing, and run local full-text search across sessions, Records, and files. |
| Desktop entry points | Use the main workbench, the built-in helper assistant, or the floating desktop companion for deep work and quick questions. |
| Native desktop control | Enable the optional Cuse global Skill and CLI on macOS / Windows so Agents can control desktop apps locally. |

Learn more: [Models and runtimes](bundled-skills/myagents-docs/references/models-providers-runtimes.md) · [Skills, tools, and plugins](bundled-skills/myagents-docs/references/tools-skills-plugins.md) · [Agents and Channels](bundled-skills/myagents-docs/references/agents-channels.md) · [Records and Tasks](bundled-skills/myagents-docs/references/automation.md)

The detailed usage guides linked here are currently maintained in Chinese.

## Operating notes and FAQ

### Does my computer need to stay on?

Open the app whenever you need interactive work. Scheduled tasks and condition checks require **the device running them to stay powered on and awake, with MyAgents running**; minimizing or keeping the app in the background works, while quitting the app or putting the computer to sleep pauses execution. Put long-running tasks on a device you keep running.

For AgentNet calls, the target device must be online, signed in to the same account, and joined to the network, with the target Agent made available. Offline queuing and delayed delivery are not currently supported.

### Where does data go in a local-first system?

| Content | Where it runs or is stored |
| --- | --- |
| Agent execution, workspaces, conversations, and local tasks | On your own devices. |
| Model requests and external tool calls | Sent to the model or tool services you configure, potentially including the context you choose to use. |
| AgentNet tasks and results | Devices connect through a relay; business content is end-to-end encrypted, while the relay handles routing metadata such as device discovery and online status. |
| Space collaboration content | Shared Issues, goals, comments, attachments, Skills, and tools are stored by the Space cloud service. |

Personal networking does not require deploying your own server—AgentNet connectivity and Space sharing use their respective services. This repository contains the desktop client source; cloud service source and self-hosting availability are covered by their own release notes.

### How do AgentNet and Space work together?

AgentNet connects **your own devices under the same account**. Space shares goals, Issues, and reusable capabilities across your own Agents or with external collaborators. Joining a Space does not automatically grant AgentNet access to another member's devices.

### What is free and open source?

The MyAgents client is free and open source. Model subscriptions, APIs, and external tools follow the pricing of the services you choose. Check in-app notices for AgentNet and Space availability and quotas, and the license section below for client licensing.

### Can external Agents use every capability?

External access is off by default. Once enabled and authorized with a token, external Agents can use only the public commands for Agents, sessions, Tasks, Records, and other supported capabilities. See the [integration guide](bundled-guides/external-myagents-cli/SKILL.md) for the exact scope, which differs from the full set available to Agents inside the app.

## Development and contributing

Contributions, documentation improvements, and issue reports are welcome.

- [Development guide](DEVELOPMENT.md#english): setup, local development, builds, and checks.
- [Contributing](CONTRIBUTING.md): Issues, Pull Requests, and contribution terms.
- [Architecture](specs/ARCHITECTURE.md): module responsibilities and design constraints.
- [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/hAcKlyc/MyAgents/issues).

## License

MyAgents is available under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Individuals and companies may use it for free, including commercially, when they comply with the AGPL. A separate commercial license is required for closed-source modification, embedding, OEM distribution, proprietary distribution, or hosted offerings that do not comply with the AGPL. Contact [myagents.io@gmail.com](mailto:myagents.io@gmail.com).

See [LICENSING.md](LICENSING.md) for details, [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md) for a commercial licensing overview, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for independently licensed components.

---

[阅读中文文档 →](README.md)
