# v2 LSP 语义引擎（W3）

`src/host/lsp/**` 实现 Language Platform v2 的语言服务网关：`LanguageServerEngine` 实现内核的
`LanguageServerGatewayHandler`，按 `(providerId, root, languageId?)` 管理 `LspSession`（进程、
JSON-RPC 2.0 over stdio、initialize 握手、文档同步、请求取消/超时、诊断缓存）。生产代码不
`spawn`：进程只经注入的 `ExecutionPort.start` 启动，文档只经 `LspDocumentSource` 读取。

WorkspaceEdit 事务网关在相邻的 [`../workspace-edit-gateway.ts`](../workspace-edit-gateway.ts)。

## 入口

```ts
import {
  LanguageServerEngine, LspSession, attachLspEngine,
  // 纯函数
  convertFeatureResult, convertLocations, convertWorkspaceEdit, buildFeatureParams,
  effectiveFeaturesFromServer, diagnosticsSupportMode, FEATURE_LSP_METHODS,
  LspFrameParser, JsonRpcConnection, encodeLspFrame,
} from './host/lsp/index.js'
```

| 文件 | 职责 |
| --- | --- |
| `protocol.ts` | `Content-Length`（UTF-8 字节）增量分帧、坏帧恢复、JSON-RPC 2.0 双向通道、取消/超时清理 |
| `capabilities.ts` | 26 个 feature ↔ 服务端 capability 字段 / LSP 方法；客户端能力与 initialize 参数；能力收窄 |
| `uri.ts` | 工作区相对 URI ↔ LSP `file://` URI 的边界映射 |
| `settings.ts` | `workspace/configuration` 的 section 取值 |
| `params.ts` | feature 请求 → LSP 请求参数（枚举编号、FormattingOptions、codeAction context 等） |
| `convert.ts` | LSP 结果 → shared DTO 的纯转换（全部 26 个 feature + 诊断） |
| `session.ts` | 单会话：`resolveServer` → `ExecutionPort.start` → `initialize` → 请求/文档同步/诊断/退出清理 |
| `engine.ts` | 会话注册表、懒启动、能力回调、会话 / 失败 / 日志查询、`disposeProvider` / `disposeAll` / `sessionStatus(es)`、`attachLspEngine` |

## 引擎用法

```ts
const engine = new LanguageServerEngine({
  execution,                         // ExecutionPort（唯一进程入口）
  documents,                         // { readFile(uri), versionOf?(uri) }；缺省按空文本 didOpen
  snippetSupport: false,             // 只有 true 才在 initialize 声明 snippetSupport
  onCapabilities(providerId, effective, serverCapabilities) { /* 握手成功回调 */ },
  platform: process.platform,
  env: process.env,
  settingsFor: async (provider, root) => platform.settingsOf(provider.id, root).value, // 进 resolveServer 的 context.settings（按会话 root 取 project 层）
  requestTimeoutMs: 30_000,
  initializeTimeoutMs: 120_000,
  idleTimeoutMs: undefined,
})
const platform = new LanguagePlatform({ ports, languageServerHandler: engine })
```

- **懒启动**：只有内核把某 provider 的 feature 请求送进 `engine.request(...)` 才 `resolveServer`
  → `execution.start` → `initialize`。未请求的 provider 不占进程。
- **握手共享**：同一会话上的并发请求共享同一个 `start()` Promise/`initialize`；`start()` 幂等。
- **启动失败自愈**：进程已拉起、但 `initialize` 握手失败（如超时 / 协议错误 / 握手期间退出）后，
  若 provider 实现 `recoverStartupFailure(context)`，引擎主动调用它一次（即使发起请求的调用方已因
  自身 10s 超时取消，也在后台完成清理）。返回 `true` 时已收掉失败会话，并在同一工作区后台重新
  `resolveServer` 启动一次（并发等待者共享这一次启动；没有等待者时也会主动重起以恢复状态条，成功后
  清掉失败记录）。自愈成功后的重试不再触发新的自愈，若重试仍失败则记录失败、等下一次请求再试，
  不形成清理/拉起循环。返回 `false`、抛错、取消、卸载或会话销毁时保留原始启动失败。
  `resolveServer` / 安装 / 进程未启动的失败不调用钩子。
