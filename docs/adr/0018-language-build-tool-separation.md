# 语言与构建工具拆成独立注册面，Java 不依赖 Maven

2026-11-21 决定：把「语言」「运行贡献」「构建工具」「环境检查」「工具链」拆成独立注册面，语言插件不再理解构建工具，Maven 成为可替换的构建工具适配器。契约与纯登记簿放 `shared`，Cordis `provide` 壳与聚合服务放 `runs`。批次 1 只做**目录级** seam（`lang-java/src/build/maven/`），**不新建 npm 包**；拆包推迟到出现第二个构建工具。

## 为什么

- 现状把两件事绑死：`java-application.recordKind = 'maven'`（`packages/dsh-devtools-lang-java/src/capabilities.ts:97`）、注册 `maven-goal`（`:115`）、Spring Boot 兜底 `mvn spring-boot:run`（`:72-78`）、锚点按 Maven 模块解析（`src/materialize.ts:54-69`）、dev 校验写死 `kind === 'maven'`（`src/dev/loop.ts:466`）、classpath 与编译靠 `mvn`（`src/dev/classpath.ts:411`、`src/dev/compiler.ts:471`）。用 Gradle 的用户无法只换构建工具而不动语言插件。
- 依赖不只穿过 `lang-java`，更穿过 core：`mavenInstall`（`runs/src/service.ts:2216`）、`mavenExecutableOf`（`runs/src/launch/toolchain.ts:491`）、`mavenWrapperOf`（`runs/src/toolchain/candidates.ts:298`）、jdtls 的 `mavenSettings`（`runs/src/service.ts:3563`）、`devMavenCommand`（`runs/src/config.ts:113`）都在 `runs`。所以「Java 不依赖 Maven」必须同时改两个面。
- core 中立是目标而不是现状：`runs` 现在有 20 个 Java 专属 `@Remote`（`javaInstall:2381` … `javaHover:3083`）、jdtls 会话（`:3336-3576`）、JDI 调试（`runs/src/debug/**`）、dev 进程与 watcher（`runs/src/dev/host.ts`、`runs/src/dev/watcher.ts`），`lang-java` 自己另有一份 `dev/watcher.ts`。

## 决定

1. **注册面清单**：`devtoolsLanguages`（保留）、`devtoolsRunContributions`（新）、`devtoolsBuildTools`（新）、`devtoolsEnvironments`（新）、`devtoolsToolchains`（新）。`devtoolsSetup` 是核心编排服务，不是注册面。
2. **运行贡献独立成面**：`RunTypeRegistration` / `LaunchViaRegistration` / `RunPreparationRegistration` 从 `LanguageRegistration` 移出，改由 `RunContributor`（`id` + 三类贡献）注册。语言插件与构建工具插件向同一个面贡献；`LanguageRegistration` 不再有这三个字段，也**不留转发兼容层**。core 的四个消费点（`resolveRunType`、`viaMode`、`preparationsFor`、`launchRunTypes`）改读新面。**修订 ADR-0003。**
3. **构建工具契约只描述构建**：`BuildToolContribution` = `id` / `label` / `buildFiles` / `detect` / `projectModel` / `unitForFile` / `classpath` / `compile` / `lspSettings?`。**不含 `environment` 字段**——环境检查是另一个消费者，构建工具插件把自己的检查注册到 `devtoolsEnvironments`。`lspSettings` 保留，因为它是构建工具交给核心 LSP 管线的值，不是独立消费面。
4. **`JvmBuildPort` 是 `BuildToolContribution` 的结构子集，不写 adapter**：插件只实现一份 contribution；由 **core** 解析当前工作区的构建工具，把 port 作为参数传进消费方上下文（锚点 materialize、dev loop 的校验/编译/classpath）。语言插件**不 inject** `devtoolsBuildTools`，拿不到完整注册面。
5. **物理形状照抄 `LanguageRegistry` 先例**：登记簿是 `shared` 里的纯类（幂等注销、订阅、revision），`runs` 只放 `ctx.provide(...)` 的 Cordis 插件壳；超时聚合、缓存、执行器这类有状态编排留在 `runs`。`shared` 新模块不 import cordis / `node:` / React。
6. **批次 1 不新建包**：Maven 适配器先落在 `lang-java/src/build/maven/`，`build-gradle` 出现时再拆包。理由：组件包**无法独立安装**（只有清单包声明 `dsh.bundle.patch`，单独 `dsh plugin add` 只当普通依赖处理；`disable` ≠ 卸载），拆包的「独立安装」收益不存在；「依赖方向强制」用目录 + 守卫即可拿到。**修订总体方案 §5.5 / §10.1 的批次口径。**
7. **中立性守卫分两层**：新模块禁词（`shared/src/{build-tool,environment,toolchain,setup}.ts` 与 `runs/src/{build,environment,setup,toolchain}/**` 不得出现 `java|maven|gradle|jdtls` 等词）+ 依赖方向（新模块不得 import 具体语言或构建工具包）。现有 `runs` / `workbench` 的落点不追改，列成债务清单（见 Consequences），由批次 1/2 逐条消灭。
8. **平台显式化**：新契约的路径与环境变量接口都带 `platform` 参数（`normalizePath(raw, platform)`、`envOf(..., platform)`、`EnvironmentContext.platform`、`SetupContext.platform`），不读 `process.platform`。真机 Windows 验证推迟到批次 1（`mvnw.cmd` 属于 Maven 适配器）。
9. **兼容口径**：锁步发布（全仓同 version），只为「插件未安装 / 被禁用」降级，不为「旧核心 + 新客户端」写端点探测与双分支。

