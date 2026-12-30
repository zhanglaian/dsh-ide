# Language Platform v2：契约冻结与一次性切换

> **修订导航（2026-12-30，文档清理加注）**：后续修订见
> [ADR-0036](0036-debug-adapter-in-process-backend.md)、
> [ADR-0037](0037-semantic-tokens-legend-and-signature-help.md)（均为加法修订）；冻结正文不改。

2026-12-25 决定：按 [Language Platform v2 实施方案](../language-plugins/language-platform-v2.md)
一次性交付语言平台 v2，不保留 v1 的 API、注册形状、设置键或第三方语言包兼容。**本 ADR 冻结 W0
契约**：共享类型、角色接口、DTO、Feature Catalog v1、manifest schema v1、权限→端口矩阵与 v1
删除清单。后续工作包只实现这里冻结的形状，不再边写边改契约；任何变更走新 ADR。

## 为什么

- 现状是「一语言一服务 / 一语言一调试适配器」：`LanguageRegistration.service` 与 `.debug`
  一对一，`LanguageServiceDefinition` 的 11 个固定能力位、18 个固定端点、7 个失败码把
  语义、格式、检查、测试、调试混在一条 LSP 会话里；`dsh-ide-files` 还保留静态语法表与
  Java 本地兜底。
- 需求已经越过 v1 的边界：一门语言多个语义/格式化/检查/测试/调试提供者、独立外部工具、
  通用设置 Schema、结构化知识/Agent 上下文、第三方 manifest 与权限边界。继续在 v1 字段上
  加分支会让核心越来越认识具体语言，与「加语言只加包」相反。
- 一次性切换优于长期双轨：v2 发布时**只有一套实现**。W1–W6 期间新旧并存仅作为过渡，
  W7 集中删除 v1 注册面、旧端点、旧静态表与旧守卫；不在 v2 上叠兼容 shim。

## 决定

### 1. 核心模型与身份

- **Language ≠ Provider**。`LanguageDescriptor` 只描述语言身份与文件匹配（`id`、`name`、
  `aliases?`、`fileMatch { extensions, fileNames?, firstLine? }`）；文件 → 语言由内核统一解析。
- **ProviderId** 是 canonical 字符串 `<pack id>#<local provider id>`，`makeProviderId` /
  `parseProviderId` 校验非空且不含多余 `#`；一经发布不复用。状态、日志、诊断来源、测试
  结果与设置都以它寻址。
- **角色词表**（11 个）：Feature 型 `language-server`、`native-semantic`、`formatter`、
  `linter`；角色型 `test`、`debug-adapter`、`debug-locator`、`knowledge`、`run`、`build`、
  `toolchain`。
- **公共元数据**：`id / role / name / scope / languages? / availability? / priority? /
  settingsSchema? / activation?`。`scope=language` 必须声明非空 `languages`；其它 scope
  忽略 `languages`，只进入角色自己的解析器。
- **判别联合**：Feature 型 provider 只声明 `features: FeatureRef[]`；角色型 provider 只声明
  `capabilities: string[]`。两类字段同时出现、缺失或未知角色/能力在注册期拒绝。
- **进程永远懒启动**：`availability` 只控制是否参与默认选择；`activation` 只给
  `idleTimeoutMs?` 与 `lazy?: true` 提示。
- **ProviderCallContext** 固定为 `{ root, languageId?, providerId, signal, log }`；provider
  通过宿主注入的端口访问执行/文件/网络，不得自行 `spawn`、安装产物或维护全局状态。

### 2. 逐角色契约（冻结在 `@zhangzhian/dsh-ide-shared/language-v2`）

共享模块（`packages/base/dsh-ide-shared/src/language-v2/`）：

