# Theme System

> 本文记录主题（Theme）、外观模式及各渲染表面的当前架构。修改 Launcher Hero、宿主 CSS Token、xterm、Monaco、Mermaid、Prism、Widget iframe 或悬浮球视觉前请先阅读本文。

## 1. 领域模型与职责分工

以下三个概念保持正交：

| 概念 | 类型 | 负责模块 / 唯一数据源 | 含义 |
|------|------|-----------------------|------|
| 主题 | `ThemeId` / `ThemeDefinition` | Renderer 生产主题注册表 | 一套完整视觉语言 |
| 外观偏好 | `AppearanceMode` | 持久化 `AppConfig.appearanceMode` | `system / light / dark` |
| 已解析明暗 | `ResolvedColorScheme` | 各 WebView 的 ThemeRuntime | 当前实际生效的 `light / dark` |

生产主题的清单、展示顺序和名称以 `registry.ts`、各主题 manifest 及契约测试为准。标准默认主题 `myagents-default` 优先注册并作为启动与异常时的完整回退。每套主题都必须同时提供 `light` 和 `dark` 两套方案，用户明暗偏好独立保存。

目录结构：

```text
src/shared/theme.ts                           纯类型、默认值、配置迁移、明暗解析
src/renderer/theme/index.ts                   外部消费者的唯一公共入口
src/renderer/theme/types.ts                   ThemeDefinition / ResolvedTheme / Adapter 类型定义
src/renderer/theme/registry-contract.ts       必需 Token / xterm / Mermaid / Widget 契约清单
src/renderer/theme/stylesheet-contract.ts     CSS 规则块 / 选择器 / 声明的语义解析器
src/renderer/theme/registry.ts                校验、注册与整套回退解析
src/renderer/theme/bootstrap.ts               非敏感、带版本号的首帧快照读写
src/renderer/theme/native-bootstrap-script.js Tauri 主窗口原生初始化脚本（对齐快照与早期启动错误观测）
src/renderer/theme/prism-style.ts             从主题语义色板生成 Prism 语法高亮样式与对比度校准
src/renderer/theme/ThemeRuntime.tsx           根节点属性、Context、系统明暗与跨窗口同步管理
src/renderer/theme/themes/myagents-default.*  标准默认主题 manifest 与 CSS
src/renderer/theme/themes/<preset>.*          可选预设主题 manifest 与完整 CSS
src/renderer/theme/themes/preset-theme.ts     从预设 CSS 语义 Token 派生全套嵌入式 Adapter
```

`.dependency-cruiser.cjs::theme-consumers-public-api-only` 强制 `theme/` 目录外的生产代码只能从 `@/theme` 导入，禁止直接引用默认主题 manifest、CSS 或注册表内部实现。

## 2. 配置与迁移

持久化配置形态：

```ts
interface AppConfig {
  themeId: string;
  themeSelectionExplicit?: boolean;
  appearanceMode: 'system' | 'light' | 'dark';
}
```

`src/shared/theme.ts::normalizeThemeConfigRecord()` 定义 TypeScript 读取边界的统一语义：

1. 优先读取有效的 `appearanceMode`，缺失时兼容旧字段 `theme`，无效值归一为 `system`。
2. `themeSelectionExplicit: false` 表示用户从未显式选过主题，每次读取都映射为产品默认 `DEFAULT_THEME_ID`（当前为 `myagents-light`）；后续只需调整该常量及跨进程首帧快照镜像，即可让跟随默认的用户平滑迁移。
3. `themeSelectionExplicit: true` 永久尊重有效的非空 `themeId`。兼容旧配置时，非 `myagents-default` 的 ID 视为显式选择，历史自动写入的 `myagents-default` 视为未显式选择；用户在新选择器中主动选中 `myagents-default` 时会连同显式标记一起落盘，不再被自动迁移。
4. 未知但非空的显式 ID 保留交由 Renderer 注册表执行整套回退；内存归一化结果会清除旧字段 `theme`。
5. 读取配置不主动写盘，下次真实写入时由 Renderer / Node / Rust 各自的配置锁路径保存归一结果。

