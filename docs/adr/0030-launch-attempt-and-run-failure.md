# 启动尝试与启动失败：失败进发起窗口，语言插件只产数据

> **编号说明（2026-12-30，文档清理）**：本文编号保持为 ADR-0030，内容未改。

> **2026-12-18 修订**：产品决定移除 Problems 面板的「运行检查」按钮、刷新图标与外部诊断注册面。诊断管道只保留两路 ——
> 语言服务实时推送与启动失败 overlay；第 3、4 条中的「外部检查」一路与 `externalDiagnostics*` 端点不再存在，合并顺序改为
> **LSP → 失败 overlay**。其余决定（尝试对象、`RunFailure` 契约、overlay 生命周期、语言插件只产数据）仍然有效。

> **2026-12-09 修订**：[ADR-0031](0031-console-first-failure-and-problems-pane.md) 取代了本 ADR 的两点呈现细节 ——
> ① preparing 不再提前开窗（结果出来才按成功 / 失败开一次）；
> ② 删除失败条与自定义按钮，错误只进控制台；`phase === 'prepare'`（编译 / 启动前构建）失败改落**构建窗**（IDEA Build Output）。
> 本 ADR 的尝试对象、`RunFailure` 契约、诊断 overlay 与「语言插件只产数据」仍然有效。

2026-12-08 决定：把「用户点了一次启动」变成核心客户端的一等对象 **启动尝试（Launch Attempt）**——请求发出的同步时刻就存在，失败（含编译失败这种根本没有进程的情况）也按 `routeRunWindow()` 的路由落进**发起它的那个底部工具窗**，以**控制台形态**呈现；把 5 个 `reason: string` 接缝升级为**加法式**的 **`RunFailure`** 结构化契约（phase / code / message / command / logTail / diagnostics / issue），旧 `reason` 永久保留作兜底；启动失败携带的诊断由**核心 overlay** 并入 `languageServiceDiagnostics`，与 LSP 推送、外部检查三路同源，Problems 与编辑器内联标注对所有语言同时生效。**语言插件只解析并填数据，不参与窗口、不写 UI 文案。**

## 为什么

- **失败落错窗口**：启动失败且没有运行实例时，客户端曾显式打开服务窗，全仓唯一渲染是服务窗左树的红色 `treeHint`。而「运行」窗只投影 `runs/live` 的实例、编译失败在 spawn 之前不产生 `RunRecord`，所以用户点 ▶ 编译失败时看到的是**空运行窗 + 服务窗里的一行红字**——这是六窗拆分前的遗留债（ADR-0010/0011 之后运行与服务的职责已经分开）。
- **错误看不懂**：失败原因只有一句字符串，构建工具把完整 argv + cwd + 最后 2000 字符输出全塞进去，外层再包一句英文；展示层是 11px 普通文本、位于可拖拽的树列里，无滚动、不可复制、不可点击。
- **编辑器没有诊断**：编辑器没有任何诊断渲染；诊断数据本身是通的（jdtls 已经推送），唯一消费者是右栏「问题」页且 3 秒轮询、没有计数徽标，用户不主动点开就感知不到；构建错误（javac）根本没有进入诊断。
- **通用性**：以上全部位于核心包、不认任何语言。Node 的工具链缺失、Python 的解释器 spawn 失败、`npm ci` 失败今天同样落进服务窗、同样只有一段字符串。修复必须落在核心，不能写进 `lang-java`。

## 决定

（编号与 `run-failure-and-diagnostics` spec §3 的 D1–D7 一一对应。）

