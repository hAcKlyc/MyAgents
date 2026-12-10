# In-process MCP 工具架构

MyAgents 的内置自定义工具以进程内 MCP server handler 作为复用边界：内置 Claude Agent SDK（`builtin`）通过 SDK 进程内 MCP 传输直接调用，托管 Codex（Managed Codex）与 Integrated DSH 则经共享 `product-extensions` 分发器将同一套 handler 暴露到各自原生宿主工具协议。

本文不维护工具清单；当前注册项以 `src/server/tools/builtin-mcp-meta.ts`、动态渠道模块及测试为准。

## 工具与接口分类

| 类别 | 管理模块 | 生命周期 |
| --- | --- | --- |
| 用户可开关内置 MCP | `builtin-mcp-meta.ts` + `builtin-mcp-registry.ts` | Sidecar 内按 ID 懒加载，按 Session 配置启用 |
| 上下文注入渠道工具 | 对应渠道模块（如 `im-bridge-tools.ts`） | 所需上下文建立后创建，支持运行期动态同步 |
| 外部 stdio / HTTP MCP | 用户或预设配置 + MCP 解析器 | 由 Runtime adapter 启动或连接 |
| Task / Goal / Record / 渠道发消息等产品命令 | `myagents` CLI | 统一跨 Runtime CLI，不再复制为 SDK 专属 MCP |

仅当某项能力确实需要进程内 schema/handler 且应作为模型工具暴露时，才接入内置 MCP；普通应用接口、跨 Runtime 产品命令或一次性辅助逻辑不应另建 MCP 工具。

<a id="两层-lazy-registry"></a>
## 两层懒加载注册表

Sidecar 冷启动阶段只注册轻量元数据，避免启动期加载重型依赖：

```text
builtin-mcp-meta.ts
  -> registerBuiltinMcpMeta({ id, load })
  -> 用户启用 / 设置校验 / Session pre-warm
  -> getBuiltinMcpInstance(id)
  -> dynamic import 工具模块
  -> createSdkMcpServer + Zod schema 构建
```

关键约束：

1. 元数据模块顶层严禁导入 `@anthropic-ai/claude-agent-sdk` 或 `zod`；
2. 工具模块的 `createXxxServer()` 内部按需动态导入 SDK 与 Zod；
3. `configure` / `validate` 保持轻量导出，按需由注册表调用；
4. 实例 Promise 按 ID 去重缓存；加载失败时必须清除失效缓存以支持后续重试；
5. 虽然 esbuild 仍打包为单文件，懒加载可避免冷启动执行模块与构建 schema 的耗时。

新增可开关内置工具只需在元数据注册表登记一次并提供异步工厂，不在 `agent-session.ts` 维护平行 switch 或静态名单。

## SDK 接口边界

