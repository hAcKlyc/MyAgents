# Chat 滚动与窗口呈现生命周期

本文定义桌面主窗口失焦、最小化、隐藏、恢复以及内部 Tab 切换时，Chat 虚拟列表的状态归属、数据来源与恢复不变量。用户可见的 Shell 交互以 `specs/design/app_shell.md` 为准，本文说明实现边界与防回归约束。

## 1. 为什么 focus 不是滚动生命周期

桌面 focus 只回答“键盘输入当前交给谁”，不代表窗口是否可绘制。Windows 允许用户在未激活窗口上悬停滚轮；macOS 的分屏、多显示器与 App 切换也会让失焦窗口保持可见。如果在 `blur` 时保存滚动快照并在 `focus` 时强制恢复，失焦期间发生的真实用户滚动就会被旧快照覆盖。

因此：

- `onFocusChanged` 只更新通知与输入关注状态，并触发一次原生窗口可见性采样；focus 布尔值不进入 Chat 滚动控制器。
- 已显示且未最小化的活跃 Chat 始终实时渲染并接收滚动输入。
- 只有窗口不可绘制或容器几何不可信时，才开启连续性恢复事务。

## 2. 状态归属与唯一数据源

| 事实 | 负责模块 / 唯一数据源 | 生命周期 |
|------|-----------------------|----------|
| 主窗口是否显示且未最小化 | `useTrayEvents` 对 Tauri 窗口的采样；Rust 发起的隐藏/显示经标准托盘辅助函数同步发送同一边界事件 | App 进程内 |
| 窗口呈现代次（`generation`） | `App` 的 `reduceMainWindowPresentation()`；仅在可用变为不可用时递增 | App 进程内 |
| 当前代次的容器几何是否就绪 | `MessageList` 外层 viewport 的非零 `ResizeObserver` | 当前 Chat 挂载 / 代次 |
| Virtuoso 是否允许消费实时数据 | `isActive && surfaceAvailable && containerReadyForGeneration` | 当前 Tab 提交 |
| 自动跟随、可信锚点与恢复事务 | `useChatScrollController` | 当前 Chat / Session |
| 消息流、SSE、Session 生命周期 | `TabProvider` / Sidecar | 不受窗口呈现状态影响 |

不得把后端消息进度、document focus、单次端口或尺寸探测，或 Virtuoso 的迟到回调当成上述其他状态的依据。

## 3. 窗口呈现与挂载放行状态机

`MainWindowPresentation` 仅包含两个字段：

```ts
{ surfaceAvailable: boolean; generation: number }
```

状态迁移规则：

1. focus、非零 resize、document visibility 变化仅触发 `isVisible + isMinimized` 的最新优先采样。
2. 零尺寸 resize 与渲染进程主动隐藏在原生操作前立即标记为不可用，并作废更旧的异步采样。Rust 全局快捷键等原生隐藏/显示必须经 `tray::hide_main_window` / `show_main_window`，在 WebView 可能暂停前后通过 `main-window:presentation-changed` 同步同一状态；它不构成第二个代次管理方。
3. 仅当状态从可用变为不可用时递增一次 `generation`；重复不可用或从不可用恢复为可用均不递增。
4. 窗口恢复可见后，`MessageList` 必须观察到当前 `generation` 的非零容器尺寸后，才重新允许虚拟列表更新。`generation === 0` 的正常首屏可直接进入；恢复后的代次或首次在恢复代次内挂载的 Chat 都必须通过 `ResizeObserver` 校验。
5. 未放行状态下，Virtuoso 保持挂载，但只接收最后一次放行时的冻结快照；从未放行过的列表接收空快照。禁止通过 remount 或切换 React `key` 清空其内部状态。

`App` 的 Tab memo 比较器仅让活跃 Chat 响应 `presentation` 变化；非活跃 Chat 在切回活跃时一次性取得最新 `generation`，避免窗口事件导致全部重型 Tab 重渲染。

