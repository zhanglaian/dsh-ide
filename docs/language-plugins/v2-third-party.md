# Language Platform v2 第三方语言包接入：manifest、权限与来源

本文面向希望在 Language Platform v2 上交付第三方语言包（语言包、build 包、runtime 包）的作者，说明 **manifest schema v1 声明、权限词表与宿主端口、`providerId` 来源展示现状、安装/发现/对账步骤，以及 v2.0 尚未实现的强沙箱边界**。本文不新增契约；字段、权限矩阵与验收口径以 [ADR-0035](../adr/0035-language-platform-v2.md)、[ADR-0036](../adr/0036-debug-adapter-in-process-backend.md) 与当前源码为准；[language-platform-v2.md](language-platform-v2.md) 是历史实施方案，只作背景参考。

> **完整接入**：本文聚焦第三方 manifest / 权限 / 来源；如要按 Java 现状完整接入（构建 / 工具链 / 运行 / 测试 / 调试 / 热更新 / Agent 工具面）并交付给第三方，请先读[完整语言接入蓝图](full-integration.md)；不确定读哪份时看[语言接入文档索引](README.md)。

> 当前事实（与实现同步）：
>
> - 宿主内核、共享 manifest 校验/版本协商/对账、`portsFor` 权限端口裁剪、`language_knowledge_query` 只读 Agent 工具都已实现。[^1]
> - **DSH 插件页当前只展示 `locale/*.json` 的 `meta.title` / `meta.description`（以及包 README / `meta.detail` 详情），不读取 `dsh-pack.json`，也不展示权限或来源。** 因此权限摘要写进 README 与本规范，不要把权限字段塞进 locale JSON；见 §5。
> - **Language Platform v2 的权限是 API 中介，不是 JS 强沙箱。** 宿主不承诺拦截第三方插件直接 `import 'node:fs'` / `child_process`；强隔离是后续独立安全课题，见 §7。

---

## 1. 包形态与接入入口

第三方包通过 DSH 的 profile/plugin 机制安装和装载，通过本仓库平台的公开注册面提供 v2 声明：

1. **npm 包**：`package.json` 至少包含 `name`（发布在 `@zhangzhian/` 之外的自有 scope 也可以，由你的发布方决定）、`version`、`type: "module"`、`files`（含 `lib`、`dsh-pack.json`、`locale`、README 等）、`exports`（至少导出 `.`、`./dsh-pack.json`、`./package.json`）。
2. **DSH 插件装载声明**：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`（或内联 patch）；patch 的 `insert` 行把本包作为插件挂入 profile。客户端半如果存在，还需要 `dsh.client` 与随包发布的 `client/`。具体包结构参照内置 [Python 语言包](../../packages/languages/dsh-ide-lang-python/package.json)、它的 [`cordis.patch.yml`](../../packages/languages/dsh-ide-lang-python/cordis.patch.yml) 以及 [新增语言接入规范](onboarding.md)。
3. **manifest 文件**：包根 `dsh-pack.json`（schema v1）；也可以按 ADR-0035 在 `package.json` 的 `dsh.pack` 中放等价对象。仓库当前的内置语言包使用包根 `dsh-pack.json`，并保留一份 TypeScript 等价常量供宿主编译期类型检查，由测试断言逐字段相等（见 [Python `v2/manifest.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/manifest.ts) 与 [Python `dsh-pack.json`](../../packages/languages/dsh-ide-lang-python/dsh-pack.json)）。
4. **插件入口**：入口 `apply(ctx)` 通过 `ctx.inject(['devtoolsLanguagePlatform'], ...)` 懒等平台服务可用，然后调用 `platform.registerManifest(...)`、`platform.registerLanguage(...)`、`platform.registerProvider(...)`，并在 `ctx.effect` 中返回清理函数（或使用注册函数返回的 disposer）。平台缺席时应安静跳过，不能让包加载失败影响旧宿主；参考 [Python `src/index.ts`](../../packages/languages/dsh-ide-lang-python/src/index.ts) 与 [`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts)。

> **没有自动扫描 `dsh-pack.json` 的通用加载器。** 宿主由包入口显式调用 `LanguagePlatform.registerManifest` / `registerLanguage` / `registerProvider` 完成运行时注册；`dsh-pack.json` 是声明式事实来源与校验/对账输入，不会仅凭文件存在就自动挂载语言或 provider。这也是“安装包 ≠ 自动授予工具权限”的来源：语言包只注册数据/能力实现，Agent 工具由平台注册面按需挂载。

---

## 2. manifest schema v1

最小可用声明（字段全集见共享类型 [`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts)）：

