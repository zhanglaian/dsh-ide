# 完整语言接入蓝图：对标 Java 当前状态（Language Platform v2）

> 适用版本：仓库当前 `main` 的 Language Platform v2（`PLATFORM_VERSION = 2.0.0`，manifest schema 1，Feature Catalog v1）。
> 核对时间：2026-12-29。依据：`packages/languages/dsh-ide-lang-java/`、`packages/builds/dsh-ide-build-maven/`、`packages/builds/dsh-ide-build-gradle/` 与语言平台/运行域/调试域当前源码。
> 定位：这是**完整接入版**；[新增语言包指南](onboarding.md)覆盖从 manifest 到语言服务的最小完整闭环（Python 示例），本文覆盖到与 Java 现状同一集成深度的一整套能力：语言服务、构建与工具链、启动、测试、调试、热更新、客户端适配、真实验收与发布。
> 2026-12-29 增补：**Agent 工具面**（`/ide`、`ide-workflow` Skill、工作区事实上下文）与**第三方开发者通用接入要求**。Agent 见 §1.5，第三方说明见 §5。
>
> **给第三方开发者的阅读顺序**：§0 口径 → §1 工作拆解（定范围）→ §1.5 Agent（哪些自动生效 / 哪些是平台缺口）→ §2 开发顺序 → §3 调用链（怎么接）→ §5 第三方交付、权限与命名 → §6 DoD → 附录 A 契约速查。

![Java 级语言接入功能全景与协作关系](assets/full-integration/capability-map.png)

![开发顺序与依赖](assets/full-integration/development-order.png)

---

## 0. 先把“Java 级”说准

### 0.1 对标的是集成深度，不是照抄 JVM 专属功能

“达到 Java 的状态”指的是：**一个语言在一个工程里能被完整地编辑、编译、运行、测试、调试、重构，并且这些能力共享同一套项目/工具链/进程/UI/权限与验收体系**。不是要求新语言也产出 Spring Boot 模板、JDI 调试后端或 JVM 热替换；这些是 Java 生态的对应实现。若新语言有等价生态（例如 C# 的 MSBuild、Rust 的 Cargo、Go 的 go tool/dlv），就按同一模板接入。

同时要清楚：**Java 不是“角色最全”的语言**。Python 有 11 个 provider（ruff formatter/linter、knowledge、native type hierarchy 等），TypeScript/Vue 有独立的 native-semantic 层级回退；Java 的完整度主要体现在构建、运行、测试、调试、热更新和客户端体验的端到端深度。新语言应以 Java 的**深度与验收标准**为基线，按生态决定是否增加 Python/TS/Vue 式的增强项。

### 0.2 Java 现在实际接入了什么（源码核对）

| 包 | 角色 | 实际内容 |
| --- | --- | --- |
| `dsh-ide-lang-java` | 语言包 | 5 个 provider：`jdtls`（language-server）、`jdi`（debug-adapter）、`locator`（debug-locator）、`run`（run）、`test`（test）；客户端半：编辑器贡献、运行锚点 detector、项目配置分组、8 语言字典；`enabled`/`installPolicy`/`binary.*`/`jdkPath`/`maxHeapMb` 设置 Schema；jdtls + Temurin JDK 21 受管产物 |
| `dsh-ide-build-maven` | 构建包 | 3 个 provider：`build`（detect/projectModel/classpath/compile）、`toolchain`（resolve/inspect/install）、`run`（templates/resolveArgv）；运行域 `maven-goal` + `maven` 执行策略；Maven 工具窗；Java 项目配置分组（JDK + Maven） |
| `dsh-ide-build-gradle` | 构建包 | 3 个 provider：`build`、`toolchain`、`run`；Gradle 工具窗（任务/依赖/重载/离线/守护进程/执行）；Java 项目配置分组（JDK + Gradle）；运行经核心运行队列 |
| 平台基础包 | 内核/外壳 | LSP 会话引擎、Feature Resolver、WorkspaceEdit、权限端口、语言中心/设置/受管产物安装器、运行队列/实例/端口、调试会话与调试 UI、测试 gutter、问题面板、安全删除、本地历史、编辑器、Git、终端等 |

**逐域现状（也就是新语言要对标的检查项）：**

- **语言智能**：`jdtls` 经 v2 language-server provider 启动；manifest 声明 **18 个 feature**（即下文“Java 基线”，Feature Catalog 全集为 26 项）：`definition`、`declaration`、`typeDefinition`、`references`、`implementation`、`hover`、`completion`、`documentSymbols`、`workspaceSymbols`、`diagnostics`、`rename`、`codeActions`，以及 `callHierarchyPrepare/IncomingCalls/OutgoingCalls` 和 `typeHierarchyPrepare/Supertypes/Subtypes`。**未声明** `signatureHelp`、`formatting`、`rangeFormatting`、`documentHighlight`、`foldingRange`、`selectionRange`、`semanticTokens`、`inlayHints`。
  重构通过 jdtls 的 `codeActions` 提供 `refactor.extract.variable`、`refactor.extract.function`、`refactor.inline`；`refactor.change.signature` 是两步私有协议，由包内的 `LanguageServerOperation` 声明并经通用表单执行（可编辑异常列表）。只读类源码通过 `documentProtocols`（`jdt://`）和 `sourceRoots` 提供；产物由受管安装器安装 jdtls 与 Temurin JDK 21。
- **构建与工具链**：Maven 与 Gradle 各自独立成包，和语言包解耦。`build` provider 提供项目模型、classpath、编译，并通过 `lspSettings` 把 `settings.xml` / Java target 等注入语言服务；`toolchain` provider 按“项目配置 → 项目 wrapper → 全局设置 → 受管安装”解析，不扫系统 PATH（Maven 不读 `MAVEN_HOME`/`M2_HOME`，Gradle 只接受 8.x 并校验 SHA-256）；构建工具窗提供模块/任务/依赖树、刷新、执行与输出。Maven/Gradle 包权限为 `project.read`、`process.exec`、`network`。
- **运行**：`java#run` 用 `RunProvider` 提供 `templates`、`prepare`、`resolveArgv`；运行域注册运行类型 `spring-boot`、`java-application`，执行策略 `java`（`java -cp`，dev 模式），开发循环 `jvm`；`prepare` 经宿主注入的 build 端口在启动前编译；`java-application` 支持单文件 `via: 'source'` 的快速启动与调试（`resolveArgv` 接收 `mode: 'debug'` + `debugPort`）；gutter 锚点识别 `main` 与 `@SpringBootApplication`，宿主 `devtoolsRunAnchors` 与客户端 detector 共用同一纯扫描函数，`want: 'java'` 与客户端 `kind: 'java'` 一致；项目配置分组由客户端注册。Maven/Gradle 还各自提供构建任务运行模板（`maven-goal`、Gradle 任务）。
- **测试**：`java#test` 实现 `discover` / `run` / `rerunFailed`。`discover` 只静态扫描 `src/test/java` 中的 JUnit 5 / JUnit 4 注解与 import，不执行构建；`run` 经宿主 `ExecutionPort` 调 Maven Surefire 或 Gradle `test`，按 `-Dtest=<FQCN>[#method]` / `--tests <FQCN>.<method>` 选择；解析 `target/surefire-reports/TEST-*.xml` / `build/test-results/test/TEST-*.xml`，映射参数化/重复/动态用例，支持失败重跑、超时/取消、`buildTool`/`offline`/`extraArgs`/`jdkPath` 设置。单测失败只落 `results[].status='failed'`，工具级失败走 `failure`/`ProviderError`。测试设置与脚本在包内 `settings/test.schema.json` 与 `src/v2/test-provider.ts`。
- **调试与热更新**：`java#jdi` 是**同进程 JDI 后端**（只实现 `createBackend`，不提供外部 DAP `resolveAdapter`），`targetKinds: ['process']`，manifest 声明能力为 `attach`、`evaluate`、`hotSwap`；后端工厂由 `dsh-ide-runs` 以 `devtoolsJvmDebugBackend` 服务提供，语言包入口每次创建时懒取，不能 import runs。`java#locator` 把 `run-config` / `build-task` / `test-item` 映射为带 `prelaunch` 的 `debug` 场景；启动/附加需要 TCP JDWP 端点，由 run provider 在调试模式注入或 `--jdwp-port` 指定。**热更新循环**（`jvm` DevLoop）整套在语言包 `src/dev/`：watcher、按需编译、argfile、JDWP attach、类重定义（hot swap）与失败重启；它要求平台运行域/JDI 后端支持，是长周期高投入项。
- **客户端与交付**：客户端编辑器语言贡献（语法、编辑元数据、片段内联到客户端模块）、运行锚点 detector、项目配置分组、8 语言字典；插件卡片 8 份 `locale/*.json`、中英 README、图标、settings Schema、`files`/`exports`；测试包含 `test/v2.test.mjs`、provider 单测、dev loop/prepare/artifact/editor/anchors 等，以及 env 门控的真实测试 `real-v2-jdtls.test.mjs`、`real-v2-jdtls-refactor.test.mjs`、`real-v2-jdi.test.mjs`、`v2.test.mjs` 中的真实 JUnit（`DSH_REAL_JAVA_TESTS=1` 等）。

### 0.3 平台已提供，不需要你为每种语言重写

- **语言侧**：manifest 校验/版本协商/对账、Feature Resolver、语言/Provider 注册与选择、LSP 会话与 JSON-RPC、初始化握手与能力收窄、文档 overlay、取消/超时/日志、设置合并与按根隔离、语言中心 UI、受管产物下载/校验/锁/进度/原子落位、WorkspaceEdit 事务、外部只读文档端点、权限端口裁剪、Agent 的 `language_knowledge_query`。
- **运行/调试/测试侧**：运行配置面板与队列、进程/日志/端口、停止/重跑、`run_*` Agent 工具、调试会话管理、断点持久化、Watch、步进/变量 UI、测试 gutter 与状态显示、问题面板、安全删除（依赖 `references` feature）、本地历史。
- **编辑器/工作区**：CodeMirror、文件树、全局搜索、预览、Git、终端、工具窗槽位、项目配置弹窗框架；部分功能必须由你声明对应 provider/feature 才会亮起（如测试项来自 `TestProvider.discover`；重构菜单来自 `codeActions`/operations；格式化来自 `formatting`）。