`TabProvider` 同时检查 Tab 激活和窗口可呈现状态。离开时结算待展示的文本与工具增量。隐藏期间仍接收并更新消息、交互和终态，暂停逐字动画及临时流式消息的高频展示。工具增量按批处理，切回布局阶段结清余量，再发布当前流式内容。目录树保留变更通知，重新可见时合并补读，编辑器的外部修改检查独立运行。

## 4. 连续性恢复事务

`useChatScrollController` 是唯一的滚动恢复管理方。

### 4.1 离开可呈现状态（放行 `true → false`）

- 清除旧的布局补偿与底部锁定，并通过 Virtuoso `scrollBy({ top: 0, behavior: 'auto' })` 撤销库内索引测量、完成订阅与原生滚动动画，不改变跟随或阅读意图。Session 切换的 effect cleanup 也必须在下一 Session 初始定位前撤销所捕获的精确 virtualizer 实例，不能仅让业务回调过期而残留库内操作。
- 若当前处于自动跟随（`true` / `force`），保存 `follow = true`。
- 若用户正在阅读历史，保存该 Session 最近一次可信锚点 `{ messageId, offsetFromViewportTop }`。可信锚点在放行期间随 `scroll` 与 `atBottom(false)` 持续更新，因此失焦可见时的悬停滚轮会自动覆盖旧位置。
- 分配单调递增的事务 ID 并开启恢复围栏（recovery fence）；重复的不可用信号不覆盖首次捕获的用户意图。

长回复与 V2 分页的锚点规则：

- **长回复块级锚点**：当阅读线穿过长回复时，快照还会记录当前 block、可验证的 Markdown 源位置以及字符节点（弱引用）相对视口的偏移。重新挂载后按代码行或段内文本核实位置，逐级回退到可定位的段落、块或消息。宽度变化、前插历史与窗口恢复共用同一控制器调整偏移；用户滚轮、主动跳转和展开工具详情始终优先于待完成的偏移校正。
- **V2 旧页预取与采用**：用户主动向上滚入顶部一屏时可提前预取 V2 旧页；由于虚拟列表 overscan 会提前挂载首行，采用新页必须以实际触顶通知为准。`TabProvider` 同时只持有一个预取请求，并持续把期间事件交给 `TranscriptPage`；采用时才捕获锚点、补齐事件与工具引用并前插可见行。隐藏、恢复、切换会话、断线与原生传输连接变化都会取消候选页。预取失败后仍可触顶按需获取，按需失败时在列表顶部提供重试入口。

### 4.2 恢复可呈现状态（放行 `false → true`）

- **Session 已切换**：丢弃旧事务，交由新 Session 既有的初始底部定位逻辑接管。
- **自动跟随用户**：仅调用一次 `scrollToBottom('auto')`，随后关闭恢复围栏。
- **历史阅读用户且目标行已挂载**：仅通过 Virtuoso `scrollBy` 修正相对偏移，随后关闭围栏。
- **历史阅读用户且目标行未挂载**：在围栏内仅调用一次 `scrollToIndex({ align: 'start' })` 触发挂载，等待 Virtuoso `itemsRendered` 后完成最终偏移校正（即使偏移已为零也必须结束索引挂载阶段）。`align: 'start'` 只是内部挂载步骤，不是最终可见位置。
- **目标消息已删除**：直接结束事务，不猜测相邻位置。

所有异步回调必须核对当前 Session、`presentation generation` 与待完成事务 ID。发送消息、回到底部、搜索定位、工具定位，以及 `useVirtuosoScroll` 识别到的滚轮、触摸、滚动条拖拽和视口按键操作具有更高优先级，会立即取消未完成的恢复事务。恢复围栏期间禁止触发普通底部跟随；恢复后若已位于底部，不得重复发出滚动命令。

## 5. 核心不变量与禁止项

### 5.1 Query 耗时计时与 Footer 稳定性

