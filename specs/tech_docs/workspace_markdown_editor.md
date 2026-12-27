# 工作区 Markdown 编辑器

工作区可编辑 Markdown 的默认编辑界面为 CodeMirror 6（CM6）Live Preview。文件读取、保存、图片归档与另存副本统一通过 `useWorkspaceFileService(workspacePath)` → Rust `workspace_files` 完成，不依赖 Session 或 Sidecar。入口组件为 `FilePreviewModal`，编辑相关实现位于 `src/renderer/components/markdown-editor/`。

## 状态归属与生命周期

| 事实 | 负责模块 / 修改入口 |
|------|---------------------|
| 当前可编辑源码、选区、撤销历史 | 主 CM `EditorState`；表格单元格输入实时转为父文档 `ChangeSet` |
| UTF-8 BOM 与原始换行符 | `sourceFormat` StateField；随变更映射和 inverted effects 一并撤销 |
| 最近确认的磁盘基线、在途保存 | `FilePreviewModal` 的 `executeSave` / `doAutoSave` / `flushForTransition` |
| 外部变更与当前文档路径 | `FilePreviewModal` + `useWorkspaceChangeSignal` / 既有路径移动辅助函数 |
| 逐行对比原文与版本/路径代次 | 宿主固定的 `ConflictSnapshot`；对比组件持有该快照的逐行勾选状态 |
| 进行中的图片导入 | 主文档的 `ImageImportQueue`；StateField 维护映射后的插入锚点，Rust 负责实际落盘 |
| 磁盘持久化文件 | 操作系统 / Rust `workspace_files`；编辑器不维护永久草稿或资产关联库 |

### 挂载、全屏与输入法协调

- **源码交接**：React 传入的文本 prop 仅用于首次挂载和编辑面卸载时的交接。活跃编辑期间不把每次按键复制到独立的 React 全文 state，保存与引用均通过 editor handle 导出精确源码。`onDetach` 必须在 CM 销毁前交接，防止关闭宿主时用旧初始文本覆盖已保存文件。
- **嵌入 / 全屏共享实例**：嵌入与全屏模式通过稳定 portal 移动同一 `EditorView` 的宿主 DOM，不同时挂载两套可写编辑器。切换整篇源码模式通过 `Compartment` 重配装饰扩展，保留文档状态与撤销历史。
- **输入法屏障**：`CompositionGate` 归属当前文档，覆盖主编辑器与唯一活跃单元格；触发布局变化的动作会等到 `compositionend` 且 CM 接收最终 DOM 输入后再执行，卸载时取消待执行动作。
- **全屏可见性与 Tab 隔离**：全屏 portal 位于 Tab DOM 隐藏边界之外，因此宿主从既有的 Tab API scope 与 `TabActiveContext` 派生展示资格。所属 Tab 隐藏时保留文档与全屏状态，但隐藏 portal 与浮动菜单、停止接收新图片，并让关闭快捷键交还给当前活跃 Tab；非 Tab 调用方不受影响。
- **macOS 编辑菜单撤销 / 重做**：由 `macos_edit_menu` 统一路由——先按真实窗口定位同名应用 WebView，再判断原生 first responder 是否属于该视图（不能枚举 `webview_windows()`，因为添加浏览器子视图后主窗口会被该 API 过滤）。应用编辑面经 Tauri 事件送至当前 WebView 的 bootstrap 监听器并交给焦点元素的 keymap：emit 必须通过系统主队列异步退出 `with_webview` 的 Wry 锁域后再执行，避免内部 eval 重入同一 dispatcher mutex 且保证 Undo / Redo 顺序；监听器需通过 `listenWithCleanup` 的原生 options 显式绑定当前 WebView target（Tauri 的 `Any` 监听器会收到定向 emit）。普通原生文本框沿用 WebKit 历史，外部浏览器子视图与原生对话框保留 AppKit responder 链，复制/剪切/粘贴沿用原生菜单与系统剪贴板事件；禁止用 WebKit undo manager 替代 CM 或 Monaco 的程序化历史。
- **表格内联编辑与其他编辑入口**：表格 mini 单元格的键盘与 `beforeinput historyUndo/historyRedo` 均委派给父文档历史；退出 mini 单元格的撤销、结构操作或 TSV 粘贴同时将焦点交回主编辑器。选区工具栏仅在非空选区时显示，引用操作通过分隔线与共享 Quote 图标区分格式按钮；表格操作菜单复用 `CustomSelect` 的弹出最小宽度配置避免紧凑触发器截断文案。设置页带 `settingsDocument` 的调用方保留预览 / 编辑入口（底座为 CM 源码模式），按打开或上次保存时的正文校验，首次创建要求文件不存在，冲突保留草稿并可主动放弃修改、重新加载；不接入工作区图片、watcher 或冲突对比；外部本地文件只读，其余代码文件沿用 Monaco。文件操作的 Context 类型与消费 hook 独立在 `context/fileActionState.ts`，Provider 留在 `FileActionContext.tsx`，避免循环依赖。

