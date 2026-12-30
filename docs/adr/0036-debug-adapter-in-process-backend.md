# 调试适配器契约补丁：同进程调试后端进入 v2

2026-12-25 决定：以**加法**修订 [ADR-0035](0035-language-platform-v2.md) 冻结的
`DebugAdapterProvider` 契约 —— 增加可选 `createBackend(scenario, ctx)` 钩子，并把
`resolveAdapter` 改为可选（适配器二选一，至少实现一个，可同时保留）。这是 W5 迁移
内置语言时暴露的 W0 冻结遗漏，不改变 v2 的解析、能力、manifest 与生命周期口径。

## 问题

W0 冻结的 v2 调试适配器只有一种形态：

```ts
interface DebugAdapterProvider extends RoleProviderDescriptor {
  role: 'debug-adapter'
  targetKinds: readonly DebugTargetKind[]
  configSchema?: string
  resolveAdapter(scenario: DebugScenario, ctx: ProviderCallContext): Promise<AdapterLaunchSpec | undefined>
}
```

`resolveAdapter` 描述的是**外部 DAP 适配器**：provider 只交出 stdio/tcp 启动规格，核心负责
起进程、传输与会话。但 v1（[ADR-0033](0033-generic-debug-backend-and-adapter-standard.md)）
的标准早已明确适配器**二选一**：

- `resolveAdapter`：外部 DAP（debugpy / dlv…）；
- `createBackend`：**同进程调试后端**（Node 的 CDP、Vue 的浏览器页面、Java 的 JDI），返回
  `DebugBackendLike` 不透明句柄，核心按 `DebugBackend` 端口收窄后直接交给会话。

v2 的 `DebugAdapterProvider` 只有前者。W5 迁移三个内置语言时：

- TypeScript/Node 与 Vue 的 v1 适配器只声明 `createBackend`，没有可交出的 DAP 启动规格；
- Java 的 JDI 适配器同样只声明 `createBackend`；W5 初版 v2 provider 只好用
  `resolveAdapter` 把带 JDWP 端口的场景**假装**成 tcp 规格，核心拿到的仍是「启动外部
  DAP」而不是「同进程 JDI 后端」，与 v1 的真实能力不等价，也不符合 JDI 不是 DAP 的事实；
- 三包因此只能把 debug-adapter 迁出 v2 manifest，与 W5「内置语言全部迁移、能力等价」的
  退出标准冲突。

根因是冻结契约把「适配器怎么起」误收窄为「DAP 怎么起」，漏掉了 v1 已存在且核心已经
有端口的同进程后端路径。

## 决定

### 1. 契约增补（向后兼容）

```ts
interface DebugAdapterProvider extends RoleProviderDescriptor {
  role: 'debug-adapter'
  targetKinds: readonly DebugTargetKind[]
  configSchema?: string
  /** 外部 DAP 启动规格（与 createBackend 至少实现一个）。 */
  resolveAdapter?(scenario: DebugScenario, ctx: ProviderCallContext): Promise<AdapterLaunchSpec | undefined>
  /** 同进程调试后端（与 resolveAdapter 至少实现一个；返回 undefined = 不可用）。 */
  createBackend?(scenario: DebugScenario, ctx: ProviderCallContext): Promise<DebugBackendLike | undefined>
}
```

- `DebugBackendLike` 沿用 v1 `@zhangzhian/dsh-ide-shared/language` 的不透明句柄（只声明
  幂等 `dispose()`）。`roles.ts` 以**相对** `import type { DebugBackendLike } from
  '../language.js'` 引入，保持 shared v2 模块「只允许相对 import」的纯度约束；不把
  `DebugBackend`（核心 `runs` 的完整端口）反向塞进 shared v2。
- 语义与 v1 `DebugAdapterDefinition.createBackend` 一致：provider 负责连接目标、把源码位置
  翻译成目标位置、把目标事件翻译成语言中立事件、读线程/栈帧/变量/求值、清理自己的进程；
  返回 `undefined` 表示当前场景 / 本机不可用（不抛）；抛错由核心经 `failureOf` 归一。
- **核心独占**会话状态机、断点注册表、事件流、快照与回收：拿到句柄后按 `DebugBackend`
  端口收窄并交给调试会话；不因 provider 自报而改变会话所有权。
- 两者同时实现时核心**优先 `createBackend`**（本机后端不需要再起外部适配器）；两者都
  没有时注册期拒绝（kernel `validateProviderRegistration` 现要求
  `resolveAdapter` 或 `createBackend` 至少一个为函数），运行时按 `debug/unsupported`
  处理。`resolveAdapter` 由必填变可选是唯一的类型收窄方向，现有只实现
  `resolveAdapter` 的 provider 与调用方补齐 `undefined` 收窄后即可编译，行为不变。

### 2. 解析入口：`resolveDebugExecution`

`packages/base/dsh-ide-languages/src/host/debug-backend.ts`（从 `host/index.ts` 追加导出）
提供 W4/W7 调试编排消费的**解析入口**（不启动真实会话、不 import `runs`）：