| 模块 | 冻结内容 |
| --- | --- |
| `ids.ts` | LanguageId / ProviderId / ProviderRole / FeatureId / FeatureRef / ProviderBase / 判别描述符 / ProviderCallContext / 角色能力词表 / 描述符纯校验 |
| `dto.ts` | Position / Range / Location / TextEdit / WorkspaceTextEdit / ResourceOperation / WorkspaceEdit / ProviderDiagnostic / CompletionList / Hover / DocumentSymbol / WorkspaceSymbol / SignatureHelp / CodeAction / DocumentHighlight / FoldingRange / SelectionRange / SemanticTokens / InlayHint / 各请求 DTO 与类型守卫 |
| `features.ts` | `FeatureMap`（20 个 feature 的 Req/Res 编译期绑定）、`FeatureDefinition`、`FEATURE_CATALOG` v1、请求/响应运行时校验、诊断/代码动作去重 |
| `roles.ts` | 各角色接口与请求/响应 DTO：`LanguageServerProvider`、`NativeSemanticProvider`、`FormatterProvider`、`LinterProvider`、`TestProvider`、`DebugAdapterProvider`、`DebugLocatorProvider`、`KnowledgeProvider`、`RunProvider`、`BuildProvider`、`ToolchainProvider` |
| `manifest.ts` | manifest schema v1 类型、`validateManifest`、`negotiateManifest`、`reconcileManifest`、`manifestProviderDescriptor`、权限词表与矩阵 |
| `workspace-edit.ts` | WorkspaceEdit v2 结构校验、文本编辑应用、`previewWorkspaceEdit` / `applyWorkspaceEdit`（原子、失败回滚）/ `revertWorkspaceEdit` |
| `settings-schema.ts` | 设置 JSON Schema 子集校验、默认值、`resolveProviderSettings`（默认→全局→项目） |
| `ports.ts` | `ExecutionPort` / `WorkspaceReadPort` / `ExternalReadPort` / `NetworkPort`、`portsForPermissions`、端口权限映射 |
| `errors.ts` | 统一失败形状 `{ providerId?, domain, code, message, logTail? }`、`ProviderError`、`failureOf` 归一 |
| `resolver.ts` | 纯 Feature / 角色解析、`selectDebugAdapter`（§4.3 规则）、`mergeDebugScenarios` |

Feature 型角色接口：

```ts
interface NativeSemanticProvider extends FeatureProviderDescriptor {
  role: 'native-semantic'
  handle<K extends FeatureId>(feature: K, version: number, request: FeatureRequest<K>, ctx: ProviderCallContext): Promise<FeatureResponse<K>>
}
interface FormatterProvider extends FeatureProviderDescriptor {
  role: 'formatter'
  format(request: FormatRequest, ctx: ProviderCallContext): Promise<readonly TextEdit[]>
  rangeFormat?(request: FormatRequest & { range: Range }, ctx: ProviderCallContext): Promise<readonly TextEdit[]>
}
interface LinterProvider extends FeatureProviderDescriptor {
  role: 'linter'
  lint(request: LintRequest, ctx: ProviderCallContext): Promise<readonly ProviderDiagnostic[]>
  codeActions?(request: CodeActionRequest, ctx: ProviderCallContext): Promise<readonly CodeAction[]>
}
interface LanguageServerProvider extends FeatureProviderDescriptor {
  role: 'language-server'
  resolveServer(context: LanguageServerResolveContext): Promise<LanguageServerLaunchSpec | undefined>
  settingsFor?(context: LanguageServerResolveContext): Promise<Readonly<Record<string, unknown>>>
  inspect?(context: LanguageServerResolveContext): Promise<LanguageServerInspection>
  recoverStartupFailure?(context: LanguageServerRecoveryContext): Promise<boolean>
  sourceRoots?(context: LanguageServerResolveContext): Promise<readonly LanguageServerSourceRoot[]>
}
```

- `LanguageServerLaunchSpec` 冻结：`command`、`args?`、`env?`、`cwd?`、
  `initializationOptions?`、`settings?`、`languageIdMap?`、`artifacts?`、`transport?`。
  产物由 provider 声明（`role: 'server' | 'runtime'`、`auto.kind: 'managed' | 'discover'`、
  `install` 规格、`inspect` 纯探测），安装与进程由执行底座独占。