Renderer `loadAppConfig()`、Node `admin-config.ts` 与 Rust `config_io.rs` 必须保持上述规则一致。设置页分别通过 `ConfigProvider.updateConfig({ appearanceMode })` 和 `ConfigProvider.updateConfig({ themeId, themeSelectionExplicit: true })` 保存两项偏好，禁止直接写 `localStorage` 或用陈旧的 React 状态覆盖磁盘。

## 3. ThemeDefinition 完整规范

每套主题是一个共置包，包含 TypeScript manifest、同目录 CSS 文件以及可选的构建打包静态资源。manifest 必须完整提供：

- 稳定 ID 与内部描述；
- 共置且由 manifest 导入的样式表源码，包含完整的 `REQUIRED_THEME_CSS_TOKENS`；
- `light` / `dark` 两套完整配色方案；
- **Launcher Hero**：产品名、中英文 slogan，以及两种明暗方案的背景资源、定位、尺寸、平铺与遮罩配置；
- **xterm**：ANSI 色板、光标/选区色、字体与行高；颜色值仅使用 xterm `css.toColor()` 跨环境稳定支持的 `#rgb[a]` / `#rrggbb[aa]` / 逗号式 `rgb(a)` 子集，透明色不得依赖 Canvas 回退；
- **Monaco**：防冲突的主题名称、完整 theme data、字体与行高；
- **Mermaid**：base theme、fontFamily，以及 `primaryColor` / `primaryTextColor` / `primaryBorderColor` / `lineColor` / `secondaryColor` / `tertiaryColor` 六项核心变量；
- **Prism**：完整语法高亮样式；主题内部属性值统一为字符串以便注册表直接按 CSS 声明校验，第三方色板的旧 vendor/错误键只在具体主题导入边界清洗；
- **Widget**：完整的 `REQUIRED_WIDGET_CSS_VARIABLES`。

标准默认主题 `myagents-default` 为支持 React 挂载前的首帧渲染可静态导入 CSS；可选预设主题必须通过 `?inline` 把同一份 CSS 源码交给注册表校验后再由运行时激活，禁止在校验前产生全局样式副作用。

可选预设包在模块加载时只导出内联 CSS manifest。注册表在独立的可选包错误边界内调用 `preset-theme.ts`，基于 `stylesheet-contract.ts` 的语义解析结果构造 `ThemeDefinition` 并派生 xterm、Monaco、Mermaid、Prism 与 Widget 适配器（Widget 圆角与阴影同样取自当前主题的 `--theme-radius-*` / `--theme-shadow-*`，不硬编码默认主题常量）。解析过程不依赖开发态保留的引号、空白、换行或末尾分号，兼容 Vite 生产压缩改写。任何可选包构造或校验失败仅拒绝该主题包，不会阻断启动。

两套受控对比主题同样交付完整、独立且精确作用域的 light/dark CSS，不做运行时继承：

- `myagents-light` 是当前产品默认主题，除浅色 `--button-primary-bg/hover` 改为中性黑外，宿主 Token 逐项等同于 `absolutely`（Claude），深色方案与五类嵌入式适配器也保持一致；
- `default-black` 除同一组浅色主按钮差异外，宿主 Token 逐项等同于标准默认主题 `myagents-default`，并直接复用其不可变 Hero 与适配器。

架构测试分别锁定上述两组 Token 差异白名单；注册表仍在统一的可选包边界内校验并原子注册整套定义。

### 3.1 注册表样式校验与回退规则

`ThemeRegistry` 直接校验实际打包的样式表源码，禁止使用另一份手写 Token 元数据替代 CSS 事实：

