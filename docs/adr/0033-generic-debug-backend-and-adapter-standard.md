# 通用调试后端与调试适配器标准

> **状态注记（2026-12-30，文档清理加注）**：v1 调试注册面已由
> [ADR-0035](0035-language-platform-v2.md)、
> [ADR-0036](0036-debug-adapter-in-process-backend.md) 取代；`DebugBackend`
> 端口与九项能力词表仍沿用。正文保留不改。

2026-12-10 决定：把当前只服务 JDI 的「调试」提升为**核心通用调试会话 + 语言插件调试适配器**的标准注册面。核心拥有会话状态机、断点注册表、事件流、快照模型与调试后端端口；语言插件只回答「这门语言能不能调试、适配器与目标怎么起、支持哪些能力」。Java（JDI）是第一个适配器；Python（debugpy）、Go（dlv）等后续语言只新增适配器，不改核心与外壳。

## 为什么

- **0.8 的调试是「一套 Java 实现 + 一个通用外壳」，不是标准。** 12 个 `debug*` 端点、`DebugState` 快照、事件流、宿主断点注册表、编辑器两种行装饰、客户端按会话键的 store 都已经与语言无关，是现成资产；但后端没有接口，只有 `JdiSession` 一个类：`DebugSession` 直接持有它，attach 参数是 `{port, java, modules}`（`packages/dsh-devtools-runs/src/debug/session.ts`），断点靠 `classNameForSource()` 读源码里的 `package` 声明反推类名。
- **第二门语言接不进来。** debugpy、Node inspector、dlv、java-debug 都出 DAP；在现有结构里接它们，只能在 `runs` 内再加一个 `XxxSession`、再抄一遍类名映射与事件循环 —— 与 [ADR-0023](0023-generic-language-service-standard.md) 第 5 条明确反对的方向相同。
- **「能不能调试」这个事实被复制进了编辑器包。** `packages/dsh-devtools-files/src/client/editor/local-syntax.ts` 的 `debuggable` 只有 `.java` 为 `true`，行号点击靠它放行（`debug.ts` 的 `toggleBreakpointAt`）。files 包因此知道调试策略；这与语言服务「编辑器只依赖语言 id + 能力位 + provider」是同一类耦合。
- **热替换和调试焊在一条连接上。** `DebugSession.redefineClasses()` 是 JDI 的连接复用通道（JDWP 单连接），接缝被"类热替换"这个 JVM 能力占用；别的语言没有 `redefineClasses`，这条边必须显式化。
- **词表也是 Java 的。** `GLOSSARY.md` 的「调试」定义成"以 JDWP 挂起启动 JVM"；`DevState.jdwpPort`、`DebugBreakpoint.className`、`DebugFrame.className` 把 JDWP 与类名写进了共享契约。

## 决定

1. **核心拥有通用调试会话**：状态机（`detached → attaching → running ⇄ paused → exited`）、快照模型、事件流、断点注册表（先记录、attach 时统一装、静音、已验证/未生效回报）、命令超时与取消。这些能力与语言无关，保留现有实现与端点名。
2. **核心拥有通用调试后端端口 `DebugBackend`**：`onEvent` / `setBreakpoint` / `clearBreakpoint` / `clearAllBreakpoints` / `resume` / `pause` / `step` / `threads` / `frames` / `variables` / `evaluate` / `selectThread` / `dispose`。端口是**我们自己的接口**；DAP 只是它的一个传输实现（`DebugProtocolBackend`），不是标准本身。
3. **语言插件注册 `DebugAdapterDefinition`**（固定标准，后续语言不得绕开）：
   - `id` 与它能调试的 `languageIds`；
   - `resolveAdapter(context)`：适配器怎么起（命令、参数、env），不可用时返回 `undefined` 而不是抛；
   - `launch` / `attach`：目标进程怎么以调试方式启动，或连哪个端点；
   - `inspect(context)`：运行时在哪、版本、缺什么可读动作；
   - `install`：可选安装计划，策略与 [ADR-0027](0027-language-service-auto-install.md) 同口径；
   - `capabilities`：声明能力位，握手后只许收窄、不许扩。
