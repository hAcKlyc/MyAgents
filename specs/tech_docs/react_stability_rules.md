# React 状态与 Effect 稳定性

本文记录 Renderer 中影响副作用正确性与大型列表性能的稳定性约定。React API 的常规用法不在此重复；具体依赖项以静态检查（lint 规则）、组件负责模块和测试为准。

## 先判断语义，不按类型增删依赖

Effect 依赖数组声明的是“哪些值变化时需要重新同步外部系统”。不要仅因某个值是对象、hook 返回值或回调函数就机械地加入或移除：

- effect 确实需要响应其变化：稳定上游引用，或把必要字段拆成原始类型依赖；
- effect 只需调用最新版回调、但不应因回调引用变化而重启：使用 latest ref / effect event 模式；
- 动作由用户交互触发：放在事件处理器中，不要借 effect 间接触发；
- 结果可在 render 中纯计算得出：不要用 effect 维护派生状态。

禁止用空依赖数组掩盖会改变资源身份的值，也禁止通过 eslint suppress 绕过不清晰的生命周期。

## Context 拆分与引用稳定

Context Provider 的 value 应按变化频率拆分并稳定引用：

- 状态数据与操作方法变化频率差异大时，拆分为独立的 data / actions Context；
- 操作方法使用 `useCallback` 或稳定 dispatcher；
- Context value 使用 `useMemo`，依赖必须包含全部真正决定 value 的字段；
- 高频数据变化不能迫使只消费操作方法的组件重渲染。

稳定引用是性能与 effect 正确性的共同约定，而不只是局部微优化。以 `ConfigProvider` 为例：

- **正确做法**：将配置数据与修改操作拆分为双 Context；在配置快照发布边界使用 `shareEqualJson` 保持未变更 JSON 子树的对象引用不变，并由统一的 snapshot revision 阻止过期读取覆盖本地写入。派生数据（如 Provider 目录）仅依赖实际消费的字段；高频诊断日志则独立存放在 `frontendLogger` 缓冲中，不塞入普通 Chat Context（详见 [统一日志](./unified_logging.md)）。
- **反例**：把状态与操作混在同一个未 memo 的对象里，或在每个消费端重复读取磁盘 / 深比较全量配置，导致无关字段变更触发整棵子树重渲染及下游 effect 重建。

## Latest ref 模式

当长期存活的回调、监听器、定时器或异步完成处理需要读取最新 state，但其订阅本身不应随 state 重建时：

```ts
const valueRef = useRef(value);
useLayoutEffect(() => {
  valueRef.current = value;
}, [value]);

const stableHandler = useCallback(() => {
  consume(valueRef.current);
}, []);
```

约束：

1. 对外回调只消费已提交的值；在 `useLayoutEffect` 中同步 ref，避免在 render 阶段写入尚未提交或被丢弃的状态，也避免在 passive `useEffect` 中延后更新留下旧值窗口；
2. 稳定回调只能依赖 ref 或其他明确稳定的对象；
3. 若回调本身作为对外 prop 暴露，自定义 memo 比较器跳过它之前必须证明其引用稳定；
4. ref 仅用于解决闭包陈旧问题，不改变状态归属，也不能用来绕过正常的重渲染。

## 异步生命周期

组件发起异步操作时，优先使用 `AbortSignal`、请求版本号或现有服务的取消能力；仅在底层 API 不支持取消时使用 `mountedRef` 丢弃迟到回调：

```ts
const mountedRef = useRef(false);

useEffect(() => {
  mountedRef.current = true;
  return () => {
    mountedRef.current = false;
  };
}, []);
```

setup 阶段必须每次显式重置为 `true`，确保组件能安全经历 `setup → cleanup → setup`（如 React StrictMode 双重挂载）。

每个定时器、动画帧、DOM 监听器、Tauri 事件监听器、Observer 和网络订阅都必须由创建它的 effect 负责清理。若注册过程本身是异步的，使用已有的 abort-aware helper，防止 cleanup 执行后晚到的注册泄漏。

## 列表与 Memo

大型会话列表、Tab 栏或目录树需要避免无关项重渲染时：

- 状态更新尽量保留未变更项的对象引用；
- 子组件只接收自身数据和必要状态；
- 先稳定回调 prop，再决定是否加 `memo`；
- 自定义比较器必须覆盖所有决定渲染输出的 props，不得为了提高命中率而忽略不稳定或可见字段。

Tab 工作区的状态变更必须经过 `src/renderer/tab-workspace/useTabWorkspaceController.ts`，避免直接调用 setter 破坏引用保持更新。优化前后应结合 React Profiler 或针对性的渲染计数测试验证收益，不为轻量组件引入不必要的比较器复杂度。

## 外部状态同步

Effect 与 API、文件系统、Sidecar 或 Tauri 命令交互时：

1. 明确数据来源与请求版本，旧请求的完成结果不得覆盖新选择；
2. `loading / error / data` 应作为同一状态机提交，避免由多个 effect 互相修补；
3. 依赖变化后的 cleanup 必须使上一代请求结果失效；
4. 禁止在 state updater 内执行 IO、广播或其他副作用，updater 必须保持纯函数；
5. render 阶段不得读写外部可变状态。

## 验证清单

涉及稳定性改动时，按风险覆盖以下场景：

- 依赖变化、快速连续切换与迟到响应；
- 挂载 / 卸载 / 重挂载，必要时在测试中启用 `StrictMode`；
- 监听器、定时器、Observer 无重复注册或清理泄漏；
- `memo` 子组件仅在影响输出的 props 变化时重渲染；
- state updater 可重复调用且无副作用；
- Tab / Session 切换后旧请求结果不会写入新上下文。
