[English](#english) | 简体中文

# @zhangzhian/dsh-ide-lang-java

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Java 语言服务**：jdtls 驱动的补全、跳转、引用、实现、悬停、大纲、诊断与重命名，以及 Java 运行、调试与热更新开发回路。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-java
```

## 提供什么

- **语言服务**：jdtls；使用 `~/.dsh/dshIDE/` 下托管的 jdtls 与 Temurin JDK 21，由 v2 language-server provider 定位并声明启动规格；缺失时给出可读原因。
- **编辑器能力**：补全、定义 / 声明 / 类型定义 / 实现、引用、悬停、大纲、工作区符号、诊断与符号重命名。
- **运行与项目配置**：Spring Boot、Java 应用运行模板，`.java` gutter 运行锚点，主类 / `@SpringBootApplication` 识别与 JDK 配置。
- **开发回路**：热更新开发循环与 JDWP 调试；编译、classpath 与项目模型通过 Maven / Gradle 构建包注入的端口获得。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- Maven / Gradle 工程分别搭配 `@zhangzhian/dsh-ide-build-maven` / `@zhangzhian/dsh-ide-build-gradle`。
- 默认使用托管 JDK 21；依赖其他 JDK 的项目可通过工具链设置指定 JDK。

---

## English

# @zhangzhian/dsh-ide-lang-java

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Java language service** of `dsh-ide`: jdtls-powered completion, navigation, references, implementation, hover, outline, diagnostics, and rename, plus Java runs, debugging, and the hot-reload dev loop.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-java
```

## What it provides

- **Language service**: jdtls; uses the managed jdtls and Temurin JDK 21 under `~/.dsh/dshIDE/`, located and declared by the v2 language-server provider, with readable reasons when missing.
- **Editor features**: completion, definition / declaration / type definition / implementation, references, hover, outline, workspace symbols, diagnostics, and rename symbol.
- **Runs and project config**: Spring Boot and Java application run templates, `.java` gutter run anchors, main-class / `@SpringBootApplication` detection, and JDK settings.
- **Dev loop**: hot-reload development and JDWP debugging; compile, classpath, and project model come through the port injected by the Maven / Gradle build packages.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Pair Maven / Gradle projects with `@zhangzhian/dsh-ide-build-maven` / `@zhangzhian/dsh-ide-build-gradle`.
- The default is the managed JDK 21; projects needing another JDK can select it through toolchain settings.
