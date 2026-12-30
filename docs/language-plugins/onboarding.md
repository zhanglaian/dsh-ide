[English](onboarding.en.md) | 简体中文

# 新增一个 v2 语言包（Python 示例）

> **背景与第三方边界**：设计决策见 [ADR-0035](../adr/0035-language-platform-v2.md) 与 [ADR-0036](../adr/0036-debug-adapter-in-process-backend.md)；[Language Platform v2 实施方案](language-platform-v2.md)是历史记录，不是当前操作指南；第三方 manifest、权限与来源边界看[第三方语言包接入](v2-third-party.md)。
> **完整接入**：本文覆盖从 manifest / 注册 / 语言服务到运行、构建、工具链、测试、调试、知识的最小完整闭环（Python 示例）。如要按 Java 现状完整接入并提供给第三方开发者，再读[完整语言接入蓝图](full-integration.md)。
>
> **完整样例**：[`@zhangzhian/dsh-ide-lang-python`](../../packages/languages/dsh-ide-lang-python/README.md)（宿主 + 客户端、语言服务、运行、工具链、测试、调试、知识、设置 Schema）。多语言 / 多提供者看 [TypeScript](../../packages/languages/dsh-ide-lang-typescript/README.md)、[Vue](../../packages/languages/dsh-ide-lang-vue/README.md)、[Java](../../packages/languages/dsh-ide-lang-java/README.md)；构建工具看 [Maven](../../packages/builds/dsh-ide-build-maven/README.md) / [Gradle](../../packages/builds/dsh-ide-build-gradle/README.md)；没有语言身份的运行时看 [`runtime-node`](../../packages/runtimes/dsh-ide-runtime-node/README.md)。
>
> **事实来源**：字段与导出以 [`shared/language-v2`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts) 和 [`dsh-ide-languages`](../../packages/base/dsh-ide-languages/src/index.ts) 的当前源码为准；本文只给可执行路径与真实样例。
>
> **v1 已整体删除，没有兼容层。** 不要按旧教程找 `LanguageRegistration`、`LanguageServiceDefinition`、`LanguageRegistry`、`devtoolsLanguages`、`devtoolsEditor`、runs 的 `EditorLanguageApi`、18 个 `languageService*` 端点、11 个能力位、旧 `installPlan` 或旧语言服务设置页——它们都不存在。旧语言包只能按本文重写接线。

**最短路径**：定分类与包形态 → 写 `dsh-pack.json` → 宿主入口注册 manifest / language / provider → 按需补运行 / 构建 / 工具链 / 测试 / 调试 / 知识 provider 与 `devtoolsRunDomain` / `devtoolsRunAnchors` → 客户端用 `ctx.devtoolsEditorLanguages` 贡献编辑器语言 → 包测试、根守卫、真实工具验收。

![Language Platform v2 接入流程](assets/minimal-integration/main-flow.png)

矢量版：[main-flow.svg](assets/minimal-integration/main-flow.svg)

## 0. 全貌：谁拥有什么

| 层 | 你写什么 | 落点 |
| --- | --- | --- |
| `dsh-ide-shared`（纯契约） | 只使用类型与纯函数，不修改 | `@zhangzhian/dsh-ide-shared/language-v2` |
| `dsh-ide-languages`（内核） | manifest、语言、provider 的运行时实现 | `ctx.devtoolsLanguagePlatform` |
| `dsh-ide-runs`（执行领域） | 执行底座、运行配置 / 进程 / 调试会话、角色调度 | 经 `devtoolsRoleGateway` 消费你的 provider；`ctx.devtoolsRunDomain`、`ctx.devtoolsRunAnchors`、`ctx.devtoolsExecution` |
| `dsh-ide-files` + `dsh-ide-workbench`（消费层） | 编辑器贡献、按语言分组的语言中心（设置 / 状态 / 日志 / 受管产物） | 客户端 `ctx.devtoolsEditorLanguages`；`GET /devtools-languages/providers`、`POST /devtools-languages/settings`，以及 `servers` / `server-action` / `server-logs` / `artifacts*` 端点 |

**语言包提供声明与业务实现**：语言身份、编辑器元数据 / 语法、provider 的定位、命令、DTO 映射。**核心拥有**进程、工具链、LSP / DAP 传输、JSON-RPC、取消 / 超时、日志尾、状态、WorkspaceEdit 事务、按语言分组的语言中心、受管语言服务产物安装器（下载 / 校验 / 锁 / 取消 / 进度 / 原子落位 / `registry.json`）和 HTTP 端点。provider 不得自己 `spawn`、写盘、联网安装或维护全局状态；产物只以 `LanguageServerLaunchSpec.artifacts` 或可选 `artifacts(context)` 声明，默认不静默下载，缺失时由语言中心显式安装（见 §8.3）。

**两条不同的“启动”**：

- **启动语言服务**：编辑器或 `POST /devtools-languages/feature` → 内核按 `(languageId, feature, version)` 解析 provider → 激活并调用 `resolveServer()` → 核心经执行端口拉起服务、完成 `initialize` 握手并按握手结果收窄有效能力。
- **启动用户的程序**：运行配置或 gutter 锚点 → v2 `RunProvider`（`templates` / `prepare` / `resolveArgv`）+ `devtoolsRunDomain` 元数据 → 核心归一化配置、解析工具链、串联准备步骤、spawn、记录实例与控制台。

只做语言服务时，第 1–4 节 + 验收就够；运行、构建、测试、调试、知识、编辑器贡献按需追加。

## 1. 定分类、名字与包边界

| 识别信号 | 分类与目录 | 例子 |
| --- | --- | --- |
| 声明 `languageId`、扩展名 / 文件名、编辑器贡献；可再带语言级 provider | `lang-*`，`packages/languages/` | `dsh-ide-lang-python`、`-java`、`-typescript`、`-vue` |
| 没有语言身份；提供运行 / 工具链 / 调试与运行锚点 | `runtime-*`，`packages/runtimes/` | `dsh-ide-runtime-node` |
| 提供项目模型、构建单元、classpath、编译与构建工具链 | `build-*`，`packages/builds/` | `dsh-ide-build-maven`、`-gradle` |

分类的唯一可见标识是包名前缀，规则见 [ADR-0024](../adr/0024-language-taxonomy-and-package-categories.md)。第三方包可以有自己的 scope，但 manifest / provider 契约相同。**一个 `lang-*` 包可以同时提供语言服务、运行、工具链、测试、调试与知识**（Python 就是这样）；只有运行时需要独立分发或被多语言共享时才拆 `runtime-*`，只有完整构建系统才是独立的 `build-*` 包。

先固定这些稳定标识，避免中途改名：

| 标识 | Python 示例 | 说明 |
| --- | --- | --- |
| 包目录 / npm 包名 | `packages/languages/dsh-ide-lang-python` / `@zhangzhian/dsh-ide-lang-python` | 本仓库内 `lang-*` |
| manifest `id` | `python` | pack id；canonical provider id 前缀 |
| `languageId` | `python` | 文件语言身份，全局唯一 |
| 扩展名 / 文件名 | `.py`、`.pyi` | 小写带点，不得与其它语言冲突 |
| provider 本地 id | `pyright`、`ruff-format`、`test`、`run`、`debugpy`… | 运行时 canonical id 是 `python#pyright` 等 |
| run type / via id | `python` / `python` | 写进 `devtoolsRunDomain` |
| 编辑器贡献 id | `python-editor` | 必须与 manifest `editor[].id` 一致 |

**包骨架**（Python 真实结构，可按需删减）：

```text
packages/languages/dsh-ide-lang-<x>/
  package.json
  cordis.patch.yml          # 只插入自己的一行
  dsh-pack.json             # manifest schema v1，声明式事实来源
  src/index.ts              # 宿主 apply(ctx)：锚点 / 运行领域 / v2 注册
  src/v2/manifest.ts        # 与 dsh-pack.json 逐字段一致的 TS 常量
  src/v2/register.ts        # registerXxxV2(platform, deps)：注册与回滚
  src/v2/providers.ts       # 各角色 provider 实现（业务模块本地化）
  src/v2/tools.ts           # 可选：外部 formatter / linter（如 ruff）
  src/client/index.ts       # 可选：客户端入口
  src/client/editor-language.ts
  settings/*.schema.json    # 可选：manifest 引用的设置 Schema
  snippets/*.json           # 可选：片段数据
  locale/*.json             # 8 份插件卡片 meta
  README.md / README.en.md
  test/
```