1. **启动尝试是核心客户端的瞬态对象**（`runs/src/client/launch-attempts.ts`）：不落盘、不进 `runs` 历史、不创建伪 `RunRecord`。状态只有 `preparing` / `failed`；发出请求的**同步时刻**写入 `preparing`（2026-12-09 修订：窗口已打开时页签立即出现；**不提前开窗**，结果出来才开），失败且没有实例时转 `failed` 并携带 `RunFailure`；成功时静默移除，由 `runs/live` 交付的真实实例接管**同一个槽位**。同一 `slotKey` 只保留最新一条尝试；「同一配置已在跑被拒」仍走 reveal 现有实例、**不建 attempt**。窗口会话模型（`session-view-model.ts` 的 `windowSessionsOf`）在既有 `slotGroupsOf` 之上叠加尝试，四个窗口共用。
2. **`RunFailure` 是加法式契约，`reason: string` 永久保留兜底**（`shared/src/run-failure.ts`）：`{ phase, code, message, command?, logTail?, diagnostics?, issue? }`。阶段是固定六值 `configuration / toolchain / prepare / spawn / attach / runtime`；`code` 的核心闭集（6 个）才进 8 语文案，插件自定义码（如 `compile-failed`）只透传、UI 用 `message`。5 个接缝（`RunPreparationResult` / `DevLoopStartResult` / `BuildResult` / `StartRunResult` / 客户端启动结果）共用 `normalizeRunFailure()` 这一个归一化出口——旧插件只给 `reason` 也能得到「正确的窗口 + 可读文本 + 不空的 phase」。事实只在内存里流转，`RunRecord` / 落盘 schema / 历史列表不新增字段（无迁移）。
3. **失败携带的诊断由核心 overlay 并入 `languageServiceDiagnostics`**（`runs/src/diagnostics/failure-overlay.ts`）：宿主内存态只保留**每个工作区最近一次**失败尝试的诊断（新失败覆盖、成功清空、新失败不带诊断也清空），合并顺序 **LSP → 失败 overlay → 外部检查**，复用既有精确去重与 `truncated` / `total` 口径。不落盘、不新增端点（`LanguageServiceDiagnosticsOutcome` 形状不变），**不要求**语言插件注册外部诊断 provider——外部检查注册面保持「按需全项目检查」的原用途。
4. **编辑器诊断的唯一来源是 `languageServiceDiagnostics` 这一个端点**（LSP push + 外部检查 + 失败 overlay 三路汇合）：files 包不出现语言分支。新增会话级 `diagnostics-store.ts`（一个会话一份 store、3 秒轮询、页面隐藏暂停；Problems 页改读同一 store，删除自己的轮询）与 `diagnostics-extension.ts`（CodeMirror 官方 `linter` + `lintGutter` + 内置 hover；只在能力位 `diagnostics` 且该文件有语言服务时挂载，否则安静降级）。`diagnostics-nav.ts`（F2 / Shift+F2）与文件页签错误点同样只消费通用 DTO。
5. **窗口归属沿用 `routeRunWindow()`**（ADR-0011）：尝试与运行实例同一张路由表——服务成员 → 服务窗；构建工具来源 → 构建窗；`mode === 'debug'` → 调试窗；其余 → 运行窗。服务窗不再兜底所有启动失败：全局 `launchError` 渲染与 `openServicesPane()` 失败分支删除，只有服务成员自己的失败（含失败尝试）落服务窗；~~失败条（工具栏下方一行）+ 同槽位控制台是四个窗口共用的呈现~~（2026-12-09 修订：失败条与自定义按钮删除，**控制台正文是唯一呈现**；`prepare` 失败落构建窗，见 ADR-0031）。
6. **内联诊断用 CodeMirror 官方 `lint` 扩展 + 一个会话一个诊断 store**：不新造弹窗/渲染层；波浪线、gutter、hover、Problems 共用同一次轮询与同一份快照，位置精度靠下面的可选 end 区间。
7. **`EditorDiagnostic` 增加可选 `endLine` / `endCharacter`**（additive）：LSP 本来就有完整 range，只是过去被丢掉。`lsp-mapping.ts` 从 `range.end` 填 → 管理器 → 端点 → 客户端桥 → files 渲染全链路透传；有合法 end 用精确区间（跨行支持），没有则退化为「标识符边界 → 行尾」的纯函数规则。

## 核心 / 插件边界

