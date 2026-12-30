English | [简体中文](./README.md)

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
