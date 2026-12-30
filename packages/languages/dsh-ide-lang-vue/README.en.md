English | [简体中文](./README.md)

# @zhangzhian/dsh-ide-lang-vue

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **Vue single-file component language service** of `dsh-ide`: Volar (2.x) powers completion, navigation, references, hover, outline, diagnostics, and rename, plus Vue dev-server runs and browser debugging.

## Install

Optional bundle, installed separately (the base `@zhangzhian/dsh-ide` provides the core services):

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-vue
```

## What it provides

- **Language service**: `vue-language-server` (`@vue/language-server` 2.x) provides completion, definition / declaration / type definition / implementation, references, hover, outline, workspace symbols, diagnostics, and rename for `.vue` files.
- **Shared TypeScript**: uses the same `typescript` runtime as the TypeScript language service, preferring the project's `node_modules/typescript` and otherwise the managed copy.
- **Refactoring / code actions (`codeActions`)**: declared by `vue#language-server` and routed through the shared LSP engine; on Volar 2.2.12: script `refactor.extract.constant` / `refactor.extract.function` (with edits), template `refactor.move.newFile.dumb` (Extract into new dumb component, multi-file WorkspaceEdit after `codeAction/resolve`), and `source.organizeImports` (unresolved `data` → `codeAction/resolve` returns an edit removing unused imports).
- **Hierarchy fallback (`vue#hierarchy`, native-semantic)**: Volar 2.2.12 does not implement type hierarchy or call-hierarchy incoming/outgoing (see below); the in-package native-semantic provider parses `.vue` `<script>` / `<script setup>` and workspace `.ts` / `.tsx` / `.mts` / `.cts` / `.js` / `.jsx` / `.mjs` / `.cjs` sources through `WorkspaceReadPort` with the TypeScript compiler API, serving all six hierarchy FeatureIds: call hierarchy prepare / incoming / outgoing (functions, class/object methods, constructors, accessors, arrow/function expressions assigned to variables/properties/fields; cross-file relative imports of `.ts`/`.js`/`.vue`) and type hierarchy prepare / supertypes / subtypes (`class` / `interface` `extends` / `implements`; direct supertypes and direct subtypes). Items carry reusable `data`; URIs are workspace-relative and ranges are 0-based half-open.
- **Tests (`vue#test`)**: runs the project's Vitest through the host `process.exec`: discovery (`vitest list --json --staticParse --includeTaskLocation`), runs (`vitest run --reporter=json --includeTaskLocation`), rerun-failed (pass the failed item ids back to `run`), single-test / file / all selection, cancellation / timeout and readable tool-level failures. The default runner is `node node_modules/vitest/vitest.mjs`, falling back once to `npx --no-install vitest` when the local entry is missing; override via settings `runner` / `discoverArgs` / `runArgs` / `extraArgs` / `timeoutMs` (see `settings/test.schema.json`, e.g. `runner: ["pnpm", "exec", "vitest"]`).
- **Runs and debugging**: the Vue project's `package.json` dev / serve / start / `dev:*` scripts provide `vue-dev` run anchors; the `vue-browser` debug adapter connects to managed Chrome for browser debugging.
- **Readable states**: a missing server, missing TypeScript, or unsupported 3.x each report a reason and an install action.

### Known limitations (refactoring / tests)

- **Actions Volar does not provide / does not complete**: `refactor.change.signature` (a jdtls-only form flow) returns nothing on Volar 2.2.12; `refactor.move.newFile` and `source.fixAll` with no applicable fixes resolve to no edit; `refactor.inline` returns nothing at the extraction fixture location. This package never fabricates results for these actions; the menu may show no result / unavailable.
- **Hierarchy fallback boundaries**: Under the current LSP client capabilities Volar 2.2.12 actually advertises `callHierarchyProvider: true`, but `callHierarchy/incomingCalls` / `outgoingCalls` return `[]` and `typeHierarchyProvider` is absent (`prepareTypeHierarchy` fails with `-32601`); therefore `vue#language-server` declares **no** hierarchy feature and all six hierarchy features are served by `vue#hierarchy` (priority -10). If a future language server declares and handshake-confirms a hierarchy feature, the resolver prefers it for that feature and keeps the native fallback for the rest. Component tags / template expressions are not part of hierarchy (no Vue template semantics are inferred and no call positions are fabricated); `<script src>` is not expanded; JSX/TSX scripts parse but are not specifically guaranteed; only relative imports to scanned workspace sources are followed (bare package imports, `node_modules`, skipped directories and files beyond the 600-file cap are omitted); type hierarchy covers `class` / `interface` and direct `extends` / `implements` only — type aliases, conditional/mapped types and mixin expressions are not guaranteed; `subtypes` returns direct subtypes only. Native parsing requires TypeScript's compiler API resolvable from the host; no npm dependency was added, and a load failure returns a readable `provider-failed`. Each request reads the on-disk workspace through `WorkspaceReadPort`; unsaved editor buffers are not reflected.
- **Vitest discovery boundary**: upstream `vitest list` does not list `it.skip` / `it.todo` items (only executable tests); skipped items appear as `status:'skipped'` in run results. Volar / Vitest JSON shapes may change across versions; parsing follows the Vitest 4.1 structure and reports readable `discovery-failed` / `execution-failed` failures instead of pretending to pass.
- **Mixed selection**: selecting both files and individual tests runs Vitest twice (file group first, test group second), each bounded by `timeoutMs`; `durationMs` is the sum. Selected items missing from the report become explicit failed results, never silent passes. Running all with no test files at all (Vitest exits 1 with an empty report) is treated as “passed with no results”.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Uses the 2.x language server; `@vue/language-server` 3.x is not supported yet.
- Browser debugging requires a usable Chrome on the machine.
- The test provider requires Vitest installed in the project (or a `runner` setting pointing at a usable Vitest CLI); without it the `npx --no-install vitest` fallback fails fast with a readable error and never downloads packages automatically.
- The hierarchy fallback requires `typescript` resolvable on the host module resolution paths (this package adds no runtime dependency).
