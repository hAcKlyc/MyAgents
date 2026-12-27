# 管理已有 Task

先用 `myagents task list --json` 定位任务，核实 ID、状态和当前执行。仅在确实要改变计划时操作。

## 生命周期

`myagents task enable <taskId> --json` 首次启用或恢复，保留累计次数。已启用则 `changed:false`。旧 `run` 首次启用，`start` 恢复。过期单次计划先改时间。受阻、已停止、完成或可恢复的归档计划在授权后用 `rerun`。

```bash
myagents task update <taskId> --after 30m --json
myagents task stop <taskId> --if-waiting --json
myagents task rerun <taskId> --after 20m --remaining 2 --for 2h --json
```

应用内非 Task 轮次的对话可直接改等待中计划的时间和预算。`rerun` 保留消耗和未修改的限制。正在检测、执行或验收时先查状态。`--if-waiting` 保护已开始的工作，普通 `stop` 会请求中断。`stop_failed` 先重试停止。只撤销核实过的同一委托。

`--remaining 2` 将总数设为已用加二。`--clear-max-executions` 和 `--clear-deadline` 只能在授权下使用。清除 Runtime、Provider 或 MCP 覆盖分别用 `--clearRuntimeOverride`、`--clearProviderOverride`、`--clearMcpOverride`。省略保留，MCP 空列表表示关闭。通知排障见 [通知](notification.md)。

## 检查与操作

```bash
myagents task get <taskId> --json       # 权威配置、状态、Detector health/checkpoint
myagents task runs <taskId> --limit 5 --full --json # 最近尝试、接纳情况、改约与结果正文
myagents task check-now <taskId>        # 真实 Detector 检查。提交状态，命中会激活 AI
myagents task run-now <taskId>          # 绕过 Detector，直接执行 AI
myagents task stop <taskId>             # 暂停 schedule，保留 checkpoint
myagents task enable <taskId>           # 按原计划恢复。查看回执 nextExecutionAt
myagents task reset-checkpoint <taskId> # 只清平台 checkpoint
myagents task update <taskId> --clear-trigger # 改回 always
myagents task archive <taskId>           # 用户专属的长期可恢复归档
myagents task delete <taskId>            # 须有明确删除授权，已有授权无需重复确认。CLI 不弹窗
```

`runs` 的 `admitted:true` 表示 AI 已接纳，失败和叫停也会计数。`false` 表示未接纳。旧记录或接纳未知时可能缺失，先用 `get` 核实在途占用。`decision` 记录本轮改约或退出的结算结果。

`check-now` 会提交真实 MyAgents 状态。部署前不提交 MyAgents 状态的验证使用 `trigger test`（脚本自身副作用仍真实发生）。`run-now` 不移动调度锚点或改写检测进度。手动触发的 AI 同样消耗次数，耗尽额度可能结束已启用的计划。已停止的计划仍保持停止。

`archive` 是用户可以恢复的归档操作。`delete` 会立即停止调度、清理检测状态及待激活事件，并从产品中不可恢复地移除 Task。内部保留防止旧 Cron 重新迁移的记录与审计。没有 30 天恢复承诺，也没有 undelete 命令。两者都不会越权清理工作区脚本、脚本数据库或外部状态。

## 本地 Task 评论

回看本地时间线用 `myagents task comments <taskId> --json`。需要跨会话保留的重要结果、风险或待决事项可显式写入评论。

```bash
myagents task comment <taskId> --body-file result.md --json
```

在 Task 自身触发的轮次内可省略 `<taskId>`。在用户评论触发的后续轮次中，必须使用隐藏提醒提供的显式 Task ID。

回复某条评论时增加 `--reply-to <commentId>`。长文本始终先写文件，不把多行正文拼进 shell。普通回复不会自动登记为 Task 评论。收到 `TASK_COMMENT` 时按本轮提醒回复本地评论，Space Issue Delivery 则用云端 Issue 回复命令，不默认双写。