`package.json` 必须把包做成独立的 DSH 插件（有客户端半时再加 `dsh.client`；`files` / `exports` 必须真的带上 `dsh-pack.json`、`cordis.patch.yml`、`lib`、`client`、`locale` 与设置 / 片段文件）：

```json
{
  "name": "@zhangzhian/dsh-ide-lang-<x>",
  "version": "0.0.0",
  "type": "module",
  "files": ["lib", "client", "locale", "snippets", "settings", "dsh-pack.json", "cordis.patch.yml", "icon.svg"],
  "dsh": {
    "client": { "platform": "web" },
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./client": "./client/client.js",
    "./locale/*.json": "./locale/*.json",
    "./package.json": "./package.json",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./dsh-pack.json": "./dsh-pack.json"
  }
}
```

`cordis.patch.yml` 只插入本包一行（行 id 是 profile 的稳定键，不随包名漂移）：

```yaml
- insert:
    - id: devtools-lang-<x>
      name: "@zhangzhian/dsh-ide-lang-<x>"
```

**没有自动扫描 `dsh-pack.json` 的通用加载器。** 包入口必须显式调用 `registerManifest` / `registerLanguage` / `registerProvider`；manifest 是声明、版本协商、对账与设置 Schema 加载的输入，不会仅凭文件存在就挂载语言或 provider。对依赖方式：语言包对 `@zhangzhian/dsh-ide-shared` 用 `workspace:^`（发布为兼容范围）、对宿主 `@deepseek-ai/*` 用 peer；本仓库安装与锁文件由 `pnpm` 维护。

## 2. Manifest：`dsh-pack.json`（schema v1）

```json
{
  "schemaVersion": 1,
  "minPlatformVersion": "2.0.0",
  "id": "mylang",
  "name": "MyLang",
  "languages": [
    { "id": "mylang", "name": "MyLang", "extensions": [".ml", ".mli"] }
  ],
  "editor": [
    { "id": "mylang-editor", "languageId": "mylang", "syntax": true, "snippets": ["snippets/mylang.json"] }
  ],
  "providers": [
    {
      "id": "server",
      "role": "language-server",
      "name": "MyLang language server",
      "scope": "language",
      "languages": ["mylang"],
      "features": [
        { "id": "definition", "version": 1 },
        { "id": "hover", "version": 1 },
        { "id": "completion", "version": 1 },
        { "id": "diagnostics", "version": 1 },
        { "id": "rename", "version": 1 }
      ]
    },
    {
      "id": "knowledge",
      "role": "knowledge",
      "name": "MyLang knowledge",
      "scope": "language",
      "languages": ["mylang"],
      "capabilities": ["docs", "context"],
      "settingsSchema": "settings/knowledge.schema.json"
    }
  ],
  "permissions": ["project.read", "process.exec"]
}
```