## 文件链接与操作身份

- **目标解析与 HTML 预览**：预览导航先传递 `FilePreviewTarget`（文件身份与源码/行号意图），由 Chat 经 `resolveFilePreview` 选择消费方式。普通 HTML/HTM 通过 Rust `resolvePreviewPath` / `resolveLocalPreviewPath` 校验并按规范化路径在浏览器布局中直接加载，不先读全文、不受文本大小上限约束；明确行号/编辑意图或文本模态框仍走有界源码读取。浏览器仅保留文件身份，切换查看源码时重新经 `useWorkspaceFileService` 执行 2 MiB 有界读取，失败时保留网页并提示原始可读原因。发起面的 `isCurrent` 与 `useChatFilePreviewNavigation` 的请求版本号共同控制提交，面板切换/关闭、路径/布局变更或卸载会使旧请求失效。原生浏览器的创建与导航对本地目标再次执行本地路径校验（但不构成网页子资源的额外沙箱承诺）。
- **链接规范化**：`markdown/ContentLink` 统一普通 Markdown 链接与反引号文件引用的目标、图标、完整地址提示、点击与右键菜单；显式链接以 `href` 为准，标题内的行内代码仅作格式展示。原生路径保留字面 `%` / `#`，URL 在引用边界解码，行/列后缀与文件名分别解析。聊天中的相对路径以工作区为基准，文档内链接以当前文档目录为基准，不做模糊同名搜索。展示与复制保留原始写法，绝对化/规范化路径仅用于校验和打开。
- **路径校验缓存**：Chat 的 `FileActionProvider` 覆盖消息、分屏与全屏预览，消费端不另建缓存。刷新仅控制是否允许写入缓存，用户操作的取消由工作区身份与最新导航意图决定。未找到与校验失败分开记录，已有负结果在新引用出现或显式交互时重检并复用有限租期，不后台轮询扫描。刷新或租期到期仅使校验时效过期，保留最近一次结果用于展示直到新结果返回，避免已确认链接在重检期间退回普通代码导致布局跳动；点击与菜单动作仍实时校验，不把展示缓存当操作授权。切换工作区或最后一个消费者卸载时释放缓存。
- **跨卷与符号链接边界**：Rust `check_paths` 返回文件事实与可选的 `resolvedPath` / `error`。工作区内符号链接指向普通外部文件时返回规范化本地目标，预览与菜单仅走只读本地入口，不扩大工作区写入权限。用户主动打开普通本地文件支持其他卷与相邻工作区，但保留凭据/系统目录排除名单与真实 OS 可读性检查。未知格式仍提供系统打开与定位入口，不把“文件存在”等同于“可预览”。

## Runtime 引用的阅读呈现

共享 Markdown 管线在行内语法层识别 `U+E200 cite U+E202 source-id U+E201`，代码块、链接目标与 HTML 属性内的字符保持字面值。阅读时仅按显式 `ref_id / title / url` 解析来源，URL 限制为无凭据 HTTP(S)；缺映射或冲突时显示本地化“来源链接不可用”，不暴露控制符、不编造 URL。流式未闭合的不完整 opener 暂不显示，完整 opener 未闭合前显示不可用提示。

桌面 Chat 的 `MessageList` 从已加载根消息的 WebSearch 工具结果派生来源表，按产品 `turnId` 隔离并通过 Virtuoso context 进入行更新边界（旧消息缺 `turnId` 时仅用自身来源）。子 Agent 的 source ID 不借给根回复；未传入映射表的 Markdown 视图会明确降级。不可变工具结果的解析与同 turn 来源表复用，逐字流式更新不重复解析工具 JSON 或重渲染全部历史。复制消息或导出单条 Markdown 时仅替换引用范围，其余正文与代码保持原字节；持久化会话记录、原始 Session API 及 IM / 最新结果接口仍保留原始执行文本，已丢失来源数据的旧历史不回扫原生日志、不写盘迁移。