4. **固定能力矩阵（v1）**：`attach` / `launch` / `conditionalBreakpoints` / `hitCondition` / `logPoints` / `evaluate` / `setVariable` / `exceptionBreakpoints` / `hotSwap`。未声明 = 入口不出现、请求返回「不支持」，不返回空结果（与语言服务同一原则）。
5. **固定断点身份**：`{ path, line, column?, condition?, hitCondition?, logMessage? }`；后端回报 `verified` / `message`。共享契约里**不得出现** `className` —— Java 的「类名 + 行号」是适配器私有的位置标识（不透明 `location`），DAP 的 `Breakpoint.verified` 与现有 `applied` 语义同构。
6. **固定事件与暂停语义**：事件三件套 `paused(reason)` / `resumed` / `exit(reason)`；暂停必须带可解析的源码位置，解析不到要显式说明（现有 `message` 语义保留）。`suspend=y` 那种「attach 后先观察再放行」的补偿属于适配器内部（DAP 用 `configurationDone` 表达同一件事），不写进核心状态机。
7. **调试目标由运行实例声明**：`DevState.jdwpPort` 换成通用的 `debugEndpoint`（transport + host/port 或 stdio 句柄）；核心不再读任何 JDWP 字段。
8. **会话身份按运行实例，不按工作区**：一个工作区可以同时调试多个实例（例如 Java 与 Python）。断点注册表仍按工作区（断点是用户资产），「装给哪个会话」显式。
9. **热替换不属于调试标准**：`hotSwap` 是 dev loop 的能力，调试会话只声明 `connectionSharing`（独占 / 可复用）。JVM 的 `redefineClasses` 从调试端口退场，改为共享句柄上的能力。
10. **外壳不认语言**：编辑器「这个文件能不能打断点」由宿主回答（`debuggable(path)`），files 包删除 `debuggable` 与 `looksExecutable`；「这一行可执行吗」由后端的 `verified` 回答（Python 的多行语句、装饰器让前端启发式必错）。
11. **可观测性与生命周期固定**：每会话日志环、命令超时、取消、**适配器进程必须被收养并杀死**（JDI 桥孤儿进程出过真机事故）、调试端口只绑回环、失败码稳定可本地化。
12. **扩展守卫**：`test/debug-adapter-standard.test.mjs` 用假适配器 + 假目标证明「加语言只加适配器」；根守卫钉住 `runs/src/debug/` 的通用模块不出现语言词（精确豁免名单，只许变少）。

## Considered Options

- **继续在核心加语言分支**：每门语言一个 `XxxSession`，短期最快；但核心、端点、编辑器都要跟着改，且第二门语言就要抄一遍生命周期。
- **强制 DAP（Java 也换 java-debug）**：终局最统一，但等于重做最脆弱的部分 —— `suspend=y` auto-attach 竞态、共享 JDWP 的热替换、类名→源码映射、类文件与源码不一致的 `applied: false`；且 java-debug 要拖整包 Eclipse JDT（`jdi-tool.ts` 头部已记录过这个判断，约 200MB）。风险与收益不成比例。
- **每语言自带调试客户端**：生命周期、事件、状态、UI 适配各写一遍，编辑器要认识多套 API。
- **自有端口 + DAP 作为第一个传输实现（选定）**：标准锁在我们的接口上；JDI 作为第二个适配器原地保留，正好证明这个接缝是真的（一个适配器是假接缝，两个才是真接缝）。

## Consequences

- 新增：`shared` 的调试适配器契约（定义 / 能力位 / 目标端点，无语言词）、`runs` 的通用后端端口与 DAP 传输、`files` 的 `debuggable` 改为向宿主查询、`lang-java` 的适配器注册、`lang-python` 的 debugpy 适配器。
- 客户端基本不动：`DebugState` 快照、调试窗、编辑器两种行装饰、按会话键的 store 都是中立资产，继续复用。
- 现有 Java 行为（`suspend=y` 自动 attach、共享连接热替换、类名→源码、未生效断点回报）由 JDI 适配器原地保留，不在迁移期冒险。
- 加语言从「改核心」变成「写适配器 + 声明能力位 + 假适配器验收」，与语言服务的门槛一致。

## 迁移顺序（expand–contract）

