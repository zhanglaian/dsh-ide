[English](#english) | 简体中文

# @zhangzhian/dsh-ide-runtime-node

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Node 运行时**：Node 工具链探测、项目与包管理器识别、单文件运行与 CDP 调试；不注册语言身份或 LSP。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-runtime-node
```

## 提供什么

- **工具链**：项目配置 `node` → 全局设置 `node.path` → `NVM_BIN` / `VOLTA_HOME` / `FNM_DIR` / `NODE_HOME` → Homebrew / PATH；只探测与选择，不自动安装。
- **运行**：`.js/.mjs/.cjs` gutter「运行这个文件」锚点与 `node` 单文件运行模板；`package.json` 脚本复用核心 `npm-script` 配置。
- **调试**：`node-cdp` 适配器以 `node --inspect-brk` 启动并连接 inspector，支持断点、栈帧、变量、求值与单步；另提供 Vue 浏览器调试使用的浏览器 CDP 后端。
- **项目模型**：读取 `engines.node`、`packageManager`、`.nvmrc` 与 npm / pnpm / yarn 锁文件。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 本机需有可用的 Node 20+。
- 无额外依赖，`@deepseek-ai/*` 由 DSH 安装提供。

---

## English

# @zhangzhian/dsh-ide-runtime-node

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Node runtime** of `dsh-ide`: Node toolchain detection, project and package-manager facts, single-file runs, and CDP debugging; it registers no language identity or LSP.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-runtime-node
```

## What it provides

- **Toolchain**: project config `node` → global setting `node.path` → `NVM_BIN` / `VOLTA_HOME` / `FNM_DIR` / `NODE_HOME` → Homebrew / PATH; detects and selects only, never installs.
- **Runs**: `.js/.mjs/.cjs` gutter Run This File anchors and the `node` single-file run template; `package.json` scripts reuse the core `npm-script` config.
- **Debugging**: the `node-cdp` adapter starts `node --inspect-brk` and attaches to the inspector for breakpoints, stack frames, variables, evaluation, and stepping; also provides the browser CDP backend used by Vue browser debugging.
- **Project model**: reads `engines.node`, `packageManager`, `.nvmrc`, and npm / pnpm / yarn lockfiles.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires a usable Node 20+ on the machine.
- No extra dependencies; `@deepseek-ai/*` comes from the DSH installation.