- **角色能力名冻结**：
  - `test`：`discover` / `run` / `rerunFailed`；`discover` 返回 `TestItem[]`；`run` 在
    `TestRunContext`（含 `ExecutionPort`）里执行并返回 `TestRunResult`
    `{ status, results, durationMs?, outputTail?, cancelled?, failure? }`，`TestResult` 覆盖
    queued/running/passed/failed/skipped/cancelled、位置、耗时、输出尾、失败关联。
  - `debug-adapter`：九项能力 `attach / launch / conditionalBreakpoints / hitCondition /
    logPoints / evaluate / setVariable / exceptionBreakpoints / hotSwap`；声明
    `targetKinds: readonly DebugTargetKind[]`（`'process' | 'browser' | 扩展字符串`）、
    `configSchema?`、`resolveAdapter(scenario, ctx) → AdapterLaunchSpec | undefined`。
  - `debug-locator`：`locate(request, ctx) → DebugScenario[]`；`DebugLocateRequest.source`
    明确区分 `run-config` / `build-task` / `test-item`。
  - `knowledge`：`docs?` / `context?` → `KnowledgeEntry[]`；每条必带 `providerId` 与
    `source`（`workspace` / `file` / `external`），可带语言/范围/时间戳；内核不拼自然语言
    prompt。
  - `run`：`templates?` / `prepare?` / `resolveArgv?`；保留 v1 运行模板、via、启动前准备与
    argv 失败分型（`configuration` / `toolchain`）的业务语义，形状换成 v2 请求 DTO。
  - `build`：`detect` / `projectModel` / `unitForFile?` / `classpath?` / `compile?` /
    `lspSettings?`；保留项目模型、构建单元、classpath、编译与结构化诊断语义。
  - `toolchain`：`resolve` / `inspect?` / `install?`；解析链仍是显式三层（项目 → wrapper/
    项目事实 → 全局设置），安装由执行底座按声明规格执行。
- **DebugScenario 冻结**：`{ id, label, languageId, targetKind, request: { kind: 'launch' |
  'attach', args?, env?, cwd? }, adapter?, prelaunch?: { kind: 'run' | 'build' | 'test', id,
  args? }, target: { kind, file?, line?, url?, processId?, cwd? } }`。核心对一个场景只选一个
  适配器：显式 `adapter` 不可用直接报错、不回退；未给出时按语言顺序 → priority → canonical
  id 排序，有默认取默认，只有一个候选取它，多个候选返回 `ambiguous` 让用户选择（不得任意
  挑选）；locator 多场景按 id 去重合并。

### 3. Feature Catalog v1（全部 version=1）

| Feature | 策略 | 允许角色 | 消费者 |
| --- | --- | --- | --- |
| `definition` / `declaration` / `typeDefinition` / `implementation` / `references` | primary | language-server, native-semantic | navigation, editor |
| `hover` | primary | language-server, native-semantic | editor, navigation |
| `completion` | primary | language-server, native-semantic | editor |
| `documentSymbols` / `workspaceSymbols` | primary | language-server, native-semantic | navigation, editor |
| `signatureHelp` | primary | language-server, native-semantic | editor |
| `rename` | primary | language-server, native-semantic | editor |
| `formatting` / `rangeFormatting` | primary | language-server, formatter | editor |
| `codeActions` | aggregate | language-server, linter, native-semantic | editor |
| `diagnostics` | aggregate | language-server, linter | problems, editor |
| `documentHighlight` / `foldingRange` / `selectionRange` / `semanticTokens` / `inlayHints` | primary | language-server, native-semantic | editor |

- 目录版本 `FEATURE_CATALOG_VERSION = 1`；破坏性语义变化发布新版本或新 id（走 ADR）。
- 每个 feature 的稳定错误码为 `unsupported` / `cancelled` / `timeout` / `provider-failed` /
  `invalid-request` / `invalid-response`；取消约定 `required`。
- 解析：`(languageId, featureId, version)` 独立解析；排序 = 用户显式顺序 → priority 降序 →
  canonical ProviderId 升序；默认只考虑 `auto`，`optIn` 仅在用户显式启用后加入；候选需
  注册、启用、健康、声明语言与 feature，且运行时有效 feature 仍包含它（manifest ∩
  初始化/健康收窄）。primary 取第一；aggregate 取全部并带 `providerId`；请求执行后失败
  归到该 provider，不静默换源。
- 聚合去重：`diagnostics` 按 provider/URI/range/code/message 精确重复去重；`codeActions`
  按 provider + 标题 + kind + 命令 + 编辑内容精确去重；不跨来源误删。
- 运行时边界必须通过 `validateFeatureRequest` / `validateFeatureResponse` 校验形状，目录
  配套 DTO 在编译期由 `FeatureMap` 绑定；禁止 `any` 作为边界类型。

### 4. 编辑器语言贡献

- `EditorLanguageContribution` 按 `languageId` 在客户端注册：`id`、`languageId`、
  `editing? { lineComments?, blockComment?, brackets?, autoCloseBefore?, wordCharacters?,
  tabSize?, hardTabs?, indent? }`、`syntax? { load(): Promise<EditorSyntaxSupport> }`、
  `snippets?: readonly string[]`、`structure?`、`embedded?`。