- **能力收窄**：握手后 `effectiveFeatures = provider.features ∩ 服务端 initialize.capabilities`
  （保持声明顺序/版本），经 `onCapabilities` 上报；内核随后把服务端不支持的 feature 从解析结果
  排除，不会伪造空结果。`request` 的 feature 若不在声明内（不启动进程）或握手后不在有效集内
  （此时已上报收窄），抛 `ProviderError { domain:'lsp', code:'unsupported', providerId }`；
  `version` 与 `provider.features` 声明不一致抛 `code:'invalid-request'`。
- **`attachLspEngine(platform, options)`**：构造引擎并把 `onCapabilities` 接到
  `platform.reportProviderHealth(providerId, { healthy: true, effectiveFeatures: effective })`，
  再 `platform.setLanguageServerHandler(engine)`；返回引擎。握手/启动失败**不**上报不健康——
  引擎已清掉失败会话并抛带 `providerId` 的错误，下一次请求会重新尝试（不永久拉黑 provider）。
- **管理方法**（测试/宿主接线）：
  - `disposeProvider(providerId, root?) → Promise<number>`：关闭 stdin、`cancel()` 进程、结算 pending、
    清诊断缓存并移出注册表（可按 root 过滤）；返回销毁的会话数。
  - `disposeAll() → Promise<void>`：关闭全部会话并结束引擎生命周期（之后未完成的启动 / 自愈不再拉起新会话）。
  - `sessionStatus(providerId, root?) → { state, pid?, effectiveFeatures, serverCapabilities?, … } | undefined`：
    无匹配会话返回 `undefined`；同一 provider 多会话时返回最后创建的那个。
  - `sessionStatuses(providerId?, root?) → LspSessionStatus[]`：列出全部存活 / 进行中的会话快照（多根各一条；
    按创建顺序），可选按 provider / root 过滤。
  - `recentFailure(providerId, root?)` / `recentFailures(providerId?)`：每 `(providerId, root)` 的最近失败
    （`code/message/logTail/domain/languageId/root/at`）；会话退出 / 失败 / dispose 后仍可查，成功重新 ready
    或 `clearFailure(providerId?, root?)` 后清除（返回清除条数）。`disposeProvider` 只关会话，不清失败。
  - `logsOf(providerId, root?) → string[]`：日志环最近行（旧 → 新）；每 `(providerId, root)` 最多 200 行
    （`LSP_ENGINE_LOG_LIMIT`）、单行最长 2000 字符（`LSP_ENGINE_LOG_LINE_LIMIT`）。引擎包装传给 session /
    `resolveServer` 的 `ctx.log`（保留原调用并写入环），因此 stderr 的 `[lsp:…] stderr: …` 也可查；dispose /
    失败后保留，新会话续写同一个环。失败概要也会写入环。
- **空闲回收**：`idleTimeoutMs`（≥0）在最后一个在飞请求完成 N ms 后自动销毁会话；定时器 `unref`。
  下一次请求重新懒启动。
- **显式生命周期**（面板 / Agent 的启动、重启、停止共用）：
  - `startProvider(provider, { root, languageId?, log? })`：清除该根的“用户已停止”标记并立即启动 /
    复用会话，等待握手完成后返回；失败会写入最近失败并向调用方抛错。与懒启动共用并发握手、
    取消与一次性自愈语义。
  - `suspendProvider(providerId, root)` / `clearSuspension(providerId, root?)` /
    `isProviderSuspended(providerId, root)`：用户主动停止的根不会再被 feature 请求懒启动
    （`openEntry` 兜底拒绝；kernel 解析还会通过 `isProviderSuspended` 直接排除该 provider），
    直到显式 `startProvider` / `clearSuspension`。它与空闲回收不同：空闲回收后请求仍可懒启动。
  - `knownRootsOf(providerId)`：出现过会话 / 失败 / 被主动停止的根；`restart` 不带 root 时据此
    重建全部已知根，而不是只释放会话。`disposeProvider` 仍只负责关闭会话并保留失败记录。