## 源码保真与 Live Preview 渲染

### 换行与格式保真

CM 内部坐标统一为 LF，`decodeSource` / `encodeSource` 是文件 IO、冲突对比与引用的编解码边界。禁止直接用 `state.doc.toString()` 写回原文件，否则会归一化混合换行符。未编辑的语法、空白、末尾换行与 BOM 均不得被渲染或 AST 序列化改写；若删除操作使独立 CR 与 LF 新相邻，仅将该 CR 转为 CRLF 以免两个逻辑换行落盘后合并为一个，且格式调整随同一撤销历史回退。

### Live Preview 装饰与视口测量

`livePreview` 将文档级布局装饰与视口内轻量语法装饰分层管理：

- **块级稳定与视口收窄**：已解析的块、图片、HTML、跨行公式、引用链接、标题与代码围栏几何不随滚动撤销，由 CM 自行虚拟化离屏 DOM。禁止通过 `posAtCoords` 反推块是否存在（大表内部坐标只会映射到块首/尾），以免将前文还原为源码并破坏滚动锚点。viewport 插件仅更新局部行内装饰；软折行的长物理行通过实际屏幕坐标收窄渲染范围，避免因整行落入视口而挂载数千个离屏公式。
- **几何测量纪律**：几何读取一律放在 CM `requestMeasure.read` 中，保持请求待命直到 write 后再提交事务；禁止在递归 microtask 中调用 `posAtCoords` 强制同步测量，否则行内控件宽度与折行会形成反馈死循环。测量结果仅对同一不可变 `Text` 有效，销毁后丢弃。
- **Widget 与共享管线**：React portal 复用 CM widget 容器并在 `destroy` 时释放。块容器使用 `flow-root` 包裹后代 margin，行内图片/公式使用可测量的 `inline-block`，HTML 保留原生行内流并按解析到的标签与文本声明 `lineBreaks`（属性中的伪标签不计入）；所有行内 widget 提供有效高度估算，异步内容尺寸变化经 `ProjectionFrame` 请求 CM 重测。未知或不完整语法保持源码。代码块标题仅保存首行，复制时按范围从当前 CM 文档读取正文，避免全局布局扫描重复提取离屏代码。公式、Mermaid、HTML 与图片复用共享 `Markdown` 的 remark / rehype / sanitize 与资源组件。文档级引用与脚注索引取自语法树并按不可变子树缓存相对位置，解析推进时同步刷新，避免把代码或表格内的相似文本误判为定义。

### 增量表格与导出

- **增量解析**：GFM 默认把整张表视为单个 leaf，编辑大表会同步重解析全表。`incrementalTables` 通过公开 composite extension 构建可复用行树，逐节点坐标与上游 GFM 对齐（含引用和列表嵌套）。composite 回调追踪外层容器是否接受下一行；缺少前缀的 lazy continuation 经公开 `PartialParse` 包装每次最多消费 128 行或 16 KiB 后交还解析预算，既避免外层引用/列表被提前中断，也避免单次阻塞过长。正文行包在 `LiveTableRowGroup` 块中供 `FragmentCursor` 整组复用，不读写解析器私有字段、不改写 AST。
- **单元格与虚拟滚动**：表格模型按语法节点与分隔符定位单元格，通过 CM `Text` 行索引按需解析 `rows.at(index)`，仅结构性列操作遍历全表。父 CM 的 `cellEditRange` 保存活跃 mini 编辑器的精确源码范围（保留解析器省略的空格）。主滚动容器虚拟化表格行，`tableGeometry` 记录已测行相对默认高度的偏移修正，宽表支持局部横向滚动。
- **事务与导出**：表格结构变更与多单元格 TSV 粘贴均合并为父文档单次事务，共用撤销历史；粘贴用的临时 `EditorState` 无 View 驱动后台解析，每步后调用 `ensureSyntaxTree` 解析至映射后的表格末尾再算坐标，并避开单元格末尾反斜杠转义分隔符。整表复制与下载复用阅读态 `TableActions` 与剪贴板/下载通道：先经 `CompositionGate` 等待输入法完成，再从当前 CM 文档按源位置用共享 Markdown 管线定位完整表格，避免虚拟 DOM 或未完成的增量树截断数据。
- **自适应列宽**：宽表结合面板容器可用宽度与自然列宽排布；阅读态与编辑态共用 `useTableIntrinsicSizing`（在已挂载单元格中生成零高度不可见 CSS 宽度探针，不读取 DOM 几何、不扫描离屏行，也不进入复制/下载数据；具体上限与排版参数见对应实现与样式表），mini 编辑态与只读态遵守同一列宽规则，嵌套表格不越出外层引用或列表边界。

