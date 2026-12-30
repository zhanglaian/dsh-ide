[English](#english) | 简体中文

# @zhangzhian/dsh-ide-languages

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **宿主半**：`ctx.devtoolsLanguagePlatform`（`LanguagePlatform`）——语言与 Provider 注册表、Feature/角色解析器、Feature Gateway（取消/超时/错误归因）、健康/状态/日志尾、设置 Schema 解析、manifest 校验与对账、权限端口裁剪与空闲回收；`ctx.devtoolsKnowledge` 与只读知识查询工具；`ctx.devtoolsRoleGateway`（run/build/toolchain/test/debug 调度）；`ctx.devtoolsLanguageAgent`（Agent / `/ide` 命令共用的语言能力面）与 7 个 `ide_*` 语言 Agent 工具；真实 LSP 引擎；语言中心设置 / 状态 / 日志 / 启动·重启·停止 / 受管产物 HTTP 端点，以及宿主受管产物安装器（下载、sha256 校验、归档 / npm 包安装、锁、取消、进度、原子落位、registry 与日志脱敏）。
- **客户端半**：`ctx.devtoolsEditorLanguages`（`EditorLanguageRegistry`）——按 `languageId` 注册编辑器语言贡献、文件到语言解析、懒加载语法、失败回退纯文本；`/client` 导出片段引擎与编辑器贡献消费契约。
- **Fake Provider Harness**：`./testing` 为全部 11 个 Provider 角色提供假实现。
- **共享契约**：类型与纯函数在 `@zhangzhian/dsh-ide-shared/language-v2`。
- **权限、来源与知识工具**：provider 权限由所属语言包的 `dsh-pack.json` 声明（`project.read` / `process.exec` / `external.read` / `network`），宿主按 `portsFor(providerId)` 只注入已授予的端口，不提供直接写盘端口（项目写入走统一 WorkspaceEdit 网关）；日志、状态、诊断、测试、调试与知识条目均以 canonical `providerId`（`<pack>#<id>`）归因。`language_knowledge_query` 是只读 Agent 工具，仅查询 provider 返回带 `providerId` 与来源的条目，不会因安装语言包自动获得其他工具权限；宿主提供 `tools` 服务时才挂载，缺失时安静跳过。当前 DSH 插件页只读取 `locale/*.json` 的 `meta.title` / `meta.description`（及 README 详情），不读取 `dsh-pack.json` 权限；第三方接入、权限最小化与来源展示现状见仓库 `docs/language-plugins/v2-third-party.md`。

### Agent 语言工具

宿主提供 `ctx.devtoolsLanguageAgent`（`LanguageAgentApi`）：语言解析、通用 v2 Feature 请求、有界诊断汇总、语言服务状态/日志/启停。`/ide` 命令与 7 个工具共用该服务：`ide_diagnostics`（文件/目录/工作区）、`ide_definition`、`ide_references`、`ide_document_symbols`、`ide_code_actions`、`ide_language_services`、`ide_language_service_action`。路径为工作区相对路径、位置 0-based、输出有界；语言服务写动作遵守宿主审批。完整说明与示例见仓库 `docs/agent-tools.md`。

### Agent 构建工具

`ctx.devtoolsBuildAgent` 经 `devtoolsRoleGateway` 提供构建事实与异步编译（环境优先 `runs.workspaceEnvironment`）。5 个工具：`ide_build_modules`、`ide_build_classpath`、`ide_build_compile`（立即返回 `buildId`）、`ide_build_status`、`ide_build_cancel`；只读工具并发安全、输出有界。编译复用现有构建适配器（后台 Promise + 按 `sessionId + root` 隔离的有界 job 表），**不新建执行器 / 队列**，是「编译走运行队列」的务实替代。取消经 AbortController，适配器忽略 signal 时如实收尾。详见 `docs/agent-tools.md`。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- `@deepseek-ai/*` 由 DSH 安装提供，不重复打包。

---

## English

# @zhangzhian/dsh-ide-languages

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Host half**: `ctx.devtoolsLanguagePlatform` (`LanguagePlatform`) — language and provider registries, feature/role resolvers, feature gateway (cancellation/timeout/error attribution), health/status/log tails, settings-schema resolution, manifest validation and reconciliation, permission-gated ports, and idle reclaim; `ctx.devtoolsKnowledge` with the read-only knowledge tool; `ctx.devtoolsRoleGateway` (run/build/toolchain/test/debug dispatch); `ctx.devtoolsLanguageAgent` (the shared language surface for agents and the `/ide` command) with 7 `ide_*` language agent tools; `ctx.devtoolsBuildAgent` with 5 `ide_build_*` build agent tools; the real LSP engine; Language Center settings / status / log / start / restart / stop / managed-artifact HTTP endpoints, and the host managed-artifact installer (download, sha256 verification, archive / npm package install, locks, cancellation, progress, atomic placement, registry, and log redaction).
- **Client half**: `ctx.devtoolsEditorLanguages` (`EditorLanguageRegistry`) — registers editor language contributions by `languageId`, resolves files to languages, lazily loads syntax, and falls back to plain text on failure; `./client` exports the snippet engine and editor contribution contracts.
- **Fake Provider Harness**: `./testing` provides fake implementations for all 11 provider roles.
- **Shared contracts**: types and pure functions live in `@zhangzhian/dsh-ide-shared/language-v2`.
- **Permissions, sources, and knowledge tool**: provider permissions are declared by the owning language pack's `dsh-pack.json` (`project.read`, `process.exec`, `external.read`, `network`); the host injects only the ports granted by `portsFor(providerId)` and exposes no direct disk-write port (project writes go through the unified WorkspaceEdit gateway). Logs, status, diagnostics, tests, debugging, and knowledge entries are attributed with the canonical `providerId` (`<pack>#<id>`). `language_knowledge_query` is a read-only agent tool that queries providers for entries carrying `providerId` and a source; installing a language pack never grants other tool permissions automatically. It mounts only when the host provides the `tools` service and is skipped quietly otherwise. The current DSH plugin page reads only `meta.title` / `meta.description` from `locale/*.json` (plus the README detail) and does not read permissions from `dsh-pack.json`; see `docs/language-plugins/v2-third-party.md` in the repository for third-party integration, least-privilege guidance, and source-display status.

### Language agent tools

The host provides `ctx.devtoolsLanguageAgent` (`LanguageAgentApi`): language lookup, generic v2 feature requests, bounded diagnostics, and language-server status/logs/actions. The `/ide` command and 7 tools share it: `ide_diagnostics` (file/directory/workspace), `ide_definition`, `ide_references`, `ide_document_symbols`, `ide_code_actions`, `ide_language_services`, and `ide_language_service_action`. Paths are workspace-relative, positions are 0-based, output is bounded, and server actions follow host approval policy. See `docs/agent-tools.md` for the full reference.

### Build agent tools

`ctx.devtoolsBuildAgent` exposes build facts and asynchronous compilation through `devtoolsRoleGateway` (environment prefers `runs.workspaceEnvironment`). Five tools: `ide_build_modules`, `ide_build_classpath`, `ide_build_compile` (returns `buildId` immediately), `ide_build_status`, `ide_build_cancel`; read-only tools are concurrency-safe and output is bounded. Compilation reuses the existing build adapter (background Promise plus a bounded job table per `sessionId + root`) — **no new executor or queue**, a pragmatic substitute for "compile through the run queue". Cancellation uses an AbortController and reports the real outcome if the adapter ignores the signal. See `docs/agent-tools.md`.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation and is not bundled again.