### 错误归一（全部为 `ProviderError`，`domain: 'lsp'`，带 `providerId`）

| 场景 | code |
| --- | --- |
| `resolveServer` 返回 `undefined` | `not-installed` |
| `resolveServer` 抛错 / `execution.start` 失败 / 无效启动规格 | `provider-failed`（若抛的是已有 `ProviderError` 则保留其 domain/code，只补 `providerId`） |
| `launchSpec.transport` 不是 `'stdio'` | `unsupported` |
| provider 未声明该 feature / 握手后服务端缺该能力 | `unsupported` |
| 请求形状非法 / 版本与声明不一致 | `invalid-request` |
| 响应无法映射或未过 shared `validateFeatureResponse` | `invalid-response` |
| 调用方 signal 中止 / `$/cancelRequest` 后服务端回 -32800 | `cancelled` |
| 引擎 `requestTimeoutMs`（普通请求）或 `initializeTimeoutMs`（启动握手）兜底超时 | `timeout`（`logTail` 可能带 stderr 尾） |
| 请求在飞时进程退出/崩溃、或会话已销毁 | `provider-exited` |
| 服务端 JSON-RPC 错误（除 -32601 → `unsupported`、-32800 → `cancelled`、-32600/-32602 → `invalid-request`） | `provider-failed` |
| 文档源读取抛错 / 读取不到 | `document-failed` / `document-not-found` |

内核 `failureOf` 保留 `ProviderError.failure` 的 domain/code/providerId；同一请求失败后不静默换源。

## 会话生命周期

1. 取宿主设置：`options.settingsFor(provider)` → 作为 `resolveServer` 上下文的 `settings`。
2. `provider.resolveServer({ root, languageId?, providerId, signal, log, platform, env, settings })`。
3. `execution.start({ providerId, command, args, cwd: launch.cwd ?? rootPath, env: process.env+options.env+launch.env, purpose:'language-server' })`。
4. stdout 帧 → `JsonRpcConnection.dispatch`；stdin 帧由写队列串行写入；stderr 进日志尾（最多 20 行）。
5. 发 `initialize`（参数含 `rootUri`/`rootPath`/`workspaceFolders`/客户端能力/`initializationOptions`；按 `initializeTimeoutMs` 单独计时）
   → 收 `capabilities` → 计算有效能力 → 发 `initialized` → 触发 `onCapabilities` → state `ready`。
6. 进程退出/崩溃：`connection.close` 把所有 pending 以 `exited` 结算（请求侧归一为 `provider-exited`），
   清空文档/诊断/拉取缓存，通知引擎移除会话；下一次请求新建会话（重新 `resolveServer` 并拉起进程）。
7. `dispose*`：标记停止、`abort` 进行中的握手、关连接、`handle.close()`（关 stdin）→ `handle.cancel()`
   （杀进程）→ 最多等 500ms 退出，清缓存并通知引擎。可重复调用。

握手失败时同样 `teardown` 并抛错；会话作废，下一次请求新建会话重试。

## Feature 映射（26 个）

`effective = provider.features ∩ 服务端 capabilities`：字段存在且不是 `undefined/null/false`
（boolean 或 options 对象）即支持。`declaration` / `implementation` 不做 definition 回退。

