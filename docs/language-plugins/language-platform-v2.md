# Language Platform v2：最终实施方案

> **历史记录（2026-12-30 标注）**：本文是 Language Platform v2 切换前的设计与实施方案，保留作决策背景，不是当前操作指南。Feature Catalog 20 项、W0–W7 工作包、插件页读取 manifest 等表述已被后续实现取代；当前指南见[新增 v2 语言包指南](onboarding.md)、[接入与迁移参考](authoring.md)与[第三方语言包接入](v2-third-party.md)，冻结契约以 [ADR-0035](../adr/0035-language-platform-v2.md) 及其后续修订为准。

> **状态**：W7 已实施——v1 注册面、旧端点、旧字段与静态表已删除，仓库只有 v2 一套实现。本文保留为设计与决策记录。
> **定位**：面向 DSH IDE 的目标语言扩展平台。它重构现有语言接入面，不保留 v1 的 API、注册形状、设置键或第三方语言包兼容。
> **依据**：v2 操作入口见 [onboarding.md](onboarding.md)，契约地图与迁移对照见 [authoring.md](authoring.md)，第三方 manifest / 权限 / 来源见 [v2-third-party.md](v2-third-party.md)；冻结契约见 [ADR-0035](../adr/0035-language-platform-v2.md) 与 [`shared/language-v2`](../../packages/base/dsh-ide-shared/src/language-v2/index.ts)。本文取代“一语言一服务 / 一语言一调试适配器”、冻结能力位与端点清单、静态语法表的设计。
> **目标**：一次交付完整、通用、语言中立的语言扩展平台；**v2 发布时只有一套实现**，不长期维护新旧两套注册面。

---

## 0. 决策摘要

| 编号 | 决策 |
| --- | --- |
| D1 | **不做 v1 兼容**：发布时一次性切换所有内置语言包，删除旧注册面、旧端点、旧字段和旧静态表；第三方 v1 语言包明确拒绝加载。 |
| D2 | **Language ≠ Provider**：一个语言可以没有服务，也可以有多个语义、格式化、检查、测试、调试、知识提供者。 |
| D3 | **通用机制、分角色契约**：共用 provider 身份、能力、选择、设置、健康与生命周期基础设施；不做一个包打天下的万能接口。 |
| D4 | **Feature Catalog 取代冻结能力位**：能力是目录里可版本化的 feature，每个 feature 声明选择/合并策略、DTO、消费者和提供者角色。 |
| D5 | **编辑器语言面独立**：语法、注释/括号/缩进等编辑元数据、snippets、结构兜底由语言包提供；核心和编辑器不内置按语言分支的静态表。 |
| D6 | **基于当前编辑器，不照搬 Zed**：编辑器是 CodeMirror 6，语法和编辑贡献用 CodeMirror 原生扩展/通用接口表达，不强推 Tree-sitter。 |
| D7 | **核心独占执行与安装**：进程、工具链、产物、超时、取消、日志、失败和端口归执行底座；provider 只声明和映射。 |
| D8 | **设置 Schema 原生**：provider 自带设置 Schema，设置页和校验由通用 UI 生成；不再为每种语言手写设置页。 |
| D9 | **知识/Agent 面独立**：文档索引、包建议、Agent 上下文属于 knowledge provider；MCP 与 Agent 工具仍归平台注册面。 |
| D10 | **从第一天就有版本与信任边界**：manifest 有 schema/平台版本；旧 manifest 快速失败；provider 通过宿主端口访问执行、文件与网络能力。 |

---

## 1. 目标与完成定义

### 1.1 v2.0 必须覆盖的完整范围

v1 的“语言服务 + 运行 + 构建 + 调试”主链路全部迁移到新平台，并补齐以下 10 个缺口。它们全部是 v2.0 验收的一部分，不再区分“以后再说”：

| 编号 | 能力面 | v2.0 必须达到的结果 |
| --- | --- | --- |
| 1 | 编辑器语法与编辑元数据 | 语言包可独立贡献语法/高亮、注释符、括号、自动闭合、缩进、`wordCharacters`、tab 规则、结构兜底；无 LSP 也正常工作 |
| 2 | Snippets | 语言包可声明片段文件；编辑器有通用 snippet 引擎并正确声明 LSP snippet 能力 |
| 3 | 高级 LSP 及 UI | formatting / rangeFormatting、codeActions、signatureHelp、semanticTokens、inlayHints、documentHighlight、foldingRange、selectionRange；支持跨文件文本编辑与资源操作 |
| 4 | 一语言多语义提供者 | 同一语言可同时有多个 LSP、格式化器、linter；有确定的主/备选、优先级、opt-in 与合并策略 |
| 5 | 独立 formatter / linter | 不依赖 LSP 的外部工具可注册；执行、超时、取消、失败、日志归核心 |
| 6 | 测试提供者 | 可发现、运行、取消、重跑测试；结果与位置、失败输出、调试入口统一接入 |
| 7 | 调试扩展面 | 一语言可注册多个调试适配器；支持 debug locator 从运行配置/任务/测试生成调试场景；DAP 支持 launch 与 attach 场景 |
| 8 | 语言设置 Schema | 语言/服务/工具/测试/调试提供者可声明 JSON Schema；设置页、校验与项目覆盖由通用 UI 生成 |
| 9 | 文档 / Agent 上下文 | 语言包可提供文档源、包建议、结构化 Agent 上下文；不把任意 prompt 直接注入语言服务契约 |
| 10 | 第三方生态边界 | manifest 声明贡献与权限，平台校验；版本和能力可协商；语言包不依赖核心内部包 |

**v2.0 完成定义**：以上 10 项都有真实 UI/执行链路、假 provider 验收与至少一个真实工具验证；现有四个内置语言及其运行时/构建工具全部迁移到新面；仓库里不再存在 v1 语言注册面和按语言写死的核心分支。

### 1.2 非目标

- 不维护 v1 → v2 适配层、双注册、旧设置键迁移或第三方 v1 包兼容。
- 不为任何具体语言写核心特权路径（包括 Python、Java、TypeScript、Vue）。
- 不把主题、图标主题、Git、通用 MCP/Agent 工具注册塞进语言平台。
- 不要求所有语言都实现所有 provider 角色；能力可缺失，缺失即安静降级。
- v2.0 不承诺第三方 JavaScript provider 的强沙箱隔离；先保证 API 中介的能力边界，进程级/Worker 隔离作为独立的平台安全课题继续推进。

