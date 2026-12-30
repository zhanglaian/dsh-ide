English | [简体中文](./README.md)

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