必须遵守（校验在 [`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts)）：

- `schemaVersion` 必须为 `1`；`minPlatformVersion` 是 semver 且不高于平台 `PLATFORM_VERSION = "2.0.0"`；`id` 非空且不含 `#`。
- `languages[]`：`extensions` 非空、小写带点、包内不重复；可带 `fileNames`、`firstLine`（受限正则）。`editor[].languageId` 必须在本 manifest 声明；`snippets` 等路径必须是安全相对路径。
- **Feature 型角色**（`language-server` / `native-semantic` / `formatter` / `linter`）必须声明非空 `features: [{ id, version }]`，且 feature 的目录定义允许该角色；**不能**写 `capabilities`。
- **角色型**（`test` / `debug-adapter` / `debug-locator` / `knowledge` / `run` / `build` / `toolchain`）必须声明合法 `capabilities: string[]`，不能写 `features`。能力名只能取该角色的词表（见 §4）。
- `scope: "language"` 必须声明非空 `languages`；`workspace` / `global` 的 provider 不参与按语言解析。`availability` 只允许 `auto`（默认）或 `optIn`；`priority` 默认 0，越大越靠前。
- `debug-adapter` 运行时必须声明非空 `targetKinds`（`process` / `browser` / 扩展字符串；descriptor 或实现上，manifest 建议同步声明）；其 `configSchema` 与所有 `settingsSchema` 都是安全相对路径。
- `permissions` 在 manifest 顶层、作用于整包，只允许 `project.read` / `process.exec` / `external.read` / `network`（见 §7）。
- **版本协商**：未知 / 过高的 manifest schema、平台版本、role、capability、feature 版本或权限会让 manifest 校验失败并给出可读 `issues`；单个 provider 引用未来 feature 版本时由 `negotiateManifest` 标为不可用（`available: false` + 原因），不伪造可用性。
- **运行时对账**：宿主 `platform.reconcile(packId)` 要求 manifest 的语言 / provider 集合与运行时注册**完全一致**，且 role / scope / languages / features（带版本）或 capabilities 匹配；客户端 `registry.reconcileManifest(manifest)` 对账 editor 贡献。缺、多、重复、不匹配都会报出可读 issue，不静默忽略。
- **双份事实来源**：内置包把 `dsh-pack.json` 同时写成 TS 常量（[`src/v2/manifest.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/manifest.ts)），由 [`test/v2.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/v2.test.mjs) 深度比较；改一处必须同步另一处。

## 3. 宿主入口与注册顺序

入口 [`src/index.ts`](../../packages/languages/dsh-ide-lang-python/src/index.ts) 的固定模式：

- 只有在需要运行领域 / 运行锚点时才静态 `export const inject = ['devtoolsRunDomain', 'devtoolsRunAnchors']`；这两项由 `dsh-ide-runs` 提供。用不到就不声明，loader 无需等待 runs。
- **v2 平台用可选注入** `ctx.inject(['devtoolsLanguagePlatform'], (scope) => …)`：平台缺席时安静跳过；存在时在 `scope.effect` 里注册，卸载自动回收。
- 锚点 / 运行领域各自 `ctx.effect(() => ctx.devtoolsRunAnchors.register(...))`、`ctx.effect(() => ctx.devtoolsRunDomain.register(...))`。

下面的 `registerMyLangV2` 是仓库采用的接线形状（比 Python 的 [`src/v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts) 精简，Python 还加载 manifest 设置 Schema）：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {
  DshPackManifest,
  LanguageDescriptor,
  Permission,
  ProviderDescriptor,
  ProviderImplementation,
  SettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { MYLANG_LANGUAGE, MYLANG_MANIFEST, MYLANG_PROVIDERS } from './v2/manifest.js'

export const name = 'dsh-ide-lang-mylang'
// 只有用 devtoolsRunDomain / devtoolsRunAnchors 时才静态注入；本样例只用平台。
// export const inject = ['devtoolsRunDomain', 'devtoolsRunAnchors']

interface LanguagePlatformLike {
  registerManifest(
    manifest: DshPackManifest,
    options?: { schemas?: ReadonlyMap<string, SettingsSchema> },
  ): () => void
  registerLanguage(descriptor: LanguageDescriptor, options?: { packId?: string }): () => void
  registerProvider(registration: {
    descriptor: ProviderDescriptor
    implementation: ProviderImplementation
    packId?: string
    permissions?: readonly Permission[]
    settingsSchema?: SettingsSchema
  }): () => void
}

function registerMyLangV2(platform: LanguagePlatformLike): () => void {
  const disposers: (() => void)[] = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const undo of disposers.reverse()) undo()
  }
  try {
    disposers.push(platform.registerManifest(MYLANG_MANIFEST))
    disposers.push(platform.registerLanguage(MYLANG_LANGUAGE, { packId: MYLANG_MANIFEST.id }))
    for (const provider of MYLANG_PROVIDERS) {
      disposers.push(
        platform.registerProvider({
          descriptor: provider,
          implementation: provider,
          packId: MYLANG_MANIFEST.id,
          permissions: MYLANG_MANIFEST.permissions ?? [],
        }),
      )
    }
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}

export function apply(ctx: Context): void {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
    const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
    if (platform === undefined) return
    scope.effect(() => registerMyLangV2(platform), 'dsh-ide-lang-mylang: v2 providers')
  })
}
```

要点：

- **顺序固定**：manifest → language → provider；先注册 manifest，`registerProvider` 才能用 `registration.packId` / manifest 的权限与设置 Schema 回退到正确 pack。任何一步失败都要逆序回滚已注册条目再把原始错误抛回。
- **对账**：真实 provider 的实现从 manifest 派生 descriptor（`manifestProviderDescriptor` / `providerMatchesManifest`，均在 `@zhangzhian/dsh-ide-shared/language-v2`），注册前若发现与 manifest 不一致直接抛（Python 就是这么做的）。
- **设置 Schema**：在 `registerProvider` 里内联传 `settingsSchema`；或像 Python 一样在 manifest 用安全相对路径声明，再用 `loadManifestSettingsSchemasSync(manifest, packRoot)`（从 `@zhangzhian/dsh-ide-languages` 导出）加载后传给 `registerManifest(manifest, { schemas, schemaIssues })`。坏 Schema 记 issue、不阻止其余 provider；非法的 `registerProvider({ settingsSchema })` 直接抛。
- **懒取端口与设置**：provider 构造时不要缓存注册瞬间的权限或设置。传 getter，例如 `ports: () => platform.portsFor(providerId)`、`settings: () => platform.settingsOf(providerId).value`；每次请求再取（Python 的 ruff / test provider 即如此）。
- **幂等清理**：注册函数返回的清理闭包必须幂等；`scope.effect` 卸载时释放 manifest、语言与全部 provider。重复注册 id 会响亮抛错，不会覆盖。
- **平台缺席**：安静跳过 v2 注册，包不崩；不要留 v1 降级路径。

## 4. Provider 角色与 Feature Catalog

所有角色共用身份、选择、设置、健康与执行基础设施，但各有强类型小契约（[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts)）。`registerProvider` 会校验角色必需的方法真的存在；Feature 型 provider 的每个 `features[]` 必须来自 Feature Catalog 且该角色被允许。

| 角色 | 类别 | 必需 / 可选方法 | manifest 字段 |
| --- | --- | --- | --- |
| `language-server` | Feature | `resolveServer` 必需；`settingsFor` / `inspect` / `recoverStartupFailure` / `sourceRoots` 可选 | `features` |
| `native-semantic` | Feature | `handle(feature, version, request, ctx)` | `features` |
| `formatter` | Feature | `format` 必需；`rangeFormat` 可选 | `features`（`formatting` / `rangeFormatting`） |
| `linter` | Feature | `lint` 必需；`codeActions` 可选 | `features`（`diagnostics` / `codeActions`） |
| `test` | 角色 | `discover`、`run` | `capabilities` ⊆ `discover` / `run` / `rerunFailed` |
| `debug-adapter` | 角色 | `resolveAdapter` 或 `createBackend` 至少一个；运行时必须声明非空 `targetKinds` | `capabilities`（9 项词表）、`targetKinds`（建议声明）、`configSchema?` |
| `debug-locator` | 角色 | `locate` | `capabilities: ["locate"]` |
| `knowledge` | 角色 | `docs` / `context` 可选实现 | `capabilities` ⊆ `docs` / `context` |
| `run` | 角色 | `templates` / `prepare` / `resolveArgv` 均可选实现 | `capabilities` ⊆ `templates` / `prepare` / `resolveArgv` |
| `build` | 角色 | `detect`、`projectModel` 必需；`unitForFile` / `classpath` / `compile` / `lspSettings` 可选 | `capabilities` ⊆ `detect` / `projectModel` / `classpath` / `compile` |
| `toolchain` | 角色 | `resolve` 必需；`inspect` / `install` 可选 | `capabilities` ⊆ `resolve` / `inspect` / `install` |

**方法签名、请求 / 响应 DTO、能力词表以 `roles.ts` 为准**（例如 `debug-adapter` 九项：`attach`、`launch`、`conditionalBreakpoints`、`hitCondition`、`logPoints`、`evaluate`、`setVariable`、`exceptionBreakpoints`、`hotSwap`；`TestRunContext` 提供 `execution: ExecutionPort`，测试 provider 不得自己 spawn）。不要在语言包里新增角色或能力名；需要新契约走 ADR。

**Feature Catalog v1**（[`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts)，目录版本 1、全部 `version: 1`，26 个 feature）：

- `primary`：`definition`、`declaration`、`typeDefinition`、`implementation`、`references`、`hover`、`completion`、`documentSymbols`、`workspaceSymbols`、`signatureHelp`、`rename`、`formatting`、`rangeFormatting`、`documentHighlight`、`foldingRange`、`selectionRange`、`semanticTokens`、`inlayHints`、`callHierarchyPrepare`、`callHierarchyIncomingCalls`、`callHierarchyOutgoingCalls`、`typeHierarchyPrepare`、`typeHierarchySupertypes`、`typeHierarchySubtypes`。
- `aggregate`：`diagnostics`（`language-server` / `linter`）、`codeActions`（`language-server` / `linter` / `native-semantic`）。
- 导航 / 语义类 feature 可由 `language-server` 或 `native-semantic` 提供；`formatting` / `rangeFormatting` 可由 `language-server` 或 `formatter` 提供。`LanguageServerProvider` 只定位与声明启动规格，LSP 会话、能力握手、请求与 DTO 映射由内核引擎负责。

**解析规则**（[`resolver.ts`](../../packages/base/dsh-ide-shared/src/language-v2/resolver.ts) + [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)）：

1. 候选 = 已注册、启用、健康、声明了该语言与 feature，且运行时有效能力仍包含它（manifest 声明 ∩ 健康 / LSP 初始化握手）。
2. 默认只看 `availability: "auto"`；`optIn` 只有用户显式启用后才加入。排序：用户显式顺序 → `priority` 降序 → canonical `ProviderId` 升序，不依赖模块加载顺序。
3. `primary` 取第一个；`aggregate` 取全部并带来源（`providers` / `byProvider`；诊断与代码动作按 provider 精确去重，不跨来源误删）。
4. **请求执行后失败归因到该 provider，不静默换源**；未声明 / 握手未给的能力返回 `unsupported`，不伪造空结果。仅可在真正发请求前按握手结果重算一次候选。
5. 找不到候选 → `unsupported`。唯一失败形状是 `{ providerId?, domain, code, message, logTail? }`（[`errors.ts`](../../packages/base/dsh-ide-shared/src/language-v2/errors.ts)），常用码：`unsupported`、`cancelled`、`timeout`、`provider-failed`、`invalid-request`、`invalid-response`、`permission-denied`、`not-found`、`ambiguous` 等。

**外部 formatter / linter** 示例：[Python `src/v2/tools.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/tools.ts) 的 ruff formatter（`formatting`）与 linter（`diagnostics`）经 `ports.execution` 跑外部命令；设置从 `platform.settingsOf(id).value` 读（默认值 + 用户 / 项目覆盖）。返回 `TextEdit[]` / `ProviderDiagnostic[]`；格式化结果由编辑器经 WorkspaceEdit 事务应用，linter 不写盘。

## 5. 运行、构建、工具链、测试、调试、知识

### 5.1 运行：v2 RunProvider + 运行领域

- **v2 `RunProvider`** 承载运行模板、准备与启动时 argv：`templates(request, ctx)`、`prepare(request, ctx)`、`resolveArgv(request, ctx)`。`prepare` 的 `request.build` 是宿主绑定的只读构建端口（没有构建工具时不出现）；`resolveArgv` 返回完整 `argv`（含可执行文件）与可选 `cwd` / `env` / `display`，失败返回 `{ ok: false, reason, kind?: 'configuration' | 'toolchain' }`。真实例子：[Python `providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts) / [`run.ts`](../../packages/languages/dsh-ide-lang-python/src/run.ts)。
- **`devtoolsRunDomain`**（[`run-domain.ts`](../../packages/base/dsh-ide-runs/src/domain/run-domain.ts)）补 v2 `RunProvider` 尚未覆盖的执行领域元数据：`register({ id, runTypes?, vias?, devLoops? })`，`id` 是贡献者 id；返回幂等注销闭包。核心自动播种通用模板（`npm-script` / `compose` / `command`）与通用策略（`command` / `compose` / `source`）。`RunTypeRegistration` / `LaunchViaRegistration` / `DevLoopRegistration` 的字段（via mode、fallback argv、`recordKind`、`configEditor`、dev loop）见 [`contracts.ts`](../../packages/base/dsh-ide-runs/src/domain/contracts.ts)。同一张表（run type / via / dev loop）内 id 全局唯一，重复登记直接抛错。
- 两者关系：runs 的领域查找面（[`run-host.ts`](../../packages/base/dsh-ide-runs/src/domain/run-host.ts)）把 v2 `RunTemplate` 与同 id 的领域 `RunTypeRegistration` 合并，缺的字段由领域条目补齐。只做单文件运行、不需要自定义 via / dev loop 时，可以只实现 `RunProvider.templates`。
- **`devtoolsRunAnchors`**（宿主）与 **`devtoolsRunAnchorDetectors`**（客户端）是独立的运行锚点注册面，不是语言身份。宿主注册 `{ id?, want, matches(file), materialize(input) }`（注册表与类型见 [`run-anchor.ts`](../../packages/base/dsh-ide-shared/src/run-anchor.ts)）；客户端注册纯同步 detector `{ id, detect({ file, text }) → RunAnchorMark[] }`，`line` 是 1-based、`kind` 等于宿主的 `want`。两侧共用同一个纯扫描函数，detector 不读盘。例子见 Python [`src/anchors.ts`](../../packages/languages/dsh-ide-lang-python/src/anchors.ts) 与 [`src/client/index.ts`](../../packages/languages/dsh-ide-lang-python/src/client/index.ts)。

```ts
// 只在需要额外执行元数据时；否则只靠 v2 RunProvider.templates 即可。
ctx.effect(
  () =>
    ctx.devtoolsRunDomain.register({
      id: 'lang-mylang',
      runTypes: [/* RunTypeRegistration: { id, label, via, toolchainKind?, debuggable?, ... } */],
      vias: [/* LaunchViaRegistration: { id, label, mode: 'spawn' | 'dev', ... } */],
      devLoops: [/* DevLoopRegistration，可选 */],
    }),
  'dsh-ide-lang-mylang: run domain',
)
```

**构建与工具链**：`build` / `toolchain` 是角色型 provider，与语言级 provider 共用身份、设置、健康与解析，但通常属于独立 `build-*` 包、`scope: "workspace"`（见 [Maven manifest](../../packages/builds/dsh-ide-build-maven/dsh-pack.json) 与 [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-maven/src/v2/register.ts)）。`BuildProvider` 提供 `detect` / `projectModel` / `unitForFile` / `classpath` / `compile` / `lspSettings`；语言包只消费宿主注入的 `RunPrepareRequest.build` 或自己 `scope: "language"` 的 toolchain provider，不 import 构建工具包，也不再注入已删除的 `devtoolsBuildTools` / `devtoolsToolchains`。工具链的解析 / 探测 / 安装由 `ToolchainProvider`（`resolve` / `inspect` / `install`）经角色网关提供；进程由执行底座管理。语言服务产物由 `dsh-ide-languages` 宿主的受管安装器处理（`artifact-install/`，默认不静默联网；缺失时在语言中心显式安装，自定义 `binary.path` 不触发下载；见 §8.3）。

### 5.2 测试

`TestProvider` 实现 `discover(request, ctx)` 与 `run(request, ctx)`；`ctx.execution` 是宿主注入的执行端口，禁止自己 `spawn`。`discover` 返回 `TestItem[]`（可带 `children`、`location`），`run` 返回 `TestRunResult`（`status`、`results`、`durationMs?`、`outputTail?`、`cancelled?`、`failure?`；单项状态覆盖 `queued` / `running` / `passed` / `failed` / `skipped` / `cancelled`）。角色网关的 `testDiscover` / `testRun` 按 provider 归因并返回 `providerId`；`rerunFailed` 是声明能力（词表 `discover` / `run` / `rerunFailed`）。真实样例：[Python `src/v2/test-provider.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/test-provider.ts) 与 [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json)。

### 5.3 调试适配器与 locator

- `debug-adapter` 是角色型 provider，一语言可有多个；`manifest` 声明 `capabilities`（9 项词表）与 `targetKinds`，运行时实现必须给非空 `targetKinds`（descriptor 或实现上）。
- 二选一（[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts) / [ADR-0036](../adr/0036-debug-adapter-in-process-backend.md)）：外部 DAP 实现 `resolveAdapter(scenario, ctx) → AdapterLaunchSpec | undefined`（核心按规格拉起进程并做 DAP 传输）；同进程后端实现 `createBackend(scenario, ctx) → DebugBackendLike | undefined`（核心按 [`debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts) 的 `DebugBackend` 端口会话；`DebugEndpoint` 在 [`dev.ts`](../../packages/base/dsh-ide-shared/src/dev.ts)，`DebugBackendLike` 在 `debug.ts`）。两者都实现时核心优先 `createBackend`；都没有则注册 / 运行时拒绝；返回 `undefined` 表示当前场景不可用。
- 场景解析（[`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) 的 `resolveDebugExecution`、内核 `selectDebugAdapter`）：显式 `scenario.adapter` / 调用方指定的适配器不可用直接报错、**不回退**；未指定时按用户顺序 → priority → canonical id，存在用户默认适配器则取它，只有一个 auto 候选就取它，多个候选返回 `ambiguous` 让用户明确选择。`DebugScenario` 明确区分 `request.kind: "launch" | "attach"`，可带 `prelaunch: { kind: "run" | "build" | "test", id }`。真实例子：[Python `debugpy`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts)、TypeScript / Vue 的 `src/v2/debug-adapter.ts`、Java 的 [`src/v2/providers.ts`](../../packages/languages/dsh-ide-lang-java/src/v2/providers.ts) 与 `real-v2-*` 调试测试。
- `debug-locator` 实现 `locate(request, ctx)`；`request.source` 明确区分 `run-config` / `build-task` / `test-item`，返回 `DebugScenario[]`（按 id 去重合并）。不要为每种语言写专属调试弹窗，通用入口消费场景列表。

### 5.4 知识 provider

`KnowledgeProvider` 可只实现 `docs` 或 `context`；返回的每条 `KnowledgeEntry` 需要合法 `source`（`workspace` / `file` / `external` 之一）与 `title`，可带 `content` / `uri` / `range` / `languageId` / `kind`。内核的 `KnowledgeService` 会校验、补时间戳并强制写入 canonical `providerId`，再做去重与缓存；`language_knowledge_query` 只读 Agent 工具由 `dsh-ide-languages` 在 `tools` 服务可用时注册，输出 `{ ok, entries, providers, issues }` 纯 JSON，不拼 prompt。**knowledge provider 不注册 Agent 工具或 MCP**；安装语言包不会自动授予工具权限。需要读工作区时只经 `platform.portsFor(providerId).workspace`，并把调用方的 `root`（`ProviderCallContext.root` / `request.root`）传给 `WorkspaceReadPort` 的 `root?` 参数，才能在多根工作区下读对根（参考 Python [`knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts)）。

## 6. 客户端编辑器贡献

编辑器语言面是客户端按 `languageId` 寻址的独立注册表：`ctx.devtoolsEditorLanguages`（[`registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts)）。语言包客户端入口（[Python `src/client/index.ts`](../../packages/languages/dsh-ide-lang-python/src/client/index.ts)）用可选注入注册，runs / workbench 缺席或平台缺席时安静跳过：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {
  EditorLanguageContribution,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

export const MYLANG_LANGUAGE: LanguageDescriptor = {
  id: 'mylang',
  name: 'MyLang',
  fileMatch: { extensions: ['.ml', '.mli'] },
}

export const MYLANG_EDITOR: EditorLanguageContribution = {
  id: 'mylang-editor', // 必须等于 dsh-pack.json 的 editor[].id
  languageId: 'mylang',
  editing: {
    lineComments: ['#'],
    brackets: [{ open: '(', close: ')' }],
    tabSize: 2,
    hardTabs: false,
    indent: { unit: 2, useTabs: false },
  },
  syntax: {
    // 懒加载：打开对应语言文件时才调用；返回的 extension 交给客户端消费层挂载
    load: async () => ({ extension: myLangCodeMirrorSupport() }),
  },
  snippets: ['snippets/mylang.json'],
  structure: {
    outline: () => [],
    fold: () => [],
    selection: () => undefined,
  },
}

interface EditorLanguageRegistryLike {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, unknown>>,
  ): () => void
}

export function apply(ctx: Context): void {
  ctx.inject(['devtoolsEditorLanguages'], (scope) => {
    const registry = scope.get('devtoolsEditorLanguages') as unknown as EditorLanguageRegistryLike | undefined
    if (registry === undefined) return
    scope.effect(() => {
      const disposeLanguage = registry.registerLanguage(MYLANG_LANGUAGE)
      let disposeContribution: (() => void) | undefined
      try {
        disposeContribution = registry.register(MYLANG_EDITOR)
      } catch (error) {
        disposeLanguage()
        throw error
      }
      return () => {
        disposeContribution?.()
        disposeLanguage()
      }
    }, 'dsh-ide-lang-mylang: editor language')
  })
}
```

规则（[`editor.ts`](../../packages/base/dsh-ide-shared/src/language-v2/editor.ts)）：

- 贡献字段：`id`、`languageId`、`editing?`（注释、括号、自动闭合、`wordCharacters`、`tabSize`、`hardTabs`、`indent`）、`syntax? { load }`、`snippets?`（安全相对路径）、`structure? { outline?, fold?, selection? }`、`embedded?`。元数据是可被宿主与客户端共同读取的纯数据。
- `editing.brackets` 每项是 `{ open, close }`：成对括号（如 `()`）和单字符对称符（如 `"`、`'`、`` ` ``，要求 `open === close`）都会转成 `closeBrackets` 自动补对；多字符对称规则会被忽略。需要引号自动闭合的语言请在 `editing.brackets` 中显式声明对应 token。
- 一个语言只允许一份编辑器贡献；重复的贡献 id / 语言 id / 被占用的扩展名或文件名在落表前抛错；注册返回幂等注销闭包。没有贡献、语法加载失败或包被禁用时编辑器回退纯文本，文件仍可编辑。
- `snippets` 路径是声明；**客户端 bundle 不能读盘**，因此片段定义要内联在客户端模块里，用 `registry.registerSnippetDefinitions(languageId, defs)` 注册，并与 `snippets/*.json` 由测试钉住一致（见 Python [`editor-language.ts`](../../packages/languages/dsh-ide-lang-python/src/client/editor-language.ts) 与 [`snippets/python.json`](../../packages/languages/dsh-ide-lang-python/snippets/python.json)）。片段作用域由 `languageId` 限定。片段 JSON 的结构、支持的占位符与光标/选区行为见下文 [§6.1](#snippet-authoring)。
- 客户端贡献 id / languageId 与 manifest `editor[]` 必须一致；用 `registry.reconcileManifest(manifest)` 对账。
- **编辑器消费的是 v2 数据**：`dsh-ide-files` 通过 `devtoolsEditorLanguages` 解析文件语言，通过 `GET /devtools-languages/providers` 取 provider 目录与能力，通过 `POST /devtools-languages/feature` 发请求（带未保存缓冲区 overlay），重命名 / 格式化 / 代码动作经 `POST /devtools-languages/workspace-edit` 预览 / 应用 / 回滚。不要再找 runs 的 `devtoolsEditor`、`EditorLanguageApi` 或 `editorLanguages` 端点。

<a id="snippet-authoring"></a>

### 6.1 片段（snippet）的编写与行为

片段是**语言作用域的本地静态模板**：由语言包声明并注册到编辑器语言注册表，不经过模型，也不依赖语言服务。没有声明/注册片段的语言不会出现本地片段补全，但语言服务自己的补全不受影响。核心编辑器不内置任何语言片段——是否提供片段由每个语言包决定。

#### 文件格式

`snippets/<lang>.json` 是「片段名 → 定义」的对象：

```json
{
  "greet": {
    "prefix": ["greet", "gr"],
    "body": [
      "fn ${1:name}(${2:args}) {",
      "    ${3:todo}",
      "}"
    ],
    "description": "Function definition",
    "scope": "mylang"
  }
}
```

- `prefix`：非空字符串，或非空字符串数组；数组里每个前缀各生成一个补全项。
- `body`：非空字符串，或非空字符串数组（数组元素按 `\n` 拼接）。
- `description`：可选，补全列表里的说明；缺省用片段名。
- `scope`：可选，语言 id 列表（逗号或空白分隔）。省略表示不按 scope 过滤；不过定义通常已按 `languageId` 注册，只有该语言会查询到它。
- 整个表经 `parseSnippets` / `parseSnippetFile` 校验；非法形状会抛带片段名与字段名的错误，且不改变注册表。
- 片段注册后对外输出的是已展开的纯文本；支持的占位符语法与光标语义见下文。

#### 注册与打包

- 同时声明 manifest 的 `editor[].snippets` 和客户端 `EditorLanguageContribution.snippets` 路径，并让 `package.json` 的 `files` 真正包含 `snippets`。
- **客户端 bundle 不能读盘**：把同一份定义内联进客户端模块，在 `ctx.inject(['devtoolsEditorLanguages'])` 中调用 `registry.registerSnippetDefinitions(languageId, defs)`。注册返回幂等注销闭包；同一语言在未注销前再次注册会抛错，避免静默覆盖。
- 用测试把内联定义与 `snippets/*.json` 钉成一致，例如用 `parseSnippetFile` 读 JSON 后与内联常量深比较。格式细节以 [`client/snippets.ts`](../../packages/base/dsh-ide-languages/src/client/snippets.ts) 的 `SnippetDefinition` 为准。

#### 展开、光标与选区

共享展开器的实现在 [`shared/src/snippet.ts`](../../packages/base/dsh-ide-shared/src/snippet.ts)，支持：

- `$0` / `${0}`：最终光标（只在没有非零 tabstop 时使用）；重复出现以首个为准；
- `$1` / `${1}`：空占位符；`${1:default}`：展开默认文本；`${1|a,b|}`：取第一个选项；
- `\$`、`\\`、`\}`：转义；
- 变量 `${NAME}` / `$NAME`：直接调用 `expandSnippet(text, variables)` 时 `variables` 优先；内置变量（如 `TM_FILENAME`、`TM_FILENAME_BASE`、`TM_SELECTED_TEXT`）未提供值时展开为空串；**未知变量原样保留**。LSP 补全展开时 `TM_SELECTED_TEXT` 取当前编辑器选区；
- 默认值最多嵌套 8 层；括号不配对等坏输入不抛，按字面尽量输出。

接受片段后替换当前输入前缀，初始光标规则：

- 落在**编号最小**的非零 tabstop 起点；如果该占位符带默认文本，默认文本会被选中，继续输入直接替换；如果是空占位符，光标折叠在其起点；
- 没有任何非零 tabstop 时，回退到首个 `$0`，再没有则落在插入文本末尾。

限制：当前只做静态展开和首个占位符定位，**不实现**多 tabstop 的 Tab 跳转、同名占位符联动或嵌套占位符重排；同一编号的后续出现仍会展开默认文本，但不会覆盖首次记录的位置。需要这些交互能力的语言包不能依赖现有展开器，需先按平台 ADR 扩展契约。

#### 与语言服务补全的关系

- 宿主向语言服务声明 `snippetSupport: true`。LSP 返回 `insertTextFormat: 'snippet'` 的候选时，编辑器在插入前用同一个展开器展开，并套用相同的首个占位符光标/选区规则；因此 LSP 侧的 `${0}`、`${1:...}` 等不会再原样出现在文档里。
- 这不等同于完整的 LSP snippet 导航：仍不支持 Tab 跳转/联动；LSP 返回不支持的变量或语法时可能原样残留，第三方语言服务应只发送本展开器支持的语法。
- 无占位符的无参方法/函数/构造器候选（如 `label()`）在尾部为空括号 `()` 时，接受后光标会放到括号内；有显式占位符时以占位符为准。
- 内置片段在补全排序中优先于语言服务返回的普通候选；没有片段的语言仍可使用语言服务补全。

#### 测试建议

- 用 `parseSnippetFile` 解析 `snippets/*.json`，并与客户端内联定义做深相等断言；
- 用 `registry.snippetCompletions(languageId)` 验证只返回该语言的片段、`insertText` 已展开且不含 `${`、`data.cursorOffset` / `data.selectionEndOffset` 符合预期；
- 在编辑器侧至少断言一次接受后的文本与光标/选区（例如 `sout` 落在括号内），并覆盖无参方法 `label()` 的括号落点；
- 可参考现有语言包：[Python 片段](../../packages/languages/dsh-ide-lang-python/snippets/python.json) 与 [Java 片段](../../packages/languages/dsh-ide-lang-java/snippets/java.json)。

## 7. 权限、设置与版本门控

### 7.1 权限（manifest 顶层，包级）

| 权限 | 门控端口 | 不包含 |
| --- | --- | --- |
| `project.read` | `WorkspaceReadPort`：`list` / `readFile` / `exists` / `search` | 工作区外文件、写文件 |
| `process.exec` | `ExecutionPort.exec` / `start`：按声明命令经执行底座起进程 | 直接 `child_process`、绕过审批、任意长驻进程 |
| `external.read` | `ExternalReadPort`：受可信根约束的只读外部文档 / 源码 | 执行或写外部文件 |
| `network` | `NetworkPort`：provider 自己的 HTTP(S) 请求 | 子进程网络、artifact 安装 |

- 内核 `platform.portsFor(providerId)` 只返回已声明权限对应的端口；省略 `permissions` 或空数组时 provider 拿到的端口对象为空。省略 `registration.permissions` 时沿用 manifest 的 `permissions`；第三方 manifest 应声明真正使用的最小子集（最小权限原则与边界见 [v2-third-party.md §3](v2-third-party.md)）。
- **项目写入不授予 provider 直接文件权限**：provider 返回 `WorkspaceEdit`（[`workspace-edit.ts`](../../packages/base/dsh-ide-shared/src/language-v2/workspace-edit.ts)），由 WorkspaceEdit 网关 / HTTP 端点校验、预览、原子应用与回滚。支持文本编辑 + `create` / `rename` / `delete` / `move` 资源操作；URI 一律工作区相对、无 scheme / 绝对路径 / `..`；版本冲突、重叠编辑、重复目标等整体拒绝。
- 权限是 **API 中介**，不是强沙箱：宿主不拦截插件直接 `import 'node:fs'` / `child_process`。DSH 插件页当前也不读取 / 展示 `dsh-pack.json` 的权限与来源（只读 `locale/*.json` 的 `meta.title` / `meta.description` 与 README 详情），所以权限摘要写进 README 与 locale 文案，不要往 locale JSON 塞未知字段。详见 [v2-third-party.md §5.3、§7](v2-third-party.md)。

### 7.2 设置 Schema

provider（含 language-server、formatter、linter、test、debug-adapter、knowledge）可声明 `settingsSchema`，支持 JSON Schema 子集：`type`（`object` / `string` / `number` / `boolean` / `array`）、`title`、`description`、`default`、`enum`、`properties`、`required`、`additionalProperties`、`items`。解析顺序：schema 默认值 → 用户全局 → 工作区项目（对象深合并、数组 / 标量覆盖），合并后按 schema 校验并给出带路径的错误。

- 声明方式：manifest 里 `settingsSchema` 指向包内安全相对路径（Python test provider 的 [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json)）；或注册时内联传 `settingsSchema`。`platform.settingsSchemaOf(id)` / `settingsOf(id)` 读取解析后的 Schema 与生效值。
- 语言中心的设置与项目覆盖由 workbench 的 `ProviderSettingsSection` 渲染（`GET /devtools-languages/providers` 读列表 / Schema / 当前值，`POST /devtools-languages/settings` 按 `global` / `project` 层写入）；外壳不写语言专属设置页，也不再有 `devtoolsLanguageServiceSettings` 或 `languageServices.*` 设置键。
- 设置端点按 `root`（+ 可选 `sessionId`）切换项目层；白名单来自 live 会话 cwd + 平台根（`DSH_LANGUAGE_PLATFORM_PROJECT_ROOT`，默认 `process.cwd()`），不同根的覆盖互不串。设置默认持久化到 `~/.dsh/dshIDE/language-platform-settings.json`（`DSH_LANGUAGE_PLATFORM_SETTINGS` 覆盖；只存用户覆盖层，权限 0600、原子写）。密钥 / 令牌不进入普通 schema，走平台 secret 机制。
- 内置 language-server 的 v2 设置约定：`enabled`、`installPolicy`（`auto` / `manual`，可选、无默认值；显式值同时决定服务本体与运行时产物，缺省时按路径推断）、`binary.path`、`binary.arguments`（追加到启动参数）、`binary.env`（`KEY=VALUE` 字符串数组）；`java#jdtls` 另有 `jdkPath` / `maxHeapMb`，`typescript#language-server` / `vue#language-server` 另有 `typescriptPath`。`auto` 忽略自定义路径并自动安装受管产物；`manual` 只用自定义路径，空值也不回退自动。设置保存后使对应 LSP 会话失效、下次请求自动懒启动，项目层按工作区根隔离。不要恢复 v1 的 `trace` / 版本固定 / 旧 v1 端点与状态文案注册面。
- 「IDE 配置」按语言域提供「语言服务」节（由 `/providers` 的 `languages` 与名称表驱动，`javascript` 归入 TypeScript 域）；默认只显示 language-server、有 Schema 或可安装产物的 provider，只读技术项不进入配置页，也不再注册全局「其它提供者与工具」兜底页。每个语言服务卡片提供「安装方式：自动 / 手动」；语言页内语言服务器的 Schema 表单直接展示，其它可配置项的 Schema 收起在「可配置项」折叠区，无 Schema 的紧凑只读；语言服务状态与操作内嵌在所属 provider 卡片，消费 `/servers` 并支持 `/server-action` 重启 / 停止与 `/server-logs` 查看日志；受管产物行消费 `/artifacts`，可安装 / 取消 / 重试并显示进度 / 版本 / 路径。底部任务状态条也提供语言服务状态、日志与重启 / 停止入口。端点不可用时降级为提示，不阻断设置。UI 与数据层保持语言中立，不写具体语言分支。

### 7.3 版本与对账

`PLATFORM_VERSION = "2.0.0"`、`MANIFEST_SCHEMA_VERSION = 1`、`FEATURE_CATALOG_VERSION = 1` 都在 [`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts) / [`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts)。`minPlatformVersion` 高于平台版本 → 拒绝；feature `version` 不匹配 → 该 provider 在协商时不可用或注册期被拒；运行时注册必须与 manifest 完全对账（§2）。这些拒绝都要在插件日志 / `reconcile` 结果中可读，不要静默忽略。

## 8. 测试与真实验收

### 8.1 假 provider 与契约单测

`@zhangzhian/dsh-ide-languages/testing`（[`fake-provider.ts`](../../packages/base/dsh-ide-languages/src/testing/fake-provider.ts)）提供全套假实现：`createFakeLanguage`、`createFakeProviders`（11 个角色）、`createFakeManifest`、`createFakeEditorContribution`、`installFakePack(platform, { packId, languageId })`。用真 `LanguagePlatform` / `RoleGateway` / `EditorLanguageRegistry` 测你的 provider，不 mock 内核内部；至少覆盖：manifest 校验与对账、role / feature 解析、`ProviderFailure` 归因、WorkspaceEdit 冲突与回滚、设置 Schema 默认 / 覆盖 / 校验、权限端口裁剪、编辑器贡献懒加载与失败回退纯文本。参考 `dsh-ide-languages/test` 与各语言包的 `test/v2*.test.mjs`。

### 8.2 包测试与根守卫

```bash
# 先构建全部包（根守卫与真实 e2e 依赖 lib/ 与 client/ 产物）
pnpm build

# 以 Python 为例：包级 typecheck / 构建 / 测试（脚本见包 package.json）
pnpm --filter @zhangzhian/dsh-ide-lang-python build
pnpm --filter @zhangzhian/dsh-ide-lang-python typecheck
pnpm --filter @zhangzhian/dsh-ide-lang-python test

# 聚焦根守卫（分类 / 发布清单 / 语言中立性 / 国际化）
node --test test/package-taxonomy.test.mjs test/publish-manifest.test.mjs test/locale.test.mjs test/language-platform-neutrality.test.mjs

# 全部根守卫
node --test test/*.test.mjs
```

新语言包的 `test/` 至少包含 `v2.test.mjs`（manifest ↔ 常量 ↔ 运行时对账）、provider 单测 / 伪 LSP 端到端、编辑器贡献与设置 Schema 单测；真实工具测试按 8.3 的命名与门控新增。注意：本仓库各语言包的 `package.json` `test` 脚本是显式文件列表；新测试要加入该包的 `test` 脚本（根 `node --test test/*.test.mjs` 只跑仓库根守卫，不跑包测试）。不要引用已删除的 `authoring-docs.test.mjs`、`language-onboarding-doc.test.mjs`、`language-service-standard.test.mjs` 等旧守卫。

### 8.3 真实工具验收（`real-v2-*.test.mjs`，SKIP 不算 PASS）

内置包的真实 v2 验收在各自 `test/` 下，默认整条 skip，只有显式设门控环境变量才运行；目标工具缺失时用例内再 `t.skip` 并给出原因。**记录命令、env 与 pass / skip 原因；SKIP 不计 PASS。**

| 套件 | 文件 | 必需门控 | 常见可选覆盖 |
| --- | --- | --- | --- |
| Python pyright | [`real-v2-pyright.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs) | `DSH_REAL_PYRIGHT=1` | `DSH_REAL_PYRIGHT_PATH`、`DSH_REAL_PYTHON`、`DSH_REAL_PYRIGHT_TIMEOUT_MS` |
| Python ruff | [`real-v2-ruff.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-ruff.test.mjs) | `DSH_REAL_RUFF=1` | `DSH_REAL_RUFF_PATH` |
| Python pytest | [`real-v2-pytest.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-pytest.test.mjs) | `DSH_REAL_PYTEST=1` | `DSH_REAL_PYTEST_PYTHON` |
| Python debugpy | [`real-v2-debugpy.test.mjs`](../../packages/languages/dsh-ide-lang-python/test/real-v2-debugpy.test.mjs) | `DSH_REAL_DEBUGPY=1`（或 `DSH_TEST_DEBUGPY=1`） | `DSH_REAL_DEBUGPY_PYTHON` / `DSH_TEST_PYTHON`、`DSH_REAL_DEBUGPY_TIMEOUT_MS`；测试**从不安装** debugpy |
| TypeScript tsserver | [`real-v2-tsserver.test.mjs`](../../packages/languages/dsh-ide-lang-typescript/test/real-v2-tsserver.test.mjs) | `DSH_REAL_TSSERVER=1` | `DSH_REAL_TSSERVER_PATH`、`DSH_REAL_TSSERVER_TIMEOUT_MS` |
| Node CDP 调试 | [`real-v2-node-debug.test.mjs`](../../packages/languages/dsh-ide-lang-typescript/test/real-v2-node-debug.test.mjs) | `DSH_REAL_NODE_DEBUG=1` | `DSH_REAL_NODE_DEBUG_NODE`、`DSH_REAL_NODE_DEBUG_TIMEOUT_MS` |
| Vue Volar | [`real-v2-vue.test.mjs`](../../packages/languages/dsh-ide-lang-vue/test/real-v2-vue.test.mjs) | `DSH_REAL_VUE=1` | `DSH_REAL_VUE_PATH`、`DSH_REAL_VUE_TIMEOUT_MS` |
| Vue 浏览器 CDP 调试 | [`real-v2-vue-debug.test.mjs`](../../packages/languages/dsh-ide-lang-vue/test/real-v2-vue-debug.test.mjs) | `DSH_REAL_VUE_DEBUG=1` | `DSH_REAL_VUE_DEBUG_BROWSER`、`DSH_REAL_VUE_DEBUG_TIMEOUT_MS` |
| Java jdtls | [`real-v2-jdtls.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/real-v2-jdtls.test.mjs) | `DSH_REAL_JDTLS=1` | `DSH_JDTLS_PATH`、`DSH_REAL_JAVA_HOME`、`DSH_REAL_JDTLS_TIMEOUT_MS` |
| Java JDI 调试 | [`real-v2-jdi.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/real-v2-jdi.test.mjs) | `DSH_REAL_JDI=1` | `DSH_REAL_JAVA_HOME`、`DSH_REAL_JDI_TIMEOUT_MS` |
| Java JUnit 测试（Gradle / Maven） | [`v2.test.mjs`](../../packages/languages/dsh-ide-lang-java/test/v2.test.mjs) | `DSH_REAL_JAVA_TESTS=1` | `DSH_REAL_JAVA_HOME`、`DSH_REAL_GRADLE_PATH`、`DSH_REAL_MAVEN_PATH` |
| Maven 构建 | [`real-v2-build.test.mjs`](../../packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs) | `DSH_REAL_MAVEN=1` | `DSH_REAL_MAVEN_PATH`、`DSH_REAL_JAVA_HOME` |
| Gradle 构建 | [`real-v2-build.test.mjs`](../../packages/builds/dsh-ide-build-gradle/test/real-v2-build.test.mjs) | `DSH_REAL_GRADLE=1` | `DSH_REAL_GRADLE_PATH`、`DSH_REAL_JAVA_HOME` |
| 知识 / 真实 DSH 工具面 | [`test/language-platform-knowledge.e2e.test.mjs`](../../test/language-platform-knowledge.e2e.test.mjs) | 真实 DSH 运行时（`DSH_INSTALL` 或自动发现）且仓库包已 build；`DSH_REAL_AGENT=1` 可显式要求本次运行（缺运行时仍 skip） | `DSH_REAL_AGENT=0` 显式跳过 |

运行方式示例（在仓库根）：

```bash
# 真实 pyright：目标环境实际执行；SKIP 不代表通过
DSH_REAL_PYRIGHT=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-pyright.test.mjs

# 真实 Maven 构建（可选显式指定 mvn / JDK）
DSH_REAL_MAVEN=1 DSH_REAL_JAVA_HOME=/path/to/jdk node --test packages/builds/dsh-ide-build-maven/test/real-v2-build.test.mjs

# 真实 DSH 知识工具面
DSH_REAL_AGENT=1 node --test test/language-platform-knowledge.e2e.test.mjs
```

新语言包请仿照上表为自己的真实工具新增 `test/real-v2-<tool>.test.mjs`，默认在缺失环境时 `skip`，设置 `DSH_REAL_<TOOL>=1` 才运行；不要无条件联网、下载或安装工具。最后在真实 DSH 安装里用 `dsh plugin --profile web add <包>` 装包、重开工作区，验证编辑器打开、语言服务 readiness、补全 / 跳转 / 诊断，以及你声明过的运行 / 调试 / 测试入口。

**安装边界（当前实现）**：`LanguageServerLaunchSpec.artifacts`（及内置 provider 的可选 `artifacts(context)`）只做声明与纯 `inspect`；下载、sha256 校验、tar.gz / zip、npm 精确版本安装、锁、取消、进度与原子落位由 `dsh-ide-languages` 宿主的 `host/artifact-install/` 执行，数据根为 `<ideHome>`（默认 `~/.dsh/dshIDE`）下的 `language-servers/`、`runtimes/` 与 `registry.json`。自动安装由每语言服务的 `installPolicy` 控制（显式 `auto` 安装，`manual` 不安装；缺省时按路径推断）；也可在语言中心显式安装 / 取消 / 重试；显式 `manual` 或（缺省时）自定义路径不触发下载。真实工具验收仍通过环境变量显式指定工具路径运行，不依赖自动下载。

## 9. 仓库接线（仅在本仓库内新增包时）

第三方独立仓库按 [v2-third-party.md](v2-third-party.md) 安装与发现即可，无需改本仓库；在本仓库新增一个包还要：

- [`test/package-taxonomy.test.mjs`](../../test/package-taxonomy.test.mjs)：`TAXONOMY` 显式归类（`lang-*` 写 `languageIds` 与 `registration` 源文件），并更新包计数、根 README 断言与相关列表。`lang-*` 守卫会检查：有 `dsh-pack.json`（schemaVersion 1）、语言扩展名非空、至少一个 `language-server` provider、源码无 v1 注册面、`src/index.ts` 接入 `devtoolsLanguagePlatform`。
- [`test/patch.test.mjs`](../../test/patch.test.mjs)：把可选包加入 `OPTIONAL_DIRS` 并给包根 `icon.svg`（图标唯一）。基础组合包 `dsh-ide` 不包含可选语言 / 运行时 / 构建包；只有平台包属于基础组。
- 8 份 `locale/<lang>.json`（`zh` / `en` / `ja` / `es` / `fr` / `de` / `ru` / `pt`）且 `package.json` exports 放行 `./locale/*.json`；若带客户端字典，再补 `src/client/locale/` 的 6 种附加语言字典并使键集与 zh 一致。
- 中英 README（`README.md` / `README.en.md`）保持仓库的三段骨架与首图规则，改完英文后运行 `node scripts/sync-readme.mjs`（即 `pnpm readme:sync`）；根 `README.md` / `README.en.md` 的包清单 / 计数 / 分类表同步更新。
- 若改变可见版本：在 `.changeset/` 新增 changeset。语言 / 运行时 / 构建包独立升版（本仓库 0.x 阶段新能力与破坏性切换都用 `minor`）；基础 13 包在 [`fixed` 组](../../.changeset/config.json) 锁步升版，changeset 需把它们全部列出。
- 不要顺手改 `files` / `runs` / `workbench` / 内核；需要新契约先写 ADR。

## 10. 验收清单（DoD）

- [ ] **身份与 manifest**：`dsh-pack.json` 校验通过；`schemaVersion 1`、`minPlatformVersion 2.0.0`；语言 / 编辑器 / provider 与运行时注册逐项对账通过（`platform.reconcile(packId).ok` 与编辑器 `reconcileManifest`）。
- [ ] **Provider**：role 必需方法齐全；feature 来自 Catalog v1 且被角色允许；能力词表 / targetKinds 真实不虚报；失败走 `ProviderFailure` 并可归因；无 provider 或能力缺失时返回 `unsupported` 或安静降级，不伪造结果。
- [ ] **执行**：运行 / 构建 / 工具链 / 测试 / 格式 / lint 只经宿主端口（`execution` / `workspace` 等）与 `RunProvider` / `BuildProvider` / `ToolchainProvider`；没有直接 `spawn` / 安装 / 写盘；写项目只经 WorkspaceEdit。
- [ ] **运行领域与锚点**（如需要）：run types / vias / devLoops 经 `devtoolsRunDomain` 注册且 id 不冲突；宿主锚点与客户端 detector 共用纯扫描函数、`want` / `kind` 一致。
- [ ] **编辑器贡献**（如提供）：`ctx.devtoolsEditorLanguages` 注册语言描述符与贡献；片段定义来自内联数据并与 JSON 一致；语法懒加载失败回退纯文本；manifest editor 对账通过。
- [ ] **设置 / 权限 / 版本**：`settingsSchema` 在支持子集内；生效值走默认 → 全局 → 项目；权限最小化且实际端口符合声明；被拒绝的版本 / 权限 / 冲突有可读错误；权限摘要写进 README。
- [ ] **测试**：包级 typecheck / build / test 通过；根守卫 `node --test test/*.test.mjs` 零失败；新增的真实工具验收按门控执行并记录 pass，或列出 skip 原因；真实 DSH 安装中至少验证一条声明的能力链路。
- [ ] **接线**（仓库内）：分类表、可选包清单、图标、8 份 locale、中英 README、根 README 计数 / 表格、changeset 都更新；没有修改核心产品代码。

**不算完成**：只跑通单测而所有真实工具测试都被 skip；注册成功但没有在真实 DSH 中加载；声称支持某能力却未验证；旧 v1 入口或旧设置页又被绕回来。

## 11. 容易踩的坑

1. **只写 `dsh-pack.json` 不会生效**：没有自动扫描，必须在 `apply(ctx)` 里显式注册 manifest → language → provider。
2. **把 `features` 和 `capabilities` 写反**：Feature 型角色写 `features`（带 `version: 1`），角色型写 `capabilities`（来自该角色词表）；否则 manifest 校验失败。
3. **manifest 的 `editor[].syntax: true` 不等于实现**：真正的高亮 / 编辑元数据要在客户端 `ctx.devtoolsEditorLanguages` 注册；manifest 只声明和对账。
4. **provider 里自己起进程 / 装工具 / 写文件**：这些是核心职责。用 `ExecutionPort`、`WorkspaceEdit` 与产物声明；权限只按 manifest 顶层声明。
5. **以为注册即完成**：必须 `reconcile` 通过，并在真实 DSH 安装中跑通至少一条能力链路；真实工具测试 skip 不算 pass。
6. **引用旧文档里的旧名字**：v1 的 `LanguageRegistration`、`LanguageServiceDefinition`、`LanguageRegistry`、`devtoolsLanguages`、`devtoolsEditor`、18 个 `languageService*` 端点、11 个能力位、旧 `installPlan` 都已删除，没有兼容层。
7. **以源码为最终依据**：feature / 角色 / 能力词表以 `packages/base/dsh-ide-shared/src/language-v2/` 与根守卫为准；文档更新可能滞后于源码。

## 12. 参考入口

| 主题 | 契约 / 实现 | 内置样例 |
| --- | --- | --- |
| 历史实施方案与 ADR | [language-platform-v2.md](language-platform-v2.md)、[ADR-0035](../adr/0035-language-platform-v2.md)、[ADR-0036](../adr/0036-debug-adapter-in-process-backend.md) | — |
| 共享契约 | [`language-v2/index.ts`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts)（ids / language / roles / features / dto / editor / manifest / workspace-edit / settings-schema / ports / errors / resolver） | — |
| 宿主内核与 API | [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)、[`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts)、[`src/index.ts`](../../packages/base/dsh-ide-languages/src/index.ts) | — |
| 客户端编辑器注册表 | [`client/registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts) | Python [`client/editor-language.ts`](../../packages/languages/dsh-ide-lang-python/src/client/editor-language.ts) |
| 第三方接入 / manifest / 权限 | [v2-third-party.md](v2-third-party.md) | Python [`dsh-pack.json`](../../packages/languages/dsh-ide-lang-python/dsh-pack.json) |
| 语言包接线 | — | Python [`src/index.ts`](../../packages/languages/dsh-ide-lang-python/src/index.ts)、[`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts)、[`v2/providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts) |
| 运行领域 / 锚点 | [`run-domain.ts`](../../packages/base/dsh-ide-runs/src/domain/run-domain.ts)、[`run-anchor.ts`](../../packages/base/dsh-ide-shared/src/run-anchor.ts) | Java [`src/index.ts`](../../packages/languages/dsh-ide-lang-java/src/index.ts)、Python [`src/run.ts`](../../packages/languages/dsh-ide-lang-python/src/run.ts) |
| 构建 / 工具链 | [`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts) | Maven [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-maven/src/v2/register.ts)、Gradle [`src/v2/register.ts`](../../packages/builds/dsh-ide-build-gradle/src/v2/register.ts) |
| 调试 | [`debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts)、[`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) | Python [`v2/providers.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts)、TypeScript [`src/v2/debug-adapter.ts`](../../packages/languages/dsh-ide-lang-typescript/src/v2/debug-adapter.ts) |
| 知识 / Agent 工具 | [`knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)、[`knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts) | Python [`src/knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts) |
| 设置端点 / 持久化 | [`settings-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/settings-endpoint.ts)、[`settings-store.ts`](../../packages/base/dsh-ide-languages/src/host/settings-store.ts) | Python [`settings/test.schema.json`](../../packages/languages/dsh-ide-lang-python/settings/test.schema.json) |
| 假 provider 与测试 | [`testing/fake-provider.ts`](../../packages/base/dsh-ide-languages/src/testing/fake-provider.ts) | Python [`test/`](../../packages/languages/dsh-ide-lang-python/test) |
| 契约地图与 v1 → v2 迁移 | [authoring.md](authoring.md) | — |

更细的不变量、端点清单与 v1 → v2 迁移对照见 [authoring.md](authoring.md) / [authoring.en.md](authoring.en.md)。本文是新增语言包的操作入口；与实现有出入时，以 `shared/language-v2` 与 `dsh-ide-languages` 当前源码和根守卫为准。