```ts
interface DebugExecutionRequest {
  root: string
  scenario: DebugScenario
  explicitAdapter?: ProviderId
  signal?: AbortSignal
  timeoutMs?: number
}
type DebugExecutionResolution =
  | { ok: true; providerId: ProviderId; kind: 'backend'; backend: DebugBackendLike }
  | { ok: true; providerId: ProviderId; kind: 'dap'; launch: AdapterLaunchSpec }
  | { ok: false; failure: ProviderFailure }

resolveDebugExecution(platform: LanguagePlatform, request: DebugExecutionRequest): Promise<DebugExecutionResolution>
```

行为：

1. `platform.selectDebugAdapter(scenario.languageId, scenario.targetKind, explicitAdapter ??
   scenario.adapter)`：显式 adapter 不可用直接失败且**不回退**；无候选 → `resolution /
   not-found`；多 auto 候选 → `resolution / ambiguous`；选择错误按「未注册」与「不支持」
   分别归 `not-found` / `unsupported`。
2. 取 `platform.provider(providerId)` 校验存在与角色，取 `platform.providerStatus` 校验
   启用且健康；不满足 → `resolution / not-found | unsupported | unavailable`。
3. 按 `createBackend` → `resolveAdapter` 优先级调用；返回 `undefined` →
   `debug / unavailable`；抛错 → `failureOf(error, { domain: 'debug', code:
   'provider-failed', providerId })`（保留已有 `ProviderError` 的 domain/code）；两者都无 →
   `debug / unsupported`。
4. 取消 / 超时：内部 `AbortController` + timer，与内核同口径归 `cancelled` / `timeout`
   （domain 归 `debug`），`signal` 进 `ProviderCallContext`；迟到的同进程后端会 `dispose()`。
5. 日志：`ctx.log(level, message)` 收集在内部，失败时作为 `failure.logTail` 带出。
6. **不静默换源**：选中 provider 失败后不尝试其它候选。

### 3. manifest / schema 不变

`createBackend` 是**运行时实现属性**，不写进 manifest：manifest 的 debug-adapter provider
仍只声明 `role`、`scope`、`languages`、`targetKinds`、`capabilities`、可选的
`configSchema` 等声明式元数据。`manifestProviderDescriptor` 仍只产出描述符；运行时由
`descriptorFor` / provider 工厂补 `targetKinds`。`schemaVersion`、`minPlatformVersion` 与
manifest 校验规则不做破坏性变化。

### 4. 内置语言迁移

三包 manifest 都新增一个 `debug-adapter`（能力只列 v1 九项位里实际为 `true` 的项）：

| 包 | provider（canonical） | languages | targetKinds | capabilities | 复用 / 注入 |
| --- | --- | --- | --- | --- | --- |
| TypeScript/JavaScript | `typescript#node-debugger` | `javascript`、`typescript` | `process` | `attach`、`evaluate` | v1 `NodeDebugRuntime.createBackend`（`createNodeDebugRuntime`）；`registerTypeScriptV2({ debugRuntime })` |
| Vue | `vue#vue-debugger` | `vue` | `browser` | `attach`、`evaluate` | v1 `createVueDebugRegistration(deps).debug.createBackend`；`registerVueV2({ debugDeps })` |
| Java | `java#jdi` | `java` | `process` | `attach`、`evaluate`、`hotSwap` | 注入 `JavaDebugBackendFactory`；runs 以 `devtoolsJvmDebugBackend` 服务提供同一份 JDI 后端工厂；`registerJavaV2({ debugBackend })` |

映射口径（保持 v1 语义，不新增能力）：

- **根 / cwd / 模式 / 日志**：`root ← ctx.root`，`cwd ← scenario.target.cwd ??
  scenario.request.cwd`，`mode ← scenario.request.kind`，`log ← ctx.log('debug', …)`；
  `platform = process.platform`。
- **Node**：v1 运行时只连已经在监听的 TCP inspector，不启动 / 发现目标；v2 `DebugTarget`
  没有端点字段，因此只从场景**显式携带**的事实推导终端 —— `request.args` 里的
  `--inspect*` / `--inspect-port*`（`host:port` 或端口），以及 `request.env.NODE_OPTIONS`
  里的同类开关。没有 inspector 开关或显式端口非法 / 为 0（随机端口不可知）→ 不可用；
  只有开关、没有端口时取 Node 文档默认端口 9229。`DebugAdapterResolveContext` 不带
  `languageId`。
- **Vue**：`url ← scenario.target.url`（v1 语义是页面地址；缺失时 v1 `createBackend`
  抛可读错误，经 `resolveDebugExecution` 归 `provider-failed`）；`cwd` 作为 dev server
  项目根（`basePath`）。Chrome / dev server 等真实依赖仍由 v1 适配器自己的实现（或测试
  注入的 `debugDeps`）提供。