- 元数据是可被宿主/客户端共同读取的纯数据；语法加载器只在打开对应语言文件时懒加载。
- 没有贡献、语言包缺失或加载失败时回退纯文本，保持文件可编辑；核心与编辑器消费层不含
  按语言 id 的分支。嵌入语言由语言自己的贡献组合。
- 现有静态语法/元数据逐步迁入语言包或独立 built-in 语法包（同样走公开注册面）；W2 先迁
  Python 编辑器贡献，W5 完成其余迁移，W7 删除 core/files 的静态表。

### 5. Manifest schema v1 与运行时对账

- 文件：包根 `dsh-pack.json`，或 `package.json` 的 `dsh.pack` 指向等价对象。
- 顶层：`schemaVersion: 1`、`minPlatformVersion: 'x.y.z'`、`id`（无 `#`）、`name?`、
  `languages?`、`editor?`、`providers?`、`permissions?`。
- 语言：`{ id, name, aliases?, extensions: ['.ext'...], fileNames?, firstLine? }`；扩展名
  小写带点、包内不冲突。
- 编辑器：`{ id, languageId, editing?, syntax?, snippets?, structure?, embedded? }`；
  `languageId` 已在包内声明；snippet 路径是安全相对路径。
- provider：`{ id, role, name?, scope, languages?, features?, capabilities?, availability?,
  priority?, settingsSchema?, activation?, targetKinds?, configSchema? }`；`id` 是包内 key，
  canonical id 为 `<pack id>#<id>`。Feature 型必须声明非空 `features` 且角色被 feature 定义
  允许；角色型必须声明合法 `capabilities`。
- 版本协商：`schemaVersion` 未知、`minPlatformVersion` 高于当前平台（`2.0.0`）、未知/
  过高 feature 版本、未知角色/能力/权限、路径逃逸都快速失败并给出可读原因。
- 对账：`reconcileManifest(manifest, runtime)` 检查语言/编辑器/provider 的 id 集合两侧
  完全一致（缺、未知、重复都报）；provider 的 role/scope/languages/features/capabilities
  必须匹配。宿主校验语言/provider，客户端校验 editor contribution；任一侧失败暴露到插件
  状态，不静默忽略，也不因对侧未加载而误报宿主失败。

### 6. 权限 → 宿主端口矩阵（v2.0）

| 权限 | 门控端口/动作 | 明确不包含 |
| --- | --- | --- |
| `project.read` | `WorkspaceReadPort`：列目录、读工作区文件、搜索项目事实 | 工作区外文件、写文件 |
| `process.exec` | `ExecutionPort.exec/start`：按声明命令请求受管进程，由执行底座审批、记录、取消、回收 | 直接 `child_process`、绕过审批、任意长驻进程 |
| `external.read` | `ExternalReadPort`：受可信根/许可清单约束的外部只读文档/源码 | 执行外部文件、写外部文件 |
| `network` | `NetworkPort`：provider 自己的 HTTP(S) 请求 | 子进程网络（留待后续进程隔离）、artifact 安装 |

- `portsForPermissions` 只把已声明的端口交给 provider；`WorkspaceEdit` 写入走统一事务
  网关，不授予直接文件写权限；安装与执行由核心按声明规格执行。
- v2.0 的边界是 **API 中介**：provider 不直接 `spawn`/写盘；不承诺第三方 JS provider 的
  强沙箱隔离（进程/Worker 隔离另立安全课题）。

### 7. WorkspaceEdit v2 事务模型

- `WorkspaceEdit { changes: WorkspaceTextEdit[], resourceOperations?: ResourceOperation[] }`；
  文本编辑组可带文档版本；资源操作支持 `create` / `rename` / `delete` / `move`；URI 一律
  工作区相对、无 scheme/绝对路径/`..` 逃逸。
- 结构校验拒绝：重叠文本编辑、重复资源目标/来源、同 URI 既创建又删除、在删除/创建/移动
  目标上的文本编辑等。
- `previewWorkspaceEdit` 读取当前内容并校验缺文件、版本冲突、目标已存在、编辑越界，产出
  文件级 `before/after`、受影响 URI 与问题列表；不写盘。
- `applyWorkspaceEdit` 先完整预览/校验，任何冲突整体拒绝；应用顺序为文本编辑（原 URI）
  再按给定顺序执行资源操作；中途失败按日志逆序回滚并报告 `rolledBack`。
- `revertWorkspaceEdit(journal, host)` 反向恢复文本、创建/删除与改名/移动。