- **Query 耗时**：Chat 底部的 query 耗时由 `TabProvider` 的 `useQueryElapsedClock` 管理，使用单调时钟累计运行片段；在等待权限确认、`AskUserQuestion` 或 `ExitPlanMode` 期间暂停，已处理的计划卡与自动批准的 `EnterPlanMode` 不暂停。Footer 仅每秒采样一次；工具/文案/布局变化、窗口隐藏或展示子树重挂载都不会重置起点。回合结束、新 query 或真实 Session 切换时重置，临时 Session 转为正式会话时保留。连续运行中的普通 `queue:started` 在原计时器内显式重置，`midTurnBreak` 实时补充仍属当前 query，不重置。中途加入或整个 Tab 重建时从当前观察开始计时，不影响历史消息 `durationMs` 的后端墙钟语义。
- **模块级稳定 Footer**：Virtuoso 的 `Footer` 必须是模块级稳定组件类型，动态内容经列表 context 传入，并与 `data` 一同遵守冻结快照约束。`useMemo(() => function Footer() { ... }, [deps])` 会在依赖变化时生成新组件类型并整块重挂载，不得使用。
- **冻结快照与副作用解耦**：冻结展示快照不会自动暂停组件内部副作用。`MessageListPresentationContext` 只透传当前的 `canLayoutVirtualList` 放行结果，不另存状态，也不随 Virtuoso context 一起冻结。Footer 的 `useSyncExternalStore` 仅在放行时每秒订阅计时器，不可呈现时取消轮询并卸载 spinner 动画节点（保留固定占位），恢复时立即同步最新时间。因为 Chromium 可能延迟处理 `content-visibility: hidden` 子树的 class/style 更新，仅移除动画 class 不能保证停止已有 CSS 动画；不卸载动画节点会导致隐藏前的 loading 动画在后台任务结束后永久运行。Tab 计时器本身基于时间差累计，不依赖该轮询。

### 5.2 通用约束

- focus 变化必须产生零条 Chat 滚动命令。
- 可见失焦窗口的 `atBottomStateChange`、自动跟随与分页加载必须正常工作。
- 窗口暂停呈现期间，消息与 SSE 正常推进，但 `data`、`firstItemIndex`、高度估算与行测量不进入 Virtuoso。
- 恢复期间，普通底部对齐、分页与迟到的行测量不得抢在恢复事务前执行。
- 禁止直接写 `scrollTop`、引入平行 DOM 滚动容器、使用固定 `setTimeout` / 无限重试 / 单次 RAF 猜测 WebView 就绪，或通过 React `key` 重挂载修复缓存。
- 内部 Tab 隐藏与原生窗口不可见共用同一套放行与恢复事务管理方，不得在 `MessageList` 内另存第二份跟随快照。

## 6. 连续输出与阅读意图

### 6.1 阅读意图与导航取消

冷打开时 REST 首屏可能早于 SSE 就绪。目标已加载时直接定位。目标不在首屏且 V2 暂不能分页时，在原导航时限内等待 `canLoadHistoryPage()` 放行，不能提前用掉唯一一次按目标读取的机会。等待期间保留用户操作优先和原会话身份检查。

全局历史打开正文命中时，`GlobalSidebar` 仅向目标活动 Chat 投递一次 `HISTORY_NAVIGATION`。`useHistoryNavigation` 等待恢复放行，核对消息 ID 和正文指纹，复用持有者的历史分页及 `scrollToMessage`。目标超出当前已加载范围时，按消息 ID 读取至多 80 条原始产品消息，沿用 TranscriptPage 回放与恢复代次检查。临时阅读窗口与实时尾部分离，可按边界翻页。回到最新、发送或切 Tab 退出。来源已更改时提示无法定位。不得把预览片段写进 Chat 历史。用户键盘、滚轮、触摸、主动点击或切换 Tab 取消尚未完成的定位。定位高亮与会话内查找各自管理。仅标题、普通浏览和 ID 直达沿用原有阅读位置。

