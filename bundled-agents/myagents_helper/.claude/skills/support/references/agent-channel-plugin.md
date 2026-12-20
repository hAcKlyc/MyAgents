# Agent、Channel 与 Plugin Bridge 诊断

使用场景：Telegram / 钉钉 / 飞书 / 微信 / QQ Agent 不在线、不回消息、社区插件装不上、QR 登录后不生效。

正常 Agent / Channel / Plugin 关系先读 `/myagents-docs/references/agents-channels.md` 与 `tools-skills-plugins.md`。

## Ground truth

- 新架构是 Agent + Channel。用户说 IM Bot、机器人、飞书 bot，通常都指 Agent Channel。
- 内置 Telegram、钉钉、飞书由应用直接驱动。新增飞书默认走官方 OpenClaw 插件，先核实渠道类型，不能只按平台名选日志。
- 社区 Channel 通过独立 Node.js Plugin Bridge 进程加载 OpenClaw 插件。
- Plugin Bridge 有安装、启动、health check、QR 登录、OpenClaw SDK shim、per-channel 状态目录等多段链路。
- 社区插件运行态必须按 Agent/Channel 隔离，不应共享上游默认 `~/.openclaw` 状态。
- “配置存在”“Channel enabled”“Bridge/内置适配器在线”“消息完成 AI turn”“结果投递成功”是五个不同检查点。

## 取证

```bash
myagents agent list --json
myagents agent show <agent-id> --json
myagents agent channel list <agent-id> --json
myagents agent runtime-status --json
myagents plugin list --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "\\[telegram\\]|\\[dingtalk\\]|\\[feishu\\]|\\[im\\]|\\[bridge\\]|OpenClaw|qr-login|Gateway|plugin not ready|npm install|session|terminal_reason|tool-attachment" | tail -200
```

## 判断

- 消息被忽略先查平台连接、授权、用户或群黑名单、群批准和激活条件。仅工具发送可抑制自动正文，仍允许显式发送与必要交互。不能用开放所有人或取消黑名单作为通用测试。
- 多个私聊看到同样内容时，先查是否在同一 Agent 助理的「主对话绑定」中。共享私聊可互相镜像。群聊、Team AI 和未绑定私聊不能套用该解释。用渠道 ID 与聊天标识共同定位，记录换绑、`/new` 与新旧会话的时间顺序，疑似串聊时先停止测试外发。
- 个人心跳查工作区可见性、Agent 模式、心跳设置、活跃时段与主对话。无在线私聊也能运行，静默结束可不显示气泡。渠道在线不证明个人心跳已启用。
- 改 Agent 默认值不会向所有当前聊天自动推送。查「全部同步」实际目标、保存与运行时应用结果、是否接受新建会话，以及 Team AI 的单聊独立配置。

- `agent list` 合并本机与当前可调用网络 Agent；它不证明某个 IM Channel 在线。先按本地 ID/isLocal 选对象，再用 `agent runtime-status` 查看 Channel 实时连接状态。
- 内置 Channel 凭证错误：通常在对应 `[telegram]` / `[dingtalk]` 日志里有认证或连接失败。
- 社区插件安装失败：看 `[bridge] npm install` 的 stderr，通常是网络、proxy、registry、包名或平台 native 依赖。
- Bridge 进程启动失败：查 health check、entry 解析、OpenClaw SDK shim compat、缺失 `plugin-sdk/*` 子路径。
- QR 登录失败：查 `/qr-login-start` / `/qr-login-wait` 相关日志和插件是否声明 supportsQrLogin。
- 登录成功但消息不进 MyAgents：查 Bridge message route 到 Rust 的日志，再查 Agent Channel 是否 enabled。
- IM 收到消息但 AI 不回：跨到 `session-sidecar.md`、`provider-mcp.md`，因为可能是 AI runtime/provider 失败。
- AI 已完成但消息回错 peer/Channel 或没有媒体：保留 Agent、Channel、peer、Session 与 attachment 证据，查结果投递而不是重跑模型。

## 修复边界

- 可以用 CLI 启禁用 Agent、添加/移除 Channel、安装/删除插件；这些写操作先确认具体对象。
- 安装/更新 Plugin、启动或重置 Channel 登录、删除 Channel、重新 QR 登录前都要取得用户明确确认，因为会改变本地安装或已绑定账号状态。
- 通过产品入口管理插件，不直接编辑插件身份、凭据或内部状态。
- 修复后从原平台、原私聊/群聊发一条最小消息，验证接收、Session、AI 完成与回发全链路；`runtime-status` online 本身不算恢复。