---

## 2. 总体架构

```text
语言包（语言包 manifest + 客户端/宿主 provider 实现）
  ├─ Language：身份、文件匹配、显示信息
  ├─ EditorLanguageContribution：编辑元数据、语法/高亮、snippets、结构兜底、嵌入语言
  ├─ Provider：
  │    language-server · formatter · linter · test · debug-adapter · debug-locator · knowledge
  │    （run / build / toolchain 作为工作区级执行 provider 共用同一内核元数据与基础设施）
  └─ Locale / icon / README / settings schema
                         │ 注册 + manifest 对账
                         ▼
┌──────────────────────────── Language Platform Kernel ────────────────────────────┐
│ Manifest/语言注册表 · Provider 注册表 · Feature Catalog · Provider Resolver       │
│ Feature Gateway（请求/取消/超时/错误） · LSP 会话与协议适配 · 状态/健康/日志尾     │
└───────────────┬──────────────────────────────┬──────────────────────────────────┘
                │ 功能 DTO / 能力变化           │ 执行请求（进程、stdio、工具、产物）
                ▼                              ▼
       files / workbench / agent       runs / Execution Service
       编辑器 UI · Problems · 设置      进程组、工具链、安装、超时取消、日志、失败、端口
       Runs / Debug / Test 面板         DAP / build / test 调度
```

### 2.1 包与职责

新增一个基础包 **`@zhangzhian/dsh-ide-languages`**，承载语言平台内核；它不是可选语言包，而是基础组合包的一部分。

| 包 / 层 | v2 职责 | 明确不做 |
| --- | --- | --- |
| `dsh-ide-shared` | 纯契约：manifest 类型、language、provider 基类、feature catalog、DTO、WorkspaceEdit、选择/合并纯函数 | IO、Cordis、React、Node/浏览器全局、具体语言知识 |
| `dsh-ide-languages`（**新基础包**，宿主 + 客户端） | 语言/编辑器/provider 注册表、manifest 校验、resolver、Feature Gateway、LSP 协议会话与能力映射、provider 健康/状态/日志 | 具体语言的语法/命令；build/toolchain/run 的业务逻辑；编辑器渲染细节 |
| `dsh-ide-runs` | 执行底座与运行/调试/测试/构建调度：工具链与产物、受管进程、stdio、超时取消、日志尾、失败归属、端口、Debug 会话、测试任务；实现 `ExecutionPort` | 识别“哪门语言需要哪个 provider”；LSP 语义能力映射 |
| `dsh-ide-files` | CodeMirror 编辑器与通用编辑器能力消费：语法/编辑元数据、snippets、格式化、代码动作、语义高亮、inlay hints、诊断展示 | 静态语言表、按语言的 provider 判断、具体语言的解析实现 |
| `dsh-ide-workbench` | 通用 UI：Problems（按 provider 来源）、设置 Schema 表单、测试结果、构建输出、来源筛选 | 语言特例 UI、手写每语言设置字段 |
| `dsh-ide` | 基础组合包：纳入 `dsh-ide-languages` 与 `dsh-ide-runs` | 携带可选语言包 |
| Agent / 平台层 | 消费 `KnowledgeProvider`，注册 Agent 工具/MCP；提供知识/权限的运行时宿主 | 把语言知识或 Agent 工具硬编码进语言服务 |
| `dsh-ide-lang-*` 等语言包 | 自己的 manifest、provider/编辑器贡献、locale、README、icon、设置 Schema | import 核心包内部实现、在核心加分支、依赖本仓库其他语言包 |

依赖原则：`shared` 零运行时依赖；`languages` 只依赖 `shared` 的契约与平台 peer，执行通过 `ctx.get('devtoolsExecution')` 这样的窄端口；`runs` 不需要 import `languages` 或任何语言包；`files`/`workbench` 不 import 具体语言包。注册表和服务通过 Cordis `ctx` 提供，卸载由 `ctx.effect` 回收。

---

## 3. 核心模型

### 3.1 Language

```ts
type LanguageId = string

interface LanguageDescriptor {
  id: LanguageId
  name: string
  aliases?: readonly string[]
  fileMatch: {
    extensions: readonly string[]       // 小写带点
    fileNames?: readonly string[]       // 精确文件名
    firstLine?: string                  // 受限正则或模式，解释器由契约固定
  }
}
```

- `LanguageDescriptor` 只描述“这是什么语言、哪些文件属于它”。不包含服务、运行方式或工具链。
- 一个语言包可声明多个语言（例如一个包声明 `javascript` 与 `typescript`）；`languageId` 全局唯一。
- 文件→语言解析由内核统一提供，编辑器、服务、检查、测试共用同一结果；不允许各子系统维护自己的扩展名表。

### 3.2 Provider 公共元数据

```ts
type ProviderId = `${string}#${string}`       // <语言包 id>#<包内 provider id>，全局稳定
type FeatureId = keyof FeatureMap              // 见 §3.5

type ProviderRole =
  | 'language-server' | 'native-semantic' | 'formatter' | 'linter' | 'test'
  | 'debug-adapter' | 'debug-locator' | 'knowledge'
  | 'run' | 'build' | 'toolchain'              // 工作区级执行角色

type FeatureRef = { id: FeatureId; version: number }

interface ProviderBase {
  id: ProviderId
  role: ProviderRole
  name: string
  scope: 'language' | 'workspace' | 'global'
  languages?: readonly LanguageId[]            // scope=language 必填；其余 scope 忽略
  availability?: 'auto' | 'optIn'              // 默认 auto；optIn 只有被用户显式启用才参与
  priority?: number                            // 默认 0，越大越靠前
  settingsSchema?: string                      // 相对 provider 包根的 JSON Schema 文件
  activation?: { idleTimeoutMs?: number; lazy?: true }  // 进程永远按需启动
}

// Feature 型 provider：由 Feature Resolver 按 (languageId, featureId, version) 解析
interface FeatureProviderDescriptor extends ProviderBase {
  role: 'language-server' | 'native-semantic' | 'formatter' | 'linter'
  features: readonly FeatureRef[]
}

