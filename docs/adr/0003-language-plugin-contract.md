# 语言能力由语言插件提供，核心只留基础设施

> **状态注记（2026-12-30，文档清理加注）**：v1 语言插件契约已被
> [ADR-0023](0023-generic-language-service-standard.md)、
> [ADR-0035](0035-language-platform-v2.md) 取代；正文保留不改，仅作历史记录。

> **修订（2026-11-21）**：运行配置类型、启动方式（via）与准备步骤已从
> `LanguageRegistration` 提取为独立的运行贡献面（`RunContributor`），语言插件与
> 构建工具插件都向它贡献、不再挂在语言上。语言与构建工具的分界见
> [ADR-0018](0018-language-build-tool-separation.md)。

> **修订（2026-11-19）**：能力清单已不止四类 —— 新增可选的 `preparations`
> （启动前准备步骤，见 ADR-0012 的修订注记与 `.scratch/launch-prepare/`）。
> 本 ADR 的「四类」是当时的范围，不构成封闭清单；以
> `packages/dsh-devtools-shared/src/language.ts` 的 `LanguageRegistration` 为准。

2026-11-16 决定：每种语言是一个独立的 DSH 插件（如 `dsh-devtools-lang-java`），向核心注册四类能力：运行配置类型、dev loop（编译 + 重载策略）、语言服务（LSP 启动命令）、编辑器能力（跳转/结构/引用/诊断）；`detect`（发现可运行目标）为可选。核心 `runs`/`files` 只提供进程与终端、gutter 锚点、运行配置存储与 UI、通用 LSP 客户端、JVM 调试与 HotSwap 工具箱。

## Consequences

- 加语言 = 装插件，不重编任何 native 二进制。
- Java 分三步从核心抽出：① 定义契约与注册表，现有 jdtls/java 端点改走注册表（行为不变）→ ② 把 Java 检测、运行配置模板、dev/热更新搬进 `lang-java` → ③ 用假语言插件做扩展性验收。
- 运行配置的 `kind`/`via` 从封闭枚举改为由插件注册，存储 schema 必须兼容旧值。
- Maven 工具窗属于 `lang-java`，没装 Java 插件的项目不出现 Maven 入口。

## 实现说明（票 11 / B2，2026-11-16）

契约与注册表落地位置（**外部语言插件与核心内建 provider 走同一个注册面**）：

- 契约与纯注册表：`@zhangzhian/dsh-devtools-shared/language`（`packages/dsh-devtools-shared/src/language.ts`）
  - `LanguageRegistration`：`id` / `label` / `extensions` + 四类能力 + 可选 `detect`；
  - `RunTypeRegistration`（`kind` → 默认 `via`、实例分类 `recordKind`）、`LaunchViaRegistration`（`spawn` / `dev`）；
  - `DevLoopRegistration`（哪些运行类型用哪套编译+重载策略、支持 `hotswap` / `restart`）；
  - `LspRegistration`（`extensions`、`resolveServer(context) → {command,args,env?,options?}`、可选 `inspect`）；
  - `EditorRegistration`（能力声明 + `providers` 钩子：`definition` / `references` / `implementation` /
    `documentSymbols` / `diagnostics` / `hover`）；
  - `DetectRegistration`（**可选**：只登记身份，扫描管线在票 12 随 Java 检测搬进语言插件）；
  - `LanguageRegistry`：登记簿 + 校验（重复 id / 扩展名被别的语言占用 → 注册即抛）、文件→语言路由、
    变更订阅。零运行时依赖，可脱离宿主单测。
- 宿主服务：`ctx.devtoolsLanguages`（`dsh-devtools-runs` 的 `src/language/service.ts` 里的
  **Cordis 插件** `LanguageRegistryPlugin` 提供）。
  - **装配顺序**：`runs/src/index.ts` 的 `if (config.enabled) {` 守卫内**第一行**
    `ctx.plugin(LanguageRegistryPlugin, config)`，紧跟 `ctx.plugin(RunsService, config)`。
    注册表插件先 provide `devtoolsLanguages` 并登记 core 的通用运行类型
    （`npm-script` / `command` / `compose`）；`RunsService` 静态 inject 这个服务，语言插件同样用
    `ctx.inject(['devtoolsLanguages'])` 注册。
  - **为什么是插件而不是在 `apply()` 里就地 provide**（返工修正）：注册表的 `provide` / `register`
    必须挂在 runs 插件自己的 scope 上，随 runs 卸载一起回收；早期版本在 `apply()` 里用**根 ctx**
    的 `ctx.effect` + `ctx.provide` 挂服务 → 泄漏到根上下文（本仓库反复强调的「不能绑根 ctx」那类
    问题），而且插在 `ctx.plugin(` 前会破坏 `test/component-parity.test.mjs` 钉的
    「`ctx.plugin(...)` 必须紧跟 `if (config.enabled)`」入口形状。现在 `enabled = false` 时注册表
    服务根本不会提供（和「runs 整个关掉」的语义一致），入口形状也与 git 包保持镜像一致。
  - 内建 Java provider（`src/language/builtin.ts`）由 `RunsService` 构造时注册：**包装现有
    jdtls/java/dev/maven 实现**（钩子闭包到服务方法），和未来 `dsh-devtools-lang-java` 的注册形态一致。