> 结论：**不要把这些内核能力重写进语言包**。你的工作集中在“声明 + provider 业务实现 + 客户端贡献 + 测试/文档/发布”。

---

## 1. 新语言工作拆解（WBS）

图例：**M = 完整接入必须**；**J = Java 已有，默认应做，可按语言生态/阶段裁剪并登记差距**；**E = 增强项，Java 暂无，可选**。  
规模：S 小（单模块、可快速验证）· M 中（1–2 模块 + 真实联调）· L 大（跨模块 + 协议/报告适配）· XL 很大（独立子系统/大量 UI/平台扩展）。估算前提：**已有一个可用的上游 LSP / 调试器 / 测试运行器**；若需要自研 LSP、调试器或平台后端，按 XL 另计。

### A. 选型与范围（P0）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| A1 | 盘点目标语言生态：语言服务器、构建系统、测试框架、调试器/DAP、热更新、格式化/lint、依赖/运行时版本 | 选型表：每个工具的版本、许可、平台/架构矩阵、自动安装来源与 SHA-256、离线可用性 | — | S · M |
| A2 | 对照本文 §0.2 的 Java 基线逐项标记：做 / 缓 / 不做（写理由） | 一页“语言接入范围表 + 差距清单”；明确哪些差距不影响核心闭环 | A1 | S · M |
| A3 | 决定包拆分与平台改造判断 | `lang-*` 必做；每个构建系统一个 `build-*`；跨语言运行时可拆 `runtime-*`；如需要进程内调试后端/新角色，先写 ADR | A1 | S · M |

### B. 语言包骨架、身份、编辑器（P1）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| B1 | DSH 插件包骨架 | `package.json`（`type: module`、`dsh.bundle.patch`、有客户端时 `dsh.client`、`files`/`exports`）、`cordis.patch.yml`、TS/构建配置、`icon.svg` | A3 | S · M |
| B2 | `dsh-pack.json`（schema v1）+ TS 常量 + 对账 | `languages`（id/name/extensions）、`editor`、providers（role/scope/languages/features 或 capabilities/availability/priority/targetKinds/settingsSchema）、顶层 `permissions`；测试深度比较 JSON 与 TS 常量 | B1 | S–M · M |
| B3 | 宿主入口注册 | `ctx.inject(['devtoolsLanguagePlatform'])` 内按 manifest → language → providers 注册；失败逆序回滚；`scope.effect` 幂等释放；用平台调用可选注入；按需静态 `inject = ['devtoolsRunDomain','devtoolsRunAnchors']` | B1/B2 | S–M · M |
| B4 | 编辑器语言贡献（客户端半） | `.ext` 语言描述符；`EditorLanguageContribution`：`editing`（注释/括号/缩进/tab）、`syntax.load` 懒加载、`snippets`、`structure` 可选；片段内联并通过 `registerSnippetDefinitions` 注册；客户端构建产物进 `client/` | B1 | M · M |
| B5 | 注册与编辑器的契约测试 | fake registry/manifest 校验/对账测试；语言服务 provider 最小测试；`test/v2.test.mjs` 风格；确认包在真实 DSH 里可装可卸载 | B2–B4 | S · M |

### C. 语言服务（P2 + P2b）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| C1 | 选择并接入 LSP 服务器；实现 `language-server` 的 `resolveServer` | 启动规格：`command`/`args`/`env`/`cwd`/`initializationOptions`/`settings`/`languageIdMap`/`transport`（通常 stdio）；`enabled=false` 时返回 undefined；不自己 spawn | B2/B3 | M · M |
| C2 | 受管产物与安装 | `LanguageServerArtifact`（role `server`/`runtime`）、`auto.kind: managed/discover`、`install` 规格（url/package/sha256/版本）、纯 `inspect`；跨平台精确 pin；语言中心自动出现安装/进度/取消/重试；`installPolicy: auto/manual`；自定义路径不触发下载 | C1 | M · M |
| C3 | 设置 Schema 与根感知 | `settingsSchema`（至少 `enabled`、`installPolicy`、`binary.path`、`binary.arguments`、`binary.env`、运行时路径等）；默认 → 全局 → 项目按根合并；`settingsFor`/`inspect`/`recoverStartupFailure` 按需；保存后会话失效并懒启动 | C1/C2 | S–M · M |
| C4 | Java 基线 18 项 feature 的接入与验证 | 逐项在真实项目上验证；manifest 只声明已验证的；能力以 LSP 握手交集为准；诊断/重命名/代码动作走通用引擎；缺能力时返回 `unsupported` 而非空结果 | C1 | L · M |
| C5 | 生命周期、可观测性与失败自愈 | `inspect` 可读状态；启动失败时给出原因/日志；`recoverStartupFailure` 按需（如重启前清理）；语言中心状态/日志/重启与底部状态图标由平台渲染；安装/禁用/手动路径均有测试 | C2/C3 | S–M · M |
| C6 | 重构动作与自定义表单 | 先做 LSP 标准 `codeActions` 里的 `refactor.*`；若上游走私有命令（如 jdtls `refactor.change.signature`），用 `LanguageServerOperation` 声明白名单，输出由核心转 `WorkspaceEdit` | C4 | M · J |
| C7 | 调用/类型层次 | 首选 LSP 的 6 个 hierarchy feature；上游未实现时，用 `native-semantic` 做保守的本地解析回退（参考 Python/TS/Vue），不伪造外部符号 | C4 | M · J |
| C8 | 只读类源码 / 外部文档 / 源码根 | `documentProtocols` 声明虚拟 scheme 与取内容方法（含握手能力降级）；`sourceRoots` 给 JDK/依赖/工具链源码根；无此需求可省略 | C4/C2 | M · J |
| C9 | 语言增强项（非 Java 基线） | `signatureHelp`、`documentHighlight`、`foldingRange`、`selectionRange`、`semanticTokens`、`inlayHints`；`formatting`/`rangeFormatting`（LSP 或独立 `formatter`）；`linter`；`knowledge`（`docs`/`context`）；按上游能力逐项验证后声明 | C4 | M–L · E |

### D. 构建与工具链（P3，按语言生态）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| D1 | `build-*` 包骨架、manifest 与注册 | `role: build/toolchain/run`、`scope: workspace`、`capabilities`；按需声明最小权限（参考 Maven/Gradle：`project.read`/`process.exec`/`network`）；独立安装 | A3/B1 | S–M · M |
| D2 | 项目模型与构建单元 | `build.detect`、`build.projectModel`、`unitForFile`；多模块/嵌套工程；文件到最近模块；不能解析时给出可读状态；真实项目夹具 | D1 | L · M（有构建系统时） |
| D3 | classpath、编译与 `lspSettings` | `classpath`/`compile` 经 `ExecutionPort` 调构建工具；编译错误回传诊断；`lspSettings`（构建配置/目标/依赖信息）注入语言服务；**这是语言服务诊断/跳转完整性的软依赖** | D2 + C1 | L · M |
| D4 | 工具链解析、探测与安装 | `toolchain.resolve`/`inspect`/`install`；顺序：项目配置 → wrapper → 全局设置 → 受管安装（不扫系统 PATH）；运行 JDK/编译器/构建工具分属正确包；受管下载 pin 版本/SHA-256；设置 Schema | D1 | M–L · M |
| D5 | 构建任务运行贡献 | build 包提供 `RunProvider.templates/resolveArgv` 与运行域 `runTypes`/`vias`（参考 `maven-goal`/`maven`、Gradle 任务）；进入核心运行队列而非自己起进程 | D2–D4 | M · J（工具任务） |
| D6 | 构建工具窗 UI（Java 完整体验） | host Remote 服务 + 客户端槽位/面板：工程树/模块/任务/依赖、刷新（后台任务）、执行、输出、停止/守护进程等；这是最大的 UI 工作包，可后置，但不做就没有 Java 的“工具窗”体验 | D2–D5 + 工作台 | XL · J（体验） |
| D7 | 构建包客户端半与项目配置 | 项目配置分组补构建工具字段（如 JDK + Maven/Gradle）；客户端字典；构建相关设置；不放任平台分区以外的语言专属设置页 | D1 | S–M · M |
| D8 | 构建真实测试 | fake providers 契约测试 + 真实工具门控测试（编译/classpath/多模块/lspSettings）；记录命令与门控 | D2–D5 | M · M |

### E. 运行与启动（P4）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| E1 | `RunProvider` 实现 | `templates`、`prepare`、`resolveArgv`；启动前准备通过宿主注入的 `request.build` 端口编译；`resolveArgv` 返回完整 argv + cwd/env/display，失败给 `{ ok: false, reason, kind }`；支持运行/调试两种 `mode` 与 `debugPort` | B2/B3 + D3 | M · M |
| E2 | 运行领域注册 | `devtoolsRunDomain` 注册 runTypes（通用应用 + 主流框架模板）、vias（如 dev/build-tool 模式）、devLoops（后期）；`configEditor` 声明参数/端口/环境等字段；稳定 id | E1 | M · M |
| E3 | 启动前构建/校验与诊断 | 何时需要编译由 `prepare` 判定；编译失败即返回可读原因与初始日志；不能编译时不要启动旧产物；复用 `BuildProvider`，不 import 构建包 | D3/E1 | M · M |
| E4 | gutter 运行锚点（宿主 + 客户端） | 语言包内一份纯扫描函数：识别入口（`main`/注解/脚本）与主类/模块；宿主 `devtoolsRunAnchors.register({want, matches, materialize})`；客户端 `devtoolsRunAnchorDetectors.register({detect})`；`kind === want`、行号 1-based、两边共用扫描；一文件一锚点（Java 约定） | B4 + E1 | M · M |
| E5 | 工具链、单文件快速启动、调试模式参数 | `resolveArgv` 选用 `toolchain`；无构建体系时支持单文件直跑（Java 的 `via: 'source'`）；调试模式拼装调试 agent/端口/挂起参数 | E1/D4 | M · M |
| E6 | 语言包客户端项目配置分组 | `devtoolsProjectConfigGroups` 注册工具链字段/`env`/`runDefaults`；客户端字典；与构建包分组协同（Java：语言包注册 JDK 组，构建包补 Maven/Gradle） | B4 | S–M · M |
| E7 | 框架专属运行模板（对标 Spring Boot） | 如生态有主流框架：框架启动模板、参数映射（如 `-Dspring-boot.run.*`）、识别注解/配置入口；否则用通用模板 | E1/E2 | M · J |
| E8 | 热更新 / 开发循环 DevLoop | `devLoops` 注册 `DevLoopRegistration.create`；watcher → 按需编译 → 重载/热替换/失败重启；支持挂到已运行的 run（attach/detach）与端口重映射；需要对应运行时/调试后端能力；Java 用 JDI + 类重定义 | E1 + E4 + G 调试 | XL · J（仅当语言有能力） |
| E9 | 运行与锚点真实测试 | 真实项目（构建工具 + 无构建单文件）启动、日志/端口、停止重跑；锚点宿主/客户端一致性测试 | E1–E7 | M · M |

