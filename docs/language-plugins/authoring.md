[English](authoring.en.md) | 简体中文

# Language Platform v2 接入与迁移参考（契约地图）

> **谁该读**：要新增 provider、编辑器贡献或执行领域贡献，或把 v1 语言包 / 核心代码迁到 v2 的作者与维护者。
> **怎么用**：第一次新增语言包先按 [onboarding.md](onboarding.md) 做；第三方 manifest、权限与来源边界看 [v2-third-party.md](v2-third-party.md)；背景与决策看 [ADR-0035](../adr/0035-language-platform-v2.md)、[ADR-0036](../adr/0036-debug-adapter-in-process-backend.md)、[ADR-0038](../adr/0038-language-center-and-ide-home.md)，历史实施方案见 [language-platform-v2.md](language-platform-v2.md)。
> **事实来源**：字段、导出与校验以 `packages/base/dsh-ide-shared/src/language-v2/`、`packages/base/dsh-ide-languages/src/`、`packages/base/dsh-ide-runs/src/`、`packages/base/dsh-ide-files/src/` 与 `packages/base/dsh-ide-workbench/src/` 的当前源码为准；本文是地图，不替代类型。
>
> **v1 已整体删除，没有兼容层。** 本文出现的 v1 名字只用于迁移对照，**不是**可调用 API。仓库里不再存在“一语言一服务 / 一语言一调试适配器”、`LanguageRegistration` / `LanguageServiceDefinition` / `LanguageRegistry`、11 能力位 / 18 端点 / 7 失败码冻结清单、旧 `installPlan`、静态语法表或旧语言服务设置页。

## 1. 四层架构与依赖方向

```text
语言 / 运行时 / 构建包（manifest + provider 实现 + 可选客户端编辑器贡献）
  │  registerManifest / registerLanguage / registerProvider
  ▼
dsh-ide-languages（内核：注册表 · Feature / 角色解析 · Feature Gateway · LSP 引擎 · 权限端口 · 设置）
  │  Feature DTO / ProviderFailure / 角色结果           │  ExecutionPort（经 ctx.get('devtoolsExecution') 懒取）
  ▼                                                     ▼
dsh-ide-files + dsh-ide-workbench（消费层）          dsh-ide-runs（执行底座：工具链 / 进程 / 调试 / 任务）
  编辑器 · Problems · 语言中心（原提供者设置）
```

| 层 | 包与目录 | 负责 | 明确不做 |
| --- | --- | --- | --- |
| 纯契约 | `dsh-ide-shared` 的 [`src/language-v2/`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts)，以及 `diagnostics.ts` / `debug.ts` / `run-anchor.ts` / `dev.ts` | 类型、Feature Catalog、manifest 校验、WorkspaceEdit、设置 Schema、端口与权限矩阵、解析纯函数 | IO、Cordis、React、Node / 浏览器全局、具体语言知识 |
| 内核 | [`dsh-ide-languages`](../../packages/base/dsh-ide-languages/src/index.ts)（宿主 + 客户端） | 语言 / 编辑器 / provider 注册、manifest 对账、Feature Gateway、角色网关、LSP 引擎、知识聚合、语言中心设置 / 状态 / 日志端点、受管语言服务产物安装器、权限端口裁剪 | 具体语言知识、进程 / 调试会话状态机、build / toolchain 业务 |
| 执行领域 | [`dsh-ide-runs`](../../packages/base/dsh-ide-runs/src/index.ts) | 执行底座（`devtoolsExecution`）、运行配置 / 实例 / 调试 / 测试调度、构建与工具链消费、运行领域注册（`devtoolsRunDomain`）、锚点（`devtoolsRunAnchors`）、`devtoolsJvmDebugBackend` | 识别“哪门语言需要哪个 provider”、LSP 语义映射、语言注册、语言服务受管产物安装 |
| 消费层 | [`dsh-ide-files`](../../packages/base/dsh-ide-files/src/client/editor/editor-language.ts) + [`dsh-ide-workbench`](../../packages/base/dsh-ide-workbench/src/client/provider-settings.tsx) | 编辑器按 `languageId` 组合扩展、Problems 聚合诊断、按语言域的「语言服务」节（含每服务自动 / 手动安装方式）、底部语言服务状态条（设置 / 状态 / 日志 / 受管产物行）；数据来自 v2 注册表 / provider 目录 / `feature`、`workspace-edit`、`settings`、`servers`、`server-logs`、`artifacts`、`document` 端点 | 按语言分支、静态语法表、手写每语言设置页 |

**不变的依赖方向**：

- `shared` 的 v2 契约文件只允许相对 import（连 `node:` 与 `@deepseek-ai/*` 都不行）；`shared` 没有运行时依赖，会被内联进客户端 bundle。
- `languages` 只依赖 `shared/language-v2` 与平台 peer；执行通过 `ctx.get('devtoolsExecution')` 这样的窄端口懒取。它不 import `runs` 或任何语言 / 构建 / 运行时包。
- `runs` 不 import `languages` 或任何语言包；经结构化的 `LanguagePlatformView` / `RoleGateway` 面消费 v2（[`domain/run-host.ts`](../../packages/base/dsh-ide-runs/src/domain/run-host.ts)）。
- `files` / `workbench` 不 import 具体语言包；客户端编辑器只读 `ctx.devtoolsEditorLanguages` 与 v2 HTTP 端点。
- 语言 / 运行时 / 构建包不 import 内核内部实现；使用 `shared/language-v2` 类型、`ctx.inject` 取服务，业务模块保留在包内。内置 Python 只为 `loadManifestSettingsSchemasSync` 依赖 `@zhangzhian/dsh-ide-languages`（已在 `package.json` 声明）。
- 注册表通过 Cordis `ctx.provide` + `ctx.effect` 绑定生命周期；卸载自动回收，重复 id 响亮抛错。内核与外壳不得出现具体语言 id / 扩展名分支，守卫见 [`test/language-platform-neutrality.test.mjs`](../../test/language-platform-neutrality.test.mjs) 与 [`test/contract-dependencies.test.mjs`](../../test/contract-dependencies.test.mjs)。

## 2. 核心接口与不变量

### 2.1 身份、manifest 与版本协商

