English | [简体中文](./README.md)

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
