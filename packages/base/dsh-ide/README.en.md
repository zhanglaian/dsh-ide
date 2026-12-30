English | [简体中文](./README.md)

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