// 角色型 provider：使用各自角色能力与专门的解析路径；不填 FeatureRef
interface RoleProviderDescriptor extends ProviderBase {
  role: 'test' | 'debug-adapter' | 'debug-locator' | 'knowledge'
      | 'run' | 'build' | 'toolchain'
  capabilities: readonly string[]              // 角色契约定义的稳定能力名
}

type ProviderDescriptor = FeatureProviderDescriptor | RoleProviderDescriptor
```

公共规则：

- `ProviderId` 一经发布不复用；设置、诊断来源、测试结果、日志和状态都以它寻址。
- **进程永远懒启动**：没有能力请求时不 spawn；idle 时由执行底座回收。`availability` 控制是否参与默认选择，不是自动启动开关。
- provider 的有效能力 = manifest 声明 ∩ 运行时初始化/健康结果（LSP 为 `initialize` 握手后的能力）；不通过就更新状态，不伪造空结果。
- `features` 是带版本的 FeatureRef，仅供 Feature 型 provider 使用；`test`/`debug-adapter`/`debug-locator`/`knowledge`/`run`/`build`/`toolchain` 的能力由各自角色契约声明，不塞进 FeatureId 目录。
- `scope=language` 的 provider 必须声明 `languages`，进入 Feature Resolver 或语言作用域的角色解析；`workspace`/`global` 只进入角色自己的解析器，不参加语言 feature 解析。
- provider 只能通过宿主注入的端口访问项目文件、执行、网络或资源；不能自行 `spawn`、安装产物或维护全局状态。

### 3.3 Provider 角色契约

| 角色 | 作用范围 | 输入 → 输出 | 核心负责 |
| --- | --- | --- | --- |
| `language-server` | 按语言 | `resolveServer(context)` → 命令 / 参数 / env / 初始化选项 / 语言 ID 映射 / 产物声明；支持 `settingsFor`、`inspect`、启动失败自愈 | 安装依赖、进程与 LSP 会话、文档同步、请求取消/超时、Diagnostics 与 DTO 映射 |
| `native-semantic` | 按语言 | `handle(feature, request, context)` → 对应 feature 的 DTO（不经 LSP） | Feature Gateway、取消/超时、能力有效集、状态与日志 |
| `formatter` | 按语言 | 整文件或范围 → `TextEdit[]` | 调度、取消、WorkspaceEdit 事务应用；外部命令通过执行底座运行 |
| `linter` | 按语言 | 文档/工作区快照 → `Diagnostic[]`（可附带可应用 code action） | 调度、版本校验、诊断聚合、来源与去重 |
| `test` | 按语言 | `discover()` → 测试树；`run()` → 状态/结果/输出；可转调试场景 | 复用执行/运行底座、取消、结果模型、测试面板、失败定位 |
| `debug-adapter` | 按语言 + 目标类型 | 解析适配器启动方式、九项能力、目标类型、配置 Schema、运行时可用性 | DAP 传输、调试会话、断点/栈/变量/回收；允许多个适配器并存 |
| `debug-locator` | 按语言/任务 | 从运行配置、构建任务、测试项推导 `DebugScenario` | 适配器解析、启动/attach 场景选择、构建前置 |
| `knowledge` | 按语言（也可全局） | 文档源/包建议/结构化上下文条目 | 注册、来源/可信范围、缓存、Agent 平台消费；不负责 UI 与 prompt 拼接 |
| `run` | 按语言/工作区 | 运行模板、执行策略、启动前准备步骤 | 启动归一化、工具链/env、preparation 调度、目标进程与失败归属 |
| `build` | 按工作区 | 项目模型、构建单元、classpath、编译、构建配置 | 解析当前构建工具、复用执行底座、构建输出 |
| `toolchain` | 按工作区/全局 | 运行时/工具链解析、版本探测、环境注入、安装规格 | 显式解析链、产物安装、设置与版本事实 |

要点：

- **共用一套 provider 身份、能力、优先级、设置、健康与执行接口，但角色各自有类型契约。** 不为“通用”造一个包揽全部方法的 god interface。
- `run`/`build`/`toolchain` 与语言级 provider 共用元数据和执行底座，但作用域是工作区/项目，不强行套进“每语言一组”的数组里。
- `formatter`/`linter` 可以是外部工具角色，也可以是 `language-server` 声明的 feature；同一 feature 的不同来源由 resolver 统一选择。
- `knowledge` 与 Agent 工具严格分离：knowledge 只提供有来源、可引用的数据；工具由平台工具注册面或 MCP 提供。
- **只有 Feature 型 provider 走 §3.7 的 Feature Resolver。** `test`/`debug-adapter`/`debug-locator`/`knowledge` 与 `run`/`build`/`toolchain` 各有自己的解析路径：测试按语言+用户顺序，调试按 `DebugScenario`/目标类型，knowledge 按语言/显式选择，run 按模板 id，build 按工作区探测，toolchain 按 kind 与显式配置。它们共用公共元数据，但不伪装成 feature。

### 3.3.1 角色契约必须冻结的内容

W0 必须把下列形状写进共享类型与 ADR，W1 只实现这些已冻结的契约；任何角色都不得只停留在名字上：

```ts
interface ProviderCallContext {
  root: string
  languageId?: LanguageId
  providerId: ProviderId
  signal: AbortSignal
  log(level: 'debug' | 'info' | 'warn', message: string): void
}

interface NativeSemanticProvider extends FeatureProviderDescriptor {
  role: 'native-semantic'
  handle<K extends FeatureId>(
    feature: K, version: number, request: FeatureRequest<K>, ctx: ProviderCallContext,
  ): Promise<FeatureResponse<K>>
}

interface FormatterProvider extends FeatureProviderDescriptor {
  role: 'formatter'
  format(request: FormatRequest, ctx: ProviderCallContext): Promise<readonly TextEdit[]>
}

interface LinterProvider extends FeatureProviderDescriptor {
  role: 'linter'
  lint(request: LintRequest, ctx: ProviderCallContext): Promise<readonly ProviderDiagnostic[]>
  codeActions?(request: CodeActionRequest, ctx: ProviderCallContext): Promise<readonly CodeAction[]>
}

interface TestProvider extends RoleProviderDescriptor {
  role: 'test'
  discover(request: TestDiscoverRequest, ctx: ProviderCallContext): Promise<readonly TestItem[]>
  run(request: TestRunRequest, ctx: TestRunContext): Promise<TestRunResult> // 经 ExecutionPort 执行
}

