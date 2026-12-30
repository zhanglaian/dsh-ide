English | [简体中文](./README.md)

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
