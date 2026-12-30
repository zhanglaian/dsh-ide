[English](#english) | 简体中文

# @zhangzhian/dsh-ide-lang-typescript

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **TypeScript / JavaScript 语言服务**：`typescript-language-server` 驱动补全、跳转、引用、悬停、大纲、工作区符号、诊断与重命名，并提供项目模型与运行。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-typescript
```

## 提供什么

- **语言服务**：一个 tsserver 进程同时服务 JS 与 TS；使用托管的 `typescript-language-server@^6` 与共享 `typescript` runtime（5.9.3），项目自带 `node_modules/typescript` 时优先使用。
- **编辑器能力**：补全、定义 / 声明 / 类型定义 / 实现、引用、悬停、大纲、工作区符号、保存后诊断与符号重命名（`Shift+F6`）。
- **项目模型**：读取 `tsconfig.json` / `jsconfig.json`，处理 `extends`、`references`、`include` / `exclude` 与常用编译选项。
- **运行**：`.ts/.tsx/.mts/.cts` gutter 锚点与运行配置；启动时按项目 `tsx` → 项目 `ts-node` → `package.json` 脚本 → `tsc` 编译后用 `node` 的顺序选择运行器。
- **测试**（`typescript#test`）：真实发现并运行 TS / JS 测试。默认 Node 内置 `node --test`（TS 文件需宿主 Node 的默认类型擦除，如 Node 22.18+ / 24；更早版本需 `--experimental-strip-types`），项目声明 Vitest 时自动使用本地 Vitest（`vitest list --json` + TAP runner）；`runner` 设置可强制指定。支持失败重跑 / 单项 / 套件、超时与取消，全部经宿主执行端口（`process.exec`）。
- **重构**：`typescript-language-server` 经 `codeActions` 返回真实 `refactor.*` 动作（Extract 常量 / 函数、Move to new file 等）；命令型动作由 `workspace/executeCommand` 执行，服务端以 `workspace/applyEdit` 回传真实 WorkspaceEdit。
- **调用 / 类型层次**（`typescript#hierarchy`）：语言服务器不声明层级能力位时，由本地 TypeScript compiler API 原生计算 `callHierarchyPrepare` / `IncomingCalls` / `OutgoingCalls` 与 `typeHierarchyPrepare` / `Supertypes` / `Subtypes`（支持跨文件相对 import 与 JS/TS）。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 本机需有 Node 22+；JS / TS 补全需要可用的语言服务进程。
- 无额外运行时依赖，`@deepseek-ai/*` 由 DSH 安装提供。
- 可选真实验收（需对应 runner 已安装）：`DSH_REAL_TS_TESTS=1` 运行真实 `node --test` / Vitest 测试；`DSH_REAL_TSSERVER=1` 运行真实 tsserver 重构检查。

---

## English

# @zhangzhian/dsh-ide-lang-typescript

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **TypeScript / JavaScript language service** of `dsh-ide`: `typescript-language-server` powers completion, navigation, references, hover, outline, workspace symbols, diagnostics, and rename, plus the project model and runs.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-typescript
```

## What it provides

- **Language service**: one tsserver process serves both JS and TS; uses the managed `typescript-language-server@^6` and shared `typescript` runtime (5.9.3), preferring the project's own `node_modules/typescript` when present.
- **Editor features**: completion, definition / declaration / type definition / implementation, references, hover, outline, workspace symbols, diagnostics after sync, and rename symbol (`Shift+F6`).
- **Project model**: reads `tsconfig.json` / `jsconfig.json`, including `extends`, `references`, `include` / `exclude`, and common compiler options.
- **Runs**: `.ts/.tsx/.mts/.cts` gutter anchors and run configs; at launch the runner is chosen in order: project `tsx` → project `ts-node` → `package.json` script → `tsc` compile then `node`.
- **Tests** (`typescript#test`): real discovery and execution of TS / JS tests. Defaults to Node's built-in `node --test` (TS files need the host Node's default type stripping, e.g. Node 22.18+ / 24; earlier versions need `--experimental-strip-types`); when the project declares Vitest it automatically uses the local Vitest (`vitest list --json` + TAP runner), and the `runner` setting can override it. Supports rerun failed / single / suite selection, timeouts and cancellation, all through the host execution port (`process.exec`).
- **Refactoring**: `typescript-language-server` returns real `refactor.*` code actions (extract constant / function, move to new file, …) through `codeActions`; command-based actions run via `workspace/executeCommand` and the server sends a real WorkspaceEdit back through `workspace/applyEdit`.
- **Call / type hierarchy** (`typescript#hierarchy`): when the language server does not advertise hierarchy capabilities, a native provider computes `callHierarchyPrepare` / `IncomingCalls` / `OutgoingCalls` and `typeHierarchyPrepare` / `Supertypes` / `Subtypes` with the local TypeScript compiler API (relative cross-file imports, JS and TS).

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires Node 22+ on the machine; JS / TS completion needs a working language-service process.
- No extra runtime dependencies; `@deepseek-ai/*` comes from the DSH installation.
- Optional real acceptance tests (with the runner installed): `DSH_REAL_TS_TESTS=1` runs real `node --test` / Vitest tests; `DSH_REAL_TSSERVER=1` runs the real tsserver refactor check.
