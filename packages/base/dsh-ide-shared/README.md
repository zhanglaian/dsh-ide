[English](#english) | 简体中文

# @zhangzhian/dsh-ide-shared

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 各组件包共用的**内部类型与纯函数**（不是插件，插件页不显示）。

## 安装

不要单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **宿主工具**：日志、路径 / 文件系统与子进程辅助、编码与命令 argv 适配。
- **共享契约**：Language Platform v2 纯契约（manifest、provider 角色、Feature Catalog、WorkspaceEdit、权限端口、编辑器语言），以及诊断、调试后端、运行锚点、运行失败、工具链、构建与探测的类型和纯函数。
- **客户端 `client-kit`**：描述符外壳（strict codec、`SCOPE_PARAMETER`、方法包装），构建时内联进使用它的组件。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 不单独安装，也不作为组件行出现。
- 只声明宿主提供的 peer 依赖，不重复打包。

---

## English

# @zhangzhian/dsh-ide-shared

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

Internal types and pure helpers shared by the `dsh-ide` component packages (not a plugin, never shown on the Plugins page).

## Install

Do not install directly; install the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Host helpers**: logging, path / filesystem and subprocess helpers, encoding and command argv adaptation.
- **Shared contracts**: Language Platform v2 pure contracts (manifest, provider roles, Feature Catalog, WorkspaceEdit, permission ports, editor language) plus diagnostics, debug backend, run anchors, run failure, toolchains, builds, and detection.
- **Client `client-kit`**: the descriptor shell (strict codec, `SCOPE_PARAMETER`, method wrappers), inlined into consuming components at build time.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Not installed on its own and never appears as a component row.
- Declares host-provided peer dependencies only; nothing is bundled twice.
