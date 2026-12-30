[English](#english) | 简体中文

# @zhangzhian/dsh-ide-build-gradle

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Gradle 构建工具组件**：Gradle 项目模型、classpath、编译、工具链、工具窗与运行集成。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-build-gradle
```

## 提供什么

- **项目模型与构建**：`settings.gradle(.kts)` 的 `include` 映射为构建单元；通过 init script 解析任务 / 配置与 classpath，编译执行 `:path:classes`，Java 目标版本经 `lspSettings` 交给语言服务。
- **工具链**：项目配置 `toolchain.gradle` → 项目 wrapper → 全局设置 `gradle.command` → 托管目录；默认安装 Gradle 8.9（只接受 8.x，校验 SHA-256），不扫描系统 Gradle。
- **Gradle 工具窗**：IDEA 形状的工程 → 任务 / 依赖树，支持重载（后台任务）、离线模式、守护进程状态 / 停止，以及任务执行、复制与定位。
- **运行集成**：工具窗与 `gradle.execute` 通过核心运行队列启动任务；Gradle 路径可在项目配置中覆盖。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 需要可用的 JDK 17+；不要求预装 Gradle（可用 wrapper、配置路径或托管安装）。
- 无额外依赖，`@deepseek-ai/*` 由 DSH 安装提供。

---

## English

# @zhangzhian/dsh-ide-build-gradle

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Gradle build-tool component** of `dsh-ide`: Gradle project model, classpath, compilation, toolchain, tool window, and run integration.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-build-gradle
```

## What it provides

- **Project model and build**: maps `settings.gradle(.kts)` `include` entries to build units; an init script resolves tasks / configurations and classpath, compile runs `:path:classes`, and the Java target goes to the language service via `lspSettings`.
- **Toolchain**: project config `toolchain.gradle` → project wrapper → global setting `gradle.command` → managed directory; installs Gradle 8.9 by default (8.x only, SHA-256 verified) and never scans system Gradle.
- **Gradle tool window**: an IDEA-shaped project → tasks / dependencies tree with background reload, offline mode, daemon status / stop, and task run, copy, and reveal actions.
- **Run integration**: the tool window and `gradle.execute` start tasks through the core run queue; the Gradle path can be overridden in project config.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires a usable JDK 17+; no preinstalled Gradle needed (wrapper, configured path, or managed install).
- No extra dependencies; `@deepseek-ai/*` comes from the DSH installation.