### 主题、排版、查找与源码退出浮层

- **主题与排版**：通过 `@/theme` 公共入口读取主题，CM 语法高亮从 `adapters.prism` 派生，正文与控件消费语义 CSS Token；切换主题仅重配扩展而不重建文档。正文、标题、强调及代码字重均与共享 Markdown 样式及主题排版 Token 保持一致，mini 单元格继承所在 `th / td` 的字体角色，源码模式保持常规等宽样式。列表标记按语法祖先深度渲染（不改写源码空白），标题行高消费全局 Type Scale，源码空行保留原编辑语义。
- **查找替换**：以 CM `SearchQuery` 与内置 Panel 为唯一状态源，`EditorSearchPanel` 仅把当前状态同步到 React portal；查询、导航、多选与替换均调用原生 CM effect / command，替换进入父文档历史。主 CM 启用多选与原生 `drawSelection`，快捷键归属 `search-panel` 作用域（选区工具栏不重复提供查找）。面板占顶部靠右布局槽，进阶选项与替换复用 `Popover`，按 `Escape` 依次关闭选项弹层与查找面板。
- **源码退出浮层**：全局/局部源码的退出按钮统一作为顶部居中独立浮层覆盖在正文上方，不占文档流也不增加顶部留白；仅按钮接收指针事件，层级低于查找与链接浮层，退出后焦点回到原文档。圆角、面板与高亮均引用主题 Token。

## 文档目录速览

Live Preview 左侧边缘提供不占正文宽度的短横线入口，悬停展开共享 `Popover`；点击标题前先校验当前 CM 索引中的项身份，再在同文档内跳转。切到源码模式、隐藏或暂停时卸载目录界面与后台解析任务。无标题时不显示入口，仅展开时构建完整列表，边缘标记按上限截断并按标题区间高亮当前章节。

`definitions.outline` 与锚点索引共用语法树及子树缓存，记录 ATX H1–H6、Setext 与容器内标题的范围、级别和纯文本标签（排除代码、HTML 块和 frontmatter）。标题按范围独立定位以支持重复标题，无关编辑复用同一数组引用，React 不重解析全文。`outlineProjection` 的 ViewPlugin 按 15 ms 预算 / 80 ms 间隔推进同一 CM 解析器以补全视口外的目录；滚动时仅在 `requestMeasure.read` 中二分查找当前章节，状态变化时才通知 React。跳转经 `CompositionGate` 与 `EditorView.scrollIntoView` 完成，清除局部源码展开且不写入历史；若等待输入法期间文档已变则放弃旧坐标。

## 保存、冲突对比与生命周期切换

### 自动保存与逐行对比

- 普通自动保存串行执行，携带最近确认的 `expectedContent`；该校验不是跨进程强 CAS，无法阻止任意外部进程并发写入。草稿有未保存修改且磁盘同时变化时暂停自动保存。
- 冲突对比区上下排列，勾选键为源码行对 ID（展示块仅作导航和上下文），空行与缺失侧严格区分，BOM 与行尾格式参与选择。对齐超出预算时保留两侧完整行顺序并提示简化，仅对可见行做有预算的词级高亮；上下滚动按共同 row ID 与行内偏移联动。
- 混选拼合按最终连接分隔符保留逻辑行；若新相邻的 CR 与空白 LF 行会合成单个 CRLF，仅将前一个 CR 显式化为 CRLF 以防吞掉用户选中的空行；全选任一侧逐字还原原快照。
- 打开对比时暂停正文输入，关闭保留快照与选择；本地 revision、磁盘版本或路径变化会使快照过期，刷新建立新快照并清空选择。提交前先重读磁盘校验快照，落盘确认后再写入主文档单次撤销记录（全选磁盘则建立外部重载历史边界）。写入失败保留原对比态；回执不确定时保留待提交结果，必须重读磁盘确认后才能重试。

### 切换协调与关闭确认

