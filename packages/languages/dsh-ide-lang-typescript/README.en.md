English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-lang-typescript

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **TypeScript / JavaScript language service** of `dsh-ide`: `typescript-language-server` powers completion, navigation, references, hover, outline, workspace symbols, diagnostics, and rename, plus the project model and runs.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-typescript
```

## What it provides

- **Language service**: one tsserver process serves both JS and TS; uses the managed `typescript-language-server@^6` and shared `typescript` runtime (5.9.3), preferring the project's own `node_modules/typescript` when present.
- **Editor features**: completion, definition / declaration / type definition / implementation, references, hover, outline, workspace symbols, diagnostics after sync, and rename symbol (`Shift+F6`).
- **Project model**: reads `tsconfig.json` / `jsconfig.json`, including `extends`, `references`, `include` / `exclude`, and common compiler options.
- **Runs**: `.ts/.tsx/.mts/.cts` gutter anchors and run configs; at launch the runner is chosen in order: project `tsx` → project `ts-node` → `package.json` script → `tsc` compile then `node`.
- **Tests** (`typescript#test`): real discovery and execution of TS / JS tests. Defaults to Node's built-in `node --test` (TS files need the host Node's default type stripping, e.g. Node 22.18+ / 24; earlier versions need `--experimental-strip-types`); when the project declares Vitest it automatically uses the local Vitest (`vitest list --json` + TAP runner), and the `runner` setting can override it. Supports rerun failed / single / suite selection, timeouts and cancellation, all through the host execution port (`process.exec`).
- **Refactoring**: `typescript-language-server` returns real `refactor.*` code actions (extract constant / function, move to new file, …) through `codeActions`; command-based actions run via `workspace/executeCommand` and the server sends a real WorkspaceEdit back through `workspace/applyEdit`.
- **Call / type hierarchy** (`typescript#hierarchy`): when the language server does not advertise hierarchy capabilities, a native provider computes `callHierarchyPrepare` / `IncomingCalls` / `OutgoingCalls` and `typeHierarchyPrepare` / `Supertypes` / `Subtypes` with the local TypeScript compiler API (relative cross-file imports, JS and TS).

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Requires Node 22+ on the machine; JS / TS completion needs a working language-service process.
- No extra runtime dependencies; `@deepseek-ai/*` comes from the DSH installation.
- Optional real acceptance tests (with the runner installed): `DSH_REAL_TS_TESTS=1` runs real `node --test` / Vitest tests; `DSH_REAL_TSSERVER=1` runs the real tsserver refactor check.