| 阶段 | 内容 | 行为变化 |
| --- | --- | --- |
| P0 | 抽 `DebugBackend` 端口，`JdiBackend` 成为唯一实现；`classNameForSource`、源码映射、类名缓存搬进适配器；`DebugSession` 不再 import JDI | 零变化 |
| P1 | 能力由宿主解析（ADR-0014 同款）；`debuggable` 从 files 移到宿主；`DebugBreakpoint.className` → 不透明 `location`；`DevState.jdwpPort` → `debugEndpoint` | UI 无感 |
| P2 | DAP 客户端 + 假适配器验收 + 守卫测试；JDI 适配器走同一端口 | 零变化（回归为主） |
| P3 | `lang-python` 接 debugpy：断点、变量、求值、attach/launch | 新增能力 |
| P4（不做） | Java 迁 java-debug DAP | 明确不做，见文末修订记录 |

P0 已随本 ADR 落地（同一提交）：`DebugSession` 不再 import 任何 JDI 类型，`JdiBackend`
是唯一实现，行为零变化；断点、热替换、暂停事件三条路径的回归测试保持绿。

## 风险与缓解

- **JDWP `suspend=y` 的 attach→resume 竞态**（现有 `waitForPause` 补偿）：属于 JDI 适配器内部；DAP 用 `configurationDone` 表达。ADR 写清楚语义，Java 迁移时不必重新发明。
- **共享连接热替换**：JDWP 单连接，调试会话独占。P0 保留 `hotSwap` 端口成员；P4 才迁移，迁移前不允许第二个语言假设它存在。
- **前端启发式 `looksExecutable`**：在 Python 上不成立，归后端的 `verified`。
- **桥进程孤儿**：适配器进程由核心收养并在会话 `dispose` 时杀死（已有事故记录）。
- **多会话迁移**：`root → 会话` 改成 `实例 → 会话` 会动宿主与端点参数；客户端已按 `sessionId` 索引，改动集中在宿主。
- **语言词债务**：`shared/dev.ts` 的 `jdwpPort`、`DebugFrame.className` 在 P1 清除；P0 不动它们，守卫名单在 P1 才收紧。

## 修订门槛

能力位、端点名、断点身份、事件三件套属于本标准语义，变更需 ADR 修订；适配器私有能力不得绕过端口私加旁路。新增调试后端（DAP 之外）必须复用 `DebugBackend` 端口，不得在 `runs` 内引入第二套会话模型。

## 修订记录（2026-12-10，落地范围）

落地 spec 见 `.scratch/debug-adapter-standard/spec.md`。两条范围修订，其余不动：

1. **P4（Java 迁 java-debug DAP）明确不做**，不再写作「可选」。理由：迁移要把 `suspend=y` attach 竞态、共享 JDWP 热替换、类名→源码映射三块重新证明一遍，还要多背 jdtls + 适配器 jar 的进程与版本耦合，用户可见收益接近零。Java 按本标准接入的含义就是「作为内置适配器实现 `DebugBackend`」，这一点 P0 已达成。
2. **多会话（一个工作区同时调多个实例）** 推迟到出现真实并行需求时再做；本阶段保持「一工作区一会话」，避免为它提前动端点参数与客户端键控。

## 修订记录（2026-12-10，实现落地差异）

票 01–06 落地后与正文有以下差异。正文（决定 / 迁移顺序 / Consequences）保留历史原文，**以下为有效口径**，字段名与能力位以
`packages/dsh-devtools-shared/src/language.ts` 与 `packages/dsh-devtools-runs/src/debug/` 为准：

1. **`DebugAdapterDefinition` 没有独立的 `launch` / `attach` 钩子**（正文第 3 条）。实际形状是 `id`、`languageIds`、
   `capabilities` 加三个钩子：`resolveAdapter`（外部 DAP，返回 `DebugAdapterLocation`）与 `createBackend`（同进程内置后端，
   返回 `DebugBackendLike`）**二选一**，外加 `inspect`、`install`（v1 只展示）。「目标怎么以调试方式启动」归运行贡献：
   `RunTypeRegistration.debuggable` 让「调试」动作出现，`resolveArgv` 在 `mode: 'debug'` 时拼挂起启动 argv，宿主选端口并写
   `DevState.debugEndpoint`。`launch` / `attach` 保留为能力位，`DebugAdapterResolveContext.mode` 表达本次是 launch 还是
   attach；v1 打开 DAP 会话固定按 attach 语义（目标先监听，`--wait-for-client` / `suspend=y`）。