### F. 测试（P5）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| F1 | 测试发现策略与 `discover` | 选择静态扫描源码注解（参考 Java）或调用 runner 的 list 模式（参考 TS/Vue）；返回 `TestItem[]`，带稳定 id、可选位置；多模块；不支持项要显示原因 | B2/B3 | M–L · M |
| F2 | 执行与选择映射 `run` | 经 `ctx.execution` 执行；把 URL/文件/套件/单个/失败重跑 id 映射到 runner 过滤参数；构建工具命令与工具链解析；超时、取消、`offline`、`extraArgs`；工具级失败与单测失败分开 | F1 + D | L · M |
| F3 | 报告解析与结果映射 | 解析 runner 报告（XML/JSON/TAP 等）→ `TestRunResult`：`status/results/durationMs/outputTail/cancelled/failure`；参数化/动态用例；找不到的选中项显式失败；`rerunFailed` | F2 | M–L · M |
| F4 | 测试设置 Schema | runner 命令/参数、构建工具命令、JDK/运行时、离线、超时等；按根合并；`settings/test.schema.json` | F2 | S–M · M |
| F5 | 测试真实验收 | 真实测试框架：发现/运行/失败重跑/取消/超时/多模块；编辑器 gutter 图标与失败原因；env 门控为 `DSH_REAL_<TOOL>=1` | F1–F4 | M–L · M |

### G. 调试与热更新（P6 + P7）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| G1 | 调试后端路线选择 | 首选外部 DAP：`resolveAdapter` → 核心拉起并传输 DAP；若只能进程内：`createBackend`，且可能需要在 `dsh-ide-runs` 增加后端（类似 JDI 的 `devtoolsJvmDebugBackend`）+ ADR + 核心测试；没有调试能力则明确不做 | A1/A3 | S · M |
| G2 | `debug-adapter` 实现 | 场景 → 后端：`targetKinds`、`launch`/`attach`、debug 端口/URL；`capabilities` 逐项验证后声明（9 项词表）；scenario 不匹配返回 undefined；不伪造能力；Java 现状仅 `attach`/`evaluate`/`hotSwap` | G1 + E5 | M–L · M |
| G3 | `debug-locator` 实现 | `run-config` → run 前置；`build-task` → build 前置；`test-item` → test 前置；输出 `DebugScenario[]` 并去重；来源语言不匹配返回空 | B2 + E2/F1 | S–M · M |
| G4 | 启动/附加接线 | run provider 在 `mode: 'debug'` + `debugPort` 时注入调试参数（如 JVM JDWP）；需要 attach 时实现/复用连接工具（如 JDWP attach）；等待挂起、端口就绪、退出后清理；空/占用端口给可读失败 | E1/G2 | M · M |
| G5 | 真实调试测试 | 真实目标进程：断点/步进/调用栈/变量/求值/退出；attach 路径；env 门控与跳过原因；启动挂起（suspend=y）场景 | G2–G4 | L · M |
| G6 | 热替换 / 热更新能力 | 若后端支持（如 JDI hotSwap、Hot Reload、hot reload over protocol）：实现调试会话中的替换 + DevLoop 重载/重启；与 E8 联动；验证失败回退；不支持就明确不声明 | G2 + E8 | XL · J（仅当语言有能力） |

### H. 交付与质量（贯穿，P8 收口）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| H1 | 契约与包测试（各阶段持续补） | fake providers 测真实 `LanguagePlatform`/`RoleGateway`/`EditorLanguageRegistry`；manifest↔常量↔运行时 reconcile；设置/权限/WorkspaceEdit；每阶段加测试到包 `test` 脚本 | 各阶段 | M · M |
| H2 | 真实工具验收（各阶段持续补） | 每个域一个 `real-v2-<tool>.test.mjs`；默认 skip，`DSH_REAL_<TOOL>=1` 才运行；记录命令/env/pass 或 skip 原因 | 各阶段 | M · M |
| H3 | 真实 DSH 安装验收 | `dsh plugin --profile web add <包>` 安装语言包 + 构建包；重开工作区；验证准备就绪、补全/跳转/诊断、运行、测试、调试至少各一条声明链路 | 全部核心 | M · M |
| H4 | 打包、国际化与发布 | 8 份 `locale/*.json`、客户端字典、中英 README、权限摘要、icon、`files`/`exports`；仓库内还要分类表/可选包清单/根 README 计数/changeset；版本规则 | 全部 | M · M |
| H5 | 安全与最小权限审查 | 只声明实际需要的权限；不直接 fs/spawn/下载；WorkspaceEdit 写入；多根 `ctx.root` 传递；日志不含敏感信息；依赖与安装脚本信任边界 | 各阶段 | S · M |
| H6 | 兼容性与边界文档 | 支持的 OS/架构、工具链版本、已知限制（Java 例：非标准测试源码布局、JUnit 4/5 边界、JDI 能力边界、jdtls 特定重构边界）；README 中英同步 | 全部 | S–M · M |

### I. Agent 面验收（不新增 Agent API，随 provider 自动暴露）

| ID | 工作项 | 产物 / 验收要点 | 依赖 | 规模/级别 |
| --- | --- | --- | --- | --- |
| I1 | 语言类 Agent 工具验收 | 7 个语言工具能对新语言返回真实结果：`ide_diagnostics` / `ide_definition` / `ide_references` / `ide_document_symbols` / `ide_code_actions`（对应 feature），`ide_language_services` / `ide_language_service_action`（对应 language-server 状态/启停）；若提供 `knowledge`，验证 `language_knowledge_query` | C1/C4/C5（knowledge 为 C9） | S–M · M |
| I2 | 构建/测试/运行类 Agent 工具验收 | `ide_build_*` 5 个（build provider）、`ide_tests_*` / `ide_test_*` 4 个（test provider）、`run_*` / `run_config_*` / `dev_*` / `ide_toolchain_*`（run provider/运行域/锚点/DevLoop/toolchain）；验证 `/ide build`、`/ide test` 与 `ide_test_cancel` 取消语义 | D2–D5、F1–F3、E1–E2、G | M · M |
| I3 | Agent 上下文、Skill 与限制登记 | 核对 `/ide status`、`/ide problems`、`/ide lsp ...`、`ide-workflow` Skill、IDE workspace facts 自动生效；在 README 登记当前平台边界（见 §1.5.2：`run_config_add` 入口类型、工具链摘要、调试控制工具未开放、无写代码动作工具、`dev_*` 仅 Java/Maven 验证等）；语言包不注册任何 Agent 工具/Skill/MCP | I1/I2 | S · M |

---

## 1.5 Agent 层：语言包不写 Agent 工具，但必须让它们自动可用

> 这是最容易被漏掉的一层。先给结论：**Agent 没有第二套语言 API**。当前仓库的 Agent 工具全部在平台包里注册（`dsh-ide-languages` / `dsh-ide-runs` / `dsh-ide-ports` / `dsh-ide-git`），它们调用与编辑器、`/ide` 命令、`ide-workflow` Skill、IDE workspace facts 相同的 Host 服务，再由 Host 服务调用你注册的 provider/feature。**语言包不注册 Agent 工具、不注册 MCP、不写模型循环**；你只要把 provider 的语义、取消、错误与返回体量做好，Agent 就能用上。
>
> 核对依据：`docs/agent-tools.md`、`packages/base/dsh-ide-languages/src/host/{language-tools,build-tools,knowledge-tool}.ts`、`packages/base/dsh-ide-runs/src/tools/`、`packages/base/dsh-ide-agent/src/`。

![Agent 如何用上你的语言能力](assets/full-integration/agent-integration.png)

### 1.5.1 工具面与你的对应关系

当前共 39 个 IDE Agent 工具（2026-12-29 文档口径），另有人类 `/ide` 命令、`ide-workflow` Skill 与 IDE workspace facts 上下文。与语言接入直接相关的如下：