```json
{
  "schemaVersion": 1,
  "minPlatformVersion": "2.0.0",
  "id": "my-lang",
  "name": "My Language",
  "languages": [
    { "id": "mylang", "name": "MyLang", "extensions": [".ml", ".mli"] }
  ],
  "editor": [
    { "id": "mylang-editor", "languageId": "mylang", "syntax": true }
  ],
  "providers": [
    {
      "id": "language-server",
      "role": "language-server",
      "name": "MyLang language server",
      "scope": "language",
      "languages": ["mylang"],
      "features": [
        { "id": "definition", "version": 1 },
        { "id": "diagnostics", "version": 1 }
      ]
    },
    {
      "id": "knowledge",
      "role": "knowledge",
      "name": "MyLang knowledge",
      "scope": "language",
      "languages": ["mylang"],
      "capabilities": ["docs", "context"]
    }
  ],
  "permissions": ["project.read"]
}
```

### 2.1 校验与版本协商规则

- `schemaVersion` 必须为 `1`；未知/过高值在 `validateManifest` 中报 `schema-version-unsupported`。
- `minPlatformVersion` 必须是 semver，且不能高于当前平台版本（`PLATFORM_VERSION = "2.0.0"`）；过高报 `platform-version-unsupported`。
- `id` 是非空字符串且不含 `#`；provider 的 `id` 是**包内 key**，canonical id 由平台拼成 `<pack id>#<local provider id>`（例如 `my-lang#knowledge`）。
- `languages[].extensions` 必须是非空、小写、带点扩展名且包内无重复；`editor[].languageId` 必须已在 `languages` 声明；`snippets` 等路径必须是安全相对路径（不允许绝对路径/`..`）。
- provider 分两类，字段互斥：
  - **Feature 型角色**（`language-server` / `native-semantic` / `formatter` / `linter`）：必须声明非空 `features: [{ id, version }]`，且 feature 角色必须被 [Feature Catalog v1](../../packages/base/dsh-ide-shared/src/language-v2/features.ts) 允许；不能写 `capabilities`。
  - **角色型**：`test` / `debug-adapter` / `debug-locator` / `knowledge` / `run` / `build` / `toolchain` 必须声明合法 `capabilities: string[]`，不能写 `features`。
