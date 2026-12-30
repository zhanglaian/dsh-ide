[English](#english) | 简体中文

# @zhangzhian/dsh-ide-terminal

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的**右侧栏终端**：接管平台内置终端页签，保留真实 PTY，并增强输出中的链接行为。

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- 右侧栏多页签终端，接管平台内置 `terminal` 页签；PTY 与并发 / 回收由宿主终端服务管理。
- 悬停 URL 显示下划线与手型；`Ctrl/Cmd + 点击` 在右侧栏浏览器页签打开，普通点击保持选择 / 光标语义。
- 支持折行 URL、宽字符、CJK 标点与 OSC 8 超链接；右侧浏览器不可用时回退系统浏览器。
- 宿主没有终端服务时显示提示，其余插件不受影响。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 需要宿主终端服务（`dsh web` 默认提供）。
- 浏览器侧运行时为 web；xterm 依赖随包打包。

---

## English

# @zhangzhian/dsh-ide-terminal

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **right-sidebar terminal** of `dsh-ide`: takes over the platform terminal tab kind, keeps a real PTY, and improves link handling in terminal output.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- Multi-tab terminal in the right sidebar, taking over the built-in `terminal` tab kind; PTY limits and reclamation remain with the host terminal service.
- Hovering a URL shows an underline and pointer; `Ctrl/Cmd + click` opens it in a right-sidebar browser tab, while a plain click keeps selection / cursor semantics.
- Handles wrapped URLs, wide characters, CJK punctuation, and OSC 8 hyperlinks; falls back to the system browser when the sidebar browser is unavailable.
- Shows a notice when the host has no terminal service; other plugins keep working.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires the host terminal service (provided by `dsh web` by default).
- Browser-side runtime is web; xterm dependencies are bundled.
