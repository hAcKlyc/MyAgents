# Windows WebView2 跨端验证契约

本文档定义 macOS（WKWebView）与 Windows（WebView2 / Chromium）存在系统性差异的 UI 边界，以及 Windows 真机验收必须验证的行为。通用 Windows 进程、路径与文件 IO 边界见 [`windows_platform.md`](windows_platform.md)，构建与安装步骤见 [`../guides/windows_build_guide.md`](../guides/windows_build_guide.md)。

## 渲染引擎差异边界

不能用单端表现推断另一端在以下行为上一致：

- CSP 对 `srcdoc` iframe 与子资源的继承；
- 自定义协议 URL 形态；
- 原生滚动条样式与占位宽度；
- OS 原生子 WebView 的合成与几何位置；
- 剪贴板权限与焦点限制；
- DPR、高对比度（Forced Colors）、软件渲染及系统无障碍设置。

跨端适配须归位到协议、原生策略或共享 helper，不在单个业务组件内散落平台猜测。

## 工具附件资源协议

工具产物通过应用自有资源协议提供：

| 平台 | URL 形态 |
| --- | --- |
| macOS / Linux | `myagents-resource://tool-attachment/<session>/<turn>/<file>` |
| Windows | `http://myagents-resource.localhost/tool-attachment/<session>/<turn>/<file>` |

`src/renderer/utils/toolAttachment.ts` 校验 Session 作用域后调用 `resolveMyAgentsResourceUrl()`；Rust `attachment_protocol.rs` 执行路径归一化、作用域与文件安全检查。Renderer 禁止把 Sidecar loopback URL 直接放入 `img` 或 `media` 的 `src`。

**Windows 真机验收：**
- 图片、音频与工具附件可正常显示、下载及历史回放；
- DevTools 控制台无 `img-src` / `media-src` CSP 拦截；
- 跨会话访问、`..`、编码分隔符与非法文件名均校验失败即拒绝；
- 历史资源 URL 仅在规范化边界兼容接受。

## Widget 沙箱

Widget 运行于 `sandbox="allow-scripts"` 的 `srcdoc` iframe。WebView2 继承顶层 CSP，opaque origin 下外部 CDN 与 `self` 脚本均不可靠。

`src/renderer/components/tools/widgetLibraries.ts` 在渲染时识别受信任的 Chart.js、D3 与 Lucide CDN 引用，懒加载应用内置 UMD 源码并替换为内联 `<script>`：

- 内联源码不写入会话历史；
- 加载 Promise 缓存并在失败时驱逐以便重试；
- 内联前转义 `</script`；
- 未登记的第三方库保持原样并通过 Widget 错误提示明确失败，绝不放宽顶层 CSP 放行任意 CDN。

**Windows 真机验收：** 覆盖三类已登记库、未登记库的可诊断失败、离线渲染与历史重开。

## 原生滚动条

`src-tauri/src/webview_policy.rs` 是滚动条样式的唯一管理入口：Windows 使用 `FluentOverlay`，macOS / Linux 使用系统默认。所有主窗口、浮球、Companion、Shield 与 Browser 子 WebView builder 必须统一调用该策略（WebView2 共享数据目录时样式不一致会导致创建冲突，Rust 源码测试枚举检查全部 builder）。

Renderer 不模拟滚动条悬停显示，也不全局强行隐藏或压缩滑块；需稳定布局的主滚动区保留 `scrollbar-gutter: stable` 作为传统滚动条回退。

**Windows 真机验收：** 覆盖鼠标/触控板滚动、拖动滑块、Windows 10/11、浅色/深色、100% / 125% / 150% DPI、系统“始终显示滚动条”、高对比度模式，以及长会话虚拟列表与文件树无横向跳动。

## Browser 子 WebView 几何同步

右侧 `BrowserPanel` 为原生子 WebView，不参与 React CSS transition 合成。`BrowserPanel.tsx` 的同步约定：

1. WebView 存活且当前 Tab 可见时，由常驻 `requestAnimationFrame` 循环读取 DOM rect；
2. 仅 rect 变化时发送 `cmd_browser_resize`；
3. 同一生命周期 token 内只允许一个在途 resize 请求以保证顺序；
4. 请求失败时清空上次同步缓存，下一帧自动重试；
5. 分栏拖拽、宽度过渡或弹层遮挡期间隐藏原生视图，但持续更新 Rust 缓存几何，重新显示时立刻落到最新位置；
6. 生命周期 token 拦截旧实例请求误中新建 WebView。

禁止退回仅依赖 `ResizeObserver`、`transitionend` 单次采样或“稳定若干帧后停检”的启发式方案。

**Windows 真机验收：** 反复开关/拖拽分栏、缩放窗口、切换 Tab、弹出遮罩与快速销毁重建，确认无撕裂、旧视图闪烁、卡在中间帧或无界 IPC 并发。

## 剪贴板

WebView2 会因焦点或权限拒绝 `navigator.clipboard.writeText`，生产代码统一经 `src/renderer/utils/clipboard.ts` 的 `copyPlainText` / `copyRichText` 及 `src/renderer/utils/markdownClipboard.tsx`（详见 [`pit_of_success.md#renderer-clipboard`](pit_of_success.md#renderer-clipboard)），在目标应用（Word / Excel / 记事本等）的富文本与表格粘贴兼容性需真机复核。

## DPR 与软件渲染

- Canvas 与 PDF 渲染按 `devicePixelRatio` 计算绘制尺寸并设上限；原生 Browser 边界使用逻辑坐标，不得混算物理像素与 CSS rect。
- 远程桌面（RDP）、虚拟机、老旧显卡或组策略可能触发 WebView2 软件渲染：毛玻璃、动画与超长列表允许性能退化但不得崩溃；仅在真实性能数据证实需要时于主题/无障碍层增加降级。

## 发布前验证要求

macOS CI 或普通 Chromium 测试不能替代 Windows WebView2 真机证据。触及上述边界的改动至少具备：

1. 覆盖 URL、策略、几何同步与剪贴板回退的单元测试；
2. Windows Debug 构建下的 DevTools 与 CSP 验证；
3. Release 形态安装包的真机烟雾测试（确认真实资源路径与原生子 WebView；涉及更新时额外验证签名包）；
4. macOS 回归验证，确保未破坏 WKWebView 表现。
