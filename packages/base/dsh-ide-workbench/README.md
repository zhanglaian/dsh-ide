[English](#english) | 简体中文

# @zhangzhian/dsh-ide-workbench

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的**底部工作台**：贴在窗口底部、可拖动、可收起的终端面板，以及插件输出与状态界面。

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **终端**：真实 PTY，多页签、每页签可选 shell，支持重试 / 重连与关闭回收。
- **输出**：显示终端生命周期、降级与持久化等插件自身运行轨迹，用于排查「终端打不开」等问题。
- **状态条**：右栏「开发」页签底部显示后台任务进度 / 取消、任务中心与可扩展状态项；语言服务按语言图标显示在状态条上，点击图标打开弹层查看状态、启动 / 重启 / 停止与日志，同一语言的主服务与伴随服务合并展示并统一操作。
- **IDE 配置节**：按工具链 kind 生成工具链节，按语言域（Java / TypeScript / Python / Vue 等）各生成一节「语言服务」，并为已有节的域生成只读的域级「高级」节；不再有全局「提供者设置」（`provider-settings`）兜底页。受管产物的安装 / 取消 / 重试（含进度、版本与路径）在对应语言域的「语言服务」节。端点不可用时只降级对应区域，不阻断其它设置。

## 要求

- DSH 不限版本（`engines.dsh: "*"`），浏览器侧运行时为 web。
- 宿主终端服务可选；没有时终端页签显示提示，其余功能照常。
- xterm 依赖随包打包。

---

## English

# @zhangzhian/dsh-ide-workbench

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **bottom workbench** of `dsh-ide`: a draggable, collapsible terminal panel pinned to the window bottom, plus plugin output and status UI.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Terminal**: real PTY, multiple tabs, a per-tab shell picker, retry / reconnect, and close that reaps the process.
- **Output**: the plugin's own trace (terminal phases, fallbacks, persistence) for diagnosing issues such as a terminal that will not open.
- **Status bar**: the bottom of the right-sidebar Development tab shows background task progress / cancel, the task center, and extensible status items; language services appear as icons on the status bar, and clicking one opens a popover with status, start / restart / stop, and logs, with a language's primary and companion services merged and acted on together.
- **IDE Config sections**: toolchain sections per toolchain kind, a **Language Services** section per language domain (Java / TypeScript / Python / Vue, and more), and a read-only Advanced section per domain that has sections; there is no global Provider Settings (`provider-settings`) fallback page anymore. Managed-artifact install / cancel / retry (with progress, version, and path) live in the language domain's Language Services section. Unavailable endpoints degrade only the affected area without blocking other settings.

## Requirements

- Any DSH version (`engines.dsh: "*"`); browser-side runtime is web.
- The host terminal service is optional; without it the Terminal tab shows a notice and everything else keeps working.
- xterm dependencies are bundled.