### 8. 设置 Schema

- 每个 provider 可声明 `settingsSchema`（安全相对路径）；支持子集关键词：`type`
  (`object|string|number|boolean|array`)、`title`、`description`、`default`、`enum`、
  `properties`、`required`、`additionalProperties`、`items`。
- 解析顺序：schema 默认值 → 用户全局 → 工作区项目（对象深合并、数组/标量覆盖）；合并后
  按 schema 校验并给出带路径错误；密钥类字段不进普通 schema，走平台 secret 机制。
- 设置页与项目覆盖由通用表单渲染；外壳不写语言专属设置页。

### 9. 知识 / Agent 边界

- `KnowledgeProvider` 只提供带 `providerId`、来源与时间戳的结构化条目/文档索引/上下文；
  不直接注入任意 prompt，不注册 Agent 工具或 MCP；MCP/Agent 工具仍归平台注册面，默认不因
  安装语言包自动获得工具权限。

### 10. 新增基础包与依赖方向

- 新增基础包 **`@zhangzhian/dsh-ide-languages`**（`packages/base/dsh-ide-languages`），
  承载语言平台内核：语言/编辑器/provider 注册表、manifest 校验与对账、resolver、Feature
  Gateway、LSP 会话与能力映射、健康/状态/日志、权限门控、Fake Provider Harness、客户端
  `EditorLanguageRegistry`。它是基础组合包 `@zhangzhian/dsh-ide` 的一部分，不是可选语言包。
- 依赖方向：`shared` 零运行时依赖；`languages` 只依赖 `shared/language-v2` 契约与平台
  peer，执行通过 `ctx.get('devtoolsExecution')` 这类窄端口；`runs` 不 import `languages`
  或语言包；`files`/`workbench` 不 import 具体语言包。注册表通过 Cordis `ctx` 提供，卸载
  由 `ctx.effect` 回收。
- 命名与分类：`dsh-ide-languages` 为平台包（不套语言前缀）；语言包继续放
  `packages/languages/lang-*`，运行时/构建工具保持独立分类。

### 11. v1 删除清单（W7 一次执行）

- `LanguageRegistration` 的单体 `service` / `debug` / `lsp` / `anchors` 形状与
  `LanguageServiceDefinition` 的 v1 形状；
- `serviceByLanguage`、`debugByLanguage` 等一对一限制及依赖它们的旧端点；
- 固定 11 能力位、18 端点、10 编辑器能力位、7 语言服务失败码的冻结清单与守卫；
- `files` 的静态 `FACTORIES` / `languages.ts` 语言专用语法表、Java 兼容桥与只服务旧形状
  的测试；
- 旧 `installPlan`、旧运行锚点字段、旧项目配置手写页面等兼容层；
- v2 完成时全仓不得残留 v1 注册函数、旧端点或旧静态表；新增包不得用旧入口绕过。

## 工作包与依赖

```text
W0 契约冻结
  └─ W1 内核 + Fake Provider
        ├─ W2 编辑器语言面（先迁 Python 编辑器贡献）
        ├─ W3 语义面 / 高级 LSP ─→ W4 执行 provider 扩展 ─┐
        ├─ W6 知识 / 生态（可与 W4/W5 并行）──────────────┤
        └─ W5 内置语言迁移（依赖 W2/W3/W4）───────────────┴─→ W7 删除 v1 + 验收发布
```

- W1 退出：假 provider 能注册全部角色并通过各自解析器、健康/状态、冲突/合并、权限/版本
  拒绝测试；内核不依赖任何语言或编辑器 UI。
- W2–W6 按方案 §5 的退出标准推进；W7 删除 v1、更新文档/守卫并通过真实 DSH 冒烟。

## Consequences

- 新增语言/提供者 = 新增带 manifest 的包并在公开注册面登记；内核与外壳不出现具体语言分支。
- 同语言多 provider 可在用户控制下并存，来源在诊断/日志/测试/调试中可见；失败不会静默
  换源。
- 过渡期双轨只允许旧代码保持现状，新能力一律走 v2；W7 之前不把 v2 暴露为第二套正式入口。
- 性能/生命周期：不请求不启动；空闲回收；关闭/崩溃只影响对应 provider 并可降级或报错。
- 验收证据：契约单测、假 provider 端到端、解析矩阵、UI 行为测试、真实语言冒烟与切换守卫
  缺一不可；真实工具 SKIP 不计 PASS。