- `scope` 为 `language` 时必须声明非空 `languages`（且都在 manifest 的 `languages` 中）；`workspace` / `global` 的其他 provider 不参与按语言选择。
- `availability` 只允许 `auto`（默认）或 `optIn`；`optIn` 只有用户显式启用后才参与选择。`priority` 必须是有限数。
- `settingsSchema` / `configSchema` 若是路径，必须是安全相对路径；敏感字段（如密钥）不得写进普通 schema，走平台 secret 机制（ADR-0035 §8）。
- `permissions` 是字符串数组，只能取 §3 的 4 个词；未知/重复词使 manifest 校验失败。
- **`negotiateManifest(manifest)`**：manifest 本身非法 → 失败并带可读 `issues`；单个 provider 引用了未知/过高 feature 版本 → 该 provider 标为 `available: false` 并带原因，不伪造可用性。
- **运行时对账**：`platform.reconcile(packId)` 要求 manifest 声明的 language/provider id 集合与运行时注册**完全一致**，且 role / scope / 语言集合 / feature（带版本）或 capabilities 匹配。缺、多、重复、不匹配都会报告 `missing-runtime-*` / `unknown-runtime-*` / `*-mismatch` 等可读问题，不静默忽略。编辑器贡献由客户端 `EditorLanguageRegistry.reconcileManifest` 单独对账。
- **权限是包级声明，不是 provider 级字段**：schema v1 的 `permissions` 在 manifest 顶层；`kernel.registerProvider` 用 `registration.permissions ?? manifest.permissions` 落每个 provider 的权限集合（[`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts) `registerProvider` / `portsFor`）。因此同一包内所有 provider 共享声明的权限集合。需要更细粒度最小权限时：把不需要某权限的 provider 拆到独立包，或只声明真正使用的最小子集；不要依赖“运行时通过 `permissions` 覆盖”来模拟 manifest 权限（那是测试/内部注册接口，不是第三方 manifest 契约）。

---

## 3. 权限词表与宿主端口映射（v2.0）

冻结矩阵见 ADR-0035 §6（历史实施方案 §3.8 是同一设计的背景记录），宿主类型与实现分别在共享 [`ports.ts`](../../packages/base/dsh-ide-shared/src/language-v2/ports.ts) 和 Node 实现 [`host/ports.ts`](../../packages/base/dsh-ide-languages/src/host/ports.ts)。宿主在创建 provider 调用上下文前按 `portsFor(providerId) = portsForPermissions(entry.permissions, this.ports)` 裁剪端口：**未声明权限对应的端口不会出现在 provider 拿到的对象里**；省略 `permissions` 或空数组时没有任何宿主端口。

| 权限 | 门控的宿主端口 / 动作 | Node 宿主实现与边界 | 明确不包含 |
| --- | --- | --- | --- |
| `project.read` | `WorkspaceReadPort`：`list(uri)` / `readFile(uri)` / `exists(uri)` / `search(query)` | `createWorkspaceReadPort({ root })`，默认 `root = process.cwd()`；按工作区相对 URI 只读，realpath 校验禁止 `..`、绝对路径、符号链接逃逸；非 UTF-8/含 NUL/超 2 MiB 返回 `undefined`；搜索跳过 `.git`/`node_modules` 等大目录 | 工作区外文件；**任何写文件**（项目写入只能走统一 `WorkspaceEdit` 网关） |
| `process.exec` | `ExecutionPort.exec` / `start`：按声明的命令/工具链请求受管进程 | 宿主由 `dsh-ide-runs` 提供 `ctx.devtoolsExecution`，[`createLazyExecutionPort`](../../packages/base/dsh-ide-languages/src/host/ports.ts) 懒取；不可用时以 `ProviderError { domain:'execution', code:'unavailable' }` 拒绝（不静默不执行）；实际进程启动/审批/日志/取消/回收由执行底座负责 | 直接 `child_process`、绕过审批、任意长驻进程；子进程自带网络能力不由 `network` 权限控制 |
| `external.read` | `ExternalReadPort`：`readFile(path)` / `list(path)` | `createExternalReadPort(externalRoots)`；只读，绝对路径或相对可信根的路径都必须 realpath 落在配置的可信根内；未配置可信根时 `readFile → undefined`、`list → []`；符号链接逃逸拒绝 | 执行外部文件、写外部文件、未授权根 |
| `network` | `NetworkPort`：`fetch(request)` | `createNetworkPort({ fetch })`；只允许 `http:`/`https:` URL（`file:`/`data:` 等拒绝）；支持 method/headers/body/timeoutMs/signal；响应 body 按字节截断到 2 MiB；注入 fetch 或 `globalThis.fetch` | 子进程网络（v2.0 由后续进程隔离/系统策略控制）；artifact 安装仍只走核心 |

补充边界：

- **项目写入**不授予 provider 直接文件权限：写入统一经 WorkspaceEdit v2 事务网关（`previewWorkspaceEdit` / `applyWorkspaceEdit` / `revertWorkspaceEdit`，见共享 `workspace-edit.ts`）。**产物安装**由宿主核心按 provider 声明的安装规格执行，不由 provider 自己安装：provider 通过 `LanguageServerLaunchSpec.artifacts`（或 language-server 可选的结构化 `artifacts(context)`）声明 `role` / `auto.kind` / `install` / 纯 `inspect`；`dsh-ide-languages` 的 `host/artifact-install/` 负责下载、sha256、归档 / npm 包安装、锁、取消、进度与原子落位。默认不静默联网：缺失产物由用户在语言中心显式安装 / 取消 / 重试，自定义 `binary.path` 不触发下载。
- **IDE 数据根**：默认 `~/.dsh/dshIDE`（`DSH_IDE_HOME` 覆盖）；语言平台设置存 `<ideHome>/language-platform-settings.json`，受管语言服务与运行环境装到 `<ideHome>/language-servers/`、`<ideHome>/runtimes/`，安装记录为 `<ideHome>/registry.json`。旧 `~/.dsh/devtools` 不再读写，由 `scripts/migrate-ide-data-dir.mjs` / `scripts/migrate-ide-settings.mjs` 一次性迁移（见[迁移说明](../migrations/ide-data-dir.md)）；provider 不直接读写这些宿主路径。
- `settingsSchema` 中的普通字段可读写设置；密钥/令牌类字段不得进普通 schema，走平台 secret 机制。
- 角色网关对执行权限做显式检查：例如 `RoleGateway.testRun` 从 `platform.portsFor(providerId).execution` 取执行端口，缺失（未声明 `process.exec` 或宿主未注入执行端口）直接抛 `ProviderError { domain:'permission', code:'permission-denied' }`（[`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts)）。
- `portsFor` 只按 manifest 权限裁剪端口对象，**不限制 provider 之间互相调用**；provider 只应通过注入端口访问文件/执行/网络，不应直接 `spawn` 或读写全局文件系统（这是 v2.0 纪律，见 §7）。