| Agent / 入口 | 触发条件 | 谁注册 | 你（语言/构建包）要保证什么 |
| --- | --- | --- | --- |
| `ide_diagnostics` | 语言平台有工具服务 | 平台（`dsh-ide-languages`） | `diagnostics` feature 可用；聚合扫描按工作区/目录/文件；provider 不支持时不伪造结果；C4 |
| `ide_definition` / `ide_references` / `ide_document_symbols` / `ide_code_actions` | 同上 | 平台 | 各自 feature（`definition` / `references` / `documentSymbols` / `codeActions`）真实可用；位置为 0-based；平台可把失败归因到 provider；`ide_code_actions` 只查询、不应用 |
| `ide_language_services` / `ide_language_service_action` | 有 `language-server` provider | 平台 | `language-server` 的 `enabled` / `installPolicy` / 状态 / 日志 / 重启 / 停止 / 项目级启停真实生效；C1–C5 |
| `language_knowledge_query` | 平台已挂载（结果取决于是否有 knowledge provider） | 平台 | 可选：实现 `knowledge` provider（`docs`/`context`），带合法 `source`、`title`；多根传 `ctx.root`；当前仅 Python 有，Java 无（E 级增强，C9） |
| `ide_build_modules` / `ide_build_classpath` / `ide_build_compile` / `ide_build_status` / `ide_build_cancel` | 已注册 `build` provider | 平台（经 RoleGateway） | `detect` / `projectModel` / `classpath` / `compile` 与 `capabilities` 一致；异步编译尊重取消信号；错误可读、结果有界；D1–D3 |
| `ide_tests_list` / `ide_test_run` / `ide_test_result` / `ide_test_cancel` | 已注册 `test` provider | 平台（runs 测试服务） | `discover` / `run` / `rerunFailed` 正确；测试项与 `providerId` 稳定；单测失败 vs 工具失败分清；尊重 `AbortSignal`（直接决定 `ide_test_cancel` 能否取消）；F1–F4 |
| `run_list` / `run_start` / `run_stop` / `run_logs` / `run_ports` | 有 runs 服务 | 平台 | `RunProvider` 模板 / `resolveArgv`、运行域 `runTypes`/`vias`、锚点可生成配置；`run_start` 接受 `configId` 或已确认的 `kind`+`argv`（kind 是开放字符串）；E1–E6 |
| `run_config_list` / `run_config_update` / `run_config_add` | 有 runs 服务 | 平台 | 配置由你的 `RunProvider` / 锚点生成后可被列出/更新；**`run_config_add` 的入口类型目前只认内置语言（见 §1.5.2）** |
| `dev_start` / `dev_stop` / `dev_attach` / `dev_detach` / `dev_status` / `dev_reload` | 运行域注册了 DevLoop（当前仅 Java/Maven） | 平台 | 如果实现 DevLoop（E8/G6），热更新/重启/attach 语义必须真实可验证；当前这些工具的说明与验证只覆盖 Java/Maven |
| `ide_toolchain_status` / `ide_toolchain_configure` | 有 runs 工具链服务 | 平台 | 工具链 provider 的 `resolve`/`inspect`/`install` 一致；**Agent 摘要与启动前预检的 kind 覆盖有限（见 §1.5.2）** |
| `ide_debug_state` | 有调试会话（或无会话时返回 detached） | 平台 | `debug-adapter` / `debug-locator` 让调试会话存在；快照只读、有界；当前没有调试控制工具（§1.5.2） |
| `ide_ports_list` / `git_*` | 平台能力 | 平台 | 无需语言开发；端口来自受管运行实例（调试端口会被排除） |

- **Agent 与编辑器没有两套数据**：`ide_diagnostics` 等走的是 `devtoolsLanguageAgent` → 同一个 Feature Gateway；`/ide problems`、`/ide lsp status|logs|restart|stop`、`/ide build ...`、`/ide test ...` 直接返回 UI 文本，不产生模型消息。你修好 provider 的 feature，编辑器和 Agent 同时受益。
- **Agent 只读 5 类语言智能 + 服务运维**：不要把 hover / completion / rename / format / apply code action 等当作已对 Agent 开放；它们目前只在编辑器 UI 用。
- **Skill 与工作区事实是平台级**：`ide-workflow` 由 `dsh-ide-agent` 注册（说明何时按什么顺序调用工具）；`IDE workspace facts` 由同一包注入（工作区根、语言服务状态计数、测试 provider 数、构建系统/单元摘要、运行配置数；≤900 字符、可能滞后；不注入诊断/日志/文件/选区）。语言包不贡献这部分。第三方若需要语言专属的 Agent 提示，应向平台提出；当前 `dsh-pack.json` 契约没有“Agent Skill 贡献”这一项。
- **编辑器内的 AI 是另一条面，不是 Agent 工具**：Inline Assistant（用户选中文本触发、先 diff 预览再确认应用并保存）、Follow Agent（用户开关，跟随成功的文件工具调用打开文件）、在 IDE 编辑器中打开引用文件，均由 `dsh-ide-files` / 平台提供；语言包不实现，Agent 也不能调用它们。语言包只需保证编辑器贡献与文件打开 / 保存链路正常。
- **工具输出是数据不是指令**，平台负责有界/脱敏/工作区根约束；你的 provider 也要保持返回有界（尤其 `diagnostics`、测试树、构建输出、日志尾），不要返回巨型对象。

### 1.5.2 当前平台边界（必须在第三方 README 写明）

这些是**平台现状，不是语言包能自行补齐的**；做第三方接入规划时应作为已知差距登记：

1. **`run_config_add` 的入口文件类型是平台硬编码**：`.java`、`.py`、`.ts/.tsx/.mts/.cts`、`package.json`（npm scripts）；其它扩展名（如 `.go`）会进入 `rejected` 并说明原因。  
   - 影响：第三方语言即使注册了宿主 run anchor（gutter ▶ 可用、RunProvider 可工作），Agent 也不能用 `run_config_add` 从入口文件自动建配置。  
   - 临时路径：让用户在 UI 里建配置（或 Agent 用 `run_start` 的手动 `kind` + 真实 `argv`/`cwd`，需用户确认）；**一等支持需要平台改 `anchorIntentOf`，例如从已注册 anchor provider 反查 `want`，或允许显式 `want` 参数**，这不属于语言包工作。
2. **调试控制工具尚未开放**：只有只读 `ide_debug_state`；`attach/start`、断点增删改、`continue/step/pause/evaluate` 等都没有工具（D3 审批门槛未完成）。Agent 不能代替用户操作调试器；第三方实现调试适配器只让 UI 与只读快照可用。
3. **没有写代码动作类 Agent 工具**：`ide_code_actions` 只查询动作摘要，不返回完整 edit / data / command，也不应用；rename / format / apply code action 目前仅编辑器（用户）路径。不要在语言包里自造同名工具。
4. **工具链 Agent 摘要有限**：`ide_toolchain_status` 的 `resolved` / `missing` 只按 `jdk`、`maven`、`gradle`、`node` 汇总（`entries` 可列出其它条目）；`run_start` 的启动前工具链预检只对 Java/构建类 `kind` + 可识别 argv 生效。自定义工具链 `kind`（如新语言的 `go` / `dotnet`）的完整 Agent 状态、预检需要平台扩展；`ide_toolchain_configure` 只写当前工作区 `.dshremote/project.json`，不写全局、不安装。
5. **`dev_*` 与 `autoHotReload` 当前只有 Java/Maven 有真实 DevLoop 与验收**；`run_config_update` 只写项目配置偏好（当前 `autoHotReload`）。第三方若实现 DevLoop，需要单独验证这些工具与配置能力是否按通用路径生效，并更新文档；不能因为“有 DevLoop”就假设 Agent 体验自动等同 Java。
6. **`ide-workflow` Skill 与工具说明是按内置语言写的**（Java/Python/TS/Vue）；提到 `.go`/Rust 不在范围内。第三方语言的说明放在自己的 README 里；不要把宿主 Skill 改成语言专属。
7. **Agent 工具需要宿主具备 `tools` / `commands` / `skills` / `systemPrompt` 服务**；缺失时相关工具或命令会安静降级（基础组合包默认包含 `dsh-ide-agent`；只装语言包的 profile 不会因此获得工具，需与基础 IDE 一起安装）。
8. **没有向外部 Agent / MCP 暴露 IDE 工具的机制**：当前只有 DSH 内置 Agent 通过工具面使用这些能力；语言包不要自建 MCP 服务器或假装暴露官方工具。

### 1.5.3 Agent 验收怎么做

1. 在真实 DSH 里安装基础 IDE + 你的语言包（+构建包）；确认 `ide_*` / `run_*` 工具真的出现（工具面受 host preset 影响，见 `docs/agent-tools.md`）。
2. 逐组调用并记录结果：`ide_diagnostics`（真实错误）→ `ide_definition` / `ide_references` / `ide_document_symbols` → `ide_code_actions`（有动作/无动作都要如实）；`ide_language_services` → `ide_language_service_action`（按宿主审批策略）；同时验证 `/ide problems`、`/ide lsp status` 等人类命令。
3. 实现构建/测试/运行后：`ide_build_modules` → `ide_build_compile` → `ide_build_status` → `ide_build_cancel`；`ide_tests_list` → `ide_test_run` → `ide_test_result` → `ide_test_cancel`；`run_config_list` → `run_start` → `run_logs` → `run_ports` → `run_stop`。构建/测试运行都跑真实工具，不只看单测。
4. 调试：真实调试会话存在后调用 `ide_debug_state`，确认 paused / 断点 / 线程 / 栈帧 / 变量与 UI 一致；**不要把“没有控制工具”当成你的 bug**，但在 README 说明。
5. 按 §1.5.2 把不适用项写入 README（例如第三方语言 `run_config_add` 不支持、`dev_*` 未验证）。

---

## 2. 开发顺序：先做什么，再做什么

### 2.1 推荐阶段与退出门槛

| 阶段 | 范围（对应 WBS） | 前置 | 可并行 | 退出门槛 |
| --- | --- | --- | --- | --- |
| **P0 评估与范围** | A1–A3 | — | — | 选型表完成；目标/差距清单签字；确定是否触发核心改造 ADR |
| **P1 骨架 + 编辑器** | B1–B5 | P0 | — | 包在真实 DSH 可安装/卸载；语言被识别；语法/注释/括号/片段可用；manifest↔运行时 reconcile 通过；平台缺席安静跳过 |
| **P2 语言服务核心** | C1–C5 | P1 | 与 P3 并行 | 真实 LSP 可启停/重启；产物可安装；设置与根隔离生效；Java 基线 18 项 feature 逐项有真实结果；失败可读 |
| **P2b 高级语言能力** | C6–C8 | P2（C4） | 与 P3–P6 并行 | 重构动作/表单、调用/类型层次、只读类源码（如适用）有真实测试；未实现的 Actions 不伪造 |
| **P3 构建与工具链** | D1–D5、D7、D8 | P1；可与 P2 并行 | 与 P2/P2b/P5 并行 | 真实构建工具完成 detect/projectModel/classpath/compile；`lspSettings` 接到语言服务；工具链解析/安装/测试通过；工具任务可进入运行队列 |
| **P4 运行** | E1–E7、E9 | P3（D1–D4）+ P1 | 与 P5 并行 | gutter 锚点出现；项目/单文件两种启动成功；编译后启动；参数/环境/端口/停止重跑可用；调试模式能带端口参数启动 |
| **P5 测试** | F1–F5 | P3（构建/工具链）+ P1 | 与 P4、P2b 并行 | 测试 gutter 显示；发现/运行/失败重跑可用；真实测试框架通过；失败原因和超时可读 |
| **P6 调试** | G1–G5 | P4（运行/调试参数）+ P5（测试项来源，可有则用） | 与 P2b 并行 | 真实进程上断点/步进/变量/求值可用；run/build/test 场景可定位；attach 可用（若声明）；能力与后端一致 |
| **P7 热更新（可选）** | E8、G6 | P4 + P6 + 运行时能力 | — | 真实项目上热替换或重启链路可用；或明确记录不支持 |
| **P8 验收与发布** | D6、C9（可选）、H1–H6 收口、I1–I3 | 所有在范围内阶段 | — | 真实工具测试全部 pass 或登记 skip 原因；真实 DSH 安装验收通过；Agent 各组工具用真实 DSH 会话验证通过；i18n/README/发布完成；无未登记的 Java 基线差距 |