2. **`DebugEndpoint` 没有「stdio 句柄」**（正文第 7 条）。实际是 `{ transport: 'tcp' | 'stdio'; host?: string; port?: number }`；
   stdio 形态由适配器 `DebugAdapterLocation` 的 `command` / `args` / `env` 表达，核心 spawn 并收养进程、只连回环。`DevState.jdwpPort`
   已删除，全部改为 `debugEndpoint`（Java dev loop 填 `{ transport: 'tcp', host: '127.0.0.1', port }`）。
3. **断点身份字段名是 `target`，不是 `location`**（正文第 5 条 / 迁移表 P1）。`DebugBreakpoint.className` 已删除，改可选不透明
   `target?: string`；`location` 只是 `DebugBackend.setBreakpoint` 的回报字段，`DebugSession` 把它回填进 `target`。正文第 5 条列出的
   `column?` / `condition?` / `hitCondition?` / `logMessage?` 在 v1 断点契约里**没有**：条件断点 / 日志点只有能力位，字段与界面另开票。
   `DebugFrame.className` / `method` 仍是 Java 形状的字段名（spec 记录的已知债务，本批次未清理）。
4. **`applied` 保留原名，`verified` 是 DAP 侧口径**（正文第 5 条）。DAP 的 `Breakpoint.verified` 映射到快照的 `applied`
   （true = 目标确认装上），`message` 映射到 `error`；快照字段不改名（客户端、编辑器装饰、断点列表都读 `applied`）。
5. **能力位只做到声明与注册校验，未做宿主逐项门控**（正文第 4 条）。九项能力位在注册时强制齐全、可查询；DAP 后端只消费
   `exceptionBreakpoints`，其余入口尚未按位隐藏 / 拒绝（求值被后端拒绝时核心原样报错，不吞成空结果）。Python 因此声明
   `attach` / `launch` / `evaluate` 为真、其余为假；Java 内置 JDI 声明 `attach` / `evaluate` / `hotSwap` 为真、`launch` 为假。
   完整门控需要改核心，另开票。
6. **`connectionSharing` 没有落地**（正文第 9 条）。调试会话没有 `connectionSharing` 字段；热替换仍是 `DebugBackend.hotSwap?`
   （可选，JDI 提供）加九能力位里的 `hotSwap`。dev loop 共享 JDWP 连接的行为未变。
7. **内置 Java 适配器注册在 `runs`，不在 `lang-java`**（Consequences）。`runs/src/debug/java-adapter.ts` 用 `createBackend` 接现有
   `JdiBackend`，需要宿主提供的端点、模块目录与按工作区解析的 `java`；`lang-java` 只负责 dev loop 填端点。
   `DebugAdapterResolveContext.modules` 是落地新增的加法字段（内置后端反查「类名 → 源码」，外部 DAP 可忽略）。
8. **`install` / `inspect` 的 v1 边界**：`install` 只给 `{ label, argv }`、核心不执行（安装策略与 ADR-0027 同口径按「给出可复制命令」
   落地）；宿主尚未消费 `inspect`（缺 debugpy 时由 debug 启动拒绝文案带完整安装命令）。自动安装留给后续票据。
9. **落盘兼容**：store schema 只认 `debugEndpoint`，旧记录里的 `jdwpPort` 会被过滤。升级瞬间仍在运行的旧 dev run 会失去调试端点
   （热更新恢复仍按 pid 保留状态，打开调试会说「没有调试目标」），重启 run 即恢复；需要平滑升级时另做一次读迁移。
10. **守卫豁免名单**：`test/debug-adapter-standard.test.mjs` 的精确豁免只有 `runs/src/debug/java-adapter.ts` 与
    `runs/src/debug/jdi-backend.ts`，名单只许变少；`jdi-tool.ts` / `shared-redefine.ts` 不在票 05 的扫描范围内（票据已记录，
    后续清理）。
11. **真机闸门**：Java 回归与 Python 真机调试仍是人工闸门（自动化只到假适配器 + 假后端 / 假 DAP + 端点接线）；本机未安装
    debugpy，真 debugpy 冒烟按设计 env-gated skip。两条人工闸门通过前，本 ADR 的 P1–P3 视为「自动化已落地、用户可用待确认」。
