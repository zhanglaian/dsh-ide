English | [简体中文](./README.md)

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