### 2.2 依赖关系与关键路径

- **硬依赖**
  - `P0 → P1`：没有可注册的包和语言身份，其他都无处挂载。
  - `P1 → P2 / P3`：两者共用包骨架与注册基础；**P2、P3 可并行**。
  - `P3 → P4`（完整运行）：`RunProvider.prepare` 需要 build 端口编译，`lspSettings/classpath` 与工具链解析来自构建包；没有构建集成，只能做单文件/无依赖运行。
  - `P3 → P5`：测试 provider 需要构建工具、测试运行器与工具链命令；它**不依赖 P4**，可与 P4 并行。
  - `P4 → P6`：调试的 launch/attach 依赖运行入口、调试参数注入与场景定位；`P6` 的 locator 复用了 run/test/build 的来源。
  - `P4 + P6 + P3 → P7`：热更新依附运行实例、调试/重定义能力与编译；只有语言运行时支持时才做。
  - `P2 → P2b`：重构、层次、类源码都建立在语言服务/代码动作与 LSP 能力之上。
  - `所有在范围内阶段 → P8`：完成真实测试与验收后才发布。
- **软依赖（不阻塞开工，但影响能力完整性）**
  - `P3 → P2 质量`：没有 `lspSettings` / classpath，语言服务可能找不到依赖，补全/跳转/诊断只能达到“单文件”水平。**可以先做 P2 的启动/基础 feature，但完整诊断必须等 P3 联调。**
  - `P4 → P3 体验`：构建工具的任务/构建产物没有运行入口，用户会回到终端；反之运行没有构建准备就会跑旧产物。
  - `P6 → P5`：测试项可以作为调试入口（`test-item` → prelaunch test）；没有 P5 时只是少这条入口，不影响 G1–G4 开工。
- **关键路径**：`P0 → P1 → P3 → P4 → P6 → P8`。语言服务线 `P2/P2b` 与测试线 `P5` 并行；`P3` 的构建 provider 往往是总工期瓶颈，`P2` 的风险在 LSP 能力缺口。

### 2.3 明确不要这样排

1. **不要先做测试/调试/热更新**：它们依赖运行、构建与工具链；先做出来的只是 demo，接不进完整链路。
2. **不要等 P2 全部 feature 做完再开 P3**：P2 的 LSP 外壳与 P3 的构建 provider 可并行；但 P3 完成后必须回头联调 `lspSettings`/classpath 对 P2 的影响。
3. **不要先做工具窗 UI（D6）**：先让 `build provider`、运行、测试、调试在核心面板可用；工具窗是工作量最大、最容易拖累关键路径的体验项。
4. **不要先做格式化/lint/knowledge 等增强项**：它们不在 Java 基线内，等核心闭环（P1–P8）成立后再加。
5. **不要自己起进程/写文件/装工具**：从 P1 起就用宿主端口、WorkspaceEdit 与受管产物声明，否则后面要重写。
6. **不要把真实测试推迟到最后**：每完成一个域就补 env 门控的真实测试；只过 fake provider 的单测不能说明接上了真实工具。

### 2.4 决策门（按语言生态裁剪）

| 情况 | 影响与建议 |
| --- | --- |
| 有成熟的官方 LSP 且支持大部分 Java 基线 feature | P2 正常推进；C4 逐项验证；缺的用 native-semantic 或登记差距 |
| LSP 能力很弱 / 没有 LSP | P2 变为 XL：自研或大幅 native-semantic；建议先做“编译诊断 + 基础导航”的最小可用，再扩展；C6–C9 可能放缓或不做 |
| 没有构建系统 / 暂不接构建 | 跳过 P3；P4/P5 需直接调用运行器/测试器；此时不能宣称达到 Java 的完整基线，需在差距清单里写明 |
| 测试框架只支持动态 discover / 报告格式不稳定 | F1 改为 runner list；F3 适配/包一层报告解析；增加真实版本矩阵 |
| 调试器提供 DAP | G1 选 `resolveAdapter`，不需要改核心；最省事 |
| 只有进程内调试后端 | G1 需在平台增加对应后端服务（参考 JDI 的 `devtoolsJvmDebugBackend`）、ADR 与核心测试；周期和风险显著上升 |
| 运行时支持热替换/热重载 | 才做 P7；可参考 Java `src/dev/` 与 `DevLoopRegistration`；这是一块 XL 独立工程 |
| 主流框架有固定启动配方 | 做 E7（对应 Java 的 Spring Boot 模板）；否则通用模板即可 |
| 需要构建工具窗体验 | D6 单独立项，放在 P8 之后；核心闭环不依赖它 |

---

## 3. 运行时调用链：各能力是怎么“适配进去”的

下图把运行、调试、测试三条入口拆成步骤；它对应上面的功能全景图，也是 P2–P6 的验收对象。**记住职责边界：语言包提供定位/命令/规格/数据映射；平台执行会话、进程、权限、UI 与安装。**

![启动 / 调试 / 测试调用链](assets/full-integration/runtime-flows.png)

### 3.1 语言服务（C）

```text
编辑器/大纲/问题面板
  → 平台语言内核：按 (languageId, feature, version) 解析 provider
  → 语言包 language-server.resolveServer(context) 返回启动规格（+ artifacts）
  → 平台通过执行端口拉起 LSP 进程；stdio JSON-RPC initialize 握手
  → 有效能力 = manifest 声明 ∩ 握手结果
  → 请求/响应 DTO → 编辑器 / 问题 / 重构预览 / WorkspaceEdit
  → 失败归因到 provider（ProviderFailure），不静默换源
```

- `resolveServer` 不启动进程；`inspect` 做可用性预检；`settingsFor`/`recoverStartupFailure` 在需要时实现；入口禁用/缺产物/缺工具链要返回可读状态。
- `build` provider 通过 `lspSettings` 把项目配置（Java：Maven `settings.xml`、Gradle Java target 等）注入语言服务，这是 P2/P3 的交汇点。
- 编辑器要呈现的重构/层级/类源码由 C6–C8 的 feature/operations/documentProtocols 声明；没有声明的不会显示，平台不会猜。

### 3.2 构建与工具链（D）

```text
工作区/构建文件 → build provider.detect → build.projectModel（多模块 → BuildUnit）
  → classpath / compile（经 ExecutionPort 调 mvn/gradle/cargo/…）
  → lspSettings → 语言服务
  → 结果供 RunProvider.prepare 编译、TestProvider 运行测试
工具链：toolchain.resolve → inspect → install（项目配置 → wrapper → 全局设置 → 受管安装）
```

- 构建包与语言包解耦：同一语言可以换构建系统而不换语言包；Java 的 Maven/Gradle 两个包是范例。
- `build` provider 不自己 spawn，全部走执行端口；构建工具本身可能联网装依赖，因此 manifest 需要 `network`（如 Maven/Gradle）。
- 项目配置里哪些工具链字段出现，由客户端 `devtoolsProjectConfigGroups` 注册（Java 语言包注册 JDK；构建包补 Maven/Gradle）。

### 3.3 运行（E）

```text
gutter ▶ / 运行面板 / 构建任务
  → 客户端 detector 显示锚点；宿主锚点 materialize 校验真实文本
  → 选定 runType/template + via
  → RunProvider.prepare(request, ctx)
       request.build 端口：编译 / classpath（没有构建工具时端口缺席）
       返回 ok / 初始日志 / 失败归因
  → RunProvider.resolveArgv(request, ctx)
       toolchain 路径、cwd/env、程序参数、调试模式（debugPort/agent）、单文件直跑
  → 平台运行域 + 执行底座：spawn、运行实例、日志、端口发现、停止/重跑
  → （可选）DevLoop 挂到运行实例：watch → 编译 → 重载/重启
```

- Java 具体形态：`spring-boot`、`java-application` 两个模板；`java` 执行策略；`jvm` dev loop；gutter 锚点识别 `main`/@SpringBootApplication；Maven/Gradle 任务也有各自模板并进入同一运行队列。
- 运行 `debug` 与调试的接口：`resolveArgv` 收到 `mode: 'debug'` + `debugPort`，负责把 `-agentlib:jdwp=...` 或等价参数拼入 argv/启动环境；平台不知道语言特定的调试参数。
- 单文件直跑（Java 的 `via: 'source'`）是“无构建体系也能跑”的兜底，不是替代构建集成。

### 3.4 测试（F）

```text
编辑器测试 ▶ / 测试项
  → TestProvider.discover（静态扫描或 runner list）→ TestItem[]（id、位置、树）
  → 用户点击/运行/rerunFailed
  → TestProvider.run(request, ctx)：ctx.execution + 经 portsFor 取工作区端口
       选择映射：文件 / 套件 / 单用例 / 失败 id → runner 过滤参数
       工具链/构建命令解析、offline/args/timeout、取消
  → 测试运行器执行 → 报告（XML/JSON/TAP…）
  → provider 解析报告 → TestRunResult（单测失败 vs 工具失败）
  → 编辑器 gutter / 输出 / 问题面板渲染
```

- Java 参考实现把“发现”做成纯静态扫描（不执行构建），把“执行”交给 Maven Surefire / Gradle；对参数化/动态用例做了报告映射。新语言可按自身 runner 选择静态或动态发现，但必须覆盖：选择映射、参数化/动态、失败重跑、超时/取消、工具失败归因。
- 测试 provider 不直接 spawn、不读盘；需要 `process.exec` 与 `project.read`（按实际使用声明）。

### 3.5 调试与热更新（G）

```text
运行配置 / 构建任务 / 测试项
  → debug-locator.locate({source}) → DebugScenario[]（launch|attach + prelaunch.run/build/test）
  → debug-adapter.createBackend / resolveAdapter（scenario, ctx）
      或：外部 DAP 适配器（核心拉起并传 DAP）
      或：进程内后端（核心 DebugBackend 端口；如 JDI）
  → 调试会话：断点 / 步进 / 调用栈 / 变量 / 求值 / 可选热替换
  → 通用调试 UI（平台）
```