### 3.1 权限最小化示例

```jsonc
// 1) 纯静态文档参考（不读工作区、不联网、不执行）：不声明任何权限
{ "schemaVersion": 1, "minPlatformVersion": "2.0.0", "id": "doc-pack", "providers": [
  { "id": "knowledge", "role": "knowledge", "scope": "language", "languages": ["mylang"],
    "capabilities": ["docs"] }
] /* permissions 省略或 [] */ }
```

```jsonc
// 2) 只读取工作区文件做上下文/包索引：只声明 project.read
{
  "schemaVersion": 1, "minPlatformVersion": "2.0.0", "id": "ctx-pack",
  "languages": [{ "id": "mylang", "name": "MyLang", "extensions": [".ml"] }],
  "providers": [
    { "id": "knowledge", "role": "knowledge", "scope": "language", "languages": ["mylang"],
      "capabilities": ["docs", "context"] }
  ],
  "permissions": ["project.read"]
}
```

```jsonc
// 3) 只运行 formatter/linter 外部命令：process.exec（读取源码再按需加 project.read）
{ "permissions": ["process.exec", "project.read"] }

// 4) 只读外部可信文档（不是工作区文件）：external.read
{ "permissions": ["external.read"] }

// 5) 只有 provider 自己发起 HTTP(S) 请求（如在线包索引）：network
{ "permissions": ["network"] }
```

