# macOS WKWebView 输入控制字符防护

macOS WKWebView 在部分键盘路径中会将 NSFunctionKey 私有码点或其他不可见控制字符直接写入输入控件，且不一定触发标准 `beforeinput` / `input` 事件或 Cocoa `insertText:`。因此需要 Renderer 与原生层协同防护。

## 字符过滤策略

`src/renderer/utils/macFunctionKeyGuard.ts` 与 `src-tauri/src/macos_arrow_filter.rs` 必须遵循完全一致的字符表：

- 拒绝 NSFunctionKey 私用区码点；
- 拒绝 C0、C1 与 DEL 控制字符；
- 保留正常文本所需的 Tab、LF 与 CR；
- 仅按明确禁止的码点删除，不凭可见字形或键名猜测。

两层实现通过跨语言一致性测试锁定同一决策表；扩大过滤范围前须确认不影响 IME、粘贴、换行与无障碍输入。

## Renderer 侧防护

入口调用 `installMacFunctionKeyGuard()`，由 `shouldInstallMacFunctionKeyGuard()` 严格限定仅在 macOS 安装，Windows 与 Linux 不承担任何 DOM 监听开销。

防护覆盖五条路径：

1. `beforeinput`：在可识别的文本插入修改 DOM 前直接阻止；
2. `input`：对已写入的 `textarea` / `input` 值立即清理；
3. `paste`：不拦截默认粘贴或读取剪贴板，在默认写入后调度清理；
4. `keydown`：当标准 `input` 事件缺失时，通过有限次 microtask、animation frame 与 timer 补扫（新按键使旧代次调度失效，防止长按堆积无界定时器；不对方向键直接 `preventDefault()` 以免破坏光标移动）；
5. 写入边界：通过原生 prototype setter 回写清理后的值、修正选区，并覆盖 `contenteditable` 与 shadow-input。

## 原生侧防护

`src-tauri/src/macos_arrow_filter.rs` 在 Wry 生成的 WebView Objective-C 类上拦截：

- `insertText:`
- `insertText:replacementRange:`

当原生文本对象全为禁止字符时阻止向 `super` 转发；混有正常文本时不整段吞掉。部分泄漏可能发生在 WebKit 内部按键处理阶段，因此原生拦截作为前置防线，不替代 Renderer 清理。类查找适配 Wry 动态类名，未找到时仅打诊断日志，不对无关 Cocoa 类做全局 swizzle。

## 生命周期与职责边界

- 每个 document 生命周期仅安装一次，监听器与调度状态集中归安装模块管理，不散落到业务输入组件；
- 脏字符清理尽量在 DOM / 原生边界完成，不让 React state 承担清理逻辑；
- 诊断日志只记录码点、控件类型与计数，绝不记录用户输入正文；
- 本机制仅用于应对已知 WKWebView 缺陷，Server、SessionStore 与消息渲染层不得重复实现过滤。

## 验证覆盖

- **单元测试**：平台门控、禁止码点删除与 Tab/LF/CR 保留、`textarea`/`input`/`contenteditable`、各类输入事件与无 `input` 事件的 `keydown` 清理、选区修正与防重复安装、高频连按下的有界调度，以及 Rust / TS 策略一致性。
- **macOS 真机烟雾测试**：方向键长按、Cmd/Ctrl 组合键、中文 IME 组字、复制粘贴、多行输入与多 WebView 场景，确保内容无控制字符且光标与 IME 行为正常。