| feature | 服务端能力字段 | LSP 方法 |
| --- | --- | --- |
| definition | `definitionProvider` | `textDocument/definition` |
| declaration | `declarationProvider` | `textDocument/declaration` |
| typeDefinition | `typeDefinitionProvider` | `textDocument/typeDefinition` |
| implementation | `implementationProvider` | `textDocument/implementation` |
| references | `referencesProvider` | `textDocument/references`（`context.includeDeclaration` 默认 true） |
| hover | `hoverProvider` | `textDocument/hover` |
| completion | `completionProvider` | `textDocument/completion` |
| documentSymbols | `documentSymbolProvider` | `textDocument/documentSymbol` |
| workspaceSymbols | `workspaceSymbolProvider` | `workspace/symbol` |
| signatureHelp | `signatureHelpProvider` | `textDocument/signatureHelp` |
| rename | `renameProvider` | `textDocument/rename` |
| formatting | `documentFormattingProvider` | `textDocument/formatting` |
| rangeFormatting | `documentRangeFormattingProvider` | `textDocument/rangeFormatting` |
| codeActions | `codeActionProvider` | `textDocument/codeAction` |
| diagnostics | `diagnosticProvider`（pull）或 publishDiagnostics 监听（push） | `textDocument/diagnostic`（仅 pull） |
| documentHighlight | `documentHighlightProvider` | `textDocument/documentHighlight` |
| foldingRange | `foldingRangeProvider` | `textDocument/foldingRange` |
| selectionRange | `selectionRangeProvider` | `textDocument/selectionRange` |
| semanticTokens | `semanticTokensProvider` | `textDocument/semanticTokens/full` |
| inlayHints | `inlayHintProvider` | `textDocument/inlayHint` |
| callHierarchyPrepare | `callHierarchyProvider` | `textDocument/prepareCallHierarchy` |
| callHierarchyIncomingCalls | `callHierarchyProvider` | `callHierarchy/incomingCalls` |
| callHierarchyOutgoingCalls | `callHierarchyProvider` | `callHierarchy/outgoingCalls` |
| typeHierarchyPrepare | `typeHierarchyProvider` | `textDocument/prepareTypeHierarchy` |
| typeHierarchySupertypes | `typeHierarchyProvider` | `typeHierarchy/supertypes` |
| typeHierarchySubtypes | `typeHierarchyProvider` | `typeHierarchy/subtypes` |

调用层次 / 类型层次的 3 个 feature 各共用 `callHierarchyProvider` / `typeHierarchyProvider`
能力位；provider 声明 ∩ 握手仍按 feature 逐项收窄（只声明 prepare 就不会出现 incoming 等）。

结果转换在 `convert.ts`：每个 feature 都有独立纯函数并由 `convertFeatureResult` 分派；转换后
会话再跑 shared `validateFeatureResponse` 自检。顶层形状非法 → `LspConversionError` →
`invalid-response`；列表里的坏条目按 v1 经验丢弃，但格式化与 WorkspaceEdit 只要有一条非法
文本编辑就整体拒绝。

重点归一：

- **Location**：`Location | Location[] | LocationLink[]` → `Location[]`；LocationLink 取
  `targetSelectionRange`（缺失时退回 `targetRange`）。
- **hover**：`MarkupContent | string | MarkedString | MarkedString[]` → `Hover | null`（数组按空行拼接）。
- **completion**：`CompletionItem[] | CompletionList | null` → `CompletionList`；kind 1..25 →
  小写字符串（未知数字 `kind-<n>`）；`insertTextFormat` 2 → `'snippet'`、1 → `'plainText'`；
  `textEdit`（含 InsertReplaceEdit，优先 replace 区间）/ `additionalTextEdits` / `command` /
  `filterText` / `sortText` / `data` 保留。
- **documentSymbols**：带 `children` 的 `DocumentSymbol[]` 与拍平的 `SymbolInformation[]` 都接受；
  数字 SymbolKind 1..26 → 可读字符串（`class` / `method` / …）；SymbolInformation 的
  `containerName` 放进 `detail`。