- `useVirtuosoScroll` 持有用户的“跟随最新内容”意图。`atBottomStateChange` 只反映虚拟列表当前的几何位置；正文、Footer、提示卡或输入框增高导致的离底不能关闭跟随。
- 向上滚轮、触摸、视口按键（不含输入框内光标移动）或拖拽滚动条会切换为阅读模式；平滑追赶尚未到底时，向下输入也会先接管当前动画，直到抵达真实底部（1 px 舍入容差）或点击“回到底部”后才恢复跟随。
- 主动展开消息或工具详情同样代表阅读意图，`onRowLayoutChanged` 在主动展开分支直接暂停跟随，不依赖展开后的离底事件反推。搜索已挂载命中的快速路径也会先调用 `pauseAutoScroll()` 再定位文本范围。
- `scrollToMessage()` 返回本次导航是否仍有效的只读判断，供搜索的延迟 `Range` 定位与工具的延迟细定位共用。导航版本号独立于恢复事务 ID，仅在新输入、新导航或生命周期失效时递增，同时校验 Session、`presentation generation` 与放行状态。搜索在目标挂载后通过 `pauseAutoScroll()` 结束索引挂载再高亮文本；工具在聊天滚动容器内找到目标、清理待处理锚点后，以 Virtuoso 像素命令取消索引挂载。旧回调不得在用户滚动、切换会话或窗口不可见后重新发起滚动。
- 右侧历史节点经 `scrollToQuery()` 按消息 ID 定位：目标已挂载且距对齐位置不超过一屏时，通过 Virtuoso 像素入口执行 180 ms 平滑过渡，每帧检查导航有效性且允许滚轮随时接管；距离较远、尚未挂载或启用系统减少动态效果时直接定位，最终按索引完成测量并仅补偿 ≥ 1 px 的偏差。导航完成前保留原有的可信阅读锚点，若中途窗口隐藏则取消导航并由恢复事务回到该锚点。旧页前插导致目标索引变化时重新解析消息 ID 并在偏移完成后直接定位；末尾追加消息且目标索引未变时过渡继续。

### 6.2 `react-virtuoso` 4.18.3 锁定补丁与几何精度

依赖版本固定为 `react-virtuoso@4.18.3`，安装时由 `scripts/patch-react-virtuoso.mjs` 修补两种模块格式（开发、构建和 typecheck 前自动校验；升级版本前需在真实浏览器重验导航完成与滚动取消）：

1. **命令取消入口**：将显式 `scrollTo` / `scrollBy` 的取消逻辑放在 imperative handle 入口，库内行高补偿仍可复用这两个通道完成测量。`scrollBy({ top: 0, behavior: 'auto' })` 会清除未完成的索引请求，且只在存在原生动画时写入 DOM；零位移不更新库内程序滚动标记，不影响滚轮方向检测与向上测量补偿。外部 `scrollTo` 即使目标像素等于当前位置也会取消旧动画。索引管理方仅在核对当前请求一致后才重试、清理或通知完成。
2. **Element viewport 滚动范围稳定**：React 替换可见行时会先卸载旧行再更新列表 padding，WebKit 可能按缩小后的中间 `scrollHeight` 钳制滚动位置。补丁在 viewport 内放置一个绝对定位、无交互且对辅助技术隐藏的占位节点，直接反映库内 `totalListHeight + deviation`，避免中间态回退。该节点位于测量列表之外，不持有高度缓存，不参与行/Header/Footer 测量，也不改变 viewport 自身尺寸；禁止给测量列表设固定高度或 `min-height`，否则会屏蔽高度收缩通知并残留空白。Window / custom scroll parent 已有库级高度维持，横向列表保持原行为。禁止用原生 `scroll` 事件反复追底补偿中间回退。
3. **亚像素行高与尾差收尾**：行、Header、Footer 的 `getBoundingClientRect()` 保留小数，避免逐项取整随行数累积误差导致 `scrollToIndex(LAST/end)` 无法到达真实末端。由于浏览器原生滚动范围仍会取整，连续输出时 Footer 可能出现不足 1 px 的跳动；补丁在垂直 element viewport 布局边界令 `E = totalListHeight + deviation`，占位节点高度取 `ceil(E)`，主列表尾部 padding 补齐 `ceil(E) - E`。该余量严格小于 1 px 且处于被测行与 Footer 之外，不会反馈进尺寸模型，内容缩短时可正常回收高度。

