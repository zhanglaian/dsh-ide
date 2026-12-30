[English](#english) | 简体中文

# @zhangzhian/dsh-ide

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

**DSH IDE 的基础组合包。** 一次安装文件与编辑器、Git、启动管理、底部工作台、右侧终端、IDE 配置、目录选择与端口能力，并自动带上独立发布的 `@zhangzhian/dsh-remote`（远程接入，默认关闭）。

## 安装

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **文件与编辑器**：文件树、全局搜索、预览页签、CodeMirror 编辑器与多格式预览。
- **Git 与运行**：源代码管理面板、提交 / 推送等操作，以及 `git_*`、`run_*` Agent 工具。
- **窗口能力**：底部终端工作台、右侧栏终端与 IDE 配置入口。
- **Agent 入口**：`/ide` 命令（工作区诊断、语言服务状态 / 日志 / 重启 / 停止）与内嵌 `ide-workflow` Skill；直接调用语言平台服务，不产生模型消息。
- **基础组件**：内置语法包、端口注册表、Agent 入口、目录选择器桥接；插件页上的**十个基础组件行**可独立开关。
- **可选扩展**：语言服务（Java / Python / TypeScript / Vue）、Node 运行时、构建工具（Maven / Gradle）按需单独安装。
- **DSH Remote**：随依赖自动安装 `@zhangzhian/dsh-remote`（独立仓库发布），默认 `remoteAccess: false`。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- `@deepseek-ai/*` 由 DSH 安装提供，不重复打包。
- 可选组合包不会自动安装或启用。

---

## English

# @zhangzhian/dsh-ide

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

**The base bundle of DSH IDE.** One install adds files and editor, Git, run management, the bottom workbench, right-sidebar terminal, IDE configuration, directory picker, and ports, and pulls in the separately released `@zhangzhian/dsh-remote` (remote access, off by default).

## Install

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Files and editor**: file tree, global search, preview tabs, CodeMirror editor, and rich previews.
- **Git and runs**: source-control panel and commit / push actions, plus `git_*` and `run_*` agent tools.
- **Window features**: bottom terminal workbench, right-sidebar terminal, and the IDE Config entry.
- **Agent entry**: the `/ide` command (workspace diagnostics, language-server status / logs / restart / stop) and the embedded `ide-workflow` skill; it calls the language platform service directly and never creates a model message.
- **Base components**: built-in syntax pack, port registry, agent entry, and directory-picker bridge; the **ten base component rows** on the Plugins page are individually switchable.
- **Optional bundles**: language services (Java / Python / TypeScript / Vue), the Node runtime, and build tools (Maven / Gradle) are installed separately on demand.
- **DSH Remote**: this base package depends on `@zhangzhian/dsh-remote` (released from its own repository), so it is installed automatically; `remoteAccess: false` by default.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation and is not bundled again.
- Optional bundles are neither installed nor enabled automatically.