- **语言**：`LanguageDescriptor { id, name, aliases?, fileMatch { extensions, fileNames?, firstLine? } }`（[`language.ts`](../../packages/base/dsh-ide-shared/src/language-v2/language.ts)）。只描述身份与文件匹配；文件 → 语言由内核统一解析（精确文件名 → 小写扩展名 → 首行正则）。
- **Provider 身份**：`ProviderId = "<pack id>#<local id>"`，由 `makeProviderId` 构造、`parseProviderId` 校验；一经发布不复用。设置、状态、诊断、测试、调试、知识都以它寻址。
- **角色**（11 个）：Feature 型 `language-server` / `native-semantic` / `formatter` / `linter`；角色型 `test` / `debug-adapter` / `debug-locator` / `knowledge` / `run` / `build` / `toolchain`（[`ids.ts`](../../packages/base/dsh-ide-shared/src/language-v2/ids.ts)）。Feature 型只写 `features: FeatureRef[]`，角色型只写 `capabilities: string[]`；两种字段同时出现、缺失、未知角色 / 能力在注册期或 manifest 校验期拒绝。`scope: "language"` 必须声明 `languages`；`availability` 默认 `auto`，`optIn` 只影响是否参与默认选择，不是自动启动开关（进程永远懒启动，`activation` 只有 `idleTimeoutMs?` / `lazy?: true` 提示）。
- **manifest**（[`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts)）：`schemaVersion: 1`、`minPlatformVersion: "2.0.0"`、`id`、`name?`、`languages?`、`editor?`、`providers?`、`permissions?`。可写在包根 `dsh-pack.json`，或 `package.json` 的 `dsh.pack` 等价对象；内置包用前者 + TS 常量双份并由测试逐字段比较。
- **校验与协商**：`validateManifest` 检查结构、版本、id 唯一性、扩展名、provider 角色 / feature / capability / 权限、路径安全（`settingsSchema` / `configSchema` / `snippets` 等不得绝对路径、反斜杠或 `..`）。未知 / 过高的 manifest schema、平台版本、feature 版本、role、capability、权限 → 失败并带 `issues`；`negotiateManifest` 对单个引用未来 feature 的 provider 标 `available: false` + 原因。`PLATFORM_VERSION = "2.0.0"`、`MANIFEST_SCHEMA_VERSION = 1`、`FEATURE_CATALOG_VERSION = 1`。
- **对账**：宿主 `platform.reconcile(packId)` → `reconcileHostManifest`（语言 + provider 的 id 集合与 role / scope / languages / features / capabilities 必须与 manifest 完全一致）；客户端 `registry.reconcileManifest(manifest)` → `reconcileEditorManifest`（editor 贡献 id / languageId）。缺、未知、重复、不匹配都报 issue；`providerMatchesManifest(manifest, descriptor)` 用于注册前自检；`manifestProviderDescriptor(manifest, provider)` 可从 manifest 的 provider 条目派生 descriptor。
- **语言 / provider 注册校验**：`registerLanguage` 拒绝重复语言 id、重复扩展名 / 文件名；`registerProvider` 拒绝非法 descriptor、重复 id、缺失角色必需方法（如 `language-server` 必须有 `resolveServer`，`debug-adapter` 至少有 `resolveAdapter` 或 `createBackend` 且声明非空 `targetKinds`）、未实现的 feature 或角色不允许的 feature、非法设置 Schema。

### 2.2 角色、Feature 与解析

- **Feature Catalog v1**（[`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts)）：26 个 feature，全部 `version: 1`。`primary`：`definition`、`declaration`、`typeDefinition`、`implementation`、`references`、`hover`、`completion`、`documentSymbols`、`workspaceSymbols`、`signatureHelp`、`rename`、`formatting`、`rangeFormatting`、`documentHighlight`、`foldingRange`、`selectionRange`、`semanticTokens`、`inlayHints`、`callHierarchyPrepare`、`callHierarchyIncomingCalls`、`callHierarchyOutgoingCalls`、`typeHierarchyPrepare`、`typeHierarchySupertypes`、`typeHierarchySubtypes`；`aggregate`：`codeActions`、`diagnostics`。允许角色：导航 / 语义类为 `language-server` / `native-semantic`，格式化类为 `language-server` / `formatter`，`codeActions` 为 `language-server` / `linter` / `native-semantic`，`diagnostics` 为 `language-server` / `linter`。`FeatureMap` 在编译期把每个 feature 绑定到请求 / 响应 DTO；运行时边界用 `validateFeatureRequest` / `validateFeatureResponse`，不要用 `any`。
- **角色契约**（[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts)）：`LanguageServerProvider`（`resolveServer` 必需；可选 `settingsFor` / `inspect` / `recoverStartupFailure` / `sourceRoots`）、`NativeSemanticProvider.handle`、`FormatterProvider.format`（`rangeFormat?`）、`LinterProvider.lint`（`codeActions?`）、`TestProvider`（`discover` / `run`）、`DebugAdapterProvider`（`resolveAdapter?` / `createBackend?`，至少一个；`targetKinds`）、`DebugLocatorProvider.locate`、`KnowledgeProvider`（`docs?` / `context?`）、`RunProvider`（`templates?` / `prepare?` / `resolveArgv?`）、`BuildProvider`（`detect` / `projectModel` 必需；`unitForFile?` / `classpath?` / `compile?` / `lspSettings?`）、`ToolchainProvider`（`resolve` 必需；`inspect?` / `install?`）。每次调用的上下文固定为 `ProviderCallContext { root, languageId?, providerId, signal, log }`。
- **角色能力词表**（`ROLE_CAPABILITIES`）：`test` = `discover` / `run` / `rerunFailed`；`debug-adapter` = `attach` / `launch` / `conditionalBreakpoints` / `hitCondition` / `logPoints` / `evaluate` / `setVariable` / `exceptionBreakpoints` / `hotSwap`；`debug-locator` = `locate`；`knowledge` = `docs` / `context`；`run` = `templates` / `prepare` / `resolveArgv`；`build` = `detect` / `projectModel` / `classpath` / `compile`；`toolchain` = `resolve` / `inspect` / `install`。
- **解析**：Feature 型按 `(languageId, feature, version)` 解析：候选 = 已注册、启用、健康、声明对应语言与 feature、运行时有效能力仍包含它；默认只含 `auto`，`optIn` 需显式启用；排序 = 用户显式顺序 → `priority` 降序 → canonical `ProviderId` 升序；`primary` 取第一个，`aggregate` 取全部并带 `providers` / `byProvider`；聚合去重按 feature 定义（诊断按 provider / URI / range / code / message 精确重复；代码动作按 provider + 标题 + kind + 命令 + 编辑内容）。角色型按各自解析路径（语言、能力、目标类型、默认适配器、用户顺序），不套 Feature 数组。
- **能力收窄**：有效能力 = manifest 声明 ∩ 运行时报健康 / LSP `initialize` 握手结果（`platform.reportProviderHealth(providerId, { healthy, effectiveFeatures?, effectiveCapabilities?, failure? })` 只会收窄，不会扩出声明之外）。状态：`registered` / `ready` / `failed` / `disabled` / `stopped`；`platform.providerStatus(id)` 返回状态、健康、有效能力、`lastError`、`logTail`（最近 40 行）与请求计数；`platform.logTailOf(id)` 可截取日志尾。
- **失败语义**：唯一失败形状 `ProviderFailure { providerId?, domain, code, message, logTail?, cause? }`，`ProviderError` 携带 `failure`，`failureOf` 归一普通错误并补 `providerId`。常见稳定码 `unsupported` / `cancelled` / `timeout` / `provider-failed` / `invalid-request` / `invalid-response` / `permission-denied` / `not-found` / `ambiguous` / `workspace-edit-conflict`。**请求执行后失败归因到选中的 provider，不静默换源**；`primary` / `aggregate` 任一候选失败都返回该失败，不伪装部分成功。`requestFeature` 支持 `signal` / `timeoutMs`（取消 / 超时映射为 `cancelled` / `timeout`）；`RoleGateway` 提供同口径的 `signal` / `timeoutMs` 并支持多 provider 聚合：`runTemplates` / `testDiscover` / `locateDebugScenarios` 逐个调用、失败收集为 `RoleIssue`；`buildDetect` 首个 `true` 胜出；显式 providerId（`testRun`、`resolveDebugAdapter` 等）不可用直接抛 `ProviderError`。

### 2.3 权限、宿主端口与执行

- 权限词表 4 个：`project.read` → `WorkspaceReadPort`（`list` / `readFile` / `exists` / `search`，可带 `root?`）；`process.exec` → `ExecutionPort`（`exec` / `start`）；`external.read` → `ExternalReadPort`（`readFile` / `list`）；`network` → `NetworkPort`（`fetch`）。类型与裁剪纯函数在 [`ports.ts`](../../packages/base/dsh-ide-shared/src/language-v2/ports.ts)，Node 实现在 [`host/ports.ts`](../../packages/base/dsh-ide-languages/src/host/ports.ts)。
- 权限是 **manifest 顶层、包级声明**；`platform.portsFor(providerId)` 按该 provider 的权限裁剪端口，未声明对应权限时端口不出现（省略权限 = 空对象）。`registration.permissions` 仅在测试 / 内部注册时用于覆盖，第三方 manifest 契约以顶层 `permissions` 为准。
- provider 不得自己 `spawn`、安装产物或写文件：进程通过 `ExecutionPort`（服务启动由内核的 LSP 引擎经懒取执行端口发起；外部工具 / 测试 / 构建由 provider 调注入的 `execution`）。产物在 `LanguageServerLaunchSpec.artifacts` 中声明（`role: 'server' | 'runtime'`、`auto.kind: 'managed' | 'discover'`、`install` 规格、纯探测 `inspect`）；内置 language-server provider 还通过可选的结构化方法 `artifacts(context)` 暴露声明，使服务器缺失或被禁用时语言中心仍能列出产物（宿主端点优先读取它，没有时回退启动规格）。宿主 `dsh-ide-languages` 的 `host/artifact-install/` 负责受管安装：下载、sha256 校验、tar.gz / zip 解包、npm 包安装（精确版本 / `ignore-scripts` 等）、槽位锁、取消、进度、原子落位、`runtime.json` / `registry.json` 与日志脱敏。**是否自动下载由每服务的 `installPolicy` 决定**：显式 `auto`（或旧配置下空路径）可按固定版本自动安装缺失受管产物；显式 `manual` 或（未显式设置时）自定义路径不触发下载。也可在语言中心显式安装 / 取消 / 重试（见 §2.10、§6）。`test` 的 `run` 通过 `TestRunContext.execution`；`RoleGateway.testRun` 在缺少 `process.exec` 时直接抛 `permission-denied`。
- **项目写入只走 WorkspaceEdit 网关**，不授予写端口；`external.read` 受可信根限制，`network` 仅允许 http / https（2 MiB 响应上限），子进程网络不在权限控制内。
- 以上是 **API 中介**，不是 JS 强沙箱：宿主不拦截插件直接 `import 'node:fs'` / `child_process`；强隔离是后续独立课题。详见 [v2-third-party.md §7](v2-third-party.md)。