真实浏览器回归断言每个已挂载行的模型尺寸严格等于 DOM 尺寸，自然内容末端严格等于占位高度与原生 `scrollHeight`，不用放宽容差掩盖几何不一致。

### 6.3 自动跟随运动循环与行高估算

- `MessageList` 将 `followOutput` 固定为 `false`（`react-virtuoso@4.18.3` 在行高增长或视口缩小路径中仅判断该 prop 是否为 `false`，不会调用函数形式的回调），自动跟随统一由 `useChatFollowMotion` / `alignFollowingViewport` 负责。
- React layout commit、Virtuoso `totalListHeightChanged` 与 scroller resize 均汇总到同一运动循环，目标取已提交 Footer 末端并限制在原生滚动范围内（冷打开时实测行高可能收缩，直接跟随含估算余量的虚拟总高度会把末行滚出屏幕）。所有跟随位移只经 Virtuoso `scrollTo({ top, behavior: 'auto' })` 写入。
- `useChatFollowMotion` 仅持有当前 viewport 生命周期内的 RAF 句柄、位置与速度，不另存第二份跟随意图：
  - 连续增长使用按真实帧间隔（单帧积分上限 50 ms）计算的临界阻尼（无回弹），重复尺寸通知只更新目标并保留当前速度；
  - 因尺寸通知可能早于 DOM 提交，即便暂时读到离底为零也合并到下一帧完成一次几何对齐，尾差 ≤ 1 px 时直接对齐并停止调度；
  - 首次可布局、Session 或呈现代次变化、恢复围栏解除、显式 force 定位、内容收缩、reduced-motion 或单次离底超过 `max(480px, viewportHeight)` 时立即对齐；
  - 每帧写入前核对 `followEnabledRef`；用户手动输入同步关闭跟随，未放行、处于恢复围栏、Session/代次变化、scroller 更换或卸载时立即清理 RAF 与观察器。逐 token 与回合结束不再拥有独立贴底逻辑。
- **向上行高补偿门禁**：向下输入恢复跟随时对齐同一 Footer 位置；Virtuoso 的向上行高补偿在提交时读取 `followEnabledRef`，仅在阅读模式下允许执行。否则冷打开带多张附件的历史时，估算与实测行高差异过大导致浏览器钳制 `scrollTop`，会被库误判为向上滚动，进而与底部跟随反复争抢位置。历史前插、显式导航与阅读保位继续沿用既有路径。
- **状态面板与高度稳定**：输入浮层中 `AgentStatusPanel` 的显隐由面板自身管理，Footer 仅反映 `SimpleChatInput` 的实测高度。已完成的 TodoWrite / Task / runtime plan 记录不代表新活动：冷历史不展示完成提示，实时回合经 `armedSessionId` 允许一次结束后展示，淡出后即消耗资格，仅真正的新活动可打断淡出并重新显示。严禁以 `!mounted && hasDisplayContent` 触发入场，否则持久保留的完成数据会让面板按滞留/淡出周期循环挂卸并导致静止会话反复回弹。入场与退出 effect 必须拆分。
- **初始行高估算**：初始行高由 `useChatScrollModel` 生成逐条 `heightEstimateSeed` 并传给 Virtuoso `heightEstimates`，挂载后的真实测量才是几何唯一依据。严禁同时设置 `defaultItemHeight`，否则 `4.18.3` 会优先用它初始化 size tree 而忽略逐条估算。
- `scrollToIndex(LAST/end)` 依赖缓存行高，提前到 layout effect 不能消除 WebKit 绘制过渡帧的风险，须通过真实虚拟列表与 WebKit 画面验证。`AssistantActions` 在回合结束的同一次 commit 中渲染，避免移除 loading 后再延迟 350 ms 插入操作栏引起抖动。