| 层 | 拥有 | 不拥有 |
|---|---|---|
| `shared` | `RunFailure` 结构、阶段/核心码闭集、`normalizeRunFailure`、`EditorDiagnostic.end*`、`CompileResult`（initialLog / diagnostics / command）纯类型 | 任何语言词、I/O、UI 文案 |
| `runs` 宿主 | 启动前任务编排、`StartRunResult.failure` 透传、失败诊断 overlay、`languageServiceDiagnostics` 合并 | 具体语言语法、构建工具命令拼法 |
| `runs` 客户端 | 启动尝试 store、窗口会话模型、失败控制台 / 失败条、8 语阶段与核心码文案、重试 | 语言分支、语言插件专用 UI |
| `build-*` | `CompileResult{ initialLog?, diagnostics?, command? }` 同形事实（Gradle / Maven 对齐） | 语言解析（javac/tsc 的报错格式归语言插件） |
| `lang-*` / `runtime-*` | 只做输出解析（javac、tsc…）→ `EditorDiagnostic[]`；返回 `RunFailure`；准备步骤 / 运行贡献 | 窗口、失败视图、诊断渲染、UI 文案、新端点 |
| `files` | 通用编辑器诊断 store、lint 扩展、Problems、徽标、F2 导航（任意 languageId） | 语言判定（只认能力位 + `languageId` 路由） |

- **插件只产数据**：语言/运行时/构建工具插件把失败事实与诊断作为返回值交上来；本地化、窗口、重试、日志呈现全部由核心完成。加一门语言不需要碰核心的错误 UI。
- **契约冻结**：`RunRecord` 语义（实例 = 进程组）、`languageService*` 端点名与形状、11 个能力位、状态机、7 个语言服务失败码都不因本 ADR 改动。新增「阶段 / 核心码 / 失败诊断来源」属于修订本 ADR，不在插件或 UI 里私造。

## 新中立守卫

本 ADR 的边界是**机器可验**的，不靠评审自觉：

- `test/language-service-standard.test.mjs` 的 `NEUTRAL_TARGETS` 扩展到本批新增的通用层：`shared/src/run-failure.ts`；`runs/src/client/{launch-attempts,launch-failure-text,attempt-view}`；`runs/src/diagnostics/**`（`failure-overlay.ts` 由目录通配自动覆盖）；files 的 `diagnostics-store.ts` / `diagnostics-extension.ts` / `diagnostics-nav.ts` / `tabs/error-dot.tsx`。守卫另有「这些文件必须在目标清单里」与「目标数下限」断言，防止清单被静默缩小。
- 既有两种扫描原样生效：**禁词扫描**（核心/客户端通用模块不出现具体语言词）与**「不得按语言 id 分支」**（`languageId === 'java'` 一类形态）。
- 配套机器闸门：8 语字典键集一致（`locale`）、样式只走 `--dsw-*` 令牌（`css-namespace` / `design-tokens`）、图标走统一契约（`icons`）、`remote-parity` 覆盖 `RunFailure` / `StartRunResult` / `EditorDiagnostic.end`、假语言正向证明（`test/run-failure-fake-language.test.mjs`：注册假 `RunContributor` 产出失败 → 同一套窗口 / 控制台 / 诊断，核心零语言分支）。
- **票 08 收口**：`RunFailure` 的日志尾 / `message` / 旧 `reason` 在宿主失败出口统一截断 + 脱敏（复用 `language-service/redact.ts`，见「启动失败」词条）；诊断校验与路径归一收进 shared 一个纯函数；「argv → 可复制命令」收进 `shared/command-line` 一个 helper；零生产读者的 `LaunchOutcome` 结果记录模块删除（启动尝试已是唯一结果载体）。

## 与既有 ADR 的关系

- **ADR-0010（底部六窗 + 控制台槽位）**：不变。启动尝试不是运行实例、不产生 `RunRecord`；失败控制台复用同一槽位缓冲（合成 owner `attempt:<slotKey>`，真实实例首帧到达后由既有 owner 对账自动清空尝试行）。
- **ADR-0011（窗口归属）**：不变。尝试与实例共用 `routeRunWindow()`；本 ADR 只是把「失败也必须走这张表」落实到客户端，并删掉服务窗的兜底路径。
- **ADR-0023（通用语言服务标准）**：**只增补一个诊断来源，不改标准**。`languageServiceDiagnostics` 从「LSP push + 外部检查」扩为「LSP push + 启动失败 overlay + 外部检查」；来源不算语言插件、不新增端点、不动能力位 / 状态机 / 失败码。编辑器内联诊断是该端点的又一个消费者。详见 ADR-0023 的 2026-12-08 增补段。
- **ADR-0024（语言/运行时/构建工具分类）**：本 ADR 的失败契约、overlay、编辑器诊断都是语言中立的；javac 解析留在 `lang-java`，构建工具只填中立的 `CompileResult` 事实，运行时插件（Node/Python）同样走这套机制。
- **ADR-0018 / ADR-0020（运行贡献与构建工具分层）**：`CompileResult` 是构建工具→语言插件的既有中立接缝；本 ADR 在它上面加 `diagnostics` / `command`，让失败诊断与可复制命令不需要语言插件认识构建工具。

