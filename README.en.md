<div align="center">

<img src="packages/base/dsh-ide/icon.svg" width="88" height="88" alt="DSH IDE" />

# DSH IDE

[![GitHub stars](https://img.shields.io/github/stars/zhanglaian/dsh-ide?style=social)](https://github.com/zhanglaian/dsh-ide)
[![npm version](https://img.shields.io/npm/v/@zhangzhian/dsh-ide)](https://www.npmjs.com/package/@zhangzhian/dsh-ide)
[![npm downloads](https://img.shields.io/npm/dm/@zhangzhian/dsh-ide)](https://www.npmjs.com/package/@zhangzhian/dsh-ide)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Website](https://img.shields.io/badge/website-dshremote.cn-blue)](https://dshremote.cn)

[简体中文](README.md) | English

</div>

![DSH IDE main window: RuoYi-Vue open in DeepSeek Harness with the RuoYiApplication startup class in the editor, the Git pane on the right, and a running RuoYi service log at the bottom](docs/images/dsh-ide-main.png)

DSH IDE is an open-source set of IDE plugins for DeepSeek Harness (DSH): an editor, Git, run/debug, terminal, language services, and build tools in one working window. The base bundle works out of the box; add Java, TypeScript / JavaScript, Python, Vue, Node, Maven, or Gradle bundles as needed. People and agents share the same capabilities. Website and downloads: [dshremote.cn](https://dshremote.cn).

## Quick start

Prerequisite: DeepSeek Harness is installed and `dsh` is available on your `PATH`.

```bash
# Install the base IDE bundle
dsh plugin --profile web add @zhangzhian/dsh-ide
```

Restart DSH and confirm **DSH IDE** is enabled on the Plugins page. The base bundle includes files and editor, Git, run management, the bottom workbench, terminal, IDE configuration, and port discovery. It **does not** install or enable any optional bundle below.

Add optional bundles as needed; use the same command with a different package name:

| Project | Optional bundles |
| --- | --- |
| Java / Spring Boot | `@zhangzhian/dsh-ide-lang-java` + `@zhangzhian/dsh-ide-build-maven` or `@zhangzhian/dsh-ide-build-gradle` |
| TypeScript / JavaScript | `@zhangzhian/dsh-ide-lang-typescript` |
| Python | `@zhangzhian/dsh-ide-lang-python` |
| Vue single-file components | `@zhangzhian/dsh-ide-lang-vue` |
| Running Node projects | `@zhangzhian/dsh-ide-runtime-node` |

For example, a Maven-managed Java project:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-java @zhangzhian/dsh-ide-build-maven
```

## What you get

- **Editor** — file tree, search, tabbed editing, and content previews, with syntax highlighting, completion, navigation, diagnostics, and refactoring.
- **Git** — review diffs and history, and stage, commit, pull, push, and more.
- **Run, test, and debug** — manage run configurations and instances and inspect consoles and logs; run tests, set breakpoints, and use hot reload from the editor (depending on the language pack).
- **Language and build extensions** — language services, toolchains, and build support are installed as separate bundles on demand.
- **Terminal and tool windows** — built-in terminal, output/problems panels, and build tool windows.
- **Agent collaboration** — people and agents share the same workspace and Git, run, test, and language-service capabilities through tools.

## Future language support

In addition to the supported Java, TypeScript / JavaScript, Python, and Vue SFC, we currently consider only these common mainstream languages (not a commitment; priority follows demand):

Go, Rust, C, C++, C#, Kotlin, Swift, PHP, Ruby, Scala, Dart, R, Lua

Suggestions and language-pack contributions are welcome! See the [v2 language-pack onboarding guide](docs/language-plugins/onboarding.en.md) to get started.

## Packages (20)

Packages live under `packages/` and fall into four categories: language services, runtimes, build tools, and platform components. See [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md) for the taxonomy.

### Language services (file languages, `lang-*`)

| Package | `languageId` | What it provides |
| --- | --- | --- |
| [`@zhangzhian/dsh-ide-lang-java`](packages/languages/dsh-ide-lang-java/README.en.md) | `java` | jdtls and a managed Temurin JDK 21; completion, navigation, references, implementations, hover, outline, diagnostics; run configurations, gutter anchors, and hot-reload development loop |
| [`@zhangzhian/dsh-ide-lang-python`](packages/languages/dsh-ide-lang-python/README.en.md) | `python` | pyright language service, interpreter and venv discovery, `python file` / `-m` execution, Python debug adapter |
| [`@zhangzhian/dsh-ide-lang-typescript`](packages/languages/dsh-ide-lang-typescript/README.en.md) | `javascript`, `typescript` | One tsserver process for JS and TS; completion, navigation, references, hover, outline, workspace symbols, diagnostics, rename; tsconfig awareness and `.ts/.tsx` execution |
| [`@zhangzhian/dsh-ide-lang-vue`](packages/languages/dsh-ide-lang-vue/README.en.md) | `vue` | Volar 2.x file-language service for Vue SFCs (completion, definition, type definition, implementation, references, hover, outline, workspace symbols, diagnostics); prefers the project TypeScript |

### Runtimes and toolchains

`runtime-*` packages supply runtime specs, run contributions, and run anchors. They do **not** register a `languageId`, extensions, or LSP; those belong to language services.

| Package | What it provides |
| --- | --- |
| [`@zhangzhian/dsh-ide-runtime-node`](packages/runtimes/dsh-ide-runtime-node/README.en.md) | Node runtime and package-manager selection, single-file run anchors, reuse of `package.json` scripts, project model, and CDP debug adapter |

### Build tools

`build-*` packages only supply project models, build units, classpaths, compilation, and build-launch configurations ([ADR-0020](docs/adr/0020-build-tool-packages-and-gradle-adapter.md)); they do not provide a file-language identity.

| Package | What it provides |
| --- | --- |
| [`@zhangzhian/dsh-ide-build-maven`](packages/builds/dsh-ide-build-maven/README.en.md) | Maven project model, multi-module dependencies and classpath, compilation, run integration, Maven tool window |
| [`@zhangzhian/dsh-ide-build-gradle`](packages/builds/dsh-ide-build-gradle/README.en.md) | Gradle project model, classpath, compilation, toolchains, dependency/task trees, Gradle tool window |

### Platform and shared components

| Package | Responsibility |
| --- | --- |
| [`@zhangzhian/dsh-ide`](packages/base/dsh-ide/README.en.md) | Base bundle and install entry point; composes the base components and carries the separate `@zhangzhian/dsh-remote` dependency |
| [`@zhangzhian/dsh-ide-shared`](packages/base/dsh-ide-shared/README.en.md) | Shared pure contracts and helpers: Language Platform v2 (manifest, provider roles, Feature Catalog, WorkspaceEdit, permission ports, editor language), the IDE data-root helper, plus diagnostics, run, build, toolchain, launch/detect, etc. |
| [`@zhangzhian/dsh-ide-files`](packages/base/dsh-ide-files/README.en.md) | File tree, search, previews, and CodeMirror editor |
| [`@zhangzhian/dsh-ide-git`](packages/base/dsh-ide-git/README.en.md) | Source-control panel and `git_*` agent tools |
| [`@zhangzhian/dsh-ide-runs`](packages/base/dsh-ide-runs/README.en.md) | Run management, instances, consoles, and `run_*` agent tools |
| [`@zhangzhian/dsh-ide-languages`](packages/base/dsh-ide-languages/README.en.md) | Language Platform v2 kernel: language / provider registries, feature resolver and gateway, manifest reconciliation, permission ports, editor language registry, and Language Center settings / status / logs / managed artifact installer with HTTP endpoints |
| [`@zhangzhian/dsh-ide-agent`](packages/base/dsh-ide-agent/README.en.md) | Agent entry: the `/ide` command (workspace diagnostics, language-server status / logs / restart / stop) and the embedded `ide-workflow` skill |
| [`@zhangzhian/dsh-ide-builtin-syntax`](packages/base/dsh-ide-builtin-syntax/README.en.md) | Built-in syntax pack: CodeMirror syntax highlighting and editing metadata for common file formats through the v2 editor language registration surface |
| [`@zhangzhian/dsh-ide-workbench`](packages/base/dsh-ide-workbench/README.en.md) | Bottom workbench: real PTY terminal, output and problems tabs, plus the Language Center section in **IDE Config** |
| [`@zhangzhian/dsh-ide-terminal`](packages/base/dsh-ide-terminal/README.en.md) | Right-sidebar terminal and URL-to-browser-tab integration |
| [`@zhangzhian/dsh-ide-config`](packages/base/dsh-ide-config/README.en.md) | Global **IDE Config** panel that aggregates sections contributed by plugins under language / technology domains |
| [`@zhangzhian/dsh-ide-picker`](packages/base/dsh-ide-picker/README.en.md) | Directory-picker host bridge so **Add workspace** works through the in-app picker from remote browsers too |
| [`@zhangzhian/dsh-ide-ports`](packages/base/dsh-ide-ports/README.en.md) | Port registry: TCP probing, fenced routes, and SSE for client-side port discovery and forwarding |

## Contributing

Issues, documentation fixes, bug fixes, and new language packs / providers are welcome. Please read [CONTRIBUTING.en.md](CONTRIBUTING.en.md) first (also available [in Chinese](CONTRIBUTING.md)).

- **Add a v2 language pack**: start with the [v2 language-pack onboarding guide (Python example)](docs/language-plugins/onboarding.en.md) (also available [in Chinese](docs/language-plugins/onboarding.md)) and [Third-party language packs: manifest, permissions, and provenance](docs/language-plugins/v2-third-party.md). It connects manifest, provider registration, run / build / toolchain / test / debug / knowledge, the client editor contribution, tests, and real-tool acceptance into one executable flow, with the built-in Python package as the complete example. For the contract map and v1 → v2 migration mapping, see the [integration and migration reference](docs/language-plugins/authoring.en.md) or [中文版](docs/language-plugins/authoring.md). For a complete Java-parity integration (build / run / test / debug / hot reload / Agent tools), read the [full language integration blueprint](docs/language-plugins/full-integration.md); the onboarding guide also covers the minimal language-service loop.
- **Change the core or UI**: check the [ADR index](docs/adr/README.md) and [GLOSSARY.md](GLOSSARY.md) first, then run the affected package tests and root guards.
- **Releases**: see [docs/releasing.md](docs/releasing.md) (Chinese) and add a changeset for changes to published packages.
- **Security**: please do not disclose details in a public issue first; follow [SECURITY.md](SECURITY.md) and report through GitHub private vulnerability reporting.

## License

[MIT](LICENSE) © 2026 zhian
