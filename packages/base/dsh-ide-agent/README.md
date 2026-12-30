[English](#english) | 简体中文

# @zhangzhian/dsh-ide-agent

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Agent 入口**（纯宿主组件，无客户端半）：把 IDE 的状态、诊断、语言服务运维、构建/编译与测试运行做成人类可直接调用的 `/ide` 命令，内置 `ide-workflow` Skill，并向模型注入少量 IDE 工作区事实。

## 安装

安装基础组合包即可；也可单独安装：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# 或
dsh plugin --profile web add @zhangzhian/dsh-ide-agent
```

## 提供什么

- **`/ide` 命令**（输出只进 UI、**不产生模型消息**，不是模型工具）：
  - 语言：`status`、`problems [path]`、`lsp status|logs <providerId> [lines]|restart <providerId>|stop <providerId>`、`help`。直接调用 `devtoolsLanguageAgent`（由 `@zhangzhian/dsh-ide-languages` 提供），与语言 Agent 工具共用同一份实现。
  - 构建：`build [modules [path]]`、`build classpath [--unit <unit> | --path <path>]`、`build compile [--unit <unit> | --path <path>]`、`build status <buildId>`、`build cancel <buildId>`。直接调用 `devtoolsBuildAgent`（由 `@zhangzhian/dsh-ide-languages` 提供）；`compile` 异步启动并立即打印 `buildId`，随后用 `status` 轮询有界结果、用 `cancel` 请求取消，最终状态以 `status` 为准。
  - 测试：`test list [path] [languageId]`（也支持 `--path <path>` / `--language <languageId>`）、`test run <providerId> [items...]`（items 可用空格或逗号分隔；省略 = 整个 provider）、`test result <runId>`、`test cancel <runId>`。直接调用 `runs` 服务的 `testDiscover` / `testRun` / `testCancel`（由 `@zhangzhian/dsh-ide-runs` 提供）；`run` 立即返回 `runId`，随后用 `result` 轮询、用 `cancel` 取消。
  - 句柄按会话 + 工作区根隔离；测试运行记录按会话有界保留（每会话默认至多 50 条，先淘汰最早完成的记录）。未知或跨会话句柄返回可读错误；取消后以 `status` / `result` 的最终状态为准。
- **内嵌 Skill `ide-workflow`**：覆盖何时使用 IDE 工具、`ide_diagnostics` → `ide_definition` / `ide_references` → 修改 → 构建/测试 → 复诊的推荐流程、语言服务状态 / 日志 / 重启、构建/测试/只读调试/端口工具、运行配置与托管运行、配置级持久化自动热更新（`run_config_update { configId, autoHotReload }`，启动后宿主自动 attach 并返回 `hotReload`，仅 Java/Maven）、Java 手动 attach 热更新（`dev_attach` / `dev_detach`、按 `runId` 查看状态与重载）与人类 `/ide build` / `/ide test` 命令、路径与工作区根约定、输出有界、错误处理，以及不得绕过宿主审批 / 沙箱。经宿主 `ctx.skills.register` 注册，模型与用户都可调用。
- **IDE 工作区事实上下文**：经 `ctx.systemPrompt.context` 注入有界的只读事实（工作区根、语言服务摘要、测试 provider 数、构建系统/单元摘要、运行配置数）；构建/运行配置事实后台异步刷新并缓存，不阻塞组装、不注入诊断/日志/选区。`required: false`，可由宿主运行时上下文抑制或卸载组件关闭。
- **有界输出**：诊断最多展示前 20 条；日志只回尾部（默认 40 行、最多 200 行），长行裁剪；`/ide build` 最多展示 20 个构建单元 / 20 条 classpath entries / 10 条编译诊断，编译输出与日志取尾部并限制行数；`/ide test` 最多展示 20 个 provider、每 provider 100 个树节点、5 条失败项，输出尾巴取尾部并限制行数；错误文案带下一步。
- **依赖说明**：语言/构建能力来自 `@zhangzhian/dsh-ide-languages`（`devtoolsLanguageAgent` / `devtoolsBuildAgent`），测试能力来自 `@zhangzhian/dsh-ide-runs`（`runs`）。对应包未安装或未启用时命令返回可读错误，不影响其他插件。

### 示例

```text
/ide build
/ide build modules src/App.java
/ide build compile --unit app
/ide build status build-...
/ide build cancel build-...
/ide test list src java
/ide test list --language java
/ide test run python#test tests/unit#test_add, tests/unit#test_sub
/ide test result test-...
/ide test cancel test-...
```

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 宿主需要装配 `commands` 与 `skills` 服务；`systemPrompt` 可选（缺失时对应能力静默不挂载，其他功能不受影响）。
- `/ide build` 需要 `devtoolsBuildAgent`；`/ide test` 需要 `runs` 的测试端点；缺失时命令返回可读错误。
- 本包不注册任何 Agent 工具，也不携带客户端半；语言 / 构建 / 测试等工具仍归各自领域包。工具与命令总览见仓库的 `docs/agent-tools.md`。

---

## English

# @zhangzhian/dsh-ide-agent

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **agent entry point** of `dsh-ide` (host-only, no client half): exposes IDE status, diagnostics, language-server maintenance, builds/compilation, and test runs through the human-facing `/ide` command, ships an embedded `ide-workflow` skill, and adds a small set of IDE workspace facts to the model's runtime context.

## Install

Install the base bundle, or this package alone:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# or
dsh plugin --profile web add @zhangzhian/dsh-ide-agent
```

## What it provides

- **`/ide` command** (UI text only, **never creates a model message**, and is not a model tool):
  - Language: `status`, `problems [path]`, `lsp status|logs <providerId> [lines]|restart <providerId>|stop <providerId>`, and `help`. Calls `devtoolsLanguageAgent` (provided by `@zhangzhian/dsh-ide-languages`) directly, sharing the same implementation as the language agent tools.
  - Build: `build [modules [path]]`, `build classpath [--unit <unit> | --path <path>]`, `build compile [--unit <unit> | --path <path>]`, `build status <buildId>`, and `build cancel <buildId>`. Calls `devtoolsBuildAgent` (provided by `@zhangzhian/dsh-ide-languages`) directly; `compile` starts asynchronously and prints a `buildId` immediately, then poll bounded results with `status` and request cancellation with `cancel`. The final state is whatever `status` reports.
  - Tests: `test list [path] [languageId]` (or `--path <path>` / `--language <languageId>`), `test run <providerId> [items...]` (items may be space- or comma-separated; omit items to run the whole provider), `test result <runId>`, and `test cancel <runId>`. Calls the `runs` service methods `testDiscover` / `testRun` / `testCancel` (provided by `@zhangzhian/dsh-ide-runs`) directly; `run` returns a `runId` immediately, then poll with `result` and cancel with `cancel`.
  - Handles are isolated by session + workspace root; test-run records are bounded per session (default at most 50, evicting the earliest finished record first). Unknown or cross-session handles return readable errors; after cancellation the final state is whatever `status` / `result` reports.
- **Embedded `ide-workflow` skill**: covers when to use IDE tools, the recommended `ide_diagnostics` → `ide_definition` / `ide_references` → edit → build/test → re-check flow, language-server status / logs / restart, build/test/read-only debug/port tools, run configurations and managed runs, persisted config-level auto hot reload (`run_config_update { configId, autoHotReload }`; the host attaches after launch and returns `hotReload`, Java/Maven only), manual Java attach hot reload (`dev_attach` / `dev_detach`, per-`runId` status/reload) plus the human `/ide build` / `/ide test` commands, path and workspace-root rules, bounded output, error handling, and the rule not to bypass host approval or sandboxes. Registered through the host `ctx.skills.register` and available to models and users.
- **IDE workspace facts context**: a bounded, read-only runtime context via `ctx.systemPrompt.context` (workspace root, language-service summary, test-provider count, build system/unit summary, run-configuration count). Build/run-config facts refresh asynchronously in the background and are cached; assembly is never blocked and diagnostics/logs/selections are not injected. `required: false`, so the host can suppress optional runtime context or the component can be disabled.
- **Bounded output**: diagnostics show at most the first 20 entries; logs return only the tail (default 40 lines, up to 200) with long lines clipped; `/ide build` shows at most 20 build units / 20 classpath entries / 10 compile diagnostics, with compile output and logs taken from the tail and line-limited; `/ide test` shows at most 20 providers, 100 tree nodes per provider, and 5 failures, with output tails taken from the end and line-limited; errors include a next step.
- **Dependencies**: language/build capabilities come from `@zhangzhian/dsh-ide-languages` (`devtoolsLanguageAgent` / `devtoolsBuildAgent`), and test capabilities come from `@zhangzhian/dsh-ide-runs` (`runs`). When the corresponding package is missing or disabled the command returns a readable error and other plugins are unaffected.

### Examples

```text
/ide build
/ide build modules src/App.java
/ide build compile --unit app
/ide build status build-...
/ide build cancel build-...
/ide test list src java
/ide test list --language java
/ide test run python#test tests/unit#test_add, tests/unit#test_sub
/ide test result test-...
/ide test cancel test-...
```

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- The host composes the `commands` and `skills` services; `systemPrompt` is optional (when absent the corresponding capability is simply not mounted; everything else keeps working).
- `/ide build` requires `devtoolsBuildAgent`; `/ide test` requires the `runs` test endpoints; when missing the command returns a readable error.
- This package registers no agent tools and ships no client half; language / build / test tools stay in their domain packages. See the repository's `docs/agent-tools.md` for the tool and command overview.
