[English](#english) | 简体中文

# @zhangzhian/dsh-ide-builtin-syntax

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **内置语法包**（不是语言服务包）：经 Language Platform v2 的 `ctx.devtoolsEditorLanguages` 注册面提供 42 个常见文件格式的 CodeMirror 语法高亮与编辑元数据（JSON/JSONL、Markdown、HTML、CSS、YAML、C/C++、Rust、Go、SQL、Shell、Dockerfile 等）。
- 语法只在打开对应文件时懒加载；没有匹配贡献或加载失败时编辑器回退纯文本。
- 语言身份、语义服务、运行与调试仍由各自的语言包提供；本包不声明语言服务或 provider。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- `@deepseek-ai/*` 由 DSH 安装提供，不重复打包。

---

## English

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
