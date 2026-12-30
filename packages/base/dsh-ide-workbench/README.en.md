English | [简体中文](./README.md)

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
