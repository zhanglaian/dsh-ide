[English](#english) | 简体中文

# @zhangzhian/dsh-ide-picker

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的**目录选择器桥接**：让「添加工作区」在本地、局域网与远程浏览器里都使用应用内目录选择。

## 安装

不单独安装；由基础组合包自动带上（无需单独 `dsh plugin add`）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- 宿主半把官方 browse 后端按需挂成 loader 子条目，只在 `directoryPicker` 接缝空闲时挂载；被占用时重试等待，避免升级窗口撞「服务重复注册」。
- 客户端半为 DSH 0.3 / 0.4 的 `directoryFlow` 槽位提供占位并转发给官方 browse Factory，含编辑工作区对话框的「添加文件夹」。
- 不依赖启动时按 bind 地址采样的 `directory-picker-auto`，反代 / 隧道场景下不会把访达弹到宿主屏幕。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 依赖宿主提供的 `@deepseek-ai/dsh-host-directory-picker-browse` 与客户端 browse 包；缺失时降级并记录警告。
- 想恢复原生访达对话框：在 profile 的 `cordis.patch.yml` 按基础包 `picker.patch.yml` 顶部说明覆盖。

---

## English

# @zhangzhian/dsh-ide-picker

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **directory-picker bridge** of `dsh-ide`: makes Add Workspace use the in-app directory picker on loopback, LAN, and remote browsers alike.

## Install

Not installed directly; the base bundle includes it automatically:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- The host half mounts the official browse backend as a child loader entry only while the `directoryPicker` seam is free; when occupied it retries, avoiding the duplicate-service failure during plugin updates.
- The client half occupies the DSH 0.3 / 0.4 `directoryFlow` slots and forwards them to the official browse Factory, including Add Folder in the Edit Workspace dialog.
- Does not rely on `directory-picker-auto` sampling the bind address at boot, so behind a reverse proxy or tunnel Finder does not pop up on the host screen.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires the host-provided `@deepseek-ai/dsh-host-directory-picker-browse` and the client browse package; degrades with a warning when missing.
- To restore the native Finder dialog, override in the profile's `cordis.patch.yml` as described at the top of the base bundle's `picker.patch.yml`.