`documentGeneration` 防止异步结果跨文档写回，`pathGeneration` 使旧路径对比失效（成功移动同一文档时，不因路径代次变化而丢弃已完成的正常保存回执）。关闭、重命名或切换文件先经 `flushForTransition` 停止接收图片并等待在途保存；Chat、DirectoryPanel 与 `FileActionProvider` 在切换文件身份前调用 `prepareTransition`，失败则保留原文档。同路径自链接仅更新定位意图，禁止用 loading 态卸载活跃草稿。Chat 的关闭检查接入 `TabCloseController.prepareClose`，`App` 仅保存提交回调而不持有源码，不以卸载后的尽力写盘替代关闭前保存检查。

## 图片导入、另存副本与文件安全

- **图片导入**：`cmd_workspace_import_markdown_image` 逐项处理，宿主串行传递剩余批次预算（单项上限 10 MiB，单批上限 10 项 / 50 MiB）。Rust 执行有界读取/解码、类型校验、工作区路径安全检查、变更锁与不跟随符号链接的独占发布；图像保留原始字节，SVG 仅作为受控图片资源渲染。确定失败逐项报错并继续后续项，重试仅针对失败项；回执未知时立即中止批次，避免重复创建文件。图片写入 Markdown 同级 `<stem>_assets/`，重名返回新文件名；仅当成功回执到达且文档代次与映射锚点仍有效时才插入按路径段编码的相对 URL。撤销仅撤回文本，不删除已落盘文件；文档改名不搬迁旧目录，新导入使用新 stem。
- **另存本地副本**：`cmd_workspace_save_markdown_copy` 在同目录独占创建 `_local-copy` 文件，即使原文件已被删除也可保全内存草稿，不覆盖原文件也不建恢复数据库。成功后仅在草稿版本仍匹配时采纳重读后的原文件（或确认原文件已删后允许关闭），较新输入不会被旧副本回执清除。
- **独占发布原语**：`path_safety::create_workspace_file_no_follow`（`files_b64::write_unique_file` 复用）先写完整临时文件再独占发布，杜绝重名检查竞态与半写文件暴露。Windows 使用相对目录句柄与不替换目标的 rename，Unix 使用独占 rename 或 hard-link。Windows rename 成功后若后续 sync 或父目录校验失败，必须返回回执未知而非确定未写入。
- **原生文件拖放**：`useTauriFileDrop` 按当前 DPR、命中元素与最近注册的拖放区域标识路由；隐藏、被遮挡或 `inert` 的编辑面不接收拖放，嵌套 Markdown 区域不再回退到 Chat 默认处理。

## 依赖补丁与验证入口

### `@codemirror/view` 6.43.11 临时补丁

当前精确锁定 `@codemirror/view@6.43.11`，安装时运行 `scripts/patch-codemirror-view.mjs` 修复该版本的长行 resize 高度空洞（`measure` 更新宽度前需保留旧宽度，`HeightOracle.refresh` 需将折行宽度变化计为失效）。脚本仅接受原始与修复后两组精确 SHA-256 并同时校验 ESM/CJS 与版本，在 dev / build / typecheck 前自动核验（使用 `--ignore-scripts` 安装后需手动运行 `npm run postinstall`）。

升级或移除补丁前，必须运行 `npm run verify:markdown-resize -- chrome`（24,000 字符单行经 390 → 250 → 600 px 缩放与滚动后，50 个可见坐标往返不得落入空洞），并验证密集公式、普通输入、表格与全屏场景；上游版本包含修复并通过相同回归后，移除补丁脚本、校验钩子与版本锁定。

### 测试与浏览器回归

- `node scripts/verify-markdown-live-preview.mjs chrome` / `webkit`：真实 parser / CM 布局与生产 CSS 离线浏览器回归，覆盖长表滚动、虚拟行数量、混合 HTML / 图片与 README 点击坐标（文件与链接操作使用 fixture，不替代 Tauri IO 验收）。
- `markdown-editor/*.test.*`：格式保真与撤销、GFM 坐标与树复用、表格结构事务、行组合、图片锚点与预算、引用解析、真实 CM 模式 / 单元格 / 查找。
- `FilePreviewModal.liveReload.test.tsx`：保存失败、移动 / 关闭 / 全屏、冲突重试与未知回执、卸载交接。
- `useTauriFileDrop.test.tsx`：DPR、可见性、嵌套区域、遮罩 / `inert` 与监听器清理。
- Rust `workspace_files::` 测试：路径与符号链接安全、并发独占创建、图片限制、原文件保留与副本保存。

真实输入法、系统拖放、WebView2 与冷启动性能仍需在对应平台 Tauri 安装包上实测。