12. **DAP 没有 `cancel` 请求**（正文第 1 条「命令超时与取消」）：每请求 10s 超时后放弃并忽略迟到响应；客户端目前没有取消调试
    请求的入口。端点名与会话行为不变，取消留给后续票据。
13. **Node 适配器注册在 `runtime-node`，不在 `lang-node`**（票 13）。`lang-node` 自 0.8 起只是 re-export 的 deprecated
    薄壳（0.9 删除，明令不得新增本地代码），票 12 的 `CdpBackend` 也已落在 `dsh-devtools-runtime-node/src/debug/`；接线因此是
    `runtime-node` 里的 `node-adapter.ts`：`createBackend` 接 `CdpBackend.connect`，以 `ctx.devtoolsLanguages.register({ id:
    'node-debugger', debug: … })` 登记，`languageIds: ['javascript']` 且**不认领扩展名**（`.js` 的文件语言仍归
    `lang-typescript`，编辑器闸门按扩展名路由后自然选中它）。运行侧由同一包的 `node` 运行类型声明 `debuggable: true`，
    `resolveArgv` 在 `mode: 'debug'` 时把 `--inspect-brk=127.0.0.1:<宿主端口>` 插在 runtime 之后。这是已知的「运行时包持有语言
    调试能力」债务（与第 7 条内置 Java 适配器注册在 `runs` 同类）；0.9 删除薄壳时再评估把适配器搬到真正的语言包。
14. **浏览器调试目标（票 15，加法扩展）**：调试目标新增一类 `browser`，标准扩展三处：
    `DebugAdapterDefinition.target?: 'process' | 'browser'`（缺省 `'process'`）、`DebugAdapterResolveContext.url?`
    （浏览器页面地址；进程目标不填）、`RunTypeRegistration.debugTarget?: 'process' | 'browser'`（缺省 `'process'`）。
    语义：`browser` 目标的运行配置照常走 spawn 路径（`vue-dev` = 用户配置的 `npm run dev` 之类），宿主**不**选
    JDWP / inspector 端口、不写 `debugEndpoint`，只登记 `{ kind: 'browser', url }`（与 spawn 目标共用一张表，一工作区一目标）。
    页面地址只认运行配置的 `port.expected` → `http://localhost:<port>`；没有端口时启动前明确拒绝（**不**从 argv / 日志猜）。
    `openDebugSession` 对浏览器目标只给 `createBackend` 上下文 `{ root, platform, mode, url }`（无 endpoint / modules）；
    浏览器适配器必须自己启动 / 发现页面并交回 `DebugBackend`（票 14 的 `connectBrowser` 是内置实现），只声明
    `resolveAdapter` 的适配器在浏览器目标上给可读的「需要后端工厂」错误。目标种类与适配器 `target` 不匹配时也是可读错误。
    另加 `RunTypeRegistration.argvAtLaunch?: boolean`：通用 `command` 策略不认识具体模板（`vue-dev` 既不是
    `source` 也不是 dev loop），由模板自己声明晚绑定；宿主在 `resolveLaunchCommand` / 配置能力 / 保存前校验三处与
    `LaunchViaRegistration.argvAtLaunch` 同等对待（空 argv 合法，启动时由 `resolveArgv` 给命令或可读失败）。
15. **Vue 适配器落在 `lang-vue`，依赖 `runtime-node`**（票 15）：`lang-vue` 注册 `vue-dev` 运行模板与
    `{ id: 'vue-debugger', languageId: 'vue', debug: { target: 'browser', createBackend → connectBrowser } }`；
    Chrome 远程调试端口由适配器用 `node:net` 绑 0 端口选（语言插件不能 import `runs` 的 `findFreePort`）。
    页面可达性由适配器在 `createBackend` 里先等（默认 30s；`connectBrowser` 只有一次页面发现机会）。
    Chrome 查找沿用票 14 的 `findBrowserExecutable`（`VUE_BROWSER_PATH` 可覆盖）；票面提到的 `vue.browserPath` 设置项
    **未落地**（需要核心设置目录新增键），当前只有环境变量。真机闸门（Vite + Vue 样例、`.vue` `<script setup>` 断点、
    单步 / 变量）由 Lead 复核，自动化只到假适配器 + 假 `connectBrowser`。
