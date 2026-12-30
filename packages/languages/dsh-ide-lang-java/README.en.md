English | [简体中文](./README.md)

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
