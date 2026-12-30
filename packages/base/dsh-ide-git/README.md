[English](#english) | 简体中文

# @zhangzhian/dsh-ide-git

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Git 组件**：右侧栏源代码管理面板，以及供 Agent 使用的 `git_*` 工具。

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **源代码管理**：状态分组（冲突 / 已暂存 / 未暂存 / 未跟踪）、按文件 diff 与提交图。
- **diff 视图**：默认左右对比，可切单栏与自动换行；纯新增 / 删除文件固定单栏。
- **Git 操作**：提交、推送、拉取、抓取、合并、变基与存储；提交默认包含全部改动，也可只提交已暂存文件。
- **推送保护**：被拒时自动 `fetch` + `pull` 后重试一次，冲突时停下交还用户。
- **Agent 工具**：`git_status`、`git_diff`、`git_stage`、`git_commit`。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- `@deepseek-ai/*` 由 DSH 安装提供，无额外依赖。
- 需要本机可用 Git。

---

## English

# @zhangzhian/dsh-ide-git

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Git component** of `dsh-ide`: a source-control panel in the right sidebar plus `git_*` tools for the agent.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Source control**: status groups (conflicts / staged / unstaged / untracked), per-file diffs, and a commit graph.
- **Diff view**: side-by-side by default, switchable to inline with a wrap toggle; purely added or deleted files stay inline.
- **Git actions**: commit, push, pull, fetch, merge, rebase, and stash; commit includes all changes by default, with a staged-only option.
- **Push safety**: a rejected push runs `fetch` + `pull` and retries once; conflicts stop and are handed back to you.
- **Agent tools**: `git_status`, `git_diff`, `git_stage`, `git_commit`.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation; no extra dependencies.
- Requires a working Git installation.
