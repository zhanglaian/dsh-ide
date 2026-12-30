# Gradle 工具窗：init script 取模型、缓存指纹与工具链例外

> **编号说明（2026-12-30，文档清理）**：本文原编号为 ADR-0028，与
> [ADR-0028](0028-document-identity-and-providers.md) 重号；现改为 ADR-0039，内容未改。

2026-12-08 决定：Gradle 工具窗的数据模型由**临时 init script + base64 标记行**取得，不用 Tooling API；模型缓存用**构建文件内容指纹**而不是 mtime；工具链解析增加第④层「产品自装目录」，作为「不扫盘」的显式例外；面板 gate 按**工程类型**而不是命令可用性。四条一起构成 Gradle 工具窗的边界，后续改动需要新 ADR。

## 为什么

- **Tooling API 进不了本仓库的依赖约束**。Tooling API 需要额外的 `gradle-tooling-api` 工件与一条长期连接（provider / daemon 生命周期、协议版本随 Gradle 版本漂移）。本仓库的硬规则是构建工具包零第三方依赖、子进程能力由核心注入（[ADR-0018](0018-language-build-tool-separation.md)）。`--init-script` 是 Gradle 自带的能力：对 Groovy 与 Kotlin DSL 同样生效，不需要新增依赖，也不需要管理连接。
- **文本解析构建脚本必错**。`include`、插件、Kotlin DSL、多模块的组合下，静态解析只能得到近似答案；`gradle.projectsEvaluated` 里拿到的是 Gradle 自己的对象模型，项目 / 任务 / configuration / 依赖解析结果都是权威答案。
- **标记行是为了让 stdout 可解析**。Gradle 的 stdout 里混着 `BUILD SUCCESSFUL` 等噪声，JSON 又可能带换行；init script 把负载编码成 `DSH_GRADLE_MODEL:<base64>` / `DSH_GRADLE_DEPS:<base64>` / `DSH_GRADLE_WARN:<base64>` 单行，宿主按行前缀切、严格校验 base64 再解析。解析器是纯 TS，坏负载只产出稳定告警，不会让面板打不开。
- **mtime 是假信号**。`git checkout` 会刷新 mtime 但内容没变（不该失效），内容改了 mtime 没变时又必须失效。缓存键因此是「构建文件（路径 + 内容）+ 命令路径 + 影响模型的选项」的 SHA-256；文件集合按路径排序后再哈希，遍历顺序抖动不影响指纹。缓存只是加速项：读不到 / 坏 JSON / 写失败都退化成重新跑一次。
- **第④层不是扫盘**。用户从工具窗或项目配置点「下载」后，产品把 Gradle 装进自己的目录 `<toolchainRoot>/gradle/<version>`（与 Maven 的 `<toolchainRoot>/maven/<version>` 同口径）。解析第④层只列这个目录、只认合法 8.x 目录名，不读 `GRADLE_HOME` / `PATH`，不看 `~/.gradle/wrapper/dists`、IntelliJ 或 sdkman。它是「产品装的东西产品自己认识」，不是探测用户机器；没有这一层，下载完成后仍要用户手工把路径抄回设置。
- **gate 必须是工程类型**。根有 `build.gradle(.kts)` / `settings.gradle(.kts)` 才是 Gradle 工程；命令解析不出来只说明「没有 Gradle 可执行文件」。若按后者挂页，没装 Gradle 的 Gradle 工程会被藏起来 —— 而空态里的「下载 8.9 / 选择路径 / 打开设置」正是唯一的自救入口。`gradleDetect.gradle` 因此只回答工程类型，`source: 'none'` 才驱动空态。

## 决定

1. **模型来源**：`gradle.projectsEvaluated` 里收集 `allprojects` 的 path / name / dir / tasks / configurations，注册根任务 `dshGradleModel`；另一个根任务 `dshGradleDeps` 按 `-PdshProject` / `-PdshConfiguration` 打印声明与解析结果。统一 argv 为 `[gradle, --console=plain, --no-configuration-cache, -q, --init-script <file>, ...]`，cwd 永远是工作区根，任务用 `:path:task`（不用 `-p`）。
2. **模型缓存**：`<root>/.dshremote/gradle/model.json`，形状 `{ version, fingerprint, model }`；指纹按上面「为什么」一节的输入计算。缓存版本号随形状变化递增；缓存失效、损坏、写失败都不阻塞面板。
3. **工具链第④层**：`<toolchainRoot>/gradle/<最高合法 8.x>/bin/gradle`，默认 `toolchainRoot = ~/.dsh/devtools/toolchains`（可用 `DSH_DEVTOOLS_TOOLCHAINS` 改）。这是「不扫描系统 Gradle 安装」的唯一例外，且只覆盖产品自己的目录。
4. **面板 gate**：`gradleDetect` 只 stat 根构建文件；`gradle` = 工程类型，`source` 才是命令来源（`wrapper` / `configured` / `installed` / `none`）。客户端按会话动态注册 / 注销 `gradle` 页，空态看 `source === 'none'`。
5. **只装 8.x**：默认 8.9，拒绝 9.x 并给出原因（Gradle 9 移除了 Spring Boot 3.x 构建仍在用的 API）；版本线是常量，下载 URL 由版本号拼出。

## Considered Options

- **Tooling API**：模型最完整，但要额外依赖、连接管理与版本适配，违反零第三方依赖；init script 已能拿到工具窗需要的全部事实。
- **解析 `settings.gradle(.kts)` / `build.gradle(.kts)` 文本**：无依赖、快，但多模块 / Kotlin DSL / 插件会给出错误模型；只保留给「构建单元」这一层（`project-paths.ts` 的 `include` 解析）。
- **按 mtime 缓存**：实现简单，但 `git checkout` 造成假失效、内容不变也重跑真 Gradle。
- **把系统安装扫成第⑤层**：能少配一次路径，但与「显式三层、不扫盘」的产品口径冲突（[ADR-0021](0021-global-settings-and-toolchain-defaults.md)）；用户明确选择路径或下载才是可解释的来源。
- **按「命令是否可用」挂页**：非 Gradle 工程会出现无意义的入口，而缺 Gradle 的 Gradle 工程反而失去下载 / 选路径的自救入口。

## Consequences

- init script 的两个任务与三个标记前缀是**内部协议**：脚本与解析器各自引用各自的常量，写错会表现为「永远没有输出」；`test/gradle-init-script.test.mjs` 与 `test/gradle-model.test.mjs` 钉住形状。
- 模型只给事实，排序 / 归一到 `model.ts`（纯函数）里做：IDEA 分组顺序、根项目路径空串、目录相对工作区，都是产品口径，不散落在 Groovy 字符串里。
- 模型查询带 single-flight（工作区 + 命令为键），避免面板打开 / Reload / 切会话同时起多个 Gradle 进程抢同一个 daemon。
- 第④层是**已记录在案的例外**：以后若要扫描 `~/.gradle/wrapper/dists` 或 IDE 安装，需要新 ADR，不能顺手加一层。
- 下载安装仍走显式动作（工具窗空态 / 项目配置按钮），产品不会静默下载 Gradle，也不会下载 JDK。
- 面板 gate 与 Maven 同款（会话级检测 + 缓存）；非 Gradle 工程里没有 Gradle 图标，Gradle 工程即使未配置也保留页面。