## Considered Options

- **失败时造一条伪 `RunRecord` 塞进运行窗**：能复用现有视图，但违反「实例 = 进程组」，会污染历史 / 落盘 / 远程契约，且编译失败根本没有进程可代表。
- **让每个语言插件注册外部诊断 provider，把编译错误搬运进 Problems**：每个插件都要理解刷新语义，外部检查面被滥用成失败搬运工，且失败诊断本来就在 `RunFailure` 里；与「插件只产数据」冲突。
- **为失败诊断新增端点 / 给 `RunRecord` 加字段**：需要两端升级与数据迁移，违背契约冻结；overlay 的内存态足够表达「最近一次失败」。
- **四个窗口各写一套失败视图 / 按语言各写一套**：四个窗口必然漂移，语言分支会重新进入核心与外壳。
- **继续落服务窗 + 全局红字并优化排版**：窗口归属仍是错的；用户要的是「在我点的地方看到失败」，而不是「去另一个窗口找红字」。
- **只给 `LaunchOutcome` 加字段、不引入尝试对象**：结果记录无法表达「请求已发出、仍未有实例」的中间态，页签/正在启动无法立即出现。

## Consequences

- 新增/改动的核心落点：`shared/src/run-failure.ts`、`shared/src/build-tool.ts`；`runs` 的 `client/launch-attempts.ts`、`client/launch-failure-text.ts`、`client/attempt-view.tsx`、`client/session-view-model.ts`、`client/run-launch.ts`、`diagnostics/failure-overlay.ts`、`service.ts` 的 `refusedLaunch` / overlay 接线、`launch/build.ts`；`files` 的 `editor/diagnostics-store.ts`、`editor/diagnostics-extension.ts`、`editor/diagnostics-nav.ts`、`tabs/error-dot.tsx`、`ProblemsPanel.tsx`；`lang-java` 的 `dev/javac-diagnostics.ts`、`dev/preparation.ts`。
- 兼容：全部加法式。旧插件只有 `reason` 时窗口 / 控制台行为正确、phase 不空；旧客户端不读新字段时行为不变。`svc.launchFailed` 的**渲染**已删除，字典键保留一个版本避免旧客户端取键崩溃。
- 测试面：纯函数（`normalizeRunFailure`、`windowSessionsOf`、attempt 转换、javac 解析、诊断区间映射、三路合并去重）+ SSR 失败页签 / 失败条 / 控制台正文 + 假语言正向证明 + 中立守卫 + remote-parity。
- **人工闸门仍未做**：本环境没有运行中的应用实例，失败控制台 / 编辑器波浪线与 hover / 徽标与 F2 手感只到纯函数、SSR 与真机 jdtls 冒烟层面；真机走查清单见 `.scratch/run-failure-and-diagnostics/spec.md` §6。
- 已知取舍（详见各票 Comments）：Problems 点击定位仍是行级（既有 `openAt` 语义）；Maven 编译失败没有可复制命令块（只解析 Gradle 形状）；dev 分支的启动前任务仍走 `DevLoop` 内部编译（与 spawn 分支共用同一 `compileBeforeLaunch` / `compileRunFailureOf`，深度统一另立票）；「打开问题」按钮目前只打开开发面板（壳没有跨 bundle 聚焦 Problems 页的入口）。
- 变更门槛：新增失败阶段 / 核心码、或新增失败诊断来源，须先修订本 ADR 与 ADR-0023 的增补段。