interface DebugAdapterProvider extends RoleProviderDescriptor {
  role: 'debug-adapter'
  targetKinds: readonly DebugTargetKind[]
  configSchema?: string
  resolveAdapter(scenario: DebugScenario, ctx: ProviderCallContext): Promise<AdapterLaunchSpec | undefined>
}

interface DebugLocatorProvider extends RoleProviderDescriptor {
  role: 'debug-locator'
  locate(request: DebugLocateRequest, ctx: ProviderCallContext): Promise<readonly DebugScenario[]>
}

interface KnowledgeProvider extends RoleProviderDescriptor {
  role: 'knowledge'
  docs?(request: KnowledgeDocsRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]>
  context?(request: KnowledgeContextRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]>
}
```

- `run` / `build` / `toolchain` 继续沿用现有 run type/strategy/preparation、项目模型/classpath/compile、工具链解析的语义，但在 W0 冻结 v2 的角色接口（统一 `ProviderCallContext`、`ProviderId`、错误封装与解析路径）。原有业务语义不丢，旧注册面和旧字段不保留。
- 每个角色另配请求/响应/失败 DTO 和取消规则；`TestRunResult` 需覆盖队列/运行/通过/失败/跳过、位置、耗时、输出尾、取消与失败关联；`DebugScenario` 至少含 `id/label/languageId/targetKind/request(launch|attach)/adapter?/prelaunch?/target(不含程序特定类型信息)`；`TestRunContext` 提供 `ExecutionPort`，不得自己 spawn。
- 角色能力名（`capabilities`）由 W0 冻结，例如 debug adapter 的九项能力、test 的 `discover`/`run`/`rerunFailed`、knowledge 的 `docs`/`context`；UI 只按能力展示入口。
- W0 的交付物是一份**逐角色契约清单**：每个 role 的 TS 接口、请求/响应 DTO、错误码、取消/超时规则与解析路径都写进 shared 类型设计；上面的代码块和表格只是形状摘要，不能代替这份清单。

### 3.4 编辑器语言贡献

编辑器语言面不属于进程型 provider；它是一个按 `languageId` 寻址的客户端注册表：

```ts
interface EditorLanguageContribution {
  id: string
  languageId: LanguageId
  editing?: {
    lineComments?: readonly string[]
    blockComment?: { start: string; end: string }
    brackets?: readonly BracketRule[]
    autoCloseBefore?: string
    wordCharacters?: string
    tabSize?: number
    hardTabs?: boolean
    indent?: IndentRules
  }
  syntax?: {
    load(): Promise<EditorSyntaxSupport>   // CodeMirror LanguageSupport 或通用 tokenizer 适配
  }
  snippets?: readonly string[]             // 片段文件；作用域由 languageId 限定
  structure?: EditorStructureContribution  // 可选的本地大纲/折叠/选择/跳转兜底
  embedded?: EmbeddedLanguageContribution  // 可选的嵌套/注入语言支持
}
```

- 元数据是可被宿主与客户端共同读取的纯数据；语法加载器在客户端注册，只有打开对应语言文件时才加载。
- 没有语法贡献、没有语言包、加载失败或对应包被禁用时，编辑器回退普通文本，不阻塞打开文件。
- 嵌入语言由语言自己的语法贡献组合（CodeMirror 支持嵌套解析），核心不保存语言注入表。
- 所有现有高亮、本地结构、缩进/注释等知识都必须迁入语言包或独立语法包；`files` 不再保留语言静态表。
- snippets 用统一 JSON 格式与作用域解析；LSP 补全的 snippet 展开由编辑器 snippet 引擎承担，只有引擎可用时才声明 `snippetSupport`。

### 3.5 Feature Catalog

Feature 是语言能力的唯一名字，不再用固定 11 位能力数组。每项至少包含：

```ts
interface FeatureDefinition<Req, Res> {
  id: FeatureId
  version: number
  strategy: 'primary' | 'aggregate'  // 选择策略
  providerRoles: readonly ProviderRole[]  // 允许提供它的角色
  consumers: readonly ('editor' | 'navigation' | 'problems' | 'panel' | 'agent')[]
  cancellation: 'required' | 'optional'
  errorCodes: readonly string[]
  dedupe?: (items: Res) => readonly unknown[]
}
```

`Req`/`Res` 由共享层的 `FeatureMap` 在编译期绑定到 feature id；运行时边界使用同一目录配套的校验器，不能用 `any` 或只有名字没有 DTO。feature 的 `version` 进入 manifest 的 `FeatureRef`；破坏性语义变化发布新版本（或新 id），目录与 provider 版本不匹配时跳过该 provider 并给出可读原因。`FeatureCatalog` 本身有目录版本，由 `minPlatformVersion` 校验。

**v2.0 目录**：

| Feature | 策略 | 可由谁提供 | 编辑器/界面消费 |
| --- | --- | --- | --- |
| `definition` / `declaration` / `typeDefinition` / `implementation` / `references` | primary | `language-server`、`native-semantic` | 导航、位置列表 |
| `hover`、`completion`、`documentSymbols`、`workspaceSymbols`、`signatureHelp` | primary | `language-server`、`native-semantic` | 悬停卡、补全、轮廓、符号搜索、签名提示 |
| `rename` + 资源操作 | primary | `language-server`、`native-semantic` | 重命名预览、WorkspaceEdit 事务 |
| `formatting` / `rangeFormatting` | primary | `language-server`、`formatter` | 格式化动作、保存时格式化 |
| `codeActions` | aggregate | `language-server`、`linter`、`native-semantic` | 快速修复/重构菜单；带来源 |
| `diagnostics` | aggregate | `language-server`、`linter` | Problems、编辑器内联、来源筛选 |
| `documentHighlight`、`foldingRange`、`selectionRange` | primary | `language-server`、`native-semantic` | 高亮、折叠、扩展选择 |
| `semanticTokens` | primary | `language-server`、`native-semantic` | 语义高亮覆盖层（与语法高亮叠加） |
| `inlayHints` | primary | `language-server`、`native-semantic` | 行内提示（可开关） |
| 测试发现/运行/结果 | 专用 test 角色 | test provider | 测试树、结果面板、重跑/调试 |
| 调试 | 专用 debug 角色 | debug-adapter + debug-locator | 调试窗、断点、线程/变量 |

目录可继续加 feature（例如 call/type hierarchy、code lens、document links、linked editing、inline completion）；新增 feature 只需改共享目录、对应 provider 适配与通用 UI，不改语言注册表或任何具体语言分支。**feature 的语义/安全变化仍须 ADR。**

**默认策略口径**：`diagnostics`、`codeActions` 聚合；其余列出的导航/编辑/外观 feature 均单一主来源。聚合结果必须带 `providerId` 来源；按 feature 定义去重键（诊断默认按 provider/URI/range/code/message 精确重复去重，不能跨来源误删）。

### 3.6 Workspace Edit v2

重命名、代码动作、格式化和原生 provider 共用同一个事务模型：

- 支持文本编辑与资源操作：创建、改名、删除、移动；每个操作带工作区相对 URI。
- 应用前做文档版本和格式校验（可带 user confirmation）；冲突时整体拒绝并解释，不能留下半截编辑。
- 提供 `preview`（文件级 diff/受影响列表）、原子 `apply` 与 `revert`；编辑器/测试/Agent 都走同一个写入入口。
- 旧的“只接受普通文件 TextEdit、拒绝资源操作”限制删除。

### 3.7 解析、优先级与合并

每个 `(languageId, featureId, version)` 独立解析（只针对 Feature 型 provider；角色型 provider 走 §3.3 的专用解析器）：

1. 候选 = 注册且启用、声明该语言与 feature、运行时有效能力仍包含该 feature 的 provider。
2. 默认只考虑 `availability: auto`；`optIn` 被用户显式启用后加入。用户可为语言设置 provider 顺序；项目覆盖全局。
3. 排序：用户显式顺序 → `priority` 降序 → canonical `ProviderId` 升序。**不依赖模块加载顺序。**
4. `primary`：取第一个；`aggregate`：取全部候选并带来源合并。
5. 选中的 provider 启动后若握手结果缺少该能力，可在真正发请求前重算一次；**请求已经执行后失败，必须把错误归到该 provider，不静默切到下一个 provider。**
6. 多个 provider 并存不默认全量启动；只有被请求或被显式打开的能力才触发懒启动。

伪代码见 §附录 B。日志、设置、诊断、测试结果必须展示 `providerId`，让用户知道是谁提供了当前能力。

### 3.8 声明式 Manifest 与运行时注册

每个贡献 language/provider 的包（语言包、build 包、runtime 包都用同一规则）提供 `dsh-pack.json`（或 `package.json` 中 `dsh.pack` 指向的等价 manifest），至少包含：

```json
{
  "schemaVersion": 1,
  "minPlatformVersion": "2.0.0",
  "id": "python",
  "languages": [
    { "id": "python", "name": "Python", "extensions": [".py", ".pyi"] }
  ],
  "editor": [
    { "id": "python", "languageId": "python" }
  ],
  "providers": [
    {
      "id": "pyright", "role": "language-server", "scope": "language", "languages": ["python"],
      "features": [
        { "id": "definition", "version": 1 }, { "id": "hover", "version": 1 },
        { "id": "completion", "version": 1 }, { "id": "diagnostics", "version": 1 }
      ], "priority": 100,
      "settingsSchema": "settings/pyright.schema.json"
    },
    {
      "id": "ruff-format", "role": "formatter", "scope": "language", "languages": ["python"],
      "features": [
        { "id": "formatting", "version": 1 }, { "id": "rangeFormatting", "version": 1 }
      ]
    }
  ],
  "permissions": ["project.read", "process.exec"]
}
```

规则：

- 运行时注册的 language / editor / provider id 必须与 manifest 完全一致；任一侧发现缺少、重复、未知 feature/role、Schema 无效时，该侧激活失败并把可读错误暴露到插件状态，不能静默忽略。
- 宿主校验 language/provider 与 manifest；客户端校验 editor contribution 与 manifest。两侧状态都进入 provider/语言状态，不因客户端未加载而误报宿主失败。
- 宿主按 `schemaVersion`、`minPlatformVersion` 与每个 `FeatureRef.version` 做版本协商：未知/过高的 manifest 或 feature 版本快速失败（或该 provider 明确不可用）并说明原因；新增 feature 与可选字段通过能力发现向前兼容。
- manifest 是插件页、设置页、能力发现、工作区配置和测试校验的声明式事实来源；运行时实现仍通过 `ctx.effect` 注册并自动注销。
- provider 设置、诊断来源、日志与测试结果都使用 canonical `ProviderId`；显示名与本地化独立。
- manifest 列表里的 `id` 是包内 key；运行时 canonical id 是 `<pack id>#<id>`，例如 `python#pyright`。
- `permissions` 声明需要的能力类别；v2.0 最小词表为 `project.read`、`process.exec`、`external.read`、`network`。项目写入不授予直接文件权限，必须经 WorkspaceEdit 网关；产物安装由核心按声明规格执行。具体宿主 API 通过内核端口门控，v2.0 必须保证“内核管理的执行/安装/网络/文档访问”全部可审计；强沙箱另行推进。