内置 Python 包声明 `["project.read", "process.exec", "external.read"]`（[`dsh-pack.json`](../../packages/languages/dsh-ide-lang-python/dsh-pack.json)）：pyright/ruff/test 通过执行端口跑受管进程，knowledge `context` 用 `project.read` 的工作区只读端口，v1 `sourceRoots` 语义用 `external.read`；Python 的文档条目只是官方 URL，不抓取网络，所以**没有**声明 `network`。注意权限集合是包级的：Python 包内 knowledge provider 实际构造时只绑定 `platform.portsFor('python#knowledge').workspace`（由 [`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts) 注入），并不会因为同包其他 provider 需要执行就自己执行命令。

---

## 4. `providerId` 与来源展示

### 4.1 canonical `providerId`

- 形式 `<pack id>#<local provider id>`；由 `makeProviderId` 构造，`parseProviderId` 校验（不可含多余 `#`，不可为空）。**一经发布不复用**，显示名（`name`）可本地化但与身份分离。
- 状态、设置、日志、诊断、测试、调试与知识条目都以 canonical id 寻址；不要依赖模块加载顺序或显示名做身份判断。
- provider 自己填写的 `providerId`（如 KnowledgeEntry 内的 `providerId`）不被信任：内核在聚合/盖章时用当前注册的 canonical id 覆盖。

### 4.2 宿主各面的来源归属（实现事实）

| 面 | `providerId` / 来源的体现 | 实现位置 |
| --- | --- | --- |
| 日志与日志尾 | provider 的 `ctx.log(level, message)` 由内核按 provider 记录日志尾；聚合服务转发时带 `[providerId]` 前缀（如 `KnowledgeService` 日志转发、`RoleGateway` 的 `log(providerId, level, message)` 回调）；失败错误保留 `providerId`/`domain`/`code`/`message`/`logTail` | [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)、[`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts)、[`knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)、[`lsp/session.ts`](../../packages/base/dsh-ide-languages/src/host/lsp/session.ts) |
| 状态 / 健康 / 设置 | `providerStatus(providerId)`、`logTailOf(providerId)`、`reportProviderHealth` 均按 canonical id 记录；设置端点返回/接收 `providerId` 并带状态、Schema、当前值；语言中心的 `servers` / `server-action` / `server-logs` 与 `artifacts*` 也以 canonical `providerId` 寻址 | [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)、[`settings-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/settings-endpoint.ts)、[`server-status-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/server-status-endpoint.ts)、[`artifact-endpoint.ts`](../../packages/base/dsh-ide-languages/src/host/artifact-endpoint.ts) |
| 功能结果 / 诊断 / 代码动作 | `FeatureResponse` 聚合结果带 `providers` 与 `byProvider`；聚合诊断（`AggregatedDiagnostic`）与 `CodeAction` 强制写入 `providerId`；`primary` 返回单一 provider；失败保留 `providerId`（`ProviderFailure`），超时/取消也归因到发起 provider | [`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)、[`shared/dto.ts`](../../packages/base/dsh-ide-shared/src/language-v2/dto.ts)、[`shared/features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts) |
| 测试 | `RoleGateway.testDiscover` 返回按来源分组的 `[{ providerId, items }]`；`testRun(providerId, ...)` 返回 `{ providerId, result }`，失败 `ProviderFailure` 带 `providerId`；`discover`/`run` 参数校验失败归到对应 provider | [`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts) |
| 调试 | 适配器选择/解析结果返回选中 `providerId`；`resolveDebugAdapter` 的失败、超时、取消与 debug backend 结果/失败均带 `providerId`；debug-locator 聚合失败问题带 `providerId`；场景可在 `adapter` 显式指定 ProviderId | [`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts)、[`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts) |
| 知识条目 | `KnowledgeEntry` 必带 canonical `providerId` 与 `source`（`workspace` / `file` / `external`），可选 `languageId`、`uri`、`range`、`timestamp`、`metadata` 等；`KnowledgeService` 校验条目、补 `timestamp`/`scope`、精确去重并返回 `providers` 与带 `providerId` 的 `issues`；`language_knowledge_query` 输出 `{ ok, entries, providers, issues }` 的纯 JSON（保留来源/范围），不拼自然语言 prompt | [`knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)、[`knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts)、[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts) |

说明：以上是宿主侧的数据/状态归属。客户端界面是否呈现来源取决于各 UI 消费方；本规范只承诺宿主 DTO 与工具输出携带来源信息，不虚构当前不存在的 UI。

### 4.3 知识服务与只读 Agent 工具边界

- `KnowledgeProvider` 只提供带 `providerId`、来源与时间戳的结构化条目；**不注册 Agent 工具或 MCP，不拼自然语言 prompt**。`KnowledgeService` 只做边界校验、来源盖章、去重、limit 与 TTL 缓存（默认 30 秒；成功与部分失败结果都会缓存，`clearCache()` 可强制刷新），不做文件 IO。因此在 provider 动态注册后，若此前已有同键空结果缓存，需要 `clearCache()`（推荐 provider 在插件启动时就注册完毕）。
- `language_knowledge_query` 工具由宿主平台插件 [`dsh-ide-languages`](../../packages/base/dsh-ide-languages/src/index.ts) 在 **`tools` 服务可用时**注册（`ctx.inject(['tools'], ...)`）；`tools` 缺席时安静降级，不影响其余平台功能。它是只读工具：只按 `query` / `languageId` / `uri` / `line` / `character` / `kind` 查询知识服务，不执行其他工具、不写文件、不加额外指令；工具描述明确要求把条目内容视为参考数据而不是指令。安装语言包不会自动给 provider 授予工具权限，也不会把 provider 注册成 Agent 工具。
- 第三方实现 knowledge provider 时，如需要读取工作区，只能使用宿主注入的 `WorkspaceReadPort`（经 `platform.portsFor(providerId)` 裁剪），不要自己 `fs.readFile`；返回条目时可不填 `providerId`（服务会盖章），但必须提供合法 `source` 与 `title`，否则被丢弃并记 `invalid-entry` issue。

---

## 5. 安装、发现、对账与验收

### 5.1 安装与发现

1. 发布包（npm 或本地 `link:` / tarball），确保 `dsh-pack.json`、`locale/*.json`、README、`lib/` 与 `cordis.patch.yml` 都在 `files` 中且被 `exports` 放行。
2. 通过 DSH 插件管理安装到目标 profile：
   ```bash
   dsh plugin --profile web add <your-package>
   ```
   或由 DSH 插件页/插件管理工具安装。DSH 按 `dsh.bundle.patch` 将包挂入 profile；第三方语言包也可以随基础组合包分发。
3. DSH 插件页的**发现信息**来自 `package.json`（名称/描述/ icon）与包的 `locale/<lang>.json`（`meta.title`、`meta.description`；详情文档来自 `meta.detail` 或 README）。Language Platform v2 的 `dsh-pack.json` 不参与插件页展示（见 §5.3）。
4. 包入口 `apply(ctx)` 等 `devtoolsLanguagePlatform` 可用后注册 manifest → language → providers，并在卸载时释放全部注册。注册顺序/回滚由你的注册函数保证（参考 Python `registerPythonV2`：任一环节失败逆序回收已注册条目）。

### 5.2 对账与验收清单

- **manifest ↔ 源码常量一致**：`dsh-pack.json` 与代码中的 manifest 常量逐字段相等（建议测试深度比较）。
- **manifest ↔ 运行时一致**：注册后 `platform.reconcile(packId).ok === true`；provider 的 role/scope/languages/features 或 capabilities 与 manifest 完全一致；host 日志/设置端点以 `provider_id` 可查；客户端编辑器贡献另行对账。
- **权限端口最小化**：`platform.portsFor(providerId)` 只包含已声明权限映射的端口；未声明 `network` 时不能通过该渠道发请求；需要写入时使用 WorkspaceEdit 网关而不是直接文件操作。
- **版本/非法 manifest**：未知 schema/过高 `minPlatformVersion`/未知 feature 版本/未知权限/重复 id 快速失败且错误可读；provider 注册冲突回滚干净。
- **知识/Agent 验收**：
  - 真实 DSH 运行时冒烟（无需模型凭据/网络，使用隔离临时 `DSH_HOME`、`HOME`、工作区 cwd）：
    ```bash
    DSH_REAL_AGENT=1 node --test test/language-platform-knowledge.e2e.test.mjs
    ```
    该用例在真实 Cordis `Context` + 真实 `@deepseek-ai/dsh-tools` `ToolsService` + native registry 上装载本仓库插件与 Python v2 注册，经 `ctx.tools.execute` 验证 `language_knowledge_query` 的 docs/context 来源、归因、参数校验、只读性与工具回收；缺 DSH 运行时或包未 build 时会带原因 skip。
  - 包级真实运行时测试（只依赖 `@deepseek-ai/cordis` + `dsh-tools`，provider 数据为内存实现，内核/知识服务/工具均为真实构建产物）：
    ```bash
    node --test packages/base/dsh-ide-languages/test/knowledge-real.test.mjs
    ```
  - 仓库守卫：`node --test test/publish-manifest.test.mjs test/locale.test.mjs test/package-taxonomy.test.mjs test/contract-dependencies.test.mjs test/language-platform-neutrality.test.mjs`（README/locale/manifest 与语言中立性）。真实工具 SKIP 不计 PASS：在具有真实 DSH 运行时的验收记录中应显示 pass 及命令/env。

### 5.3 插件页权限/来源展示调查结论（DSH 0.4）

在 DSH 0.4.0-alpha.1 检查运行时源码/安装产物后的结论（当前仓库口径为 0.4.0-rc.1；此结论若与未来版本行为不符，以实际运行时为准）：

- `@deepseek-ai/dsh-app-boot` 的 `package-meta.ts` `readPluginMeta` 只读取 `locale/en.json`（锚点）及同目录各 `<lang>.json` 的 `meta.title` / `meta.description`，以及 `package.json` 的 `name` / `description` / `icon`（或导出的 `<specifier>/icon`）；其类型 `PluginLocalizedMeta`（`@deepseek-ai/dsh-package-manifest`）只有 `title` / `description` / `icon` / `error`。
- `@deepseek-ai/dsh-plugin-detail` 支持包内 `locale/<lang>.json` 的 `meta.detail` 指向 Markdown 文件作为详细文档，否则回退到 README；文档内容仍无权限/来源结构字段。
- `@deepseek-ai/dsh-plugin-manager` / `dsh-host-plugin-inventory` 只消费上述 `PluginLocalizedMeta` 与包/组合信息；**当前版本没有读取 `dsh-pack.json` 或 manifest `permissions` 的代码路径，也没有插件页权限/来源 UI**。
- `@deepseek-ai/dsh-plugin-market`（含市场索引与 `dsh-client-ui-plugin-market`）同样只使用 `LocalizedText` + 包/仓库 README 详情；市场安装提示只泛化说明“插件安装后以你的权限运行，请确认来源可信”，并不读取或列出 `dsh-pack.json` 的权限与 provider 来源。
- 仓库共享的 `PERMISSION_DESCRIPTIONS`（`@zhangzhian/dsh-ide-shared/language-v2`）定义了面向展示的权限中文说明，但当前 DSH 运行时/插件页尚不消费它；`LanguagePlatform.manifestOf / provider / providers / providerStatus` 已提供未来 UI 可用的只读事实面。

因此当前采用：
1. **locale JSON 只保留 `meta.title` / `meta.description`（可合法增加 `meta.detail`，但当前不新增）**，不添加 `permissions` 等未知字段，避免插件页解析失败或静默回退。
2. 权限摘要与来源说明写入各包 README（中英同步）以及本文档；第三方包应在其 README 明确列出 `permissions` 与数据/进程访问范围。
3. 待 DSH 插件页/插件管理未来支持读取 `dsh-pack.json` 并展示 manifest 时，可复用 `PERMISSION_DESCRIPTIONS`、`manifestOf`、`reconcile`、`providerStatus` 作为数据源；届时再在 README/文档之外增加 UI，不在本仓库自造不受支持的展示字段。

---

## 6. 多根工作区与端口绑定（已实现按请求 root 隔离）

多根工作区已落地为**按请求 root 读取**（不再是单根绑定），做第三方知识/上下文 provider 时应按下面的真实行为接线：

- [`createNodePorts`](../../packages/base/dsh-ide-languages/src/host/ports.ts) 仍只创建一个 `WorkspaceReadPort`，默认根取 `options.readRoot ?? process.cwd()`；但 `list` / `readFile` / `exists` / `search` 都接受可选 `root`（绝对、已存在的目录，realpath 后校验包含关系）。省略 `root` 时回退默认根；给出时 URI 仍是该根下的工作区相对路径，越界 / `..` / 绝对路径 / 符号链接逃逸按不存在处理。不同根互不混淆。
- [`lspDocumentSourceFromNode`](../../packages/base/dsh-ide-languages/src/host/ports.ts) 同样支持按调用 root 读取：`readFile(uri, root?)` / `versionOf(uri, root?)`；LSP 会话按自己的请求根读取文档（入口传入 `process.cwd()` 只是默认根）。
- `KnowledgeService` 把 `request.root` 放进 `ProviderCallContext.root`（[`host/knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)）；Python knowledge provider 构造时绑定 `platform.portsFor('python#knowledge').workspace`，并在 `context` 时把 `ctx.root`（回退 `request.root`）传给 `workspace.readFile(uri, root)`（[`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts)、[`knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts)）。**第三方 provider 若自己读 `workspace` 端口，也必须显式转发本次 `ctx.root`**；不转发时仍会回退默认根，可能在多根 / 移动过 cwd 的会话里读错根。
- Feature / WorkspaceEdit / Settings HTTP 端点按请求 `root`（+ 可选 `sessionId`）解析：`workspaceRootsForRequest` 从 live 会话 cwd 与平台根构造白名单，候选根必须 realpath 命中白名单；WorkspaceEdit 网关按根缓存隔离、设置 project 层按绝对根分组，不同根互不串。`sessionId` 省略时使用全部 live 会话 cwd + 平台根。

**接入建议**：provider 读取工作区时始终把 `ctx.root`（`ProviderCallContext.root`）作为 `WorkspaceReadPort` 的 `root?` 传入（知识请求回退 `request.root`）；不要把根缓存成构造时值。用多根 / 不同 cwd 的测试覆盖来源标注与读取结果；如果某个 provider 需要额外的外部根集合或跨根 URI 映射，先用 ADR 明确规则，不要在 provider 内私自定义。

---

## 7. 当前未实现的强沙箱边界

v2.0 的权限模型是 **API 中介 + 可审计端口**，不是安全沙箱：

- 第三方语言包是 **in-process JS 插件**，拥有 Node 进程的全部模块访问能力；恶意/失误代码可以直接 `import 'node:fs'` / `child_process`，绕过 `WorkspaceReadPort` / `ExecutionPort`。manifest `permissions` 只决定宿主**主动注入**哪些端口，不会拦截直接系统调用，也没有运行时代码扫描/审计来阻止绕过。安装第三方包应视为信任其代码（通过 DSH 的插件审批/版本策略/来源审查控制）；不要把“未声明 `process.exec`”当作无法执行进程的硬保证。
- 没有进程/Worker/VM 隔离，没有 capability tokens、seccomp/seatbelt、系统调用审计或每个 provider 的独立进程边界。`network` 只约束走 `NetworkPort` 的请求（http/https、2 MiB body 上限、timeout/cancel）；进程网络隔离留待后续。
- 没有项目写端口：虽然宿主不提供写文件端口且项目写入必须走 WorkspaceEdit 网关，但 in-process provider 若直接使用 Node API 仍可写盘；`WorkspaceEdit` 网关的校验/事务/回滚是宿主服务的写入纪律，不是 OS 级只读挂载。
- 没有“安装时权限弹窗/批准”机制来自动强制第三方 manifest 权限；本仓库的 `dsh-pack.json` 权限由宿主内核 `portsFor` 执行，DSH 插件页当前不展示/审批它们（§5.3）。
- 托管产物/工具安装由核心按声明规格执行（不由 provider 自己安装）：语言服务产物走宿主 `artifact-install`（默认不静默下载，缺失时由语言中心显式安装 / 取消 / 重试，自定义 `binary.path` 不触发下载；见 §3 补充边界），工具链 `install` 由 provider 实现经角色网关调度。安装脚本本身的信任边界由 DSH 插件管理器/pnpm 的构建脚本许可控制，仍属于外部供应链风险；第三方包应固定版本、审查依赖与安装脚本。
- 后续独立安全课题：进程/Worker 隔离、最小权限能力传递、系统调用/网络隔离、签名与供应链校验、插件页权限展示与用户确认、审计日志消费者。在这些落地前，本文档的权限矩阵应作为**接入声明、宿主端口门控与审查清单**使用，不宣称强沙箱。

---

## 8. 参考文件

- 契约与规范：[ADR-0035](../adr/0035-language-platform-v2.md)、[历史实施方案](language-platform-v2.md)、[新增 v2 语言包指南](onboarding.md)、[v2 接入与迁移参考](authoring.md)。
- 共享契约：[`manifest.ts`](../../packages/base/dsh-ide-shared/src/language-v2/manifest.ts)、[`ports.ts`](../../packages/base/dsh-ide-shared/src/language-v2/ports.ts)、[`roles.ts`](../../packages/base/dsh-ide-shared/src/language-v2/roles.ts)、[`features.ts`](../../packages/base/dsh-ide-shared/src/language-v2/features.ts)。
- 宿主实现：[`kernel.ts`](../../packages/base/dsh-ide-languages/src/host/kernel.ts)、[`ports.ts`](../../packages/base/dsh-ide-languages/src/host/ports.ts)、[`knowledge.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge.ts)、[`knowledge-tool.ts`](../../packages/base/dsh-ide-languages/src/host/knowledge-tool.ts)、[`role-gateway.ts`](../../packages/base/dsh-ide-languages/src/host/role-gateway.ts)、[`debug-backend.ts`](../../packages/base/dsh-ide-languages/src/host/debug-backend.ts)、[`src/index.ts`](../../packages/base/dsh-ide-languages/src/index.ts)。
- 参考语言包：[Python manifest](../../packages/languages/dsh-ide-lang-python/dsh-pack.json)、[`v2/register.ts`](../../packages/languages/dsh-ide-lang-python/src/v2/register.ts)、[`knowledge.ts`](../../packages/languages/dsh-ide-lang-python/src/knowledge.ts)。
- 验收测试：[根真实 DSH e2e](../../test/language-platform-knowledge.e2e.test.mjs)、[包级真实运行时测试](../../packages/base/dsh-ide-languages/test/knowledge-real.test.mjs)、[知识工具单测](../../packages/base/dsh-ide-languages/test/knowledge-tool.test.mjs)、[知识服务单测](../../packages/base/dsh-ide-languages/test/knowledge.test.mjs)。

[^1]: 实现位置：`packages/base/dsh-ide-languages/src/host/{kernel.ts,knowledge.ts,knowledge-tool.ts,ports.ts,role-gateway.ts}` 与 `packages/base/dsh-ide-shared/src/language-v2/manifest.ts`；验证见 `test/language-platform-knowledge.e2e.test.mjs` 与 `packages/base/dsh-ide-languages/test/knowledge-real.test.mjs`。
