[English](#english) | 简体中文

# @zhangzhian/dsh-ide-config

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **IDE 配置**组件：在左侧栏加入「IDE 配置」入口，打开按语言 / 技术域聚合插件设置的全局面板。

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- 域、节与设置行由插件声明，装上插件即自动出现并按「基础 / 扩展」归类。
- 顶栏跨域搜索；左侧分层目录，右侧按域展示可配置节并支持定位高亮。
- 只读诊断节（`surface: 'diagnostics'`）不进入目录、正文与搜索。
- 域 / 节声明遵循共享契约（`@zhangzhian/dsh-ide-shared/ide-config`），文案统一走 locale。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 需要平台提供左侧栏与 `main` 槽；缺席时静默不注册。
- `@deepseek-ai/*` 由 DSH 安装提供。

---

## English

# @zhangzhian/dsh-ide-config

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **IDE Config** component of `dsh-ide`: adds an IDE Config entry to the sidebar and opens a full-page panel that groups plugin settings by language and technology domain.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- Plugins declare domains, sections, and setting rows; they appear automatically and are grouped under Core / Extensions.
- Cross-domain search in the top bar; a collapsible tree on the left and the active domain's configurable sections on the right, with scroll-to and highlight.
- Read-only diagnostic sections (`surface: 'diagnostics'`) are excluded from the tree, body, and search.
- Domains and sections follow the shared contract (`@zhangzhian/dsh-ide-shared/ide-config`); all copy comes from locale.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires the platform sidebar and `main` slots; silently registers nothing when either is absent.
- `@deepseek-ai/*` comes from the DSH installation.