## Considered Options

- **让 `BuildToolContribution` 复用 `LanguageRegistry`**（构建工具伪装成语言）：改动最小，但 `maven-goal` 永远活在语言模型里，正是本次要拆的耦合。
- **`lang-java` 直接 inject `devtoolsBuildTools`**：插件必须看完整注册面才能选，等于没拆；§5.3 明确要求窄面。
- **批次 1 就新建 `dsh-devtools-build-maven` 包**：包边界更硬，但实测搬迁量约 5,155 行客户端 UI + 647 行 service + 1,315 行 `maven/**` + `contract.ts` / `styles.ts` / `icons.tsx` / locale 千余行，而收益被「组件包不可独立安装」削掉一半；且 port 还没被第二个适配器验证。
- **环境检查挂在语言注册面上**：Maven 检查不属于 Java；只装 Maven 支持（没有 Java 语言插件）的用户拿不到检查。
- **守卫照 §4.4 字面覆盖整个 `runs` / `workbench`**：现有落点几百处，只能靠豁免表，守卫立刻变成噪音。

## Consequences

- `lang-java` 批次 1 出口：源码里 `maven` 只出现在 `build/maven/` 与测试；单文件运行改由 port 判定「有没有构建单元」，不再以「根目录有没有 `pom.xml`」判定。
- `runs` 批次 1 迁走 Maven 工具链、安装器、`devMavenCommand`、jdtls 的 `mavenSettings`；**Java 运行时（jdtls、JDI、dev host）仍留 `runs`**，等 `jvm` 插件再搬。所以「core 零 Java 词」不是批次 1 的验收项。
- `project.json` 不变（仍是 v1，`toolchain.jdk/maven` 键）；schema v2 不在本轮。
- 新增四个 `shared` 契约模块（`build-tool` / `environment` / `toolchain` / `setup`）与一个运行贡献面；`shared/package.json` 的 `exports` 要加条目，包内与根级测试都要覆盖。
- 遗留债务（守卫暂不覆盖、批次 1/2 逐条消灭）：
  - `lang-java`：Maven 绑定全线（`capabilities` / `materialize` / `dev/**` / `maven/**` / `service.ts` / client）。
  - `runs`：`launchKindOf` 的 5 值封闭映射（`runs/src/launch/build.ts:86-92`）、dev 请求写死 `kind:'maven'`（`:180`）、`ToolchainKind` 封闭联合（`runs/src/launch/toolchain.ts:30`）、候选契约 `jdk|maven`（`runs/src/toolchain/contract.ts:24`）、20 个 Java 端点、jdtls / debug / dev host。
  - `workbench`：环境提示只认 jdk/maven（`environment-hint.tsx:115-116`）、项目配置字段封闭（`project-config/model.ts:24,118`）、Maven 下载行（`ProjectConfigDialog.tsx:448`）。

## 附录：归属表

| 层 | 包 | 放什么 | 不许放什么 |
|---|---|---|---|
| 契约 | `shared` | 五个注册面的类型与纯函数、纯登记簿类 | IO、cordis、React、具体语言/构建工具逻辑 |
| 注册面 | `runs` | `provide` 壳、查找与生命周期、降级 | 具体 Maven/Java 逻辑 |
| 核心编排 | `runs` | launch / process / LSP / debug / 配置单写者 / 环境聚合 / 计划执行 | 语言与构建工具词汇（新模块内） |
| 外壳 | `workbench` | checklist / 计划视图 / 设置界面的通用渲染 | 语言与构建工具判断 |
| 插件 | `lang-java`、未来的 `build-*` | 自己的检测、项目模型、检查、文案、动作 | 跨插件直接 import、写别人的配置 |

## 后续实现

构建工具拆包与 Gradle 第二适配器见 [ADR-0020](0020-build-tool-packages-and-gradle-adapter.md)；本 ADR 的契约与注册面决策不变。