## 7. 新会话启动遮罩与首条消息衔接

`ChatBootOverlay` 仅展示居中的启动状态；deferred / Suspense fallback 与已挂载 Chat 共用同一外壳并保留 300 ms 退场动画，不在遮罩内复制用户气泡。

- 带首条启动消息的 Chat 通过 `clientRequestId` 关联后台已接收的用户消息行，直到真实 `MessageList` 的 `itemsRendered` 提交该行后才正常退场。前端乐观气泡、Fork 的旧历史、Runtime `starting/running` 状态或 assistant 输出均不能替代这一呈现边界。`TabProvider` 的即时发送展示、loading、后台初始化与正式会话接管照常运行；原 Tab 换新时的接续消息按普通输入发送，详见 [Session 的 REST snapshot 与 SSE](session_architecture.md#63-rest-snapshot-与-sse)。
- 呈现放行与恢复围栏仍由现有控制器决定：不可呈现时不宣布启动退场，但仍通知滚动控制器完成恢复。
- 无首条消息的入口在连接与恢复就绪后退场；普通定时任务在创建完成后退场（可能只安排未来执行，不产生当前 Tab 的 query）。发送失败与待处理的人工交互允许立即展示对应操作，并保留 30 秒无响应回退超时。

## 8. 关键实现与回归验证

### 关键文件

- 原生窗口状态同步：`src/renderer/hooks/useTrayEvents.ts`、`src-tauri/src/tray.rs`
- 呈现代次纯状态规约：`src/renderer/utils/mainWindowPresentation.ts`
- App 与活跃 Tab 分发：`src/renderer/App.tsx`
- 几何放行与冻结快照：`src/renderer/components/MessageList.tsx`
- 跟随运动循环（无独立意图状态）：`src/renderer/hooks/useChatFollowMotion.ts`
- 连续性恢复事务与导航控制：`src/renderer/hooks/useChatScrollController.ts`

### 回归测试

- **单元测试**：至少覆盖可见失焦零滚动命令、最新优先原生采样、generation reducer、非活跃/最小化冻结输入、首次在恢复代次挂载、跟随/锚点两种恢复、未挂载锚点的事件驱动完成、Session 切换、旧代次回调丢弃、用户导航抢占与非活跃 Tab memo 隔离。Windows WebView2 与 macOS WKWebView 真机还需验证事件时序及无首句/顶底部闪跳。
- **启动衔接回归**：`node scripts/verify-chat-startup.mjs webkit`（或 `chrome`），覆盖乐观等待、文字、长 query、纯图片与 Fork 历史，逐帧记录退场可见性并输出截图、录像与几何证据。
- **停止后稳定性回归**：`node scripts/verify-agent-status-scroll.mjs webkit`（或 `chrome`），覆盖完成历史、实时结束、跨三个淡出周期零高度/位置变化及长尾滚轮可达性。
- **连续输出回归**：`npm run verify:chat-scroll -- webkit` 与 `npm run verify:chat-scroll -- chrome`，覆盖冷/热历史加载稳定到底、多帧中间位置、快速输出有界滞后、输入打断动画、reduced-motion、阅读/搜索/Footer/viewport 变化、长尾缩短后的高度回收与零多余空白。补丁脚本单测覆盖 ESM/CJS、幂等性、旧补丁升级与版本/字节校验。
- **滚动控制权回归**：`node scripts/verify-chat-scroll.mjs chrome --ownership-only`（或 `webkit`），验证索引定位交接给像素跟随后无旧索引重放、暂停/切换会话撤销与同位置接管停止原生动画。
- **长会话历史导航回归**：`node scripts/verify-chat-scroll.mjs chrome --history-only`（或 `webkit`），使用 300 条历史消息验证右侧导航定位稳定、向上滚动像素跟踪与空闲取消零 DOM 写入。
