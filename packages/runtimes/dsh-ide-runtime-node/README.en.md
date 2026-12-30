English | [简体中文](./README.md)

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
