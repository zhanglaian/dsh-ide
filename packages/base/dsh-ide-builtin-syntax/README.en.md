English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-builtin-syntax

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Built-in syntax pack** (not a language-service pack): registers CodeMirror syntax highlighting and editing metadata for 42 common file formats (JSON/JSONL, Markdown, HTML, CSS, YAML, C/C++, Rust, Go, SQL, Shell, Dockerfile, and more) through the Language Platform v2 `ctx.devtoolsEditorLanguages` registry.
- Syntax loads lazily only when a matching file is opened; without a matching contribution or when loading fails, the editor falls back to plain text.
- Language identity, semantic services, run and debug remain in each language pack; this pack declares no language services or providers.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation and is not bundled again.