- **选择器作用域**：可选主题的必需 Token 只能声明在顶层精确作用域 `html[data-theme-id='<id>']` 与两个顶层明暗作用域内。只有标准默认主题 `myagents-default` 可以在与精确选择器成对的列表中使用 `:root`、通用明暗选择器及无作用域 Hero 回退，且禁止额外追加独立的精确作用域块，从结构上保证未知 ID 的首帧样式与注册后的默认主题完全一致。可选主题即使在条件规则内使用全局选择器也会被拒绝，防止未激活包污染全局样式。
- **平坦声明与词法安全**：根节点与 Hero 规则块只允许平坦的 CSS 声明，拒绝 CSS Nesting、后代选择器、不可达 at-rule 以及空值或 CSS-wide 关键字。轻量扫描器遵循 CSS 输入预处理与 bad-string 换行恢复，防止跨行坏字符串隐藏结构括号。
- **At-rule 限制**：禁止 `@theme`、`@property`、`@font-face` 等具全局副作用的 at-rule；唯一允许的 at-rule 是仅包含合法 scoped Hero 选择器的顶层 `@media`（用于 Launcher 响应式排版），且不能替代顶层 Hero 完整声明。
- **属性语法与资产校验**：Token 在展开同主题 `var(...)` 依赖后必须符合目标消费属性的 CSS 语法；注册时同时拒绝重复或非法 ID、缺失 Hero 选择器 / scheme / 适配器、空或无效的 Prism 属性、非 iframe 字面量或语法无效的 Widget 变量、非法字体/数值，以及样式表或 Hero 中的远程资源。背景资产只能是随构建打包的同源静态资源，不得加载远程字体/背景、用户自定义 CSS/JS 或放宽 CSP / 资源协议范围。
- **整套隔离与回退**：无效的可选包仅被拒绝而不影响默认主题；遇到未知持久化主题 ID 时仅记录一次脱敏 warning，并将定义、CSS 根 ID、Hero 与全部适配器**整套**切换为 `myagents-default`。React 挂载前由默认主题的 `:root` 全局规则与通用明暗选择器提供完整首帧样式，严禁出现无 Token 根节点或逐字段拼凑的混合主题。

## 4. CSS Token 归属

`myagents-default.css` 定义标准默认主题的运行时变量值，将包级全局变量声明在低优先级 `:root` 回退与精确主题作用域中，将明暗变量声明在通用首帧明暗选择器与精确明暗作用域中：

```css
:root,
html[data-theme-id='myagents-default'] { ... }
html[data-color-scheme='light'],
html[data-theme-id='myagents-default'][data-color-scheme='light'] { ... }
html[data-color-scheme='dark'],
html[data-theme-id='myagents-default'][data-color-scheme='dark'] { ... }
```

核心 Token 分组：

- **字体**：正文、标题展示与等宽代码字体角色；
- **层级与侧栏面**：Ink / Paper、全局 App Shell 侧栏面 `--global-sidebar-bg` 及同色 0-alpha 渐变端点；侧栏明度在每套主题的 light/dark 中独立设于 `paper → paper-inset` 之间，页面与卡片不得借此翻转通用纸面层级；
- **强调与状态色**：Accent、Heartbeat、Success / Error / Warning / Info；所有实色动作或状态背景均配独立前景色（`--on-*`），不得跨语义借用；
- **交互控件**：Button（primary 与 dark action 各自配对前景色，dark action 可随主题切换明暗）、Border、Focus、Toggle；
- **媒体控件**：`--media-control-bg` / `--media-control-text` / `--media-control-accent` 在明暗两种方案下均保持深色背景，前景与强调色由主题成套提供；录音停止按钮使用配对的 `--media-stop-bg` / `--media-stop-text` 红底白字并校验正常态与悬停态对比度，不借用错误前景色；
- **圆角、阴影与动效**：`--theme-radius-*`、`--theme-shadow-*`、局部控件阴影、Code、Animation；
- **背景与悬浮球**：body 背景/纹理/混合模式、悬浮球全套 `--fb-*`；
- **品牌字标与 Hero**：Launcher、About 与全局侧栏复用 `MyAgentsLogotype` 的固定 SVG 轮廓，字母继承 `currentColor`，点睛使用 `--brand-spark`。Hero 选择器控制展示字号、字重与响应式布局，`launcher-hero-logotype` 在 Launcher 与 About 共用展示尺寸。

`index.css` 仅保留字号层级（Type Scale）、布局交互结构、消费语义 Token 的通用规则，以及不携带具体数值的 Tailwind v4 `@theme inline` 编译桥（将 `font-sans/mono`、`rounded*`、`shadow*`、`duration-*` 映射到运行时 Token）。主题 CSS 中**禁止**出现原始 `@theme`，因为运行时注入的样式不再经 Tailwind 编译，会导致 utility 静默退回框架默认值。任何随主题变化的视觉属性都应先进入主题契约与默认主题，再按需扩展无值编译桥。