- **workspaceSymbols**：`WorkspaceSymbol[]` / `SymbolInformation[]` 归一；3.17 无 range 的
  `location: { uri }` 因无导航区间被跳过。
- **rename**：LSP `WorkspaceEdit` → shared WorkspaceEdit v2：`documentChanges` 优先于 `changes`；
  `TextDocumentEdit` 合并成 `changes[]`（保留首个 version），`CreateFile` / `RenameFile` /
  `DeleteFile` → `resourceOperations`（另接受非标准 `MoveFile`（kind `'move'`）→ `move`）；
  URI 归一为工作区相对路径。
- **formatting / rangeFormatting**：TextEdit[]；options 原样带 `tabSize` / `insertSpaces` /
  `trimTrailingWhitespace` / `insertFinalNewline` / `trimFinalNewlines`。
- **codeActions**：`CodeAction | Command` 混合数组归一成 shared `CodeAction[]`；裸 LSP Command
  → `{ title, command: { title, command, arguments? } }`；CodeAction 的 `edit` 走
  `convertWorkspaceEdit`（含资源操作）、`diagnostics` 用请求文档 URI 转 ProviderDiagnostic；
  `kind` / `only` / `triggerKind`（invoked=1、automatic=2）随请求发送。
- **diagnostics**：severity 1..4 → `error` / `warning` / `information` / `hint`（缺失/越界按
  `error`）；`code` 保留 string|number；`source`、`relatedInformation`（URI 归一）、`tags`
  （1→unnecessary、2→deprecated）保留。
- **documentHighlight**：kind 1/2/3 → `text` / `read` / `write`。
- **foldingRange**：`startLine` / `endLine`（0-based）；kind 只保留 `comment` / `imports` / `region`。
- **selectionRange**：位置顺序保持；`parent` 链递归转嵌套 `SelectionRange`（深度上限 128）。
- **semanticTokens**：`data` 必须全为有限数字；`resultId` 保留（仅 full，无 range/delta）。
- **inlayHints**：`label` 支持字符串或 `InlayHintLabelPart[]`；kind 1/2 → `type` / `parameter`；
  `tooltip` / `paddingLeft` / `paddingRight` 保留（不做 resolve）。
- **callHierarchy / typeHierarchy**：prepare 返回 `CallHierarchyItem[]` / `TypeHierarchyItem[]`；
  `kind` 数字 1..26 → 可读字符串（缺失 → `unknown`，未知数字 `kind-<n>`）；URI 经 `fromLspUri`
  归一为工作区相对路径（root 外 / 非 file URI 原样保留）；`detail` / `data` 原样保留；
  `selectionRange` 缺失/非法退回 `range`；缺 name/kind/uri/range 的坏条目丢弃。
  incoming / outgoing 的 `from` / `to` 按同一规则归一，`fromRanges` 逐项过滤非法 range，
  缺 item 或 `fromRanges` 不是数组的坏条目整条丢弃。把条目回传给
  `incomingCalls` / `outgoingCalls` / `supertypes` / `subtypes` 时，`hierarchyItemToLsp`
  经 `toLspUri` 还原 `file://` URI、经 `symbolKindToLsp` 还原数字 kind，并带回 `detail` / `data`；
  kind 无法还原 → 会话归一为可读 `invalid-request`（不发请求）。prepare 条目与结果条目的
  URI 记入会话外部文档许可清单。

### 客户端能力

`buildClientCapabilities(snippetSupport)` 只声明已实现的能力：workspace configuration /
workspaceFolders / documentChanges+资源操作（`applyEdit: false`）；textDocument 的同步、诊断
related/tags、completion（`snippetSupport` 仅由构造选项决定）、hover、signatureHelp、
导航 linkSupport:false、documentSymbol 层级、codeAction literal、formatting/rangeFormatting、
rename、callHierarchy/typeHierarchy（`dynamicRegistration: false`）、documentHighlight、
foldingRange、selectionRange、semanticTokens full、inlayHint、
`general.positionEncodings: ['utf-16']`。