当前 SDK 核心构建方式如下（精确签名以已安装 `sdk.d.ts` 及 [Claude Agent SDK 自定义工具](https://code.claude.com/docs/en/agent-sdk/custom-tools) 为准）：

```ts
createSdkMcpServer({
  name,
  version,
  tools: [
    tool(name, description, zodRawShape, async (args, extra) => ({
      content: [{ type: 'text', text: '...' }],
    })),
  ],
});
```

Schema 使用 SDK 接受的 Zod raw shape，Handler 返回标准 MCP `CallToolResult`：

- 正常内容写入 `content`；
- 失败返回 `isError: true` 与对模型有行动指引、不泄露密钥的错误信息；
- 图片/音频采用 MCP base64 内容块；
- 大文本遵守溢出与引用策略（spill / ref），不得无界塞回上下文。

工具名使用清晰稳定的 `snake_case` 服务内名称；最终协议前缀名由 Runtime adapter 统一组装，handler 自身不解析 `mcp__server__tool` 或 Codex 动态名称。

## Session 上下文与隔离

需要 Session、工作区或配置的工具由工厂的 `configure(env, context)` 或专用上下文模块注入：

- 上下文随 Session 与进程代次更新，严禁从进程全局「当前 Tab」猜测；
- 凭据只存在于当前执行进程内存，不写入工具返回值、日志或公开协议字段；
- 单次调用开始时锁定身份，异步完成后不得写回已替换的 Session；
- 调用结束释放临时文件、网络响应与模型上下文；
- 多个 Sidecar 进程各自持有实例，不依赖跨进程单例。

依赖动态渠道信息的工具在渠道上下文建立后由 `buildSdkMcpServers()` 或运行期 MCP 同步注入；上下文的更新与清理归对应渠道模块，桌面 Tab 切换或关闭不清理仍在使用的渠道上下文。

## Builtin Claude 投送

`buildSdkMcpServers()` 根据当前 Session 有效 MCP 配置依次完成：解析可开关内置 ID → 懒加载实例 → 注入当前环境与上下文 → 合并外部 MCP 与上下文注入 MCP。

Query 启动时通过 `mcpServersDelivery: 'initialize'` 经标准输入下发外部服务配置，避免凭据与长配置进入子进程命令行；进程内服务由 SDK 直接持有，运行期变更走受控的 `setMcpServers()`（由单一变更入口串行化，带超时、指纹比对与重建回退，禁止在 Settings handler 中直接修改活跃 Query）。工具注册仅控制可见性，执行许可仍由 [`sdk_canUseTool_guide.md`](sdk_canUseTool_guide.md) 的权限策略与 hook 把关。

## 托管 Codex 与 Integrated DSH 复用

`src/server/runtimes/product-extensions/host-dispatcher.ts` 是跨 Runtime 复用内置 MCP handler 的共享执行入口（托管 Codex 同名模块仅作转发，不重写工具逻辑）：

1. 获取同一个 `McpServer` 实例，以配对的 `InMemoryTransport` 建立内存内 MCP Client/Server 连接；
2. 托管 Codex 通过 `listTools` 映射为 `dynamicTools`（因 Codex 保留 `mcp` / `mcp__*` 命名空间，adapter 使用独立的 `myagents__mcp__<server>__<tool>` 协议名，不反写注册表 ID），调用时还原为原生 MCP 调用并对大结果溢出，进程代次结束时关闭双端传输；
3. 同一缓存 server 在重连前必须等待上一条连接完全关闭，防止跨进程代次竞争 transport；
4. Integrated DSH 复用同一发现与分发器，由 DSH 扩展编译器生成原生 `host_tool` 声明，反向端口将调用交给共享 handler（按进程代次校验声明、调用与附件，不复用 Codex 命名）；
5. 其余外部 Runtime 若无等价宿主工具协议，通过能力声明明确标示不支持，不伪装跨 Runtime 可用。

<a id="统一渠道消息工具"></a>
## 已退役的旧接口

Task / Cron 完成通知、IM 定时投递以及渠道文本/媒体发送均已统一归入 `myagents` CLI（其中 `myagents im send-message` 的统一 Node 处理位于 `src/server/tools/channel-messaging.ts`，由全部内置与外部 Runtime 共用，不注册独立 MCP / 宿主工具，也不恢复旧的 `im-media` / `cron-tools` 等进程内服务）。完整命令规范、权限校验与跨会话交接规则见 [`cli_architecture.md`](cli_architecture.md) 与 [`im_integration_architecture.md`](im_integration_architecture.md)。

## 新增工具检查清单

1. 确认能力确属进程内 MCP，而非 CLI 命令、普通接口或外部 MCP；
2. 明确配置注入、Session/代次隔离、凭据边界与资源释放；
3. 在工具模块内动态导入 SDK 与 Zod 创建服务，保持元数据注册层轻量；
4. 仅在元数据注册表或动态上下文模块登记一次；
5. 返回标准 MCP `CallToolResult` 并复用附件/溢出辅助函数；
6. 校验有效 MCP 启用规则与权限拦截路径；
7. 若需支持托管 Codex 与 Integrated DSH，验证共享分发器的 schema、命名、结果映射与连接回收。

测试至少覆盖：schema 校验、成功与失败返回、并发懒加载、加载失败重试、Session 重配、运行期 MCP 变更、托管 Codex 重连与大结果溢出。