推荐卡片材质由 `--featured-card-background` / `--featured-card-border` / `--featured-card-shadow` 定义（目前词元跳动卡片使用）。各主题按自身强调色预计算 sRGB / alpha 并叠加 `--paper-elevated`，深色降低高光强度；必需 Token 避免依赖旧版 WebView 尚未支持的 `color-mix()`，组件不按主题 ID 或明暗自建配色表。

代码块 Token 在每套主题的 light/dark 中分别设计：浅色代码背景位于 `paper → paper-inset` 之间，深色代码背景位于或略高于 `paper-inset`，头部再向对应方向推进一级。Prism 由同一组主题语义色派生并在各自代码背景上满足正文对比度；CodeBlock、Mermaid、Bash、FilePatch 仅消费 Token 与适配器。

## 5. 运行时与首帧加载

### 5.1 设置页选择入口

“设置 → 通用设置 → 界面外观”卡片末尾的主题 `CustomSelect` 从 `themeRegistry.getAcceptedDefinitions()` 读取已通过校验的主题清单，直接按注册表顺序以单层列表展示。选项右侧两枚色块分别展示该主题 light/dark 的 `--button-primary-bg`（由注册表从样式表解析，不在设置页维护第二份色板）。切换主题时仅调用 `ConfigProvider.updateConfig({ themeId, themeSelectionExplicit: true })`，控件始终回显 `ResolvedTheme.themeId`，因此未知 ID 或无效可选包会展示回退后的默认主题。写盘失败不做乐观切换，通过设置页 toast 提示；`appearanceMode` 由外观控件独立保存。

### 5.2 主窗口运行时

组件层级为 `ConfigProvider → ConfiguredThemeRuntime → App`。持久化配置尚未加载完成时保留首帧快照，待磁盘配置就绪后再校正，避免首帧闪回默认浅色。

`main.tsx` 在创建 React root 前调用 `primeThemeRuntimeFromBootstrap()`，解析带版本的首帧快照并经生产注册表激活目标可选样式表与根节点明暗属性，使首次 React 绘制即使用已验证主题。

每次解析完成后，运行时同步执行以下更新：

- 通过 `useInsertionEffect` 激活已校验的目标样式表源码（标准默认 CSS 仍静态导入以保障 React 挂载前首帧）；
- 更新 `<html data-theme-id data-color-scheme>`、`.dark`（仅用于兼容 Tailwind `dark:`）与 `style.colorScheme`；
- 读取已激活主题的解析后 `--paper` 同步到主窗口原生背景色（浮窗不参与）；
- 更新稳定的 `ResolvedTheme` React Context、写入带版本的 `localStorage` 首帧快照，并发送精简的 Tauri 事件 `theme:selection-changed`。

`system` 模式通过 `useSyncExternalStore` 订阅 `prefers-color-scheme`。Terminal、Monaco、Mermaid、Widget 等子系统禁止监听 DOM class 反推主题状态。

### 5.3 React 挂载前首帧与原生窗口桥接

`index.html` 仅读取 `myagents:theme-bootstrap`：

```json
{ "version": 2, "themeId": "myagents-light", "appearanceMode": "system", "themeSelectionExplicit": false }
```

该快照不得包含 `AppConfig`、API Key 或 MCP 环境变量。快照缺失时允许一次性兼容读取旧 `localStorage.theme`，待运行时首次写入新快照后删除旧键；快照损坏或版本不支持时静默回退到默认主题 + `system`，不阻断启动。运行时总是写入注册表已解析的 `themeId` 与显式选择标记，确保未知持久化 ID 下次冷启动直接命中有界回退，而跟随默认的用户会随新版本默认主题自动更新。

Tauri 主窗口在加载 `index.html` 前存在原生空白表面。Rust 在创建主窗口前只读取 `config.json` 中归一后的非敏感 `appearanceMode`（读取时不写盘），然后按以下步骤初始化：

1. 先隐藏构建窗口，把标准默认主题对应明暗的 `--paper` 设为原生 WebView 背景色；
2. `system` 模式按原生窗口主题解析首帧明暗，显式 `light / dark` 直接采用持久化配置；
3. 注入 `native-bootstrap-script.js` 在 HTML 解析前对齐同一份带版本的 `localStorage` 快照：保留渲染进程注册表上次写入的已解析 `themeId`；若无有效快照或未显式选择则设为当前产品默认，Rust 绝不用未经注册表验证的磁盘 `themeId` 覆盖它；
4. 待原生背景与首帧快照就绪后再显示窗口，之后由 `ThemeRuntime` 接管完整主题，并在每次主题或明暗切换后回写原生主窗口背景色。