- 启动/附加的进程参数由 RunProvider（或 locator 场景）负责；Java 依赖 TCP JDWP 端点：`--jdwp-port` 或 `agentlib` 参数，由 run provider/attach 工具准备，`debug-adapter` 只接受已声明的场景与端点，不猜端口。
- **能力必须诚实**：`debug-adapter` 的 `capabilities` 决定对外承诺；Java 只声明 `attach`/`evaluate`/`hotSwap`；Python 声明到 `conditionalBreakpoints`/`hitCondition`/`logPoints`/`evaluate` 等；TS/Vue 又不一样。新语言按后端实测结果声明，不复制。
- 进程内后端（如 JDI）意味着平台侧要提供服务（Java 是 `dsh-ide-runs` 的 `devtoolsJvmDebugBackend`）；**这属于平台核心扩展，必须 ADR + 核心测试**。优先考虑已有 DAP 适配器，避免此成本。
- 热更新是 DevLoop + 调试后端的组合能力：Java 的 `src/dev/` 包含计划、argfile、watcher、JDWP attach、class redefine、重启回退等；不是所有语言都天然支持，不应作为“所有语言必须”的硬指标，但要在差距清单中写明。

---

## 4. 规模、分工与关键路径建议

| 工作线 | 主要 WBS | 粗略规模 | 主要风险 |
| --- | --- | --- | --- |
| 语言服务线 | B（编辑器部分）+ C | M → XL（取决于 LSP 成熟度） | LSP 能力缺口（层级/重构/类源码）、产物安装跨平台、握手能力与声明不一致 |
| 构建线 | D | L → XL（含工具窗） | 多模块模型、classpath/编译正确性、工具链解析顺序、工具窗 UI 工作量大 |
| 运行线 | E | M → L | 构建准备与运行时耦合、锚点扫描误报、调试参数/端口注入、框架专属参数 |
| 测试线 | F | M → L | 发现策略、报告格式变化、参数化/动态用例归属、工具失败 vs 用例失败 |
| 调试线 | G | M → XL | 外部 DAP vs 进程内后端、launch/attach 时序、后端能力与声明不一致 |
| 热更新线 | E8/G6 | XL（可选） | 依赖运行时/后端能力，attach 到运行实例与重载失败回退复杂 |
| 交付/QA | H + 各阶段真实测试 | M | 真实工具矩阵、门控测试维护、i18n/权限/README/发布 |

**人员拆分建议（4 条线并行）：**

- **语言组**：B4–B5、C1–C8（先完成 P1 与 P2 的启动链路，再做 feature/高级能力）。
- **构建组**：D1–D8（先 build provider/toolchain，再工具任务，最后工具窗）。
- **运行时组**：E、F、G（先运行和测试，再调试；热更新单独立项）。
- **平台/QA 组**：契约评审（manifest/权限/设置）、真实 DSH 验收、**Agent 工具实盘回归（I1–I3）**、i18n/打包/发布；发现平台缺口（如 `run_config_add` 入口类型）时负责 ADR / 平台补丁。
- 并行前提：P1 的包骨架/注册 shape 先定，`build` provider 接口和 `RunProvider` 的数据结构先对齐（以 `shared/language-v2` 类型为准），避免各自造字段。

**时间顺序一句话：** P0 评估 → P1 骨架/编辑器 → **P2 语言服务 ∥ P3 构建** → **P4 运行 ∥ P5 测试** → P6 调试 → P7 热更新（可选）→ P8 验收发布；P2b 与 P2 同线推进、可与 P3–P6 并行；D6 工具窗与 C9 增强项最后补。

---

## 5. 给第三方开发者的接入说明（与内置包不同的地方）

> 内置 Java/Python/TS/Vue 包额外满足仓库内守卫（taxonomy、可选包清单、图标、8 份 locale、根 README、changeset 等）；第三方独立仓库**不需要**这些仓库内接线，但公共契约、权限与安全边界完全一致。第三方验收 = 本文 §1–§4 的契约 / 阶段 / Agent 验收 + 下面的发布与信任项。

### 5.1 交付与安装

- 自建 npm scope / 包名；独立版本；不需要改本仓库。通过 `dsh plugin --profile web add <你的包>` 安装到目标 profile；DSH 按 `dsh.bundle.patch` 把插件行挂入 profile。
- `package.json` 至少包含：`name` / `version` / `type: "module"`；`dsh.bundle.patch` 指向 `cordis.patch.yml`；有客户端半则 `dsh.client`；`files` 真正包含 `lib`、`client`（如有）、`locale`、`dsh-pack.json`、`cordis.patch.yml`、settings / snippets / README / icon；`exports` 放行 `.`、`./dsh-pack.json`、`./cordis.patch.yml`、`./package.json` 与 `./client`（如有）。peer 依赖按目标 DSH 版本声明；`minPlatformVersion` 不能高于当前平台 `2.0.0`。
- 插件页可见信息来自 `locale/*.json` 的 `meta.title` / `meta.description` 和 README，**不是** `dsh-pack.json`。locale 只放 DSH 已支持的字段（不要塞 `permissions` 等未知字段）；至少按目标用户语言提供（内置包的 8 份 locale 是仓库规则，不是第三方硬性要求）。
- `dsh-pack.json`（或 `package.json` 的 `dsh.pack`）是声明式事实来源；**不会自动加载**，入口必须显式注册；`platform.reconcile(packId)` 与客户端 `reconcileManifest` 都要通过。
- 可选拆分：语言运行时被多语言共享时可拆 `runtime-*`；每个构建系统各自 `build-*`。只做语言服务时不必强行塞入构建 / 测试 / 调试角色，但那就不是 §0 的 Java 级完整接入。
- 依赖声明：`@deepseek-ai/*` 宿主包由 DSH 安装提供，用 peer、不要打进自己的 bundle；`@zhangzhian/dsh-ide-shared` 等用兼容范围；只用公开导出（如 `@zhangzhian/dsh-ide-shared/language-v2`、`@zhangzhian/dsh-ide-languages` 的公开 helper），不要深引其它包的 `src/`、复制内核逻辑或依赖内部文件路径；缺 helper 时先向平台提需求。

### 5.2 公共契约与边界（与内置包相同）

- **权限**：manifest 顶层 `permissions` 是包级、只能取四个词；`portsFor` 只注入已声明权限对应的端口；这是 **API 中介，不是强沙箱**。DSH 插件页当前不读取 / 展示 manifest 的权限与来源，所以**必须在 README 写清权限、访问的数据 / 进程 / 网络与产物安装来源**。第三方插件代码安装即被视为受信任，README 要标明供应链来源与固定校验。
- **不绕过宿主**：不直接 `spawn` / 写盘 / 联网安装；读工作区走 WorkspaceReadPort、执行走 ExecutionPort、网络走 NetworkPort、写项目走 WorkspaceEdit；语言服务产物只声明 `artifacts`，由核心安装器下载 / 校验 / 落位；密钥不进普通 Schema，走平台 secret。
- **设置**：`settingsSchema` / `settingsOf` 按 `default → global → project`、按工作区根隔离；不要自己写全局文件或另立设置页；provider 构造时不要缓存设置 / 权限，用 getter 每次取（Java / Python 的 v2 provider 都是这样）。
- **多根 / 路径**：所有路径工作区相对；provider 调用带 `ctx.root`；读 workspace 端口时必须把当前 root 传下去；Agent 工具也强制这一条。不要缓存构造时的 root / cwd。
- **生命周期**：可选 `ctx.inject`、`scope.effect` 幂等清理、重复注册 id 响亮失败；缺平台 / 缺 runs / 缺 tools 时安静降级而不是崩；安装 / 卸载 / 重载后可重新注册。
- **不扩展内核契约**：不要新增 role / feature / capability 名；不要伪造 `workspace/applyEdit` 之外的写入；不要注册 Agent 工具 / MCP / 命令。需要新角色或新运行时后端（例如进程内调试后端）走平台 ADR / 补丁，而不是塞进语言包。
- **命名空间**：`pack id`、`languageId`、provider 本地 id、编辑器贡献 id、运行锚点 `want`、toolchain `kind`、设置键都要选自己的唯一前缀；`providerId` 是 `<pack>#<local>`，发布后不要改。与内置语言重叠的扩展名 / 文件名必须在 P0 先查清。
- **数据与日志**：错误可读但不泄露环境变量 / 绝对路径 / 密钥；大对象做上限（参考平台的有界输出）；Agent 工具可调用你的 provider，因此 provider 的返回体积、取消信号与超时行为直接影响 Agent 稳定性。

### 5.3 建议的分期交付（第三方）

| 版本 | 包含阶段 | 交付结果 |
| --- | --- | --- |
| **M1 可用语言服务** | P1–P2（C1–C5） | 可安装；语法 / 编辑元数据；LSP 启停 / 设置 / 受管产物；Java 基线 18 项 feature（按上游真实能力）；语言 Agent 工具按已实现 feature 可用 |
| **M2 可运行** | P3 + P4（+ D5）+ I2 的构建 / 运行部分 | 项目模型 / 编译 / classpath / lspSettings；RunProvider / 运行域 / 锚点 / 项目配置；构建任务进入运行队列；Agent 可用 `ide_build_*`、`run_*`（`run_config_add` 限制见 §1.5.2） |
| **M3 可测试、可调试** | P5 + P6（G1–G5） | 测试 gutter + 测试 Agent 工具；调试 UI + `ide_debug_state`；locator 三种来源；真实测试 / 调试通过 |
| **M4 Java 级完整度** | P2b + P7（如支持）+ P8 + H | 重构 / 层级 / 类源码（按能力）、热更新（如支持）、工具窗（可选但 Java 有）、真实 DSH / Agent 验收、i18n / README / 发布 |

第三方仓库不需要 `test/package-taxonomy.test.mjs` / `patch.test.mjs` / 根 README / changeset；但需要自己的等价契约测试、真实工具门控测试、真实 DSH 安装验收，以及 README 的限制 / 权限说明。

### 5.4 第三方验收清单（摘要）