## 文档同步

- 请求带 `uri` 的 feature 前同步：首次 `textDocument/didOpen`（`languageId` 为
  `launch.languageIdMap[languageId] ?? languageId`，`version` 取 `documents.versionOf(uri)` 或 1）；
  之后内容变化发 `textDocument/didChange` 全量（`contentChanges: [{ text }]`，version 取外部版本
  或严格递增）。内容未变不发通知。
- 没有 `documents` 源：首次按空文本 `didOpen`（不报错）。
- 有 `documents` 源但 `readFile` 返回 `undefined`：若文档已打开先发 `didClose` 并清该 URI 的
  push/pull 诊断缓存，然后抛 `document-not-found`（不向服务端发送假内容）。
- `readFile` 抛错 → `document-failed`。
- `versionOf` 抛错按未提供处理（内部递增）。
- `workspaceSymbols` 无文档，不做同步。

## 诊断：pull 与 push

- 握手有 `diagnosticProvider` → **pull**：`textDocument/diagnostic`（`{ textDocument }`）返回
  `full` 时转换并记入 pull 缓存；返回 `unchanged` 时回退到 pull 缓存 → push 缓存 → `[]`。
  响应非法 → `invalid-response`。
- 握手无 `diagnosticProvider` 但会话监听 `textDocument/publishDiagnostics` → **push**：每次
  通知按 URI 整体替换缓存（空数组清空）；`diagnostics` 请求返回该 URI 的缓存（没有缓存给 `[]`，
  不是 unsupported）。参数/`diagnostics` 数组非法则忽略该通知，保留旧缓存。
- 纯函数 `diagnosticsSupportMode(caps, publishDiagnosticsEnabled)` 返回 `'pull' | 'push' | 'unsupported'`；
  引擎会话恒启用 publish 监听，因此 'unsupported' 只有在（未来的）非监听配置下才会出现。
- 同时收到 push 与 pull：pull 模式请求以 pull 结果为准，push 缓存仍独立保存（`unchanged` 回退用）。
- push-only 服务端没有可等待的 pull 响应：若文档刚 `didOpen` 且服务端还没发 `publishDiagnostics`，
  第一次 `diagnostics` 请求可能返回空缓存（真实客户端应监听 publish 通知；本引擎的
  `diagnostics` feature 对 push-only server 是缓存快照）。测试里先发一次会等待服务端响应的请求
  （如 hover）再取诊断。
- 会话退出/销毁时清空全部诊断缓存。
- URI：`publishDiagnostics` 的 server URI 与响应里 related/资源操作 URI 都经 `fromLspUri` 归一
  （root 下的 `file://` → 工作区相对路径；root 外/非 file scheme 原样保留）。

## 取消与超时

- 每次普通请求传入 `ctx.signal` 与引擎 `requestTimeoutMs`（默认 30000ms；≤0 或 Infinity 关闭）；
  `initialize` 使用独立的 `initializeTimeoutMs`（默认 120000ms），给首次导入 / 恢复工作区留出时间。
- 调用方 abort → 写 `$/cancelRequest { id }` → 以 `cancelled` 结算；引擎超时 → 同样写
  `$/cancelRequest` → `timeout` 结算。两条路径都会从 pending 表删除、清定时器、摘 abort 监听；
  迟到的响应被忽略。signal 已中止时不占 id、不写帧。
- 取消/超时只作用于单个请求，不杀会话；`initialize` 超时会清理失败会话，并按上面的启动失败自愈
  流程最多自动重试一次。
- 服务端 → 客户端 `$/cancelRequest` 通知被忽略（引擎无法撤回已发出的请求）。

## 服务端 → 客户端请求 / 通知

