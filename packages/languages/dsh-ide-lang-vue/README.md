[English](#english) | 简体中文

# @zhangzhian/dsh-ide-lang-vue

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **Vue 单文件组件语言服务**：Volar（2.x）驱动的补全、跳转、引用、悬停、大纲、诊断与重命名，以及 Vue 开发服务的运行与浏览器调试。

## 安装

可选组合包，按需单独安装（核心能力由 `@zhangzhian/dsh-ide` 提供）：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide-lang-vue
```

## 提供什么

- **语言服务**：`vue-language-server`（`@vue/language-server` 2.x）提供 `.vue` 文件的补全、定义 / 声明 / 类型定义 / 实现、引用、悬停、大纲、工作区符号、诊断与重命名。
- **共享 TypeScript**：与 TypeScript 语言服务共用同一份 `typescript` runtime；优先使用项目 `node_modules/typescript`，否则使用托管版本。
- **重构 / 代码动作（`codeActions`）**：随 `vue#language-server` 声明并走共享 LSP 引擎；Volar 2.2.12 支持脚本 `refactor.extract.constant` / `refactor.extract.function`（带 edit）、模板 `refactor.move.newFile.dumb`（Extract into new dumb component，`codeAction/resolve` 返回多文件 WorkspaceEdit）与 `source.organizeImports`（未解析 `data` → `codeAction/resolve` 得到移除未使用 import 的 edit）。
- **层级回退（`vue#hierarchy`，native-semantic）**：Volar 2.2.12 未实现 type hierarchy、call hierarchy 的 incoming/outgoing（见下）；包内 native-semantic provider 用 TypeScript 编译器 API 解析 `.vue` 的 `<script>` / `<script setup>` 与工作区 `.ts` / `.tsx` / `.mts` / `.cts` / `.js` / `.jsx` / `.mjs` / `.cjs`（经 `WorkspaceReadPort` 读取），提供 6 个层级 FeatureId：调用层次 prepare / incoming / outgoing（函数、类/对象方法、构造函数、访问器、赋值给变量/属性/字段的箭头函数；相对 import 的 `.ts`/`.js`/`.vue` 跨文件解析）与类型层次 prepare / supertypes / subtypes（`class` / `interface` 的 `extends` / `implements`，直接父类型与直接子类型）。条目 `data` 可原样回传，URI 为工作区相对路径、range 为 0 基半开。
- **测试（`vue#test`）**：经宿主 `process.exec` 执行项目 Vitest：发现（`vitest list --json --staticParse --includeTaskLocation`）、运行（`vitest run --reporter=json --includeTaskLocation`）、失败重跑（把失败 item id 传入 `run`）、单项 / 文件 / 全部选择、取消 / 超时 / 可读工具级失败。默认 runner 为 `node node_modules/vitest/vitest.mjs`，本地入口缺失时回退一次 `npx --no-install vitest`；可用设置 `runner` / `discoverArgs` / `runArgs` / `extraArgs` / `timeoutMs` 覆盖（见 `settings/test.schema.json`，如 `runner: ["pnpm", "exec", "vitest"]`）。
- **运行与调试**：Vue 项目的 `package.json` dev / serve / start / `dev:*` 脚本提供 `vue-dev` 运行锚点；通过 `vue-browser` 调试适配器连接托管 Chrome 做浏览器调试。
- **可读状态**：缺语言服务、缺 TypeScript 或不支持的 3.x 都给出原因与安装动作。

### 已知限制（重构 / 测试）

- **Volar 不提供 / 不完整的动作**：`refactor.change.signature`（jdtls 专属表单流程）在 Volar 2.2.12 上为空；`refactor.move.newFile`（Move to a new file）与无可用修复时的 `source.fixAll` 在 resolve 后没有 edit；`refactor.inline` 在提取夹具范围内为空。本包不伪造这些动作的结果，菜单里可能显示为无结果 / 不可用。
- **层级回退边界**：Volar 2.2.12 在当前 LSP 客户端能力下实际返回 `callHierarchyProvider: true` 但 `callHierarchy/incomingCalls` / `outgoingCalls` 均为空、`typeHierarchyProvider` 缺失（`prepareTypeHierarchy` 返回 `-32601`）；因此 `vue#language-server` **不声明**任何层级 feature，6 个层级 feature 统一由 `vue#hierarchy` 处理（priority -10）。若未来语言服务声明并握手确认了某个层级 feature，resolver 会优先选语言服务，未确认的 feature 仍回退 native。模板中的组件标签 / 模板表达式不参与层级（不推断 Vue 模板语义、不伪造调用位置）；`<script src>` 不展开；JSX/TSX 脚本可解析但不单独保证；只解析相对 import 到工作区源文件的调用/继承，裸包 import（`node_modules`、未扫描目录、超过 600 个文件的上限）会省略；类型层次仅支持 `class` / `interface` 及直接 `extends` / `implements`，type alias / 泛型条件类型 / mixin 表达式不保证；`subtypes` 只返回直接子类型。原生解析需要宿主可解析的 TypeScript 编译器 API，本包未新增 npm 依赖；加载失败会返回可读 `provider-failed`。每次请求读取工作区磁盘状态（`WorkspaceReadPort`），未保存的编辑器缓冲区不参与。
- **Vitest 发现边界**：`vitest list` 上游实现不列出 `it.skip` / `it.todo` 项（只列可执行测试）；跳过项在运行结果里以 `status:'skipped'` 体现。Volar/Vitest 的 `--json` 输出格式随版本可能变化，本包按 Vitest 4.1 的输出结构解析，解析失败时给可读 `discovery-failed` / `execution-failed`（不假报通过）。
- **混合选择**：同时选文件与单项时分两次执行 Vitest（文件组先、测试组后），每组各受 `timeoutMs` 约束，`durationMs` 为两次之和。选中项在报告里缺失时显式补 failed 结果，不静默通过。运行全部且没有任何测试文件（Vitest 默认 exit 1、报告为空）按「通过且空结果」处理。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 语言服务使用 2.x；`@vue/language-server` 3.x 暂不支持。
- 浏览器调试需要本机可用的 Chrome。
- 测试 provider 需要项目安装 Vitest（或通过 `runner` 设置指向可用的 Vitest CLI）；未安装时 `npx --no-install vitest` 回退会快速失败并给出可读错误，不会自动下载包。
- 层级回退需要宿主模块解析路径上可解析 `typescript`（本包未新增运行时依赖）。

---

## English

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
