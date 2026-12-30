# 构建工具拆包与第二适配器（Gradle）

2026-11-21 决定：把 Maven 适配器从 Java 语言插件拆成独立组件包 `@zhangzhian/dsh-devtools-build-maven`，并新增同一契约下的 `@zhangzhian/dsh-devtools-build-gradle`；语言插件只经核心解析出的 JVM 构建端口消费构建能力，源码与依赖里不再出现具体构建工具。清单包默认带两个适配器，可单独禁用。

## 为什么现在拆

批次 1 刻意**没有**拆包（ADR-0018 决策 28）：当时只有一个构建工具实现，拆出来没有独立安装的收益，反而多一层包边界。拆包的前提在批次 4 已经齐了：

- 构建工具契约（`shared/build-tool.ts`）与四个端口成员（项目模型 / 文件→单元 / classpath / 编译）已被 Maven 适配器与「假构建工具」验收测试证明够用；
- 语言插件已经**不拿完整构建工具契约**，只经核心注入的 `JvmBuildPort`（ADR-0018 决策 7）；
- 核心的构建工具注册面、项目类型检查与设置计划提供者面都已存在，加一个适配器 = 注册一个贡献 + 一个工具链规格 + 一份运行贡献 + 一组环境检查。

第二个适配器出现正是「expand–contract」的 contract 阶段：拆包与 Gradle 同时做，才能验证「加构建工具不改核心」。

## 决定

1. **两个新组件包**：`dsh-devtools-build-maven` 与 `dsh-devtools-build-gradle`，各自带宿主半 + 客户端半（Maven 有工具窗；Gradle 第一期只有宿主能力面）。包结构、manifest、loader 行与其它组件包一致（一行一个包、可单独禁用）。
2. **语言插件零构建工具依赖**：`lang-java` 源码不再出现 Maven 词汇、不 import 构建工具包；它读「项目要求」（如 Java 版本）只经共享的**构建元数据约定**常量表（见债务下面第 2 条）。
3. **Gradle 适配器**实现同一份 `BuildToolContribution`：detect（根有 `build.gradle(.kts)`/`settings.gradle(.kts)`）、项目模型（`settings` 的 `include` → 构建单元）、文件→单元、classpath/compile（`./gradlew` 优先、否则 `gradle`；临时 init script 打印 runtimeClasspath / 执行 classes，零第三方依赖）、可选的 jdtls 构建配置；另有工具链规格（wrapper/`gradle` 解析、候选发现）、运行贡献与环境检查（`gradle.build` 等）。
4. **清单与守卫**：清单包 dependencies/peer 加两个包；`dev.patch.yml` 两行；patch / publish / locale / component-parity / css-namespace / 远程 parity 守卫全部覆盖新包；新增「语言插件不依赖具体构建工具包」的源码守卫。
5. **行为不变**：Maven 的构建工具贡献、工具链规格、运行贡献、环境检查、工具窗端点在搬包后逐项等价；旧的 `devtoolsMaven` 命名空间与原文件搬移，不复制第二份。

## 债务与已知边界

1. **构建元数据约定是临时债务**：`shared/build-metadata.ts` 只放常量（构建描述文件名、Java 版本属性键、历史 fallback via/recordKind 值），让语言插件保持零 Maven 词。等构建工具注册面能声明自己的元数据（例如 contribution 暴露「语言版本要求的读法」），这份常量表应删除、由注册面提供。ADR-0018 的中立契约原则不变。
2. **Gradle 的端到端验证边界**：本机没有 Gradle 发行版，自动化测试用假子进程覆盖 argv/输出解析与注册；真实 Gradle 项目（wrapper、daemon、多模块、热更新）与 Windows 的 `gradlew.bat` 属于真机人工闸门（票 33 Comments 同口径）。
3. **拆包不改变「组件包不能独立安装启用」的现状**（ADR-0018 决策 28 的物理约束仍在）：本次收益是边界、守卫与第二适配器验证，不是市场独立安装。

## Consequences

- 包数从 12 增到 14，锁步版本不变；清单包默认装齐两个适配器，用户可在 patch 里禁用其一。
- 语言插件体积/职责下降，Maven 与 Gradle 的实现细节互不可见；加第三个构建工具 = 新包 + 注册，核心与语言插件不改。
- 两个适配器的中立性守卫从「共享契约 + 核心新模块」扩展到「语言插件不依赖具体构建工具包」；核心仍然只认识契约。