| 权限 | 门控的宿主端口/动作 | 明确不包含 |
| --- | --- | --- |
| `project.read` | `WorkspaceReadPort`：列目录、读工作区文件、搜索项目事实 | 工作区外文件、写文件 |
| `process.exec` | `ExecutionPort.exec/start`：按声明的命令/工具链请求进程，由执行底座审批、记录、取消和回收 | 直接 `child_process`、绕过审批、任意长驻进程 |
| `external.read` | `ExternalReadPort`：读取工作区外的只读文档/源码，受可信根/许可清单约束 | 执行外部文件、写外部文件 |
| `network` | `NetworkPort`：provider 自己的 HTTP(S) 请求（如文档索引/包建议） | 子进程自带网络能力（v2.0 由后续进程隔离/系统策略控制；artifact 安装仍只走核心） |

---

## 4. 各能力面设计

### 4.1 编辑器语言面

- `dsh-ide-languages` 客户端提供 `EditorLanguageRegistry`；`dsh-ide-files` 只按当前 `languageId` 查询 contribution 并组合 CodeMirror 扩展。
- 现有 `languages.ts` 静态 `FACTORIES`、Java 本地兜底等语言知识全部搬出 `files`：
  - 属于 Python/Java/TS/Vue 的进各自语言包；
  - 其它只提供高亮的模式进一个不绑语言的 built-in syntax pack（同样走公开注册面）。
