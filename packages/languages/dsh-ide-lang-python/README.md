[English](#english) | 简体中文

# @zhangzhian/dsh-ide-lang-python

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Python 语言服务**：pyright 驱动补全、跳转、引用、悬停、大纲、诊断与重命名，并提供解释器发现、运行与 debugpy 调试。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-python
```

## 提供什么

- **语言服务**：pyright（`pyright-langserver --stdio`），每工作区一个进程；由 v2 language-server provider 定位 `~/.dsh/dshIDE/` 下托管的 pyright（默认 `pyright@1.1.414`），缺失时给出可读原因。
- **重构（Extract Variable）**：编辑器「重构…」菜单（`only: ['refactor']`）提供本包内置 companion LSP 实现的 `refactor.extract`：基于 Lezer Python 语法树的保守 Extract Variable，仅对安全的独立简单语句（赋值右侧 / 表达式语句 / `return`）与可提取表达式生效；推导式 / 生成器、lambda、f-string 插值、注解、赋值目标、条件 / 循环头等位置不提供动作。真实 pyright 1.1.414 不提供 refactor（仅有缺 type stub 时的 `quickfix`）；Extract function/method、Inline 等暂未提供。
- **调用 / 类型层次**：调用层次（prepare / incomingCalls / outgoingCalls）由 pyright 1.1.414 真实提供的 `callHierarchyProvider` 驱动；类型层次（prepare / supertypes / subtypes）由本包 native-semantic provider（`python#type-hierarchy`）只读解析工作区 `.py` / `.pyi` 的类与基类关系（相对导入、别名、re-export、通配导入、嵌套类、泛型下标），`object` 与未知外部基类省略不伪造，仅返回工作区内可直接解析的直接父子关系（单次索引上限 400 个文件，读取当前磁盘文本）。
- **解释器与工具链**：项目 `.venv` → `VIRTUAL_ENV` / `CONDA_PREFIX` → `PATH`，或项目 / 全局配置；只探测与选择，不自动安装 Python。
- **项目模型**：识别 `pyproject.toml`、`setup.py`、`.python-version`、`.venv` 与 uv / Poetry / PDM / Pipenv / pip。
- **运行与调试**：`python file` / `python -m` 运行配置与 gutter 锚点；debugpy 调试适配器支持断点、单步与变量检查，可自动安装到托管目录或使用解释器已有安装。
- **断点增强与 debugpy 1.8.21 的已知限制**：debugpy 声明并实测支持条件断点、命中次数与日志点（`{expr}` 插值）。DAP 出站会把裸整数规范为 `>= N`、`= N` 规范为 `== N`、`!= N` 规范为 pydevd 的 `@HIT@ != N`，与 JDI / CDP 的公开语义一致。上游限制：同一断点同时设置 `condition` 与 `hitCondition` 时，pydevd 1.8.21 先计命中，命中条件成立会跳过 `condition`（不成立再求 `condition` 并据此暂停），**不等价于「条件先通过再计数」**；日志模板按 Python `%` 格式化，含占位符时字面 `%` 需写 `%%`，不支持 `{{` / `}}` 转义，模板求值错误会输出错误文本但仍归 `log` 且不暂停（日志末尾由 debugpy 自带换行）。需要可靠组合语义时请只使用其一。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 本机需有可用的 Python 3；第三方库解析依赖可用的解释器环境。
- 无额外依赖，`@deepseek-ai/*` 由 DSH 安装提供。

---

## English

# @zhangzhian/dsh-ide-lang-python

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Python language service** of `dsh-ide`: pyright-powered completion, navigation, references, hover, outline, diagnostics, and rename, plus interpreter discovery, runs, and debugpy debugging.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-python
```

## What it provides

- **Language service**: pyright (`pyright-langserver --stdio`), one process per workspace; the v2 language-server provider locates the managed pyright under `~/.dsh/dshIDE/` (default `pyright@1.1.414`) and reports readable reasons when missing.
- **Refactoring (Extract Variable)**: the editor's Refactor menu (`only: ['refactor']`) offers a companion LSP bundled in this package that returns real `refactor.extract` actions: a conservative Extract Variable built on the Lezer Python syntax tree, limited to safe standalone simple statements (assignment RHS / expression statement / `return`) and extractable expressions. Comprehensions/generators, lambdas, f-string interpolations, annotations, assignment targets, and `if`/`while`/`for`/`with` headers produce no action. Real pyright 1.1.414 returns no refactor actions (only a `quickfix` when type stubs are missing); Extract function/method, Inline, etc. are not provided yet.
- **Call / type hierarchy**: call hierarchy (prepare / incomingCalls / outgoingCalls) is driven by pyright 1.1.414's real `callHierarchyProvider`; type hierarchy (prepare / supertypes / subtypes) comes from a native-semantic provider in this package (`python#type-hierarchy`) that parses workspace `.py` / `.pyi` classes and base classes read-only (relative imports, aliases, re-exports, wildcard imports, nested classes, generic subscripts). `object` and unknown external bases are omitted rather than fabricated; only directly resolvable workspace parent/child links are returned (at most 400 files indexed per request, current disk text).
- **Interpreter and toolchain**: project `.venv` → `VIRTUAL_ENV` / `CONDA_PREFIX` → `PATH`, or project / global settings; detects and selects only, never installs Python.
- **Project model**: recognizes `pyproject.toml`, `setup.py`, `.python-version`, `.venv`, and uv / Poetry / PDM / Pipenv / pip.
- **Runs and debugging**: `python file` / `python -m` run configs and gutter anchors; the debugpy adapter provides breakpoints, stepping, and variables, installing into a managed directory automatically or using the interpreter's existing copy.
- **Breakpoint enhancements and known debugpy 1.8.21 limits**: debugpy declares and has been verified to support conditional breakpoints, hit conditions, and logpoints (`{expr}` interpolation). On the DAP wire, a bare integer is normalized to `>= N`, `= N` to `== N`, and `!= N` to pydevd's `@HIT@ != N`, matching the documented JDI / CDP semantics. Upstream limits: when `condition` and `hitCondition` are set on the same breakpoint, pydevd 1.8.21 counts hits first and, if the hit condition matches, skips evaluating `condition` (otherwise it evaluates `condition` and pauses on its result) — this is **not equivalent to "condition passes first, then count"**. Log templates use Python `%` formatting: a literal `%` must be written `%%` when placeholders are present; `{{` / `}}` escaping is not supported; template evaluation errors emit error text as a `log` output without pausing (debugpy appends the trailing newline). Use only one of `condition` / `hitCondition` when reliable combined semantics are required.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires a usable Python 3 on the machine; third-party resolution depends on the available interpreter environment.
- No extra dependencies; `@deepseek-ai/*` comes from the DSH installation.
