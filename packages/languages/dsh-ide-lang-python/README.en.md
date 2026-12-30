English | [简体中文](./README.md)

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
