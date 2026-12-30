<div align="center">

<img src="packages/base/dsh-ide/icon.svg" width="88" height="88" alt="DSH IDE" />

# DSH IDE

[![GitHub stars](https://img.shields.io/github/stars/zhanglaian/dsh-ide?style=social)](https://github.com/zhanglaian/dsh-ide)
[![npm version](https://img.shields.io/npm/v/@zhangzhian/dsh-ide)](https://www.npmjs.com/package/@zhangzhian/dsh-ide)
[![npm downloads](https://img.shields.io/npm/dm/@zhangzhian/dsh-ide)](https://www.npmjs.com/package/@zhangzhian/dsh-ide)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Website](https://img.shields.io/badge/website-dshremote.cn-blue)](https://dshremote.cn)

[English](README.en.md) | 简体中文

</div>

![DSH IDE 主界面：在 DeepSeek Harness 中打开 RuoYi-Vue，编辑启动类 RuoYiApplication.java，右侧是 Git 更改列表，底部是运行中的若依服务日志](docs/images/dsh-ide-main.png)

DSH IDE 是 DeepSeek Harness（DSH）的开源 IDE 插件组：在同一个工作窗口里提供编辑器、Git、运行与调试、终端、语言服务和构建工具。基础包开箱可用，再按项目需要安装 Java、TypeScript / JavaScript、Python、Vue、Node、Maven 或 Gradle 组合包；人和 Agent 共用同一套能力。官网与应用下载：[dshremote.cn](https://dshremote.cn)。

## 快速开始

前置条件：已安装 DeepSeek Harness，且 `dsh` 可在终端中运行。

```bash
# 安装基础 IDE
dsh plugin --profile web add @zhangzhian/dsh-ide
```

重启 DSH，在「插件」页确认 **DSH IDE** 已启用。基础包提供文件与编辑器、Git、启动管理、工作台、终端、IDE 配置和端口能力；它**不会**自动安装或启用下面这些可选组合包。

按项目需要再安装，命令相同，只需替换包名：

| 项目 | 可选组合包 |
| --- | --- |
| Java / Spring Boot | `@zhangzhian/dsh-ide-lang-java` + `@zhangzhian/dsh-ide-build-maven` 或 `@zhangzhian/dsh-ide-build-gradle` |
| TypeScript / JavaScript | `@zhangzhian/dsh-ide-lang-typescript` |
| Python | `@zhangzhian/dsh-ide-lang-python` |
| Vue 单文件组件 | `@zhangzhian/dsh-ide-lang-vue` |
| Node 项目运行 | `@zhangzhian/dsh-ide-runtime-node` |

例如，给一个 Maven 管理的 Java 项目补上语言服务：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-java @zhangzhian/dsh-ide-build-maven
```

## 能做什么

- **编辑器** — 文件树、搜索、多标签编辑与内容预览；支持语法高亮、补全、跳转、诊断和重构。
- **Git** — 查看差异与提交历史，完成暂存、提交、拉取、推送等常用操作。
- **运行、测试与调试** — 管理运行配置与实例，查看控制台与日志；在编辑器内运行测试、断点调试与热更新（取决于语言包）。
- **语言与构建扩展** — 语言服务、工具链和构建能力以独立插件包按需接入。
- **终端与工具窗** — 内置终端、输出/问题面板和构建工具窗。
- **Agent 协作** — 人和 Agent 共用同一份工作区、Git、运行、测试与语言服务能力，并通过工具协作。

## 未来考虑接入的语言

除已支持的 Java、TypeScript / JavaScript、Python 与 Vue SFC 外，目前只考虑这些常用主流语言（非承诺，按需求排优先级）：

Go、Rust、C、C++、C#、Kotlin、Swift、PHP、Ruby、Scala、Dart、R、Lua

欢迎在 Issue 中提出语言需求，也欢迎直接贡献语言包；接入方式见[新增 v2 语言包指南](docs/language-plugins/onboarding.md)。

## 包（20 个）

本仓库的包位于 `packages/`，按**语言服务 / 运行时 / 构建工具 / 平台组件**分为四类；分类标准见 [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md)。

### 语言服务（文件语言，`lang-*`）

| 包 | `languageId` | 提供什么 |
| --- | --- | --- |
| [`@zhangzhian/dsh-ide-lang-java`](packages/languages/dsh-ide-lang-java/README.md) | `java` | jdtls 语言服务与托管 Temurin JDK 21；补全、跳转、引用、实现、悬停、大纲、诊断；运行配置、gutter 锚点与热更新开发回路 |
| [`@zhangzhian/dsh-ide-lang-python`](packages/languages/dsh-ide-lang-python/README.md) | `python` | pyright 语言服务、解释器与 venv 发现、`python file` / `-m` 运行、Python 调试适配器 |
| [`@zhangzhian/dsh-ide-lang-typescript`](packages/languages/dsh-ide-lang-typescript/README.md) | `javascript`、`typescript` | 一个 tsserver 进程同时服务 JS 与 TS；补全、跳转、引用、悬停、大纲、工作区符号、诊断与重命名；tsconfig 感知与 `.ts/.tsx` 运行 |
| [`@zhangzhian/dsh-ide-lang-vue`](packages/languages/dsh-ide-lang-vue/README.md) | `vue` | Volar 2.x 的 Vue SFC 文件语言服务（补全、定义、类型定义、实现、引用、悬停、大纲、工作区符号、诊断）；优先使用项目 TypeScript |

### 运行时与工具链

`runtime-*` 提供运行时规格、运行贡献与运行锚点，**不注册** `languageId`、扩展名或 LSP；这些属于语言服务。

| 包 | 提供什么 |
| --- | --- |
| [`@zhangzhian/dsh-ide-runtime-node`](packages/runtimes/dsh-ide-runtime-node/README.md) | Node 运行时与包管理器选择、单文件运行锚点、`package.json` 脚本复用、项目模型与 CDP 调试适配器 |

### 构建工具

`build-*` 只提供项目模型、构建单元、classpath、编译与构建类运行配置（[ADR-0020](docs/adr/0020-build-tool-packages-and-gradle-adapter.md)），不提供文件语言身份。

| 包 | 提供什么 |
| --- | --- |
| [`@zhangzhian/dsh-ide-build-maven`](packages/builds/dsh-ide-build-maven/README.md) | Maven 项目模型、多模块依赖与 classpath、编译、运行集成、Maven 工具窗 |
| [`@zhangzhian/dsh-ide-build-gradle`](packages/builds/dsh-ide-build-gradle/README.md) | Gradle 项目模型、classpath、编译、工具链、依赖与任务树、Gradle 工具窗 |

### 平台与通用组件

| 包 | 职责 |
| --- | --- |
| [`@zhangzhian/dsh-ide`](packages/base/dsh-ide/README.md) | 基础组合包：安装入口，负责把下面的基础组件组合起来，并携带独立的 `@zhangzhian/dsh-remote` 依赖 |
| [`@zhangzhian/dsh-ide-shared`](packages/base/dsh-ide-shared/README.md) | 跨包共享的纯契约与纯函数：Language Platform v2（manifest、provider 角色、Feature Catalog、WorkspaceEdit、权限端口、编辑器语言）、IDE 数据根 helper 以及诊断、运行、构建、工具链、launch/detect 等 |
| [`@zhangzhian/dsh-ide-files`](packages/base/dsh-ide-files/README.md) | 文件树、搜索、预览与 CodeMirror 编辑器 |
| [`@zhangzhian/dsh-ide-git`](packages/base/dsh-ide-git/README.md) | 源代码管理面板与 `git_*` Agent 工具 |
| [`@zhangzhian/dsh-ide-runs`](packages/base/dsh-ide-runs/README.md) | 启动管理、运行实例、控制台与 `run_*` Agent 工具 |
| [`@zhangzhian/dsh-ide-languages`](packages/base/dsh-ide-languages/README.md) | 语言平台 v2 内核：语言 / Provider 注册表、Feature Resolver 与 Gateway、manifest 对账、权限端口与编辑器语言注册表、语言中心设置 / 状态 / 日志 / 受管产物安装器与 HTTP 端点 |
| [`@zhangzhian/dsh-ide-agent`](packages/base/dsh-ide-agent/README.md) | Agent 入口：`/ide` 命令（工作区诊断、语言服务状态 / 日志 / 重启 / 停止）与内嵌 `ide-workflow` Skill |
| [`@zhangzhian/dsh-ide-builtin-syntax`](packages/base/dsh-ide-builtin-syntax/README.md) | 内置语法包：经 v2 编辑器语言注册面提供常见文件格式的 CodeMirror 语法高亮与编辑元数据 |
| [`@zhangzhian/dsh-ide-workbench`](packages/base/dsh-ide-workbench/README.md) | 底部工作台：真实 PTY 终端、输出与问题页签，以及「IDE 配置」的语言中心节 |
| [`@zhangzhian/dsh-ide-terminal`](packages/base/dsh-ide-terminal/README.md) | 右侧栏终端，以及输出中 URL 到右侧栏浏览器页签的联动 |
| [`@zhangzhian/dsh-ide-config`](packages/base/dsh-ide-config/README.md) | 「IDE 配置」全局面板：按语言 / 技术域聚合插件贡献的设置节 |
| [`@zhangzhian/dsh-ide-picker`](packages/base/dsh-ide-picker/README.md) | 目录选择器宿主桥接，让远程浏览器中的「添加工作区」也能使用应用内目录选择 |
| [`@zhangzhian/dsh-ide-ports`](packages/base/dsh-ide-ports/README.md) | 端口注册表：TCP 探测、围栏路由与 SSE，供客户端自动发现与转发端口 |

## 参与贡献

欢迎 Issue、文档修订、Bug 修复与新的语言包 / provider。开始之前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。

- **加一个 v2 语言包**：先读[新增 v2 语言包指南（Python 示例）](docs/language-plugins/onboarding.md)或 [English onboarding guide](docs/language-plugins/onboarding.en.md)，以及[第三方语言包接入：manifest、权限与来源](docs/language-plugins/v2-third-party.md)。它把 manifest、provider 注册、运行 / 构建 / 工具链 / 测试 / 调试 / 知识、客户端编辑器贡献、测试与真实验收串成一条可执行流程，并用仓库内置 Python 包作完整样例；契约地图与 v1 → v2 迁移对照见[接入与迁移参考（中文）](docs/language-plugins/authoring.md)或 [English authoring guide](docs/language-plugins/authoring.en.md)。若要完整接入一整套能力（构建 / 工具链 / 运行 / 测试 / 调试 / 热更新 / Agent 工具面，对标 Java 现状），先读[完整语言接入蓝图](docs/language-plugins/full-integration.md)；只接语言服务最小闭环可直接按新增指南中与语言服务相关的步骤操作。
- **改核心或 UI**：先查 [ADR 索引](docs/adr/README.md) 与 [GLOSSARY.md](GLOSSARY.md)，了解已有契约与术语；改动后跑对应包测试与根级守卫。
- **发布与版本**：参见 [docs/releasing.md](docs/releasing.md)。提交影响公开包的改动时请加 changeset。
- **安全问题**：请不要先在公开 Issue 中披露细节，请按 [SECURITY.md](SECURITY.md) 通过 GitHub 私密漏洞报告提交。

## 许可证

[MIT](LICENSE) © 2026 zhian
