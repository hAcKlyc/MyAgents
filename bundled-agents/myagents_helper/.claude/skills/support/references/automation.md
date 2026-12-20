# Task、定时自动化、Goal 与 Record 诊断

使用场景：Task/Cron 到点没执行、任务状态卡住、Goal 不续跑或终态错误、Record 异常、需要向另一个 Session 反馈。

正确产品语义先读 `/myagents-docs/references/automation.md`。这里仅处理实际行为偏离预期的现场。

## Ground truth

- Rust `TaskStore` 是 Task 与 schedule 的持久化权威，`TaskSchedulerController` 从 Running Task 重建 timer。Cron 是兼容操作面，不是另一套 `CronTaskManager` 数据源。
- Cron 默认针对当前工作区。小助理代查其他工作区时按目标工作区及 Task ID 查询。`cron runs` 和 `cron run-now` 要校验调用方归属，拒绝或空结果不能证明任务丢失。
- Goal Mode 属于当前 Session，会复用该 Session 持续推进；它不是 Task Center Task，也不是 Cloud Space Goal。
- Goal、Task、Agent Channel、Tab 和 Background Completion 可以分别持有同一 Session Sidecar。没有可见 Tab 不等于执行一定应停止。
- 长期记忆维护可由隐藏的系统 Task 触发，普通 Task 列表不一定展示这些内部维护行。
- `task run` 启用待办，`start` 恢复已停止的调度，`rerun` 重新派发。是否立即执行取决于计划。`run-now` 强制一次 AI 执行。上述操作都会改变现场，不用于查状态。

## Task / Cron 取证

```bash
myagents cron status --workspace <absolute-workspace-path> --json
myagents cron list --workspace <absolute-workspace-path> --json
myagents task runs <task-id> --limit 20 --json
myagents task list --workspaceId <project-id> --json
myagents task get <task-id> --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "task-scheduler|\\[task\\]|CronTask|cron_runs|nextRun|workspacePath|execution failed|runtimeSource|terminal_reason" | tail -180
```

判断顺序：

1. 先核对 Task ID、Workspace、status、enabled/schedule、时区与 next run。
2. 有无 scheduler dispatch；没有则收窄到调度/状态恢复。
3. 已 dispatch 但没结果，沿关联 Session 的 Runtime、Provider、terminal reason 查。
4. 有执行结果但 Task 状态或通知不对，区分状态归并与结果投递。

常见分流：

- 只在别的 Workspace 查得到：作用域误解，不是任务丢失。
- schedule 合法但应用重启后不再触发：重点查 Task scheduler 重建与 Task 当前状态。
- 外部 Runtime 执行失败：带上 `runtimeSource` 转 `runtime.md`。
- 执行配置错位时先查本次是否创建了执行会话。已有会话沿用自身运行环境、模型和 MCP。任务权限另按轮次判断。
- GUI 能编辑已启用任务，执行或检查中保存需保持面板打开，等待本轮结束。CLI 的 `task update` 仍拒绝 running/verifying，不为测试保存而停止任务。
- 未收到结果时先查订阅事件、桌面、IM 目标与「投送到主对话」各自开关。区分未订阅、提交投递、目标会话已接纳和平台真正送达。仅投主对话不会自动同步 IM。投递异常查通知记录，未知或部分发送不要自动重发，重试通知无需重跑任务。

手动执行会调用工具，可能计费或产生外部副作用。说明影响并取得明确确认后，按任务状态和精确帮助选择一条命令。`task run-now` 对 running 或 stopped 的普通任务跳过检测，直接请求一次 AI 执行，不能据此验证定时器或检测条件。

```bash
myagents task run-now <task-id>
myagents task run <task-id>
myagents task rerun <task-id>
```

## Goal Mode 取证

```bash
# 仅在目标会话内。小助理代查其他对话时看原 Goal 状态栏和对应日志。
myagents goal get
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "\\[Goal\\]|goal|token_budget|continuation|complete|blocked|pause|cancel|owner|terminal_reason" | tail -180
```

判断要点：

- `goal get` 查的是当前 Session；不要拿另一个 Tab、Task 或 Space Goal 的状态来比较。
- 一轮正常结束但没有续跑：先核对截止时间与最大轮次，再查 Goal 是否仍 active、Session 是否成功完成、宿主 continuation 是否发起。
- `complete` 应只表示目标真正完成；`blocked` 应表示达到产品定义的受阻条件。模型自行停止、报错或 token 接近上限不能冒充正确终态。
- 用户取消由 UI/宿主负责，不要用 `goal update --status blocked` 代替取消。
- Goal 执行中切换 Tab 或关闭可见入口后异常停止：保留 Session ID 和 owner 证据，转 `session-sidecar.md`。

## Record 与 Session Inbox

```bash
myagents record list --json
myagents record list --kind text --json
myagents record list --kind audio --json
```

Record 统一保存文字笔记和会议录音，不会自行创建或执行 Task。若 Record 存在但后续 Task 未创建，先确认用户是否真的走了对齐/物化流程；音频 Record 还应分别核对录音、转写和说话人处理状态，不能把“文件已保存”误判为“转写已完成”。`myagents thought` 只是在旧脚本中可能出现的文字 Record 兼容 alias，新诊断命令不主动使用。

当用户明确要求给另一个 Session 反馈、追问或下指令时：

```bash
myagents session send <session-id> -p "..."
```

多行内容用 `--prompt-file`。仅回答当前用户时不要使用 `session send`；发送会改变另一个 Session，应有明确目标与内容授权。只观察用 get/state/watch，接纳未知不自动重发；本机/跨设备与回传语义见 `agent-network.md`。

## 修复边界

- 不直接编辑 Task、Goal 或 Session store。
- 修改 runtime/model/permission/MCP override 前，先用 `task get`、`runtime describe` 与 `agent show` 确认合法值和继承来源。
- 修复后必须验证原 Task 的下一次 dispatch 或同路径手动执行，以及最终状态/投递；只看到 scheduler online 不算恢复。