| 方法 | 应答 |
| --- | --- |
| `workspace/configuration` | 对 `items[].section` 逐项取值：`provider.settingsFor(context)` → 构造选项 `settingsFor(provider)` → `launch.settings` → `{}`；`configurationValueOf` 支持点号路径、直接同名键、整份设置 |
| `workspace/workspaceFolders` | `[{ uri: rootUri, name: basename(rootPath) }]` |
| `workspace/applyEdit` | 把 LSP WorkspaceEdit 规范成 v2 相对 URI 形状后交给宿主注入的 `applyEdit` 钩子（生产 = `LanguageFeatureEndpoint` 的 WorkspaceEdit 网关：预览 → 原子应用 / 失败回滚）；成功回 `{ applied:true }`，失败 / 无钩子回 `{ applied:false, failureReason }`，不假装成功。命令期间成功的预览随 `executeCommand` 结果回传，供编辑器刷新缓冲区 |
| `client/registerCapability` / `client/unregisterCapability` / `window/workDoneProgress/create` / `window/showMessageRequest` | `null` |
| 其它 | JSON-RPC error `-32601`（MethodNotFound） |

通知：`textDocument/publishDiagnostics` 缓存；`$/progress`、`telemetry/event` 忽略；
`window/logMessage` / `window/showMessage` 进 provider 日志；其它记 debug 日志后忽略。

## 代码动作解析 / 服务端命令 / provider 扩展操作

- **`codeAction/resolve`**：jdtls 1.54 的 `textDocument/codeAction` 默认返回只有 `title/kind/data` 的
  未解析动作，真实 WorkspaceEdit 要再发 `codeAction/resolve`。shared `CodeAction.data` 原样保留；
  `codeActions` 请求带可选 `resolve`（同一动作）时，会话在服务端声明
  `codeActionProvider.resolveProvider` 的前提下发 `codeAction/resolve`，把结果按 `CodeAction[]`
  （成功 1 条；服务端无动作则空数组）返回。未声明时回可读 `unsupported`，不发请求。
- **`workspace/executeCommand`**：只允许 `initialize` 的 `executeCommandProvider.commands` 里声明的
  命令（`engine.executeCommand` / 端点 `POST /devtools-languages/execute-command`）；未声明命令可读
  `unsupported`。命令期间服务端的 `workspace/applyEdit` 走上面的宿主钩子，结果带 `appliedEdits` 预览。
- **provider 扩展操作**：`LanguageServerProvider.operations` 声明 `{ id, method, when?, params?, result? }`；
  `engine.operation(provider, id, input, ctx)` 做白名单 → 能力判断 → params 转换 → 原始 LSP 请求
  （超时/取消）→ result 转换（`workspaceEdit` 提供安全转换），端点
  `POST /devtools-languages/server-operation`。需要表单输入的重构（Java Change Signature：jdtls
  1.54 的 `java/getChangeSignatureInfo` + `java/getRefactorEdit`；标准 executeCommand 对它回 -32601）
  用通用 id `dsh.refactor.prepareForm` / `dsh.refactor.applyForm` 返回 / 消费 `LanguageServerRefactorForm`；
  核心与编辑器不认具体语言。

## URI 约定（取舍）

shared DTO 用工作区相对 URI，LSP 服务端要绝对 `file://` URI，WorkspaceEditGateway 又要求相对
URI（不含 scheme）。引擎在边界做一次映射：

- 请求 URI 发往 LSP 前：相对路径 → `root + uri` 的 `file://` URI；已有 scheme 的 URI 原样。
- 结果/诊断/WorkspaceEdit 里的 URI：root 下的 `file://` → 相对 POSIX 路径；root 外或非 file
  scheme 原样保留（位置可展示，WorkspaceEdit 会被网关以 `invalid-uri` 拒绝，不会写到工作区外）。
- 文档源 `readFile(uri)`/`versionOf(uri)` 收到的始终是请求里的原始 URI。