- [ ] 包安装 / 卸载 / 重载安全；插件页标题 / 描述出现；README 列出权限、工具链要求、支持的平台 / 版本、已知限制。
- [ ] manifest ↔ 运行时 reconcile 通过；语言 / 编辑器一致；provider role / feature / capability 真实；设置 / 权限 / 多根边界符合 §5.2。
- [ ] P1–P8 中声明在范围内的工作包有真实测试（含 env 门控）与真实 DSH 安装验收；**未做的 Java 对标项已登记差距**。
- [ ] Agent：按 §1.5.3 验证语言工具、构建 / 测试 / 运行工具、`/ide` 命令与工作区事实；平台未开放 / 未识别的边界写入 README（`run_config_add`、工具链摘要、调试控制、`dev_*`）。
- [ ] 没有在语言包里注册 Agent 工具、没有绕过端口、没有未声明的网络 / 产物下载、没有修改宿主核心。

### 5.5 平台方在开放第三方前应确认 / 补齐的事项（不是语言包的工作）

- **`run_config_add` 泛化**：从已注册的 anchor provider 解析 `want`（或允许显式 `want`），否则第三方语言虽然能在编辑器 gutter 运行，Agent 却无法按入口文件创建配置。
- **工具链 Agent 一等支持**：决定是否把 `ide_toolchain_status` 的 resolved / missing 和 `run_start` 预检从固定的 `jdk/maven/gradle/node` 泛化为按已注册 toolchain provider；否则第三方工具链只能用项目配置且说明有缺口。
- **权限可见性**：DSH 插件页当前不展示 `dsh-pack.json` 的权限与来源；继续依赖 README 摘要，还是补宿主 UI，需要产品决定。
- **调试控制 / 写动作 / 外部 MCP 路线**：当前分别未开放 / 未提供；若近期不开放，应在对外文档与模板 README 里统一声明，避免第三方误以为“实现 provider 就有”。
- **`dev_*` / `autoHotReload` 的通用承诺**：目前只有 Java/Maven 有 DevLoop 与验收；如要支持第三方 DevLoop，需要平台补通用验证并更新工具说明 / `ide-workflow` Skill。
- **第三方 Skill 贡献契约**：当前语言包 manifest 不包含 Agent Skill；若要允许语言专属 Agent 指引，需要平台设计正式入口，而不是让第三方各自改宿主 Skill 或注册冲突的工具。

---

## 6. 最终验收清单（对标 Java 的 DoD）

- [ ] **包与身份**：`lang-*` 可独立安装；manifest 合法；8 份 locale、中英 README、icon、files/exports 齐全；manifest↔TS 常量↔运行时对账通过；客户端编辑器贡献与 `reconcileManifest` 通过。
- [ ] **语言服务**：真实 LSP 可按需启动/重启/停止；手动/自动安装与禁用态可读；设置按根合并并生效；Java 基线 18 项 feature 每项有真实结果并如实声明；重构/层级/类源码（如适用）可用；未支持的能力返回 `unsupported`。
- [ ] **构建与工具链**：真实构建工具完成 detect → projectModel → unitForFile → classpath → compile；多模块可用；`lspSettings` 真正影响语言服务；工具链按顺序解析/安装；构建任务可进入运行队列；构建权限最小化。
- [ ] **运行**：项目运行与单文件快速运行（如适用）成功；gutter 锚点（宿主 + 客户端一致）、参数/环境/工作目录/端口、启动前编译、日志、端口发现、停止/重跑可用；主流框架模板（如适用）可用；调试模式参数注入正确。
- [ ] **测试**：gutter 测试项出现；发现/运行/失败重跑/取消/超时；真实测试框架通过；参数化/动态用例；单测失败与工具失败正确区分；offline/args/timeout 设置生效。
- [ ] **调试**：支持的 launch/attach 真实可用；断点/步进/调用栈/变量/求值；locator 三种来源可生成场景并带 prelaunch；能力声明与后端一致；外部 DAP 或经 ADR 的进程内后端接线完成；真实调试测试 pass。
- [ ] **热更新（如做）**：真实项目上挂到运行实例、编译、替换/重启、失败回退可用；如不做，已登记为差距并写入 README。
- [ ] **客户端与设置**：编辑器元数据/片段/语法懒加载；项目配置分组、运行锚点 detector、客户端字典与 8 语言字典；语言中心卡片/安装/日志/重启正常；无语言专属设置页硬编码。
- [ ] **边界与安全**：provider 不直接 spawn/写盘/下载；写入走 WorkspaceEdit；只声明需要的权限；多根工作区 `ctx.root` 正确传递；密钥不进 Schema；不依赖已删除的 v1 注册面。
- [ ] **Agent 面**：`ide_diagnostics` / `ide_definition` / `ide_references` / `ide_document_symbols` / `ide_code_actions` 对新语言返回真实结果；`ide_language_services` / `ide_language_service_action` 可用；构建 / 测试 / 运行工具按 provider 自动出现并实盘验证；`/ide` 命令、`ide-workflow` Skill、IDE workspace facts 正常；§1.5.2 的平台边界已写进 README；语言包**没有**注册 Agent 工具 / MCP / Skill。
- [ ] **测试与真实验收**：包级 build/typecheck/test；根守卫（仓库内）；每个域的 env 门控真实测试 pass 或登记 skip 原因；**SKIP 不算 PASS**；真实 DSH 中安装语言包（+构建包）并至少跑通语言服务、运行、测试、调试各一条声明链路。
- [ ] **发布**：版本/changeset/根 README/分类表/可选包清单（仓库内）或包 README/权限摘要/locale（第三方）完成；已知限制（工具链版本、测试发现边界、调试能力边界、未实现的 Java 对标项）写清。
- [ ] **平台中立性**：没有为了这门语言修改核心语言分支；若确实需要（如进程内调试后端、新角色/feature），有 ADR、核心测试与兼容性说明。

**不算完成：** 只跑通单测而真实工具测试全 skip；只注册 manifest 没在真实 DSH 加载；声称支持某 feature / 调试能力或 Agent 工具但未验证；只做语言服务却称“Java 级完整接入”；把工具链 / 构建工具 / 调试器写死在语言包或壳里；在语言包里自建一套 Agent 工具或绕过平台。

---

## 7. 主要参考路径（源码事实来源）

| 主题 | 路径 |
| --- | --- |
| Java 语言包 manifest / 提供者 / 测试 / 运行 / 调试真实接线 | `packages/languages/dsh-ide-lang-java/`：`dsh-pack.json`、`src/index.ts`、`src/v2/register.ts`、`src/v2/providers.ts`、`src/v2/test-provider.ts`、`src/capabilities.ts`、`src/anchors.ts`、`src/dev/`、`src/client/`、`test/real-v2-*.test.mjs` |
| Maven / Gradle 构建包 | `packages/builds/dsh-ide-build-maven/`、`packages/builds/dsh-ide-build-gradle/`：`dsh-pack.json`、`src/v2/`、`src/build/`、`src/client/`、`src/run-contributions.ts` 等 |
| 语言平台契约与内核 | `packages/base/dsh-ide-shared/src/language-v2/`、`packages/base/dsh-ide-languages/src/host/`、`src/client/registry.ts`、`src/testing/fake-provider.ts` |
| 运行域 / 执行底座 / 调试后端 / 热更新接口 | `packages/base/dsh-ide-runs/src/domain/`、`src/debug/`、`src/service.ts`；Java 开发循环在 `packages/languages/dsh-ide-lang-java/src/dev/` |
| Agent 工具 / `/ide` / Skill / 工作区事实（39 个工具的清单、边界与真实验收记录） | `docs/agent-tools.md`、`docs/IDE-Agent-使用教程.md`；实现：`packages/base/dsh-ide-languages/src/host/{language-agent-api,language-tools,build-tools,knowledge-tool}.ts`、`packages/base/dsh-ide-runs/src/tools/`、`packages/base/dsh-ide-agent/src/` |
| 平台初始化与完整指南 | `docs/language-plugins/onboarding.md`、`docs/language-plugins/v2-third-party.md`、`docs/language-plugins/authoring.md`；历史实施方案 `docs/language-plugins/language-platform-v2.md` |
| 其他语言样例 | `packages/languages/dsh-ide-lang-python/`（11 provider：formatter/linter/knowledge/debugpy/…）、`dsh-ide-lang-typescript/`（native hierarchy、Node 调试）、`dsh-ide-lang-vue/`（Volar/Vitest/CDP）、`packages/runtimes/dsh-ide-runtime-node/` |

> 说明：本文依据当前仓库源码核对；Feature Catalog 当前为 26 项。文档与实现冲突时，始终以共享契约、内核源码与根守卫为准。

---

## 附录 A：契约速查（第三方必备）

> 更细的字段与代码样例见 `docs/language-plugins/onboarding.md`、`docs/language-plugins/v2-third-party.md` 与 `packages/base/dsh-ide-shared/src/language-v2/`；这里只列第三方直接依赖的硬契约。

### A.1 11 种 provider 角色

| 角色 | 类型 | 必须实现 | 可选实现 / 属性 | manifest 字段 |
| --- | --- | --- | --- | --- |
| `language-server` | Feature | `resolveServer` | `settingsFor` / `inspect` / `recoverStartupFailure` / `sourceRoots`；`documentProtocols` / `operations` | `features` |
| `native-semantic` | Feature | `handle(feature, version, request, ctx)` | — | `features` |
| `formatter` | Feature | `format` | `rangeFormat` | `features`（`formatting` / `rangeFormatting`） |
| `linter` | Feature | `lint` | `codeActions` | `features`（`diagnostics` / `codeActions`） |
| `test` | 角色 | `discover`、`run` | 能力 `rerunFailed`（仍需实现对应重跑语义） | `capabilities` ⊆ `discover` / `run` / `rerunFailed` |
| `debug-adapter` | 角色 | `resolveAdapter` 或 `createBackend` 至少一个 | `targetKinds` 必须非空；9 项能力按真实支持声明 | `capabilities`（9 项词表）、`targetKinds` |
| `debug-locator` | 角色 | `locate` | — | `capabilities: ["locate"]` |
| `knowledge` | 角色 | `docs` / `context` 至少实现一个 | — | `capabilities` ⊆ `docs` / `context` |
| `run` | 角色 | `templates` / `prepare` / `resolveArgv` 均可选实现（按需） | — | `capabilities` ⊆ `templates` / `prepare` / `resolveArgv` |
| `build` | 角色 | `detect`、`projectModel` | `unitForFile` / `classpath` / `compile` / `lspSettings` | `capabilities` ⊆ `detect` / `projectModel` / `classpath` / `compile` |
| `toolchain` | 角色 | `resolve` | `inspect` / `install` | `capabilities` ⊆ `resolve` / `inspect` / `install` |