- CodeMirror 自带的缩进/折叠/补全/etc 只作为通用编辑器能力；语言特异的 metadata、语法和结构兜底必须来自 contribution。
- 打开文件、切换语言服务/禁用包、语法加载失败都要回退纯文本，并保留文件可编辑。

### 4.2 语义面与高级 LSP

- `LanguageServerProvider` 只负责定位和声明；LSP 会话由内核 LSP 引擎管理（进程/stdio 由执行服务提供），多 server 可并存。
- 增加所有 v2.0 feature 对应的 LSP 能力声明、客户端 capability、initialize 收窄、请求取消/超时和 DTO 映射：
  - formatting / rangeFormatting；codeActions（含 `apply` 到 WorkspaceEdit v2）；
  - signatureHelp；documentHighlight；semanticTokens；inlayHints；foldingRange；selectionRange；
  - rename 返回 WorkspaceEdit v2，可含资源操作；代码动作可返回 WorkspaceEdit。
- 编辑器侧由通用组件消费：格式化动作、保存时格式化、fix 菜单、签名提示、语义高亮层、行内提示、折叠/选择、诊断汇总。核心组件不得出现 `languageId === 'python'` 之类的分支。
- provider 声明支持什么，UI 只对有效能力展示入口；未声明/握手未给时不能伪造空结果或提供无效按钮。
- 复用已有语言服务中“适配器不自己 spawn、JSON-RPC 由核心管、失败带日志尾”的安全口径；v1 的固定 7 个失败码改为通用的 `{ providerId?, domain, code, message, logTail? }`，由各角色定义稳定 code。

### 4.3 执行面：运行、构建、工具链、格式化、Lint、测试、调试

- **执行底座**（`dsh-ide-runs`）保持并强化当前强项：解析工具链、产物安装与 pin 校验、进程组、stdio 桥、取消/超时、日志环形缓冲、失败分型、端口发现。所有 provider 的执行请求都经过 `ExecutionPort`。
- `run`：保留 RunContributor 的语义（run type、via、preparation、resolveArgv），但注册到 v2 provider 内核，使用 canonical id 与统一设置/健康模型；不再保留旧注册函数/字段兼容。启动前准备、失败窗口、日志和运行实例由核心统一编排。
- `build`/`toolchain`：保留项目模型、构建单元、classpath、编译、工具链解析的语义；同样共用 provider 元数据、设置与执行端口。
- **独立 formatter/linter**：作为语言级 provider 注册；通过执行底座运行外部命令（输入输出/配置协议由角色契约定义），不允许自己 spawn。结果进入 WorkspaceEdit / Diagnostics 管道；格式化目标按 feature resolver 选择。
- **test provider**：提供 `discover()`、`run()`、取消、结果事件与位置；运行可复用 run/execution 任务，结果进入通用测试面板并可交给 debug-locator 生成调试场景。
- **debug**：
  - 多 `debug-adapter` 并存，能力和可用性可查询；由显式配置/`DebugScenario` 选择，不按语言强绑一个。
  - `debug-locator` 从运行配置、构建任务或测试项生成 `DebugScenario`，核心解析出 adapter + launch/attach 参数；
  - DAP 会话支持 launch 与 attach，不再固定“仅 attach、无参数”；
  - 调试场景显式指定目标文件/语言，不依赖“从源码扩展名猜语言”的单一入口。
- 所有 provider 懒启动，空闲回收；多个 server 同时存在不能拖慢未使用的语言。

**`DebugScenario` 的契约边界**（W0 冻结详细字段）：场景包含 `id`、`label`、`languageId`、`targetKind`（`process` / `browser` / 扩展类型）、`request`（`launch` 或 `attach` 及其目标/参数/环境）、可选 `adapter`（显式 ProviderId）和可选 `prelaunch`（运行/构建/测试任务）。locator 的请求明确区分 `run-config` / `build-task` / `test-item`；核心对一个场景只选一个适配器，规则如下：

1. 场景显式给出 `adapter`：只使用该适配器（必须存在、启用、支持语言与目标类型）；不可用时直接报错，**不回退到别的适配器**。
2. 未给出 `adapter`：取支持该语言与目标类型的适配器，排除未显式启用的 `optIn`；按用户为该语言配置的顺序 → priority → canonical id 排序。若存在用户配置的默认适配器则取它；否则当只有一个 `auto` 候选时选它，多个候选时让用户明确选择并把选择写入该语言/目标的设置，不能任意挑选。
3. locator 返回多个场景时按同一顺序合并去重；用户可选择的场景列表是通用调试入口，不要求语言包写专属弹窗。
4. `prelaunch` 任务必须先按 run/build/test 的执行路径完成准备；准备失败不打开 DAP 会话。

### 4.4 设置 Schema

- 每个 provider（含 language-server、formatter、linter、test、debug-adapter、knowledge）可声明 JSON Schema 子集：`object/string/number/boolean/enum/array/default/description`。
- 设置服务按 provider 作用域合并：内置默认 → 用户全局 → 工作区项目；schema 负责默认值、校验和错误信息。设置页/项目设置由通用表单渲染，不在外壳手写语言分支。
- Schema、当前生效值、provider 状态和来源同源；语言包无 UI 代码也可获得完整设置页。
- 权限敏感字段（如密钥）不进入普通 schema，走平台 secret 机制。

### 4.5 文档与 Agent 上下文

- `knowledge` provider 可选实现：
  - 文档源/包索引（类似文档包扫描与索引，返回可引用条目）；
  - 结构化上下文（源码位置、命令、测试/构建入口、文档摘要）；
  - 包建议/查询接口。
- 每个条目必须带 `providerId`、来源（workspace/文件/外部 URL）、语言/范围和时间戳；Agent 平台按需取用并保留引用，内核不拼接自然语言 prompt。
- MCP 与 Agent 工具仍由 DSH 平台注册面管理，默认不因安装语言包自动获得工具权限。
- v1 的只读外部文档 `sourceRoots` 能力保留为 LSP 语义 provider 的细节；knowledge 解决“主动知识/上下文”，两者不混。

---

## 5. 工作包与实施顺序