## WorkspaceEditGateway（`../workspace-edit-gateway.ts`）

```ts
const gateway = new WorkspaceEditGateway(host)        // host: readonly 文件端口（见 shared）
const preview = await gateway.preview(edit)          // 只读预览：files / affected / conflicts
const applied = await gateway.apply(edit)            // ok: { token, preview, journal }；失败: { issues, rolledBack? }
await gateway.revert(applied.token)                  // { ok, issues }；按 journal 逆序恢复
gateway.journalOf(applied.token)                     // shared WorkspaceEditJournal | undefined
```

- 校验/预览/应用/回滚全部委托 shared `validateWorkspaceEdit` / `previewWorkspaceEdit` /
  `applyWorkspaceEdit` / `revertWorkspaceEdit`；网关只做 token 记录、`apply`/`revert` 串行队列、
  未知/重复 token 的可读 issue（`unknown-token`，不抛异常）。
- 文本编辑 + `create` / `rename` / `delete` / `move` 资源操作同一事务：冲突整体拒绝不写盘；
  写入中途失败由 shared 按日志自动回滚（`rolledBack`）；成功回滚后 token 失效；回滚中途失败
  时 token 保留、`issues` 带 `revert-failed`，可重试。

## 测试 fixture

- `test/fixtures/fake-lsp-server.mjs`：真实 Node 子进程假 server（`stdin`/`stdout` Content-Length
  帧 + JSON-RPC 2.0）。参数：`--log=<jsonl>`、`--without=hover,semanticTokens`、
  `--diagnostics=pull|push`、`--pull-unchanged=<n>`、`--hang=<method,…>`、`--crash=<method,…>`、
  `--bad-response=<method,…>`、`--probe`、`--init-delay=<ms>`、`--code-action-resolve`、
  `--execute-command`。日志记录收到的消息、发出的消息、生命周期（start/exit），测试用它断言
  握手参数、文档同步、`$/cancelRequest`、`codeAction/resolve`、`workspace/executeCommand` 与
  `workspace/applyEdit` 回执。
- `test/fixtures/execution-port.mjs`：测试专用 `ExecutionPort` 适配器（`node:child_process`），
  记录 `starts`；`src/` 中没有任何 `child_process` import。
- `test/fixtures/memory-workspace-host.mjs`：内存 `WorkspaceEditHost`，可对下一次指定操作注入失败。
- `test/fixtures/lsp-helpers.mjs`：临时工作区、日志查询、假 provider/manifest/文档源/合法请求构造。
- 引擎/转换/协议/网关/e2e 测试分别在 `test/lsp-engine.test.mjs`、`test/lsp-convert.test.mjs`、
  `test/lsp-protocol.test.mjs`、`test/workspace-edit-gateway.test.mjs`、`test/lsp-e2e.test.mjs`。

## 限制与后续

- 只支持 `transport: 'stdio'`（`tcp` 显式报 `unsupported`）；进程内不 spawn、不安装产物（由执行底座负责）。
- 位置编码固定 `utf-16`（与 shared 0-based 行/列一致），不协商 utf-8/utf-32。
- 仅 `semanticTokens/full`（无 range / delta / refresh）；`textDocument/diagnostic` 只发首次
  full（不带 `previousResultId` / `identifier`），`unchanged` 仅按引擎缓存回退。
- 不做 `documentSymbol`/`workspaceSymbol` resolve、`inlayHint` resolve、`completionItem/resolve`；
  请求层只发一次。`codeAction/resolve` 通过 `codeActions` 请求的可选 `resolve` 字段支持（见上）。
- `workspace/applyEdit` 是否有副作用取决于宿主是否注入 `applyEdit` 钩子；没有钩子（如最小单测）时
  回 `applied:false`，不会落盘。
- 会话按 `(providerId, root, languageId?)` 独立；`sessionStatus(providerId, root?)` 返回最后一个匹配会话，
  不枚举全部。
