# 架构决策记录（ADR）索引

本目录按编号记录本仓库的架构决策。状态按正文与后续演进判定（文档清理核对日期：2026-12-30）：

- **现行**：仍然有效。
- **已修订**：主体仍有效，但已被后续 ADR 修订或补充。
- **已被取代**：整篇或核心契约已由后续 ADR / 方案取代。
- **历史 v1**：v1 语言平台时代的决策，v2（ADR-0035）已删除对应注册面或契约，仅保留作历史记录。

## 编号清理说明（2026-12-30）

清理前存在两组重号，已通过改名消除，正文未改：

- 原 ADR-0028（Gradle 工具窗）现为 [ADR-0039](0039-gradle-toolwindow.md)；[ADR-0028](0028-document-identity-and-providers.md)（文档身份）编号保持不变。
- 原 ADR-0030（语言服务安装归核心）现为 [ADR-0040](0040-language-service-install-owned-by-core.md)；[ADR-0030](0030-launch-attempt-and-run-failure.md)（启动尝试与启动失败）编号保持不变。
- 因此，2026-12-30 之前文档中的 `ADR-0028` 若指 Gradle 工具窗，现对应 ADR-0039；若指文档身份，仍是 ADR-0028。`ADR-0030` 若指语言服务安装，现对应 ADR-0040；若指启动尝试 / 语言插件诊断，仍是 ADR-0030。

## 索引