由于 Tauri initialization script 在页面 reload 时会重新执行，每个原生进程都会生成唯一 run ID：同一 WebView 刷新若发现该 run ID 已对齐过，则保留 `ThemeRuntime` 发布的最新快照；仅新进程启动时才重新用磁盘 `appearanceMode` 对齐。损坏快照的解析独立容错，不影响默认回退与外观同步。

同一初始化脚本还会在模块加载前挂载只读的 `error` / `unhandledrejection` 监听器，并通过受限命令 `cmd_record_renderer_boot_event` 上报早期启动阶段日志，具体阶段链路与约束见 [统一日志的主窗口启动阶段](./unified_logging.md#主窗口启动阶段)。该原生桥接不是第二个主题管理方：Rust 不复制色板或适配器，仅同步平面 `--paper` 防止白屏/反色闪帧，并由 Rust 单元测试直接解析 `myagents-default.css` 校验两套明暗的 `--paper` 与原生 `Color` 一致。

### 5.4 悬浮球窗口与 Markdown 阅读字号

`fb-ball / fb-companion / fb-shield` 各自挂载轻量 `FloatingThemeRuntime`，不挂载完整 `ConfigProvider`：

1. 同步读取首帧快照；
2. 先注册 `theme:selection-changed` 监听，再异步调用 `loadAppConfig()` 自校正；
3. 异步加载期间收到的实时事件优先级更高，迟到的加载结果不得反向覆盖；
4. 各自订阅系统明暗变化。

事件载荷仅含当前生效的 `themeId` 与 `appearanceMode`（`themeSelectionExplicit` 只归属持久化配置与首帧快照）。主窗口与浮窗之间禁止经 Sidecar / HTTP / SSE 同步主题。

Markdown 阅读字号（`AppConfig.markdownReadingSize`，默认标准，设置菜单左标准右大字号）独立于主题选择与首帧快照。`ThemeRuntime` 仅将其归一值写入根节点 `data-markdown-reading-size`；主窗口保存配置后发送 `app:config-changed`，浮窗收到后重读磁盘配置。阅读字号与主题各自维护异步新鲜度，避免迟到读取覆盖较新事件。字号规格见 [设计规范](../DESIGN.md)。

## 6. 消费者不变量

| 渲染表面 | 正确消费方式 | 切换约束 |
|----------|--------------|----------|
| Launcher / About / 全局侧栏品牌 | `MyAgentsLogotype` + 主题字标 / Hero 选择器；文案取自 `ResolvedTheme.hero` | Launcher / About 共用展示尺寸，侧栏用紧凑尺寸；字母继承前景色，点睛用 `--brand-spark`，不复制 SVG 或配色；背景不影响布局 |
| 宿主 CSS / Space / 悬浮球 | 根节点语义 Token | 不以 `.dark` 作为状态源；Space 不建局部主题作用域 |
| xterm | `adapters.xterm` | 原位更新 options；字体族/字号/行高变化后由唯一 fit-and-resize 逻辑重算行列并同步 PTY；分屏首次展示或变宽时以 ResizeObserver 几何稳定窗口判稳后再创建或调整 PTY，不复制主题过渡时长，不重建 Terminal / PTY / buffer |
| Markdown CM6 | `adapters.prism` 派生语法高亮 + 宿主语义 Token | 通过 Compartment 原位重配，不替换文档、选区、撤销历史或活跃编辑器 |
| Monaco | `adapters.monaco` | 注册防冲突名称后调用 `setTheme`，不重建 model / editor |
| Mermaid | `adapters.mermaid` | 主题 key 变化时重渲染，保留 strict 模式、超时与上次有效结果 |
| Prism | `adapters.prism` | CodeBlock、Mermaid 源码、Bash / FilePatch 共用同一色板 |
| Widget | `adapters.widget` 字面量经 `widget:theme` 发送 | 禁止 render 阶段读取宿主 computed style；只通过 `postMessage` 更新 CSS，不替换 iframe / `srcdoc` / 内容 |

## 7. Space 与允许的非主题字面量

Space 属于全局主题的标准宿主表面，组件与 Popover 弹层直接继承根节点语义 Token，禁止建立局部主题 ID、独立色板、映射表或逐字段回退。切换主题或明暗时，Space 的背景、文字、字体、圆角、阴影、动作色与状态色必须原子更新，布局与业务状态机保持不变。

视觉字面量审计中允许保留的非主题类别：

- 二维码黑白模块、第三方平台品牌色与 Logo；
- Markdown 剪贴板导出 HTML 的自包含颜色（面向外部文档，非宿主 UI）；
- `AppErrorBoundary` 在主题 CSS 整体失效时的应急样式；
- 选区、渐隐与遮罩使用的纯 alpha 几何色；
- 用户内容、宠物图像及 Browser 子 WebView 网页内容；
- 布局尺寸、z-index、业务交互与组件状态。

## 8. 新增完整主题检查清单

1. 在 `src/renderer/theme/themes/` 下共置 `<id>.ts`、`<id>.css` 与可选打包资源；manifest 导入同一 CSS 源码供运行时直接激活。
2. 完整定义全部必需运行时 Token，不通过展开默认主题补缺项，不在主题 CSS 中写 `@theme`。
3. 同时设计 light / dark 两套方案，确认 Windows CJK 通用字体仅置于完整字体链末尾。
4. 提供中英文 Hero 文案、两种明暗的同源背景槽与全部五类适配器；Widget 变量全部提供 iframe 可直接消费的字面量，禁用宿主 `var(...)`。
5. 仅在生产注册表登记定义，业务消费端不写任何主题 ID 分支。
6. 补充注册表 DOM 契约、运行时 DOM 与全部适配器组件测试；新增 Tailwind utility 桥接时同步更新生产构建 CSS 校验。
7. 完成 light/dark 全场景视觉矩阵、system 冷启动、主/浮窗实时切换及 Space 核心页面验证。
8. 在 macOS WebKit 与 Windows WebView2 实机核对字体、透明窗及 Monaco / xterm 渲染。
9. 确认生产包不含测试 fixture / 资源，且未扩大 CSP 或资源协议访问范围。

## 9. 自动化校验

- **共享单元测试**：明暗解析、旧配置迁移与幂等性；
- **注册表 DOM 契约**：复用与生产一致的 CSS 声明解析器，校验完整合成主题、属性语法、重复/缺项拒绝以及未知 ID 整套回退；
- **运行时与组件 DOM 测试**：根节点属性、`.dark`、系统明暗监听、Context 与首帧快照，以及 Hero / xterm / Monaco / Mermaid / Prism / Widget 原位更新；
- **浮窗 DOM 测试**：快照 → 持久化配置 → Tauri 实时事件的新鲜度覆盖规则；
- **架构单测 + dependency-cruiser**：禁止外部直引内部模块、禁止本地自建色板或通过 `MutationObserver` 反推状态；
- **预设与结构面契约**：锁定注册表 ID、名称与展示顺序；`verify:theme-presets` 沿生产构建 CSS 序列化路径验证可选包注册与明暗解析；结构面测试约束所有生产主题 `--global-sidebar-bg` 亮度位于 `--paper` 与 `--paper-inset` 之间且区别于 `--paper-elevated`（用户气泡通过 `--message-user-bg` 与透明端点复用同套值）；
- **对比度契约**：校验主按钮正常/悬停态、录音播放器、深色动作前景与开关滑块的明暗对比度；
- **构建冒烟**：`build:web` 串行执行 `verify:theme-css` 与 `verify:theme-presets`，前者检查 `dist/assets/*.css` 中 utility 仍指向运行时 Token 且无残留原始 `@theme`，后者防止生产 `?inline` 序列化导致预设主题启动被拒。

发布前仍需完成视觉截图矩阵、浏览器开发模式及 macOS / Windows 实机验证。录音媒体控件主题可用 `node scripts/verify-record-media-theme.mjs webkit`（或 `chrome`）在真实浏览器中使用合成数据核查录音、暂停、播放准备态与音轨菜单。