- 核心取能力的**指定路径**（票 11 判据，不要求全仓零 java/maven 字样）：
  - `launch/build.ts`：`kind`/`via` 解析、`spawn`/`dev` 分支、`RunRecord.kind` 全部查注册表；
  - `launch/validate.ts`：保存前的 kind/via 校验查注册表；
  - `service.ts`：`launchRun` 传活注册表、dev 分支查 `devLoopForRunType`；
    jdtls 的 locate/argv 经 `LspRegistration.resolveServer` 回到内建 provider；
    Java 编辑器的跳转/引用/实现/大纲/诊断/hover 经 `EditorRegistration.providers` 分派；
  - `language/wiring` 回归测试（`test/language-wiring.test.mjs`）把上述接线钉在源码上。
- **存储兼容**：`LaunchConfigKind` / `LaunchVia` 由封闭枚举改为开放字符串；`launch/store.ts` 的
  zod schema 收非空字符串，`reviveConfig` **保留**未知 kind（旧版会静默改写成 `command` —— 那会
  在"换台机器/装回插件"后跑错命令）。旧 fixture（`spring-boot`/`java-application`/`maven`/`java`）
  照常 revive。
- **降级**：注册表为空（测试里模拟"没装 Java 插件"）时核心照常启动；Java/Maven/dev 端点返回可读的
  "没有语言插件"（不抛、不崩），gutter Java 锚点拒绝并说明；`npm-script` / `command` / `compose`
  仍可用。内建 provider 注册时行为与票 11 之前一致（既有测试全绿 + 新降级用例）。
- 搬家路线不变：票 12（运行配置模板/检测）→ 票 13（dev loop）→ 票 14（Maven 工具窗 + LSP/编辑器实现）
  把 `src/language/builtin.ts` 里的内建 Java provider 内容搬进 `dsh-devtools-lang-java`；注册表契约
  与核心分派路径不需要再改。

## 实现说明（票 12 / B3，2026-11-16）

Java 的运行配置模板、gutter 锚点、可运行目标发现已从 core 抽进独立插件
`@zhangzhian/dsh-devtools-lang-java`（`packages/dsh-devtools-lang-java/`，host-only）：

- 注册面扩展（`@zhangzhian/dsh-devtools-shared/language`）：`RunAnchorRegistration`
  （`want` / `matches` / `materialize`，允许 async）、`DetectRegistration`
  （`buildFiles` + `detect` 钩子）、`RunTypeRegistration.augmentArguments`（模板专属参数拼法）、
  `LegacyPlanMapping`（旧启动列表 → 模板）、`ProjectConfigGroup`（票 07 分组）、
  `JvmLanguageRuntime`（core 提供的通用 JVM 能力面）。
- 类型搬家：`LaunchConfig` / `LaunchCandidate` / `DetectOptions` / `AnchorMaterializeInput`
  等操作契约搬到 `shared/src/launch.ts`（runs 只 re-export，客户端 import 路径不变）。
- **core 里不再注册 java**：runs 只 provide `devtoolsJvm`（通用 LSP/JVM 能力面，实现暂时留
  core，票 13/14 再搬）并注册 core 通用运行类型（npm-script / command / compose）；
  `buildLaunch` / `validateLaunchConfig` / `migrate` / `store` / `detect` / 锚点路径全部经
  注册表分派，Maven/Spring Boot 词汇只留在语言插件（及票 13/14 才搬走的 dev/maven 实现）。
- lang-java 的注册钩子回调 `ctx.devtoolsJvm`（resolveServer / inspect / editor providers），
  所以「注册在插件、实现留在 core」两件事同时成立；票 13（dev loop）/14（Maven 工具窗 + LSP
  实现）搬家时注册表与核心分派路径不用再改。
- 降级：没装 lang-java 时注册表里没有 java 的运行类型 / 锚点 / detect / devLoop / lsp /
  editor —— host 层真实隐藏（gutter Java 锚点拒绝、launch 给可读原因、Java/Maven/dev 端点
  不可用）；`npm-script` / `command` / `compose` 照常工作。
- 已知遗留（交接票 13/14）：core 的 `detect/gradle.ts` 仍有 `spring-boot` 任务启发式（Gradle
  属 JVM 生态，随下一批语言能力扩展迁移）；`dev/**` 与 `maven/**` 的实现仍在 core。