- Feature 型 role 只能写 `features: [{ id, version }]`，不能写 `capabilities`；角色型只能写 `capabilities`，不能写 `features`。`version` 目前全部为 `1`。
- `debug-adapter` 九项能力：`attach`、`launch`、`conditionalBreakpoints`、`hitCondition`、`logPoints`、`evaluate`、`setVariable`、`exceptionBreakpoints`、`hotSwap`。只声明后端实测支持的能力（Java 只声明 `attach` / `evaluate` / `hotSwap`）。
- 不要在语言包里新增 role / capability / feature；需要新契约走平台 ADR。

### A.2 Feature Catalog v1（26 个，全部 `version: 1`）

- **导航 / 语义（22 个，允许 `language-server` 或 `native-semantic`，`primary` 取首个）**：`definition`、`declaration`、`typeDefinition`、`implementation`、`references`、`hover`、`completion`、`documentSymbols`、`workspaceSymbols`、`signatureHelp`、`rename`、`documentHighlight`、`foldingRange`、`selectionRange`、`semanticTokens`、`inlayHints`、`callHierarchyPrepare`、`callHierarchyIncomingCalls`、`callHierarchyOutgoingCalls`、`typeHierarchyPrepare`、`typeHierarchySupertypes`、`typeHierarchySubtypes`。
- **格式化（2 个，允许 `language-server` 或 `formatter`，`primary`）**：`formatting`、`rangeFormatting`。
- **聚合（2 个，`aggregate` 合并全部候选）**：`diagnostics`（`language-server` / `linter`）、`codeActions`（`language-server` / `linter` / `native-semantic`）。
- 动态能力 = manifest 声明 ∩ LSP 握手结果（如适用）；未声明 / 握手未给的能力返回 `unsupported`，不伪造空结果。

### A.3 manifest 与注册骨架

```json
{
  "schemaVersion": 1,
  "minPlatformVersion": "2.0.0",
  "id": "mylang",
  "name": "MyLang",
  "languages": [{ "id": "mylang", "name": "MyLang", "extensions": [".ml"] }],
  "editor": [{ "id": "mylang-editor", "languageId": "mylang", "syntax": true, "snippets": ["snippets/mylang.json"] }],
  "providers": [
    {
      "id": "server",
      "role": "language-server",
      "name": "MyLang language server",
      "scope": "language",
      "languages": ["mylang"],
      "features": [{ "id": "definition", "version": 1 }, { "id": "diagnostics", "version": 1 }],
      "settingsSchema": "settings/server.schema.json"
    }
  ],
  "permissions": ["project.read", "process.exec"]
}
```

> 上面是字段示意；`fileNames` / `firstLine` 只在需要时添加，并确保 `editor` / `providers` 与运行时注册逐项对齐。`dsh-pack.json` 也可换成 `package.json` 的 `dsh.pack`。

```ts
// 示意：真正的注册函数带 manifest 对账与错误处理，参考 Python 的 src/v2/register.ts
ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
  scope.effect(() => {
    const undo: (() => void)[] = []
    try {
      undo.push(platform.registerManifest(manifest, { schemas }))
      undo.push(platform.registerLanguage(languageDescriptor, { packId: manifest.id }))
      for (const provider of providers) {
        undo.push(platform.registerProvider({
          descriptor: provider,
          implementation: provider,
          packId: manifest.id,
          permissions: manifest.permissions ?? [],
        }))
      }
    } catch (error) {
      for (const dispose of undo.reverse()) dispose()
      throw error
    }
    return () => { for (const dispose of undo.reverse()) dispose() }
  }, 'dsh-ide-lang-mylang: v2 providers')
})
```

- 顺序固定：`registerManifest` → `registerLanguage` → `registerProvider`；没有自动扫描 manifest 的加载器。失败逆序回滚，清理闭包幂等；重复注册 id 抛错。
- `platform.reconcile(packId)` 必须通过：manifest 的 language / provider 集合、role、scope、languages、features / capabilities 与运行时注册完全一致；客户端 `registry.reconcileManifest` 对账编辑器贡献。
- 平台 / runs / tools 缺席时安静跳过（可选 `ctx.inject`）；需要 `devtoolsRunDomain` / `devtoolsRunAnchors` 时静态 `inject` 并在 `ctx.effect` 中注册；provider 构造不缓存权限 / 设置，用 getter。
- manifest 硬校验：`schemaVersion: 1`；`minPlatformVersion` 是 semver 且不高于平台；extensions 非空、小写带点、包内不重复；`editor[].languageId` 在 languages 中；snippets / settingsSchema 是安全相对路径；`scope: language` 必须有非空 languages；`availability` 只 `auto` / `optIn`；`priority` 有限数；顶层 `permissions` 只能取四词；未知 / 过高的版本、角色、能力、feature 版本或权限 → 可读 `issues` 或 negotiation 不可用。

### A.4 编辑器贡献

- 客户端入口用可选 `ctx.inject(['devtoolsEditorLanguages'])`，`scope.effect` 中先 `registerLanguage(LanguageDescriptor)` 再 `register(EditorLanguageContribution)`，并回收。
- `LanguageDescriptor`：`id`、`name`、`fileMatch { extensions, fileNames?, firstLine? }`。
- `EditorLanguageContribution`：`id` / `languageId`（必须与 manifest 一致）、`editing?`（`lineComments`、`blockComment`、`brackets`、`autoCloseBefore`、`wordCharacters`、`tabSize`、`hardTabs`、`indent`）、`syntax? { load(): Promise<{ extension }> }`、`snippets?`、`structure? { outline?, fold?, selection? }`、`embedded?`。
- 一个语言只允许一份贡献；语法懒加载，失败回退纯文本；片段定义在客户端模块内联并用 `registerSnippetDefinitions(languageId, defs)` 注册（客户端 bundle 不能读盘），与 `snippets/*.json` 由测试钉住一致。片段 JSON 格式、占位符与光标/选区行为见 [onboarding.md §6.1](onboarding.md#snippet-authoring)。
- 编辑器消费的 API：`devtoolsEditorLanguages`、`GET /devtools-languages/providers`、`POST /devtools-languages/feature`、`POST /devtools-languages/workspace-edit`；不要再用 v1 的 `EditorLanguageApi` / `devtoolsEditor`。

### A.5 权限、设置、解析与失败

| 权限 | 宿主端口（仅声明后注入） | 允许 | 不包含 |
| --- | --- | --- | --- |
| `project.read` | `WorkspaceReadPort`：`list` / `readFile` / `exists` / `search` | 工作区相对 URI 只读 | 越界 / 写文件 |
| `process.exec` | `ExecutionPort`：`exec` / `start` | 经执行底座按声明命令起进程 | 直接 `child_process`、绕过审批、任意长驻进程 |
| `external.read` | `ExternalReadPort`：`readFile` / `list` | 可信根内只读外部文档 / 源码 | 执行 / 写外部文件 |
| `network` | `NetworkPort`：`fetch` | provider 自己的 HTTP(S) | 子进程网络、artifact 安装 |

- 设置 Schema 支持 JSON Schema 子集：`type: object|string|number|boolean|array`、`title`、`description`、`default`、`enum`、`properties`、`required`、`additionalProperties`、`items`。合并顺序：schema 默认 → 用户全局 → 工作区项目（对象深合并，数组 / 标量覆盖）；按根隔离；保存后使会话失效、下次懒启动。密钥不进普通 Schema，走平台 secret。
- 解析：候选 = 已注册 / 启用 / 健康 / 声明该语言与 feature 且握手有效；默认只看 `availability: auto`；`optIn` 需用户显式启用；排序为用户顺序 → `priority` 降序 → canonical `ProviderId` 升序。
- 选择：`primary` 取第一个；`aggregate` 取全部并带来源（诊断 / 代码动作按 provider 精确去重）。请求执行失败归因到 provider，不静默换源；无候选返回 `unsupported`。
- 唯一失败形状：`{ providerId?, domain, code, message, logTail? }`；常见码：`unsupported`、`cancelled`、`timeout`、`provider-failed`、`invalid-request`、`invalid-response`、`permission-denied`、`not-found`、`ambiguous`。

### A.6 测试与命令

```bash
# 仓库内包（第三方按自己的工程脚本等价执行）
pnpm build
pnpm --filter @zhangzhian/dsh-ide-lang-python build
pnpm --filter @zhangzhian/dsh-ide-lang-python typecheck
pnpm --filter @zhangzhian/dsh-ide-lang-python test
node --test test/*.test.mjs                       # 仓库根守卫（仅仓库内）

# 真实工具验收：默认 skip，显式门控才运行；SKIP 不算 PASS
DSH_REAL_PYRIGHT=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs
DSH_REAL_JDTLS=1 node --test packages/languages/dsh-ide-lang-java/test/real-v2-jdtls.test.mjs
DSH_REAL_JDI=1 node --test packages/languages/dsh-ide-lang-java/test/real-v2-jdi.test.mjs
DSH_REAL_JAVA_TESTS=1 node --test packages/languages/dsh-ide-lang-java/test/v2.test.mjs

# 真实 DSH 安装 + Agent 验证
dsh plugin --profile web add <你的包>
```

- 测试用 `@zhangzhian/dsh-ide-languages/testing` 的 `createFakeLanguage` / `createFakeProviders` / `createFakeManifest` / `createFakeEditorContribution` / `installFakePack`，在真实 `LanguagePlatform` / `RoleGateway` / `EditorLanguageRegistry` 上测；不要 mock 内核内部。
- 每个真实工具测试都按 `DSH_REAL_<TOOL>=1` 门控；记录命令、env 与 pass / skip 原因。真实工具缺失时在用例内 `t.skip` 并写明原因。
- 根 `node --test test/*.test.mjs` 只跑仓库守卫（分类 / 发布清单 / 国际化 / 语言中立性等），不跑语言包测试；第三方无需这些守卫，但需自己的契约 / 真实 / 实装验收。
