[English](#english) | 简体中文

# @zhangzhian/dsh-ide-build-maven

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Maven 构建工具组件**：Maven 项目模型、classpath、编译、工具链、运行贡献与 Maven 工具窗。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-build-maven
```

## 提供什么

- **项目模型与构建**：`pom.xml` 与多模块结构映射为构建单元；文件归属最近的模块；classpath / 编译经 Maven 命令执行，`settings.xml` 通过 `lspSettings` 交给 Java 语言服务。
- **工具链**：项目配置 → 项目自带 `mvnw` / `mvnw.cmd` → 全局设置 `maven.command` → 托管安装；不读取 `MAVEN_HOME` / `M2_HOME` / PATH，也不扫描系统安装。
- **运行贡献**：`maven-goal` 运行类型与 `maven` 执行策略（Spring Boot 兜底命令）。
- **Maven 工具窗**：模块树、Profiles、Lifecycle、Plugins、Dependencies 与 Effective POM；刷新作为后台任务，按模块检查并下载缺失依赖。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 需要可解析的 Maven：项目 wrapper、已配置的 `maven.command`，或托管安装。
- 无额外依赖，`@deepseek-ai/*` 由 DSH 安装提供。

---

## English

# @zhangzhian/dsh-ide-build-maven

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Maven build-tool component** of `dsh-ide`: Maven project model, classpath, compilation, toolchain, run contributions, and the Maven tool window.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-build-maven
```

## What it provides

- **Project model and build**: maps `pom.xml` and multi-module structure to build units and each file to its nearest module; classpath / compile run through Maven commands; `settings.xml` is passed to the Java language service via `lspSettings`.
- **Toolchain**: project config → project `mvnw` / `mvnw.cmd` → global setting `maven.command` → managed install; never reads `MAVEN_HOME` / `M2_HOME` / PATH or scans system installs.
- **Run contributions**: the `maven-goal` run type and `maven` launch strategy (including Spring Boot fallback argv).
- **Maven tool window**: module tree, Profiles, Lifecycle, Plugins, Dependencies, and Effective POM; refresh runs as a background task that checks modules and downloads missing dependencies.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires a resolvable Maven: project wrapper, configured `maven.command`, or a managed install.
- No extra dependencies; `@deepseek-ai/*` comes from the DSH installation.