- **Java**：`endpoint` 只从 `request.args` 与 `JAVA_TOOL_OPTIONS` / `JDK_JAVA_OPTIONS` /
  `_JAVA_OPTIONS` 里的 JDWP 事实推导（`--jdwp-port=<port>`、`jdwp=<port>`、
  `address=[host:]<port>`）；缺工厂（宿主未注入）或缺 JDWP 端点时 `createBackend` 写
  可读日志并返回 `undefined`，不猜端口。语言包不 import `runs`：`runs/src/service.ts`
  在注册 v1 JDI 适配器处同时 `ctx.provide('devtoolsJvmDebugBackend', factory)`，
  `dsh-ide-lang-java` 入口在 `ctx.inject(['devtoolsLanguagePlatform'])` 作用域里取该服务并
  传给 `registerJavaV2({ debugBackend })`。缺服务（旧宿主 / 没装 runs）安静降级为不可用。

### 5. 版本、兼容与后续

- **加法 / 向后兼容**：只新增可选字段与导出，不修改既有 `DebugScenario`、
  `AdapterLaunchSpec`、`ProviderDescriptor`、manifest 类型或解析规则。v1
  `DebugAdapterDefinition` 与 v1 注册面原样保留（W5 过渡期），v1 与 v2 适配器共享同一份
  语言侧实现（Node runtime / Vue 注册 / JDI 工厂），不复制调试逻辑。
- **W7 切换**：删除 v1 `DebugAdapterDefinition`、`LanguageRegistration.debug`、旧
  `debugByLanguage` 一对一限制与 v1 注册；`DebugAdapterProvider.createBackend` 直接承接
  所有内置后端，不需要兼容 shim。第三方语言包按 v2 契约实现二选一即可，manifest 无需
  变化。
- **待后续补齐的 DTO 缺口（本次不扩 `DebugScenario`）**：
  - `DebugTarget` 没有端点字段，launch 场景要由后续调试编排把运行实例的端点交给
    `createBackend`（或另立 ADR 给 DTO 加显式 endpoint）；当前 `resolveDebugExecution`
    对没有可推导端点的场景给 `debug/unavailable`，不会连接错误端口。
  - `DebugTarget` 没有 v1 `DebugAdapterResolveContext.modules`（源码模块目录）：Java JDI 的
    「类名 → 源码」反查拿不到运行实例声明的 modules，v2 映射保持空列表语义。
  - TypeScript/Node 的 v1 注册只服务 `javascript`；v2 按 W5 票面声明 `javascript` +
    `typescript`，`.ts` 的真实调试启动 / sourcemap 仍取决于 Node 运行管线与运行时事实，
    未做真实冒烟。
- **验证边界**：本次只验证契约、映射与解析（注入假 runtime / 假 JDI 工厂 / 假浏览器依赖
  的单测），**没有启动真实 Node CDP、Chrome 或 JDI 桥进程**；真实工具链冒烟留给 W5 验收
  与 W7 发布门禁。

## Considered Options

- **把同进程后端伪装成 DAP tcp 启动规格**：Java 初版即如此。核心只会按外部 DAP 处理，
  拿不到同进程后端句柄；要么多起一个适配器进程，要么会话所有权被错误切走。拒绝。
- **保留 v1 调试注册面不迁移**：三包 manifest 无法声明 debug-adapter，W5 的「全部贡献
  来自 manifest/provider」不成立，也违背 v2 发布时只有一套实现的目标。拒绝。
- **新增一种 role（如 `debug-backend`）**：能力词表、目标类型、选择规则与会话生命周期都与
  debug-adapter 相同，只差一个方法；多一个角色会复制解析路径与 UI 入口。拒绝。
- **把 `createBackend` 写进 manifest**：初始化函数不可声明，manifest 是插件页 / 设置 /
  能力发现的事实来源；把运行时实现写进声明会破坏对账与校验。拒绝。
- **外部 DAP 优先、再回落 `createBackend`**：同进程后端本身就是适配器的实现选择；同时
  实现两者时后者（外部进程）没有优势，还会让本机能力依赖额外进程。拒绝。

## Consequences

- `DebugAdapterProvider` 成为完整的 v1 二选一契约的 v2 载体：外部 DAP 与同进程后端各有
  明确钩子；核心按 `DebugBackend` 端口收窄，语言插件不依赖核心。
- kernel 调试适配器注册校验改为至少一个方法：共享类型与运行时都允许只实现
  `createBackend`；`RoleGateway.resolveDebugAdapter` 对只实现后端的 provider 给出
  `resolution/unsupported`（不是类型层面的未定义调用）。
- 三包 v2 manifest 与 v1 能力对账：保留老的「无 debug-adapter」断言会失败，已改为断言
  新 provider 的 `languages` / `targetKinds` / 真实 `capabilities`（由 v1 能力位过滤 true
  得到，防止虚报）。
- 新增测试：shared 类型断言与 v2 单测；`dsh-ide-languages` 的
  `test/debug-backend.test.mjs`（显式 / 默认 / ambiguous / none / 禁用 / 不健康 / 两者都无 /
  抛错 / undefined / 超时 / 取消 / 日志尾 / 迟到回收）；三包 `test/v2*.test.mjs` 覆盖
  选择、映射、fake 注入与 `resolveDebugExecution`；三包既有 v1 关键测试回归。