内部可并行，但发布只有一次 v2 切换，不留两套产品面。工作包按依赖推进：

| 工作包 | 内容 | 依赖 | 退出标准 |
| --- | --- | --- | --- |
| **W0 规范固化** | 把本方案决策写成 ADR（暂定 ADR-0035）；冻结全部角色契约与 DTO（含 `DebugScenario`、test/knowledge、run/build/toolchain）、feature 目录 v1 与版本、provider/manifest/设置 Schema、权限→宿主 API 矩阵、删除清单；冻结 v1 新能力 | — | ADR、全部契约/DTO 与 Schema 评审通过；后续工作包只实现已冻结形状，不再边写边改契约 |
| **W1 内核与假 provider** | 新基础包 `dsh-ide-languages` 并接入基础组合包；shared 纯契约；注册表、Feature 与角色解析器、Feature Gateway、manifest 校验、版本协商、权限门控与宿主端口、统一错误封装；Fake Provider Harness | W0 | 假 provider 能注册全部角色并通过各自解析器、健康/状态、冲突/合并、权限/版本拒绝测试；内核不依赖任何语言或编辑器 UI；完整 Fake Language 端到端在各 face 工作包完成后补齐 |
| **W2 编辑器语言面** | `EditorLanguageRegistry`、CodeMirror 消费层；编辑元数据、语法加载、snippets、结构兜底、嵌入语言；先行迁移 Python 的编辑器贡献（语法/元数据/片段，不含其 LSP/运行/调试） | W1 | 假语法包与 Python 在无 LSP 时也能高亮/缩进/片段/大纲兜底；关闭/缺少语言包回退纯文本；新消费路径中不含任何按语言分支（尚未迁移语言的静态表留给 W5/W7 删除） |
| **W3 语义面与高级 LSP** | 多语言服务器解析；LSP 引擎能力扩展与通用 UI：formatting、rangeFormatting、codeActions、signatureHelp、semanticTokens、inlayHints、documentHighlight、folding/selection、WorkspaceEdit v2；来源/错误/取消 | W1（与 W2 可并行） | 每个 v2.0 semantic feature 都有假 LSP 端到端验收，并至少有一个真实 provider 验证；同语言两台 server 可按用户顺序/opt-in 路由并显示来源；资源操作可预览、应用、回滚 |
| **W4 执行 provider 扩展** | run/build/toolchain 的 v2 角色注册/解析适配层；external formatter/linter、test provider、多 DAP 与 debug locator、设置 Schema 与通用表单；全部接执行底座 | W1、W3 | run/build/toolchain 假 provider 通过注册/解析/执行测试；真实外部格式化/检查/测试/调试各一条闭环；多调试适配器选择；保存时格式化、诊断合并与设置校验通过 |
| **W5 内置语言迁移** | Python 其余面（LSP/运行/调试）与 TypeScript/Node、Vue、Java + Maven/Gradle 改为 v2 provider；继续迁出剩余静态语法和 Java 本地兜底 | W2、W3、W4 | 现有能力等价或增强；所有登记贡献来自 manifest/provider；内置语言包只做接线/业务实现/回归，不再占新契约或解析器 |
| **W6 知识与生态面** | knowledge provider 与文档/上下文接入；Agent 集成；第三方接入的发现/展示/权限说明与接入体验（权限执行与版本校验已在 W1 完成） | W1；可与 W4/W5 并行 | Agent 能读取至少一种语言的结构化知识并带来源；第三方包在 W1 的权限/版本门控下按 manifest 接入，并在插件页展示权限/来源 |
| **W7 切换与发布** | 删除 v1：旧注册面、端点、冻结清单、单一 service/debug 约束、旧字段与静态表；旧语言包与守卫测试同步替换；更新文档/README/CONTRIBUTING/changeset；真实 DSH 验收 | W5、W6 | 全仓无 v1 注册面引用；全量守卫与真实 DSH 冒烟通过；v2 文档与迁移说明成为唯一入口；无兼容 shim |

### 5.1 第一批可直接拆票的切片

1. **W0-01** ADR-0035 + 全部角色契约/DTO + manifest/feature/权限矩阵冻结。
2. **W1-01** shared：manifest、LanguageDescriptor、Provider 类型、FeatureCatalog v1、WorkspaceEdit v2 与纯校验。
3. **W1-02** `dsh-ide-languages` 基础包 + host 注册表 + Feature/角色解析器 + 生命周期/健康模型 + 权限/版本门控。
4. **W1-03** 客户端 `EditorLanguageRegistry` + 假 provider 测试工具。
5. **W1-04** Fake Provider Harness + 通用语言中立性守卫（先红后绿）。
6. **W2-01** `files` 消费编辑器语言贡献、纯文本回退、snippets 引擎，并迁移 Python 编辑器贡献。
7. **W3-01** Feature Gateway + LSP 会话能力扩展与通用 UI 槽位；后续按 feature 逐项接 UI。

### 5.2 切换时已删除的东西（W7 已执行）

- `LanguageRegistration` 的单体 `service`/`debug`/`lsp`/`anchors` 形状与 `LanguageServiceDefinition` 的 v1 形状；
- `serviceByLanguage`、`debugByLanguage` 的一对一限制及依赖它们的旧端点；
- 固定 11 能力位、18 端点、10 编辑器能力位、7 个语言服务失败码的冻结清单与守卫；
- `files` 的静态 `FACTORIES`/本地语言专用语法表、Java 兼容桥和只服务旧形状的测试；
- 旧 `installPlan`、旧运行锚点字段、旧项目配置手写页面等兼容层。

以上删除已在 W7 一次性执行：仓库里不再存在这些 v1 形状，新代码只走 v2 注册面，不提供兼容桥。

Python 的编辑器语言贡献由 W2 迁移，其余 LSP / run / toolchain / debug provider 由 W5 迁移，均已完成并只走 v2 注册面。

---

## 6. 验收与守卫

### 6.1 必须建立的测试层