### 2.4 编辑器语言面

- 客户端注册表 `EditorLanguageRegistry`（[`client/registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts)，服务名 `ctx.devtoolsEditorLanguages`）：`registerLanguage(descriptor)`、`register(contribution)`、`unregister(id)`、`registerSnippetDefinitions(languageId, defs)`、`resolveFile(file, firstLine?)`、`languageOf(...)`、`loadSyntax(languageId)`、`reconcileManifest(manifest)`、`subscribe` / `getRevision()`。一个语言只允许一份编辑器贡献；重复 id / 语言 / 扩展名 / 文件名或非法贡献在落表前抛；注册返回幂等注销闭包。
- `EditorLanguageContribution`（[`editor.ts`](../../packages/base/dsh-ide-shared/src/language-v2/editor.ts)）：`id`、`languageId`、`editing?`（`lineComments`、`blockComment`、`brackets`、`autoCloseBefore`、`wordCharacters`、`tabSize`、`hardTabs`、`indent`）、`syntax? { load(): Promise<EditorSyntaxSupport> }`、`snippets?`（安全相对路径）、`structure? { outline?, fold?, selection? }`、`embedded? { languageIds, configure? }`。元数据是纯数据；`syntax.load()` 懒加载，返回 `{ extension }`（CodeMirror 扩展或通用 tokenizer 适配的不透明对象）；失败、没有贡献或包被禁用时回退纯文本，编辑器保持可编辑。
- 客户端不能读盘：`snippets` 文件是 manifest 声明，真正给编辑器的定义由 `registerSnippetDefinitions` 从客户端内联数据注册（与包根 `snippets/*.json` 由测试钉住一致）。LSP 补全的 snippet 能力由内核 `snippetSupport` 声明。片段 JSON 的字段、支持的占位符与光标语义见 [onboarding.md §6.1](onboarding.md#snippet-authoring)。
- **消费方式**（[`files`](../../packages/base/dsh-ide-files/src/client/editor/v2-editor-language-api.ts)）：编辑器不 import 语言包；它读 `devtoolsEditorLanguages` 解析语言 / 贡献，读 `GET /devtools-languages/providers` 得到 provider 目录与能力位，用 `POST /devtools-languages/feature` 发语义 / 格式化 / 代码动作请求（请求可带未保存缓冲区 overlay 作为 `document`，受限大小校验），用 `POST /devtools-languages/workspace-edit` 预览 / 应用 / 回滚编辑。Problems 消费聚合诊断并按 `providerId` 显示来源。

### 2.5 WorkspaceEdit v2

- 形状（[`dto.ts`](../../packages/base/dsh-ide-shared/src/language-v2/dto.ts)）：`WorkspaceEdit { changes: WorkspaceTextEdit[], resourceOperations?: ResourceOperation[] }`；资源操作为 `create` / `rename` / `delete` / `move`，URI 一律工作区相对（无 scheme、绝对路径、反斜杠、`..`）。
- 纯函数（[`workspace-edit.ts`](../../packages/base/dsh-ide-shared/src/language-v2/workspace-edit.ts)）：`validateWorkspaceEdit` 拒绝坏 URI、重叠文本编辑、重复资源来源 / 目标、同一 URI 既创建又删除、对删除 / 创建 / 移动目标做文本编辑等；`previewWorkspaceEdit` 只读、产出文件级 before / after、受影响 URI 与问题（缺文件、版本冲突、目标已存在、编辑越界）；`applyWorkspaceEdit` 先完整预览 / 校验，任何冲突整体拒绝，执行中失败按 journal 逆序回滚并报 `rolledBack`；`revertWorkspaceEdit` 逆序恢复。
- 宿主 HTTP 网关（[`host/remote.ts`](../../packages/base/dsh-ide-languages/src/host/remote.ts) 的 `LanguageFeatureEndpoint` + `WorkspaceEditGateway`）：`POST /devtools-languages/workspace-edit`，`action: "preview" | "apply" | "revert"`，按 `root`（+ 可选 `sessionId`）选工作区网关，apply 成功返回不透明 `token` 供 revert；根在白名单（live 会话 cwd + 平台根）内并 realpath 校验。范围、CSRF / 回环 Host、请求体限长由同一套围栏处理。

### 2.6 设置分层

- Schema 子集（[`settings-schema.ts`](../../packages/base/dsh-ide-shared/src/language-v2/settings-schema.ts)）：`object` / `string` / `number` / `boolean` / `array`、`enum`、`default`、`description`、`title`、`enumLabels`、`i18n`、`properties`、`required`、`additionalProperties`、`items`。`i18n.<locale>` 可逐层覆盖 `title` / `description` / `enumLabels`，只影响展示、不参与值校验；`localizeSettingsSchema(schema, locale)` 取当前语言版本（`zh-CN` 先继承 `zh`，未覆盖字段回退 Schema 自带的英文）。`validateSettingsSchema` / `validateSettingsValue` / `resolveProviderSettings` 为纯函数。
- 优先级：schema 默认值 → 用户全局（`global`）→ 工作区项目（`project`）；对象深合并，数组 / 标量覆盖；写入时先校验本层，再校验合并结果；失败不写入。只有缺省字段继承下层；显式空字符串 `""` 同样覆盖前层（路径类字段为空 = 自动），所以项目层显式 `""` 可清除继承的全局手动路径，删除字段才回退继承；设置 UI 项目作用域提供「重置为默认值」与「清除覆盖」两个不同操作。`platform.settingsOf(id)` 返回 `{ value, layers: { global, project } }` 等解析结果；`settingsSchemaOf(id)` 取 Schema；`registerSettingsSchema` > `registerProvider({ settingsSchema })` > manifest 路径加载的 Schema。manifest 的 `settingsSchema` 由 `loadManifestSettingsSchemasSync(manifest, packRoot)`（或 `registerManifestFromDirectory`）加载成 `schemas` + 非致命 `schemaIssues`。
- HTTP：`GET /devtools-languages/providers` 返回公开投影（descriptor 元数据、状态摘要、Schema、默认 / 全局 / 项目解析值）；`POST /devtools-languages/settings` 写 `{ providerId, layer: 'global' | 'project', values, root?, sessionId? }`，`values: {}` 清除该层覆盖。设置按 `root` 切换项目层，白名单同 WorkspaceEdit；不同根互不串。
- 持久化（[`settings-store.ts`](../../packages/base/dsh-ide-languages/src/host/settings-store.ts)）：默认 `~/.dsh/dshIDE/language-platform-settings.json`（`DSH_LANGUAGE_PLATFORM_SETTINGS` 覆盖），只存用户覆盖层，version 1，原子写，目录 0700 / 文件 0600；坏文件 / 缺文件不阻塞，记 issue；`project` 层按绝对工作区根分组。平台根由 `DSH_LANGUAGE_PLATFORM_PROJECT_ROOT` 覆盖。密钥类字段走平台 secret，不进普通 Schema。
- 内置 v2 设置模型（W8，安装方式已恢复）：`java#jdtls`、`python#pyright`、`typescript#language-server`、`vue#language-server` 的 `settingsSchema` 提供 `enabled`、`installPolicy`（`auto` / `manual`，可选、无默认值）、`binary.path`、`binary.arguments`、`binary.env`；Java 另有 `jdkPath` / `maxHeapMb`，TypeScript / Vue 另有 `typescriptPath`。显式 `installPolicy` 同时决定服务本体与运行时产物：`auto` 忽略自定义路径、由 IDE 管理并自动安装；`manual` 只使用自定义路径，空值也不回退自动。缺省时保留旧语义，按每件产物路径是否非空推断手动 / 自动。`arguments` 追加到启动参数，`env` 是 `KEY=VALUE` 字符串数组（空项 / 无 `=` 忽略，同键覆盖）。设置按 Schema 默认 → 用户全局 → 项目合并，按会话 `root` 取对应项目层，由 `settingsOf(id, root)` / 启动规格叠加读取；保存后使该 provider 的 LSP 会话失效，下次请求自动懒启动。v1 的 `trace` / 版本固定 / 旧 v1 端点 / 状态文案注册面仍不恢复。
- UI：workbench 的 [`language-config.ts`](../../packages/base/dsh-ide-workbench/src/client/language-config.ts) + [`ide-config.tsx`](../../packages/base/dsh-ide-workbench/src/client/ide-config.tsx) 把 `/devtools-languages/providers` 投影成各语言域下的「语言服务」节（Java、TypeScript / JavaScript、Python、Vue SFC 及未来语言；`javascript` 归入 TypeScript 域，复用 catalog 已有域或创建动态域）。节内复用 [`provider-settings.tsx`](../../packages/base/dsh-ide-workbench/src/client/provider-settings.tsx) 的 `ProviderSettingsSection`，默认只显示 language-server、有 `settingsSchema` 或可安装产物的 provider，只读 run / toolchain / debug / knowledge 等折叠。IDE 配置只编辑**全局设置**：没有全局 / 项目作用域切换，也不显示工作区地址或运行态卡片；本页不读取 `/servers`、不调用重启 / 停止 / 日志端点，项目级禁用 / 启用与实时状态由底部语言服务状态条负责。每个语言页按扁平设置项展示本域的服务：启用开关在标题行，安装方式（自动 / 手动）紧跟标题；**手动模式**在切换处直接显示 `binary.path` / `jdkPath` / `typescriptPath` 路径编辑器（目录选择、保存、清除全局覆盖），自动模式只显示受管产物状态。其余 Schema 字段收进默认收起的「高级设置」，已单独呈现的启用 / 安装方式 / 路径不重复出现；标题 / 说明 / 字段 / 枚举文案按当前语言取 `i18n`（中文来自随包 Schema 的 `zh` 覆盖），无覆盖时回退英文。受管产物行消费 `GET /devtools-languages/artifacts`（安装 / 取消 / 重试、进度、版本、路径），产物名称按语言包 `devtools-lang-<pack>` 本地化；端点不可用时整块隐藏，不阻断设置。底部语言服务状态条通过 [`language-service-status/`](../../packages/base/dsh-ide-workbench/src/client/language-service-status/view.tsx) 为**每个语言 pack（providerId 的 `#` 前缀）各显示一个可点击图标**：同一 pack 的多个 provider（主语言服务 + companion LSP，如 `python#pyright` 与 `python#refactor`）与多 root 合并到同一图标，状态条只展示当前会话工作区（`sessionId` → 会话 cwd）的语言服务；点击打开该 pack 的弹层，同一根下把主服务与 companion 合成一行逻辑服务：状态取整组汇总，任一 provider 失败都会抬到该行；启动 / 重启 / 停止 / 查看日志作用于整组并下发到后台各个 provider。停止态只显示“启动”，重启会立即重建会话（不再是只释放会话等下一次请求）；另外对支持 `enabled` 设置的 provider 在当前项目中持久禁用 / 重新启用（项目层 `enabled=false/true`，禁用行灰显且不再自动启动）。配置页的 `/providers` 读取与 `/settings` 全局层写入不依赖当前会话；底部状态条与项目级禁用仍按 `sessionId` 解析工作区。旧 v1 语言服务设置页、`devtoolsLanguageServiceSettings`、项目级 `languageServices.*` 与状态文案注册面不再存在；旧语言设置只由迁移脚本处理。

### 2.7 知识 / Agent 边界

- `KnowledgeEntry`（[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts)）必带 `source`（`workspace` / `file` / `external`）与 `title`，可带 `providerId?`（内核盖章为 canonical id）、`languageId?`、`uri?`、`range?`、`kind?`、`metadata?` 等。`KnowledgeProvider.docs(request, ctx)` / `context(request, ctx)` 返回条目数组。
- `KnowledgeService`（[`host/knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)）校验条目、补时间戳 / 作用域、强制盖章 canonical `providerId`、精确去重、限制条数并做短 TTL 缓存（默认 30 秒；`clearCache()` 可刷新），返回 `{ entries, providers, issues }`，不做文件 IO。
- `language_knowledge_query` 只读 Agent 工具（[`host/knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts)）由 `dsh-ide-languages` 在 `tools` 服务可用时注册（`ctx.inject(['tools'], ...)`）；参数 `query` / `languageId` / `uri` / `line` / `character` / `kind`，输出 `{ ok, entries, providers, issues }` 纯 JSON，保留来源与范围，不拼 prompt。tools 缺席时安静降级。
- knowledge provider 不注册 Agent 工具 / MCP；安装语言包不会自动获得工具权限。`WorkspaceReadPort` 只读且需要 `project.read`，多根场景必须把 `ProviderCallContext.root` / `request.root` 传给端口。

### 2.8 多根工作区与端口绑定

- `WorkspaceReadPort` 的 `list` / `readFile` / `exists` / `search`（以及 LSP 文档源 `readFile` / `versionOf`）接受可选 `root`：省略 = 端口构造时的默认根（`createNodePorts({ readRoot })`，默认 `process.cwd()`）；给出时 URI 仍是该根下的工作区相对路径，每次调用独立 realpath 校验并禁止 `..` / 绝对路径 / 符号链接逃逸。不同根的读写互不混淆。
- provider 读文件 / 搜索时应把本次调用的 `ctx.root`（`ProviderCallContext.root`；knowledge 为 `ctx.root`，回退 `request.root`）传给端口；不要假设加载时 cwd。LSP 文档源同样按请求根读取；Python knowledge provider 已按此转发（[`knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts)）。
- HTTP 端点（feature / workspace-edit / settings，以及语言中心的 servers / server-action / server-logs / artifacts*）按请求 `root`（+ 可选 `sessionId`）在白名单（live 会话 cwd + 平台根）内解析网关 / project 设置层；只带 `sessionId` 时由该会话的 cwd 解析根（IDE 配置页与状态条使用）；设置持久化按绝对根分组。这些是当前实现事实，第三方 provider 只需遵守“显式传 root”的约定（细节见 [v2-third-party.md §6](v2-third-party.md)）。

### 2.9 调试后端契约

- `debug-adapter` provider 在 manifest 声明 `capabilities`（九项词表）与 `targetKinds`；运行时实现二选一（可同时实现，核心优先 `createBackend`）：`resolveAdapter(scenario, ctx) → AdapterLaunchSpec | undefined`（外部 DAP：stdio / tcp 启动规格，核心拉起并做 DAP 传输）或 `createBackend(scenario, ctx) → DebugBackendLike | undefined`（同进程后端：Node CDP / 浏览器 CDP / Java JDI 等，核心按 `DebugBackend` 端口驱动会话）。两者都没有 → 注册 / 运行时不可用；返回 `undefined` 表示当前场景不可用。
- `DebugBackendLike` 与 `DebugBackend` 在 [`shared/src/debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts)；`DebugEndpoint` 在 [`shared/src/dev.ts`](../../packages/base/dsh-ide-shared/src/dev.ts)。调试会话状态机、断点注册表、栈 / 变量 / 线程 / 求值、事件流和回收由 `dsh-ide-runs`（[`debug/session.ts`](../../packages/base/dsh-ide-runs/src/debug/session.ts)）拥有；后端只负责“怎么跟目标说话”，失败返回可读原因。
- 场景选择（`selectDebugAdapter` / [`host/debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) 的 `resolveDebugExecution`）：显式 `scenario.adapter` 或调用方指定的适配器必须存在、启用、支持该语言与目标类型，否则报错且**不回退**；未指定时按用户顺序 → priority → canonical id，有用户默认则取默认，只有一个 `auto` 候选则取它，多个候选返回 `ambiguous` 让用户选择。`DebugScenario` 区分 `launch` / `attach`，可带 `prelaunch`（`run` / `build` / `test`）。`debug-locator` 从 `run-config` / `build-task` / `test-item` 生成场景，按 id 去重合并。核心不按语言强绑一个适配器；`devtoolsJvmDebugBackend` 只是 runs 提供给 Java provider 的 JDI 后端工厂，不是注册面。

### 2.10 LSP 与产物

- `LanguageServerProvider.resolveServer(context)` 读取工作区事实并返回 `LanguageServerLaunchSpec { command, args?, env?, cwd?, initializationOptions?, settings?, languageIdMap?, artifacts?, transport? }` 或 `undefined`（当前环境不可用，不抛）；`inspect` 报告版本 / 来源 / 下一步提示；`settingsFor` 回答 `workspace/configuration`；`recoverStartupFailure` 只清理自己的可丢弃缓存后返回是否可重试；`sourceRoots` 列可信只读外部源码根（经 `external.read` 访问，如 Python 的 `sourceRoots`）。provider 不实现 LSP 客户端、不写 JSON-RPC、不 spawn。
- 内核 LSP 引擎使用注入的执行端口懒启动会话，负责 initialize 握手、能力映射与收窄（`reportProviderHealth` 上报有效 feature）、文档 overlay / 多根文档源、取消 / 超时、诊断与 DTO 映射、空闲回收（Host 将引擎 `idleTimeoutMs` 设为 10 分钟：最后一个请求完成后计时，到点销毁会话，下次请求懒启动；`activation.idleTimeoutMs` + `reclaimIdle` 是另一套 provider 激活层机制）。失败带 `logTail` 与 `providerId`，不伪造空结果。引擎维护每个 `(providerId, root)` 的最近失败与日志环（`sessionStatuses` / `recentFailures` / `logsOf`），供 `GET /devtools-languages/servers`、`GET /devtools-languages/server-logs` 与 `POST /devtools-languages/server-action` 消费：`start` 立即启动并清除“用户已停止”标记；`restart` 立即重建匹配会话（先停旧会话再启动新会话）；`stop` 释放会话、清除最近失败并记住该根由用户停止，之后该根的 feature 请求不会自动拉起（kernel 解析时排除，引擎 `openEntry` 同时兜底拒绝），直到显式 `start` / `restart`；空闲回收（`idleTimeoutMs`）仍是可懒启动的正常回收，与用户停止不同。`disable-project` / `enable-project` 写项目层 `enabled`（经 SettingsEndpoint，保留该 provider 项目层其它字段并触发会话失效）；生效 `enabled=false` 的 provider 在该根的 feature 解析、`/providers` 状态与 `/servers` 中直接视为禁用，不启动会话、不报 not-installed。失败记录和日志环在会话移除后仍保留。内置样例见 [`host/lsp/`](../../packages/base/dsh-ide-languages/src/host/lsp/engine.ts)。
- 产物声明在启动规格的 `artifacts` 中（或由 language-server provider 的可选 `artifacts(context)` 在服务器缺失 / 禁用时直接返回）：`LanguageServerArtifact { id, role: 'server' | 'runtime', label, auto: { kind: 'managed', install } | { kind: 'discover', reason }, requiredForStartup?, inspect }`；`inspect` 必须纯探测（不写盘、不联网、不起进程）。旧 `LanguageServiceDefinition.installPlan` 与 v1 `install-core` 已删除。宿主 [`host/artifact-install/`](../../packages/base/dsh-ide-languages/src/host/artifact-install/index.ts) 实现受管安装执行器（下载 / sha256 / tar.gz·zip / npm 精确版本 / 锁 / 取消 / 进度 / 原子落位 / `runtime.json` / `registry.json` / redaction）；安装根为 `<ideHome>/language-servers/<service>/<version>/` 与 `<ideHome>/runtimes/<artifactId>/<version>/`，安装记录在 `<ideHome>/registry.json`，默认 `ideHome = ~/.dsh/dshIDE`（`DSH_IDE_HOME` 覆盖）。是否自动安装由每服务的 `installPolicy` 决定（显式 `auto` 自动安装、`manual` 不安装）；也可通过 `GET /devtools-languages/artifacts`、`POST /devtools-languages/artifacts/install`、`POST /devtools-languages/artifacts/cancel` 在语言中心显式安装 / 取消 / 重试，安装成功清理对应 provider 的 LSP 会话与失败记录；显式 `manual` 或（缺省时）自定义路径不触发下载（见 §6）。

## 3. 公开面地图

### 3.1 模块

| 位置 | 内容 |
| --- | --- |
| [`shared/language-v2/`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts) | `ids`（身份 / 角色 / 能力词表 / 描述符校验）、`language`、`manifest`、`features`（FeatureMap / Catalog / 校验 / 去重）、`roles`（11 角色接口与 DTO）、`dto`、`errors`、`workspace-edit`、`settings-schema`、`ports`、`resolver`、`editor` |
| [`shared/diagnostics.ts`](../../packages/base/dsh-ide-shared/src/diagnostics.ts) / [`debug.ts`](../../packages/base/dsh-ide-shared/src/debug.ts) / [`dev.ts`](../../packages/base/dsh-ide-shared/src/dev.ts) / [`run-anchor.ts`](../../packages/base/dsh-ide-shared/src/run-anchor.ts) | 诊断 DTO / 归一；`DebugBackendLike` 与调试端口；`DebugEndpoint`；运行锚点注册表与 detector 注册表 |
| [`languages/host/kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts) | `LanguagePlatform`：`registerManifest` / `registerManifestFromDirectory` / `registerLanguage` / `registerProvider` / `reconcile` / `manifestOf` / `provider` / `providers` / `languageOf` / `resolveFeatureProviders` / `resolveRoleProviders` / `selectDebugAdapter` / `requestFeature` / `reportProviderHealth` / `providerStatus` / `logTailOf` / `portsFor` / `settingsOf` / `settingsSchemaOf` / `reclaimIdle` / `dispose` |
| [`languages/host/role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts) | `RoleGateway`：`runTemplates` / `runPrepare` / `runResolveArgv` / `buildDetect` / `buildProjectModel` / `buildUnitForFile` / `buildClasspath` / `buildCompile` / `toolchainResolve` / `toolchainInspect` / `toolchainInstall` / `testDiscover` / `testRun` / `locateDebugScenarios` / `selectDebugAdapter` / `resolveDebugAdapter` |
| [`languages/host/remote.ts`](../../packages/base/dsh-ide-languages/src/host/remote.ts) / [`settings-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/settings-endpoint.ts) / [`document-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/document-endpoint.ts) / [`document-content.ts`](../../packages/base/dsh-ide-languages/src/host/document-content.ts) | HTTP 路由、Feature / WorkspaceEdit 端点、设置端点、根白名单；只读外部文档 / 类源码端点与许可、读取防护 |
| [`languages/host/server-status-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/server-status-endpoint.ts) / [`artifact-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/artifact-endpoint.ts) / [`host/artifact-install/`](../../packages/base/dsh-ide-languages/src/host/artifact-install/index.ts) | 语言服务状态 / 日志 / 启动·重启·停止端点；受管产物列表 / 安装 / 取消端点与宿主受管安装器 |
| [`languages/host/knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts) / [`knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts) / [`host/ports.ts`](../../packages/base/dsh-ide-languages/src/host/ports.ts) / [`host/debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) / [`host/settings-store.ts`](../../packages/base/dsh-ide-languages/src/host/settings-store.ts) | 知识聚合 / 工具；Node 端口实现；调试执行解析；设置持久化 |
| [`languages/client/registry.ts`](../../packages/base/dsh-ide-languages/src/client/registry.ts) / [`client/index.ts`](../../packages/base/dsh-ide-languages/src/client/index.ts) / [`client/snippets.ts`](../../packages/base/dsh-ide-languages/src/client/snippets.ts) | `EditorLanguageRegistry`、客户端入口（`ctx.devtoolsEditorLanguages`）、snippet 引擎 |
| [`languages/testing/fake-provider.ts`](../../packages/base/dsh-ide-languages/src/testing/fake-provider.ts) | 11 角色假实现、`installFakePack`、假 manifest / editor contribution |
| [`runs/domain/run-domain.ts`](../../packages/base/dsh-ide-runs/src/domain/run-domain.ts) / [`run-host.ts`](../../packages/base/dsh-ide-runs/src/domain/run-host.ts) / [`domain/service.ts`](../../packages/base/dsh-ide-runs/src/domain/service.ts) | `RunDomainRegistry`（runTypes / vias / devLoops）、核心模板 / 策略播种、v2 模板 + 领域元数据合并、锚点注册面 |
| [`runs/service.ts`](../../packages/base/dsh-ide-runs/src/service.ts) / [`runs/index.ts`](../../packages/base/dsh-ide-runs/src/index.ts) | 执行底座 `devtoolsExecution`、运行配置 / 进程 / 调试 / 测试调度、`devtoolsJvmDebugBackend`；经 v2 平台 / 角色网关消费 provider |
| [`files/editor/editor-language.ts`](../../packages/base/dsh-ide-files/src/client/editor/editor-language.ts) / [`v2-providers.ts`](../../packages/base/dsh-ide-files/src/client/editor/v2-providers.ts) / [`v2-editor-language-api.ts`](../../packages/base/dsh-ide-files/src/client/editor/v2-editor-language-api.ts) / [`documents/`](../../packages/base/dsh-ide-files/src/client/documents/registry.ts) / [`ClassSourceViewer.tsx`](../../packages/base/dsh-ide-files/src/client/view/ClassSourceViewer.tsx) | 编辑器语言路由、provider 目录投影、feature / workspace-edit v2 消费（含未保存 overlay）；只读类源码与外部文档页签（v2 `document` 端点、许可失败降级） |
| [`workbench/provider-settings.tsx`](../../packages/base/dsh-ide-workbench/src/client/provider-settings.tsx) / [`language-config.ts`](../../packages/base/dsh-ide-workbench/src/client/language-config.ts) / [`language-center.ts`](../../packages/base/dsh-ide-workbench/src/client/language-center.ts) / [`language-service-status/`](../../packages/base/dsh-ide-workbench/src/client/language-service-status/view.tsx) / [`schema-settings-form.tsx`](../../packages/base/dsh-ide-workbench/src/client/schema-settings-form.tsx) / [`ide-config.tsx`](../../packages/base/dsh-ide-workbench/src/client/ide-config.tsx) | 按语言域的「语言服务」节（每服务自动 / 手动安装方式、内嵌状态与直接展示的服务设置）、底部语言服务状态条、状态 / 日志 / 受管产物数据面与 Schema 表单；工具链节、域级高级节 |

### 3.2 服务与 HTTP 端点

宿主服务（`ctx`）：`devtoolsLanguagePlatform`、`devtoolsRoleGateway`、`devtoolsKnowledge`（`dsh-ide-languages` 提供）；`devtoolsExecution`、`devtoolsRunDomain`、`devtoolsRunAnchors`、`devtoolsJvmDebugBackend`（`dsh-ide-runs` 提供）。客户端服务：`devtoolsEditorLanguages`（`dsh-ide-languages` 客户端提供）；`devtoolsRunAnchorDetectors`（runs 客户端提供）。

| 方法与路径 | 作用 |
| --- | --- |
| `POST /devtools-languages/feature` | Feature 请求：`root`、`sessionId?`、`feature`、`version?`、`languageId`、`request`（Feature DTO）、可选 `document` overlay、`timeoutMs?`；返回 `FeatureResult`（成功带 `providers` / `byProvider`，失败带 `ProviderFailure`） |
| `POST /devtools-languages/workspace-edit` | `action: "preview" \| "apply" \| "revert"` + `edit` 或 `token` + `root` / `sessionId?`；apply 成功返回 `token` 与预览，冲突整体拒绝 |
| `GET /devtools-languages/providers` | 已注册 provider 的公开投影：`providerId`、role、scope、languages、features / capabilities、状态摘要、`settingsSchema`、解析后设置值（不含 implementation / permissions） |
| `POST /devtools-languages/settings` | 写某 provider 的 `global` 或 `project` 层完整新值；`root?` / `sessionId?` 选择工作区；Schema 校验失败返回 `issues` 不写入 |
| `GET /devtools-languages/servers` | 列出 language-server provider 的运行 / 失败 / 停止 / 禁用状态（可按 `root` / `sessionId`；`disabled` 行带 `projectDisabled` 标识项目层禁用），失败带错误码、消息与日志尾 |
| `POST /devtools-languages/server-action` | `{ action: 'start' \| 'restart' \| 'stop' \| 'disable-project' \| 'enable-project', providerId, root?, sessionId?, languageId? }`；`start` 立即启动并清除用户停止标记；`restart` 立即重建匹配会话；`stop` 立即释放会话并保持停止，直到显式 `start` / `restart`（语言请求不会自动拉起）；`disable-project` / `enable-project` 持久写项目层 `enabled` 并失效会话 |
| `GET /devtools-languages/server-logs` | `providerId`（+ 可选 `root`）查询最近日志行与失败 tail（旧 → 新） |
| `GET /devtools-languages/auto-install` / `POST /devtools-languages/auto-install` | 旧全局自动安装偏好端点（保留兼容，不再作为运行时闸门，也不出现在 IDE 配置 UI）。首用是否自动安装由每服务 `installPolicy` 决定；`/servers` 暴露 `installing` 与 `progress`；显式 manual 或 disabled 不安装 |
| `POST /devtools-languages/execute-command` | `{ root, sessionId?, languageId, providerId, command, arguments?, timeoutMs? }` 执行 initialize 已声明的 LSP `workspace/executeCommand`；经白名单与 WorkspaceEdit 网关，返回命令结果与应用的编辑预览（code action resolve 同理走 feature 管线） |
| `POST /devtools-languages/server-operation` | `{ root, sessionId?, languageId, providerId, operation, input? }` 执行 provider 声明的扩展操作（如 Java Change Signature 编辑）；核心只做白名单、能力校验与结果转换 |
| `GET /devtools-languages/artifacts` | 按注册顺序列出 provider 的受管产物声明、探测事实 / 状态、版本 / 路径与最近安装 job（可按 `providerId` / `root` 过滤） |
| `POST /devtools-languages/artifacts/install` | `{ providerId, artifactId, root? }` 启动宿主受管安装；仅 `managed` 且带安装规格的产物可安装，返回 job / 进度，未知 provider / artifact → 404，不可安装 → 409 |
| `POST /devtools-languages/artifacts/cancel` | `{ jobId }` 取消运行中的安装任务 |
| `POST /devtools-languages/document` | `{ action: 'content' \| 'location' \| 'close', root, sessionId?, uri, languageId?, line?, character?, kind?, timeoutMs? }` 读取只读外部文档 / 类源码、请求文档内位置信息或关闭文档。`file://` 走许可清单（本会话见过的 URI / 工作区与 provider `sourceRoots` 的 realpath 包含）及 2 MiB / 二进制 / UTF-8 防护；`jdt://` 等虚拟文档由 provider 的 `documentProtocols` 声明内容请求与标题元数据；`content` 后对 `file://` 做 best-effort `didOpen`，`close` 发 `didClose` |

**已删除，不要再调用或提供**：`devtoolsLanguages`、`devtoolsEditor`、`devtoolsRunContributions`、`devtoolsBuildTools`、`devtoolsToolchains`、`devtoolsLanguageServices`、`devtoolsLanguageServiceSettings`、`devtoolsJavaCompat`、`devtoolsJava`、`devtoolsJvm`；runs 的 `LanguageServicesPlugin` / LSP 管理器 / 18 个 `languageService*` 端点 / `editorLanguages` 与 `java*` 端点；runs 提供的公共客户端 `EditorLanguageApi`；旧静态语言表（`files` 的 `languages.ts` FACTORIES、Java 本地兜底）与 `files` 的 `devtoolsJava` 类文件桥 / `java-api.ts`。类源码页签已按 v2 恢复（`ClassSourceViewer`、`documents/jdt.ts` 通过 `POST /devtools-languages/document` 与 provider `documentProtocols` 读取，不再走旧 v1 Java 桥）。`devtoolsRunAnchors`、`devtoolsExecution`、`devtoolsJvmDebugBackend` 保留。

## 4. v1 → v2 迁移对照

| v1（已删除） | v2 替代 | 备注 |
| --- | --- | --- |
| `LanguageRegistration` + `ctx.devtoolsLanguages.register` + `LanguageRegistry` | `dsh-pack.json` + `platform.registerManifest` / `registerLanguage` / `registerProvider` + `reconcile(packId)` | 运行时注册必须与 manifest 完全一致；编辑器贡献另有客户端 `devtoolsEditorLanguages` |
| `LanguageRegistration.service` / `LanguageServiceDefinition` + 11 能力位 | `language-server` provider（`resolveServer` + `features`）+ Feature Catalog v1（26 feature） | 一语言可有多个 language-server；能力 = 声明 ∩ 握手；LSP 会话归内核引擎 |
| 18 个 `languageService*` 端点 + `editorLanguages` / `java*` 端点 | v2 端点：`POST /feature`、`POST /workspace-edit`、`GET /providers`、`POST /settings`，以及语言中心的 `GET /servers`、`POST /server-action`、`GET /server-logs` 与 `GET /artifacts`、`POST /artifacts/install`、`POST /artifacts/cancel`（见 §3.2） | 客户端消费层（`files` / workbench）直接走这些端点；不再有 runs 的 `EditorLanguageApi` |
| `LanguageRegistration.debug` / `DebugAdapterDefinition`（一语言一个） | `debug-adapter` 角色 provider（可多个；`resolveAdapter` 或 `createBackend`）+ `debug-locator` | 九项能力词表 + `targetKinds`；场景选择显式优先、歧义要用户选；`devtoolsJvmDebugBackend` 保留 |
| `LanguageRegistration.anchors` / 旧运行锚点字段 | `ctx.devtoolsRunAnchors.register` + 客户端 `devtoolsRunAnchorDetectors` | 锚点独立于语言身份；`shared/run-anchor.ts` 保留 |
| `RunContributor` + `ctx.devtoolsRunContributions` | v2 `RunProvider`（`templates` / `prepare` / `resolveArgv`）+ `devtoolsRunDomain`（`runTypes` / `vias` / `devLoops`）+ `devtoolsRunAnchors` | 核心播种通用模板 / 策略；同 id 领域元数据补 v2 未覆盖字段 |
| `ToolchainSpec` + `ctx.devtoolsToolchains` | v2 `ToolchainProvider`（`resolve` / `inspect` / `install`）经平台 / 角色网关 | 安装由 provider 的 `install` 经角色网关调度；工具链设置 / 项目字段保留 |
| `BuildToolContribution` + `ctx.devtoolsBuildTools`；构建包挂在语言注册面上的 `detect` / `legacyPlan` | v2 `BuildProvider` 经平台 / 角色网关（`scope: "workspace"` 或语言级） | 构建工具不占语言身份；Java 目标只由 `lspSettings` 等结构化结果传递 |
| runs 提供 `devtoolsEditor` / `EditorLanguageApi`；files 静态语言表 / Java 兜底 | `files` 内置 v2 消费（`devtoolsEditorLanguages` + provider 目录 + feature / workspace-edit 端点）；语言包与 `builtin-syntax` 提供编辑器贡献 | 打开文件只依赖语言注册表；语法懒加载失败回退纯文本 |
| 旧 `installPlan`、旧语言服务设置页 / `devtoolsLanguageServiceSettings` / 项目配置 `languageServices.*` | manifest `settingsSchema` + 「语言服务与工具」节（原提供者设置）+ `GET /providers` / `POST /settings`；语言中心状态 / 日志 / 启动·重启·停止与受管产物端点；产物声明在 `LanguageServerLaunchSpec.artifacts` 或 provider 的可选 `artifacts(context)` | 设置层：默认 → 全局 → 项目；用户覆盖存 `~/.dsh/dshIDE/language-platform-settings.json`；密钥走 secret；旧设置由 `scripts/migrate-ide-settings.mjs` 一次性映射并告警 |
| 固定 11 能力位 / 18 端点 / 10 编辑器能力位 / 7 失败码冻结清单与守卫 | Feature Catalog v1（26 feature）+ `ProviderFailure { providerId?, domain, code, message, logTail? }` + 新守卫 | 旧清单与只服务旧形状的测试已删除；守卫见 §6 |
| `LanguageServicesPlugin` / runs 内的 LSP 管理器 / `language/service.ts` 等 | `dsh-ide-languages` 的 LSP 引擎 + 角色网关 + `ProviderFailure` | runs 只保留执行底座与运行 / 调试 / 测试 / 构建调度 |
| 旧项目配置手写语言服务页面 / 旧语言服务状态条与文案 | workbench 的「语言服务与工具」节（按语言分组）、工具链节、域级高级节；语言状态 / 日志 / 启动·重启·停止与受管产物由语言中心消费 v2 状态端点与 `artifact-install` | 8 套 locale 中废弃键已删；旧 `languageServices.*` 字段不再读取 / 写入；旧状态文案注册面不恢复 |

**迁移做法**：不要给旧入口加 shim。按 [onboarding.md](onboarding.md) 在包内写 `dsh-pack.json` + `registerXxxV2`，把业务模块原样迁成 provider 实现（类型本地化或改用 `shared/language-v2`），把运行 / 工具链 / 构建 / 调试实现分别包成对应角色 provider；运行配置的领域元数据迁到 `devtoolsRunDomain`；锚点迁到 `devtoolsRunAnchors`；测试改为对 v2 注册、对账、解析、DTO 与真实工具验收。旧页面 / 旧字段整体删除，不做双写；旧语言服务设置与数据根用一次性迁移脚本处理（[迁移说明](../migrations/ide-data-dir.md)），不在运行时恢复 v1 字段。

## 5. 扩展配方

### 5.1 加一个 provider

1. 在 `dsh-pack.json` 的 `providers[]` 加一项：本地 `id`、`role`、`name?`、`scope`、`languages?`（language scope 必填）、Feature 型写 `features` 或角色型写 `capabilities`，按需加 `settingsSchema` / `availability` / `priority` / `activation` / `targetKinds` / `configSchema`。
2. 在 `src/v2/providers.ts` 实现对应接口（方法名与 DTO 见 `roles.ts`）；需要端口 / 设置时从 `platform.portsFor(id)` / `platform.settingsOf(id)` 懒取（传 getter）；不要 spawn / 写盘 / 联网绕过端口。
3. 在 `registerXxxV2` 中把 descriptor（从 manifest 派生，`manifestProviderDescriptor`）与 implementation 按顺序注册，带 `packId`、`permissions`；确认 `providerMatchesManifest` 无问题；任一失败回滚。
4. 在 `src/v2/manifest.ts` 同步常量、`dsh-pack.json` 与测试（`v2.test.mjs` 深度比较 + 对账）；补 provider 单测 / 假 LSP 端到端 / 真实工具测试（见 onboarding §8）。
5. 检查是否需要新的设置 Schema（默认值 / 枚举 / 范围）、权限是否最小化、能力是否真实（只声明实现并能验证的 feature / capability）。

### 5.2 加一个编辑器贡献

在 manifest 的 `editor[]` 加 `{ id, languageId, syntax?, snippets?, structure?, embedded? }`；客户端入口用 `ctx.inject(['devtoolsEditorLanguages'])` 注册 `LanguageDescriptor`（`fileMatch` 与 manifest 一致）与 `EditorLanguageContribution`（`id` 与 manifest 一致）；把片段定义内联进客户端并 `registerSnippetDefinitions`；在客户端 `reconcileManifest(manifest)` 测试对账。没有语法依赖 / 语言包缺失 / 加载失败时回退纯文本。译文、README、locale 同步。

### 5.3 加运行领域 / 运行锚点

- 运行领域：`ctx.effect(() => ctx.devtoolsRunDomain.register({ id, runTypes?, vias?, devLoops? }))`；`RunTypeRegistration` / `LaunchViaRegistration` 的必填字段与语义见 [`runs/domain/contracts.ts`](../../packages/base/dsh-ide-runs/src/domain/contracts.ts)；id 在本表全局唯一；`via` 必须指向已注册策略；`argvAtLaunch` / `debuggable` 等字段按真实能力声明。核心通用模板 / 策略已播种，不要重复注册同 id。热更新需要 `dev` 模式的 via + `devLoops` 实现。
- 锚点：宿主 `{ id?, want, matches(file), materialize(input) }`；客户端 `{ id, detect({ file, text }) }`；共用纯扫描函数；`line` 1-based；不读盘、不抛；`want` / `kind` 对齐。没有锚点也能从运行面板启动。
- 需要构建或工具链时优先拆 `BuildProvider` / `ToolchainProvider`，不要往语言注册面塞 `detect` / `installPlan`。

### 5.4 新建包 vs 改已有包

- 新包：按 onboarding §1–9；仓库内还要更新 `test/package-taxonomy.test.mjs`、`test/patch.test.mjs`、8 份 locale、中英 README、根 README 与 changeset；第三方包走 [v2-third-party.md](v2-third-party.md)。
- 给已有包加 provider：同一 manifest / `registerXxxV2` 里追加条目与注册；保留原有对账与回滚；新增设置 Schema 与权限只声明实际使用的。
- 不要为了某个语言修改 `files` / `workbench` / `runs` / `languages` 的通用代码；缺契约先写 ADR。

## 6. 守卫、验收与已知边界

- 根守卫（当前仓库，全部构建后运行）：`node --test test/*.test.mjs`。重点：
  - [`test/package-taxonomy.test.mjs`](../../test/package-taxonomy.test.mjs)：20 包分类、`lang-*` 必须有 `dsh-pack.json` / language-server / 无 v1 注册面 / `devtoolsLanguagePlatform` 接入；`runtime-*` 无语言身份且走 `devtoolsRunDomain` / `devtoolsRunAnchors`；`build-*` 走 `BuildProvider`；固定版本组 = 13 个 platform 包；根 README 分类表一致。
  - [`test/publish-manifest.test.mjs`](../../test/publish-manifest.test.mjs)：每个包可发布、`files` 覆盖 `exports`、host 半 import 的 `@deepseek-ai/*` 有声明、包 README 中英一致（`README.md` 英文半 = `README.en.md`）与三段骨架、根图标 / 主图规则。
  - [`test/locale.test.mjs`](../../test/locale.test.mjs)：8 种语言 meta 齐全、exports 放行 `./locale/*.json`、客户端字典 6 语言键集与 zh 一致。
  - [`test/language-platform-neutrality.test.mjs`](../../test/language-platform-neutrality.test.mjs)：`shared/language-v2` 与 `languages` 不含具体语言 / 工具字面量、具体语言分支，也不 import 具体插件包。
  - [`test/contract-dependencies.test.mjs`](../../test/contract-dependencies.test.mjs)：v2 契约纯依赖；`runs/domain` 不 import 具体插件。
  - [`test/language-platform-knowledge.e2e.test.mjs`](../../test/language-platform-knowledge.e2e.test.mjs)：真实 Cordis + tools 下的知识查询（缺运行时或未 build 时 skip）。
- 包级：各包 `test` 脚本（`tsc` 编译 + `node --test ...`）；新包至少覆盖 manifest ↔ 常量 ↔ 运行时对账、provider 契约、角色 / feature 解析、失败归因、设置 Schema、权限裁剪、编辑器贡献；真实工具验收按 onboarding §8.3 的 `DSH_REAL_*` 门控执行并记录（**SKIP 不算 PASS**）。
- 已删除的旧守卫（如 `authoring-docs.test.mjs`、`language-onboarding-doc.test.mjs`、`language-service-standard.test.mjs`、`debug-adapter-standard.test.mjs`）不要再引用或恢复；文档里的命令与链接必须存在。
- 已知边界（不要写进功能承诺）：
  - DSH 插件页当前只读 `locale/*.json` 的 `meta.title` / `meta.description` 与 README 详情，**不读取 `dsh-pack.json`，也不展示权限或来源**（[v2-third-party.md §5.3](v2-third-party.md)）。权限摘要写进 README / locale 文案。
  - v2.0 权限是 API 中介，不是 JS 强沙箱；第三方包是同进程插件（[v2-third-party.md §7](v2-third-party.md)）。
  - 多根工作区已按请求 `root` 支持端口读取与项目设置隔离（§2.8），但 provider 必须显式传 `root`；不传时仍使用端口默认根。具体边界见 [v2-third-party.md §6](v2-third-party.md)。
  - **受管语言服务产物是否自动安装由 `installPolicy` 决定**：显式 `auto`（或旧配置下空路径）可自动安装；显式 `manual` 或（缺省时）自定义路径不触发下载，也可在语言中心显式安装 / 取消 / 重试。安装器只执行宿主声明的安装规格，provider 不直接联网或写盘（`LanguageServerLaunchSpec.artifacts` / 可选 `artifacts(context)` 仍只是声明 + 纯 `inspect`）。新模型不恢复 v1 `trace` / 版本固定；自动 / 手动安装方式由 v2 `installPolicy` 提供。未显式设置 `installPolicy` 时，项目 `mode=auto` 覆盖全局手动路径仍迁成项目层显式空串（`binary.path` / `jdkPath` / `typescriptPath` = `""`，覆盖全局并回到自动），迁移脚本不再告警或跳过。真实工具验收依赖目标环境；未验证的 GUI / 平台 / SKIP 项在 PR / 发布说明中列明。
  - **IDE 数据根默认 `~/.dsh/dshIDE`**（`DSH_IDE_HOME` 覆盖），IDE 专属缓存位于 `<ideHome>/cache/`；旧 `~/.dsh/devtools` 不自动迁移、不新旧双写，使用 `scripts/migrate-ide-data-dir.mjs`（见[迁移说明](../migrations/ide-data-dir.md)）。旧语言设置使用 `scripts/migrate-ide-settings.mjs` 一次性映射，不能映射的项汇总告警。

## 7. 参考

- [Language Platform v2 历史实施方案](language-platform-v2.md)、[ADR-0035](../adr/0035-language-platform-v2.md)、[ADR-0036](../adr/0036-debug-adapter-in-process-backend.md)、[ADR-0038](../adr/0038-language-center-and-ide-home.md)、[ADR-0024](../adr/0024-language-taxonomy-and-package-categories.md)、[IDE 数据根与语言设置迁移](../migrations/ide-data-dir.md)
- [新增语言包操作指南](onboarding.md) / [English](onboarding.en.md)；[第三方接入、权限与来源](v2-third-party.md)
- [shared/language-v2/index.ts](../../packages/base/dsh-ide-shared/src/language-v2/index.ts)、[dsh-ide-languages/src/index.ts](../../packages/base/dsh-ide-languages/src/index.ts)、[dsh-ide-runs/src/index.ts](../../packages/base/dsh-ide-runs/src/index.ts)
- Python 完整样例：[dsh-pack.json](../../packages/languages/dsh-ide-lang-python/dsh-pack.json)、[src/index.ts](../../packages/languages/dsh-ide-lang-python/src/index.ts)、[v2/register.ts](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts)、[v2/providers.ts](../../packages/languages/dsh-ide-lang-python/src/v2/providers.ts)
- 真实 DSH 知识验收：[test/language-platform-knowledge.e2e.test.mjs](../../test/language-platform-knowledge.e2e.test.mjs)