| 编号 | 标题 | 状态 |
| --- | --- | --- |
| [ADR-0001](0001-manual-run-configurations.md) | 运行配置是唯一启动入口，扫描器退役 | 现行 |
| [ADR-0002](0002-java-execution-and-hotswap.md) | Spring Boot 默认用 java + classpath 启动，mvn 只做构建期工具 | 现行 |
| [ADR-0003](0003-language-plugin-contract.md) | 语言能力由语言插件提供，核心只留基础设施 | 已被取代（由 ADR-0023、ADR-0035 取代；v1 语言插件契约） |
| [ADR-0004](0004-project-configuration.md) | 项目配置按工作区存本机 | 已修订（2026-11-21） |
| [ADR-0005](0005-dev-panel.md) | 开发面板是我们插件在右栏的唯一入口 | 现行 |
| [ADR-0006](0006-dev-context-and-tool-actions.md) | 运行入口共享一个开发上下文，工具用「动作」接入 | 现行 |
| [ADR-0007](0007-argfile-for-jvm-launches.md) | JVM 启动一律写 @argfile，classpath 不进命令行 | 现行 |
| [ADR-0008](0008-maven-provisioning.md) | Maven 由产品下载，JDK 只探测 | 现行 |
| [ADR-0009](0009-platform-ui-primitives.md) | 图标与弹窗只走平台 UI 基础件 | 已修订（图标口径由 ADR-0029 修订） |
| [ADR-0010](0010-bottom-tool-windows.md) | 底部工作台拆成六个工具窗，控制台按运行配置复用 | 现行 |
| [ADR-0011](0011-run-window-ownership.md) | 运行实例的窗口归属由「实例来源 + 运行模式」决定，不由 kind 决定 | 现行 |
| [ADR-0012](0012-source-file-launch-and-build-unit-resolution.md) | 启动前的「构建单元解析」与单文件运行 | 已修订（2026-11-19 / 2026-11-22 补充；部分由 ADR-0014 取代） |
| [ADR-0013](0013-editor-save-writes-straight-to-disk.md) | 编辑器保存按 VSCode 语义：直接写盘，不做版本守卫 | 现行 |
| [ADR-0014](0014-run-config-capability-is-resolved-host-side.md) | 运行配置的能力由宿主解析，客户端只读不推导 | 现行 |
| [ADR-0015](0015-language-service-exit-diagnosis.md) | 语言服务起不来时按它自己的日志判因；坏索引自动隔离重建 | 现行 |
| [ADR-0016](0016-child-output-utf8.md) | 子进程输出从源头钉成 UTF-8；日志入口摘掉注入带来的 banner | 现行 |
| [ADR-0017](0017-editor-keymap-single-source.md) | 编辑器键位以「命令表 + IDEA 模板 + 用户 patch」为单一事实来源 | 现行 |
| [ADR-0018](0018-language-build-tool-separation.md) | 语言与构建工具拆成独立注册面，Java 不依赖 Maven | 现行 |
| [ADR-0019](0019-environment-check-ownership.md) | 环境检查由插件声明、核心聚合、外壳渲染 | 已被取代（2026-12-06，由工具链显式配置方案取代） |
| [ADR-0020](0020-build-tool-packages-and-gradle-adapter.md) | 构建工具拆包与第二适配器（Gradle） | 现行 |
| [ADR-0021](0021-global-settings-and-toolchain-defaults.md) | 全局设置与工具链默认 | 现行 |
| [ADR-0022](0022-python-node-project-model.md) | Python / Node 项目模型不套用 JVM 构建工具契约 | 已修订（由 ADR-0034 修订第 7 条锚点债务，2026-12-20） |
| [ADR-0023](0023-generic-language-service-standard.md) | 通用语言服务与语言适配器标准 | 历史 v1（ADR-0035 整体删除 v1 注册面；曾由 ADR-0027、ADR-0028、ADR-0030、ADR-0032、ADR-0034 修订） |
| [ADR-0024](0024-language-taxonomy-and-package-categories.md) | 语言身份、文件语言与包分类 | 已修订（2026-12-18） |
| [ADR-0025](0025-reactor-graph-single-source-of-truth.md) | dev classpath 由工作区 reactor 图派生，`dependency:tree` 退出启动路径 | 现行 |
| [ADR-0026](0026-grow-blank-conversation-area.md) | 空白会话在打开文件时"长出"内容区，而不是新建会话或占用右栏 | 现行 |
| [ADR-0027](0027-language-service-auto-install.md) | 语言服务的自动安装与全局安装根 | 历史 v1（曾被 ADR-0040、ADR-0032 修订；ADR-0035 删除 v1 `installPlan`） |
| [ADR-0028](0028-document-identity-and-providers.md) | 文档身份是 URI，文档提供者是按 scheme 认领的注册项 | 现行 |
| [ADR-0029](0029-gradle-toolwindow-idea-tree.md) | Gradle 工具窗：IDEA 形状的一棵树、官方图标与 Options 脚注 | 现行 |
| [ADR-0030](0030-launch-attempt-and-run-failure.md) | 启动尝试与启动失败：失败进发起窗口，语言插件只产数据 | 已修订（由 ADR-0031 修订呈现细节；2026-12-18 移除外部检查） |
| [ADR-0031](0031-console-first-failure-and-problems-pane.md) | 失败只进控制台：编译阶段落构建窗，Problems 搬到控制台 | 现行 |
| [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md) | 语言服务产物与托管运行环境 | 历史 v1（v1 契约由 ADR-0035 取代；产物/托管根概念延续到 v2） |
| [ADR-0033](0033-generic-debug-backend-and-adapter-standard.md) | 通用调试后端与调试适配器标准 | 历史 v1（v1 调试注册面由 ADR-0035、ADR-0036 取代；`DebugBackend` 端口与九项能力词表仍沿用） |
| [ADR-0034](0034-plugin-owned-run-anchor-discovery.md) | 运行锚点发现归插件：编辑器 gutter ▶ 由客户端 detector 贡献 | 现行 |
| [ADR-0035](0035-language-platform-v2.md) | Language Platform v2：契约冻结与一次性切换 | 已修订（由 ADR-0036、ADR-0037 加法修订） |
| [ADR-0036](0036-debug-adapter-in-process-backend.md) | 调试适配器契约补丁：同进程调试后端进入 v2 | 现行 |
| [ADR-0037](0037-semantic-tokens-legend-and-signature-help.md) | 语义 token legend 与签名提示消费约定（Language Platform v2 W3） | 现行 |
| [ADR-0038](0038-language-center-and-ide-home.md) | 语言中心配置、状态与 IDE 数据目录 | 已修订（后续实现已变化：第 1 节「不恢复每服务 `installPolicy`」与当前实现不一致，以当前 README/authoring 为准） |
| [ADR-0039](0039-gradle-toolwindow.md) | Gradle 工具窗：init script 取模型、缓存指纹与工具链例外 | 现行 |
| [ADR-0040](0040-language-service-install-owned-by-core.md) | 语言服务安装归核心（适配器只声明 pin） | 历史 v1（v1 安装契约；ADR-0035 已删除 v1 `installPlan`） |