1. **契约单测**：manifest/Schema 校验、ProviderId/语言冲突、feature 默认策略、纯函数去重、WorkspaceEdit 冲突与回滚。
2. **假 provider 端到端**：沿用现有“假 LSP + 真实管理器/真实 UI 投影”的正确性，不 mock 内核内部；要求一次注册就获得编辑器、会话、Problems、测试、调试、知识与设置入口。
3. **语言中立性守卫**：内核、编辑器消费层、任务/调试调度层不得出现具体语言名、扩展名、`languageId === ...` 分支或语言专属配置；内置语言走与外部包相同注册 API。
4. **Provider 解析矩阵**：primary/aggregate、auto/optIn、用户顺序/优先级、运行能力收窄、能力缺失重选一次、请求失败不静默换源。
5. **UI 行为测试**：snippet 展开、格式化/保存时格式化、代码动作应用与回滚、语义高亮叠加、inlay 开关、诊断来源筛选、测试结果与调试入口。
6. **真实语言冒烟**：至少覆盖 Python（LSP + formatter/linter + 测试/调试）、TypeScript 或 Vue（多语言/服务多语言）、Java（多 server/build + debug）；真实 server 和环境门控测试必须有执行记录，SKIP 不算 PASS。
7. **切换守卫**：v2 完成时全仓不能残留 v1 注册函数、旧端点或旧静态表；新增包不能用旧入口绕过。
8. **性能/生命周期**：不请求不启动；空闲回收；同语言多个 provider 不全部常驻；关闭/崩溃只影响对应 provider，并可回退/报错。

### 6.2 最终完成标准（Release Gate）

- [ ] 第 1.1 节 10 项能力全部有真实 UI/执行链和验收证据。
- [ ] Fake Language 只注册即获得所有 provider 角色和 feature；没有为核心加任何语言分支。
- [ ] Python、TypeScript/Vue、Java 与 Maven/Gradle 全部迁移到 v2 注册面，原有能力不回归。
- [ ] 至少验证一个“同语言多提供者”的真实场景（多 LSP 或 LSP + formatter/linter）和一个外部工具提供者。
- [ ] 至少验证一个从任务/测试生成调试场景的真实 debug-locator 场景。
- [ ] 设置 Schema 自动渲染和校验在真实 provider 上生效。
- [ ] provider 包 manifest 与运行时注册对账；权限/版本来回测试通过。
- [ ] v1 注册面/端点/静态表已删除，文档改为 v2 入口，全量根守卫与真实 DSH 冒烟通过。
- [ ] 所有未验证的平台/GUI/真实工具项在发布说明中列明。

---

## 7. 风险与缓解

| 风险 | 后果 | 缓解 |
| --- | --- | --- |
| 一次重构范围过大 | 长期停在半迁移态 | 先 W0/W1 做内核与 fake provider；W2/W3 可并行；W7 才允许删旧面；产品只发布一次切换 |
| 抽象过度、接口万能化 | provider 实现复杂、测试难 | 共用内核元数据/解析/执行基础，但每个 role 用强类型小契约；feature 有明确策略和 DTO |
| 多提供者冲突 | 重复诊断、抢跳转、难以排查 | 先定 feature 策略与选定规则；所有结果带 providerId/来源；用户可排序/禁用；失败不静默换源 |
| 编辑器与语法插件难加载 | 包缺失/加载失败导致白屏或没有高亮 | 客户端懒加载、纯文本兜底、注册与 load 分离；内置语法也走注册面做验证 |
| 安全边界被绕过 | provider 任意执行命令/安装/写盘 | 执行、产物、网络、文档读取统一宿主端口与 manifest 权限；核心拥有审批和日志；v2 不宣称 JS 强沙箱，后续独立加强 |
| 旧冻结测试大量被删 | 失去回归护栏 | 先建立 v2 契约测试、fake provider、解析矩阵、中立性守卫与真实 E2E，再删旧测试；四类守卫不得缺 |
| 多 server 资源消耗 | 启动慢、内存高 | 懒启动、按 feature 触发、空闲回收、默认只启动被选 provider；性能测试纳入 W7 |
| 设置/知识数据来自不可信 provider | 错误配置、污染 Agent 上下文 | schema 校验、providerId/来源展示、项目覆盖层级；知识条目带来源与范围，不直接当系统指令 |
| 工作包并行冲突 | 共享内核/blocks 文件争用 | W0 先冻结接口与所有权；shared/languages/runs/files/workbench 分 scope；接口变更由内核 owner 审核 |

---

## 8. 实施前需要固化的事项

本方案已经确定方向和职责；开始 W1 前，应把以下内容写成 ADR（暂定 ADR-0035）并锁定，不再边写边改：

1. `LanguageDescriptor`、`ProviderDescriptor`、`ProviderId` 规范与 manifest schema v1；
2. Feature Catalog v1 清单及 primary/aggregate 策略；
3. Provider Resolver 的排序/opt-in/能力收窄/失败语义；
4. WorkspaceEdit v2 的资源操作与事务边界；
5. `ExecutionPort` 的职责与权限门控（哪些能力由内核、哪些由执行底座提供）；
6. Knowledge Provider DTO、来源/权限和 Agent 接入边界；
7. v1 删除清单与 v2 发布门禁（本方案 §5.2、§6.2）。

---

## 附录 A：Provider 解析伪代码

```ts
function resolveFeature(featureId: FeatureId, version: number, languageId: LanguageId, w: Workspace) {
  const def = FEATURES[featureId][version]
  const candidates = providers
    .filter((p) => 'features' in p && p.scope === 'language')
    .filter((p) => p.enabled(w) && p.languages?.includes(languageId))
    .filter((p) => p.effectiveFeatures(w).some((f) => f.id === featureId && f.version === version))
    .filter((p) => p.availability === 'auto' || userEnabled(p, languageId, w))

  const ordered = candidates.sort((a, b) =>
    orderOfUser(a, languageId, w) - orderOfUser(b, languageId, w)
    || b.priority - a.priority
    || a.id.localeCompare(b.id))

  return def.strategy === 'aggregate' ? ordered : ordered.slice(0, 1)
}
```

## 附录 B：v2 实施顺序简表

```text
W0 规范固化
   └─ W1 内核 + Fake Provider
         ├─ W2 编辑器语言面 ─────────────────┐
         ├─ W3 语义面 / 高级 LSP → W4 ───────┼─→ W5 内置语言迁移 ─┐
         └─ W6 知识 / 生态（可与 W4/W5 并行）─────────────────────┴─→ W7 删除 v1 + 验收发布
```

只有 W7 完成后才会出现 v2 发布；中间阶段不得把未完成的新面以“兼容模式”暴露成两套可并行的正式入口。
