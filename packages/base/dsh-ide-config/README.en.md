English | [简体中文](./README.md)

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
