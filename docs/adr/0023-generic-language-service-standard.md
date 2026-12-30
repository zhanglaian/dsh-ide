# 通用语言服务与语言适配器标准

> **状态注记（2026-12-30，文档清理加注）**：v1 通用语言服务标准已由
> [ADR-0035](0035-language-platform-v2.md) 整体删除 v1 注册面；本文曾由
> [ADR-0027](0027-language-service-auto-install.md)、
> [ADR-0028](0028-document-identity-and-providers.md)、
> [ADR-0030](0030-launch-attempt-and-run-failure.md)、
> [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md)、
> [ADR-0034](0034-plugin-owned-run-anchor-discovery.md) 修订。
> 正文保留不改，仅作历史记录。

> 术语与包分类澄清见 [ADR-0024](0024-language-taxonomy-and-package-categories.md)：本文的 `languageIds` 指**文件语言标识**（编辑器/VS Code 口径），不是「编程语言」；`lang-*` 只用于注册了 `languageId` 的文件语言插件，运行时/构建工具不是语言。

2026-11-22 决定：把当前只服务 jdtls 的「语言服务」提升为**核心通用 LSP 客户端 + 语言插件适配器**的标准注册面。核心负责 JSON-RPC、进程生命周期、文档同步、诊断、请求超时/取消、状态与降级；语言插件只负责「这是什么语言、服务怎么定位/启动/配置/安装、支持哪些能力」。Java（jdtls）、TypeScript/JavaScript（tsserver）、Python（pyright）是第一批使用方；以后加语言只新增适配器，不改核心与外壳。

## 为什么

- 0.6 的 `LspRegistration` 虽然已经是「插件给启动命令」的形状，但实现是 jdtls 专用的：会话类、`java/*` 端点、编辑器桥、设置页、诊断存储都带 Java 词。加 TypeScript/Python 只能继续在核心加分支，违反「加语言不改核心」。
- 用户明确要求 JavaScript、TypeScript、Python 的语言服务（补全/跳转/悬停/诊断），并且以后还会加很多语言。没有固定标准，每门语言都会重新发明一遍生命周期与 UI。
- 现有 jdtls 能力（初始化参数、`workspace/configuration`、jdt:// 类文件、Maven 导入进度、崩溃恢复）不能丢；迁移必须是**行为保持**的，不是推倒重写。
- 编辑器与语言服务是两层：LSP 是能力来源，编辑器只是消费者。把两者绑在 Java 桥上是当前最大的耦合点。

## 决定

1. **核心拥有通用 LSP 客户端**：JSON-RPC 2.0 / stdio、initialize、文档同步（v1 全文同步）、诊断（push 优先，pull 作为能力）、请求超时/取消、每工作区一个服务实例、崩溃退避、空闲回收、日志环形缓冲。核心不认识任何具体语言。
2. **语言插件注册 `LanguageServiceDefinition`**（固定标准，后续语言不得绕开）：
   - `id`：稳定服务 id（如 `java` / `typescript` / `python`）；全局设置键与状态按它寻址。
   - `languageIds`：一个服务可服务多个语言 id（tsserver 同时服务 `javascript` 与 `typescript`）。语言 id 与文件扩展名仍由 `LanguageRegistration` 拥有；服务不重复声明扩展名。
   - `resolveServer(context)`：返回 `LspServerSpec { command, args, env?, options?, initializationOptions?, settings?, clientCapabilities? }`；不可用时返回 `undefined`（不抛）。
   - `inspect(context)`：可用性/版本/安装提示。
   - `settingsFor(root, env)`：按项目事实生成 `workspace/configuration` 应答（tsconfig、pyright 解释器等）。
   - `install`：可选的安装计划（approval-only）；没有安装器时只给「打开设置/文档」动作。
   - `logLabel` / `statusLabel` / 本地化键：状态与检查文案由插件提供。
   - `sourceRoots`（**0.9 增补**，外部源码文档）：可选，回答本服务自带的可信源码根（解释器前缀 / 服务安装根 /
     依赖目录），核心用它做外部只读文档的 realpath 包含判定。语义见文末「修订记录（0.9，外部源码文档）」。
3. **固定能力矩阵**：`definition` / `declaration` / `typeDefinition` / `references` / `implementation` / `hover` / `completion` / `documentSymbols` / `workspaceSymbols` / `diagnostics` / `rename`（v1 先做到 diagnostics 与导航/悬停/补全；rename 可随后）。服务没声明某能力时，核心返回「不支持」而不是空结果；UI 据此隐藏入口。
4. **固定端点契约**：新增 `languageServiceStatus`、`languageServiceSync`、`languageServiceClose`、`languageServiceDefinition`、`languageServiceDeclaration`、`languageServiceTypeDefinition`、`languageServiceReferences`、`languageServiceImplementation`、`languageServiceHover`、`languageServiceCompletion`、`languageServiceDocumentSymbols`、`languageServiceWorkspaceSymbols`、`languageServiceDiagnostics`、`languageServiceRestart`、`languageServiceInstall`。旧 `java*` 端点保留一个版本作为兼容包装，迁移完成后删除。
   （0.9 增补：`languageServiceDocumentContent` 与 `languageServiceDocumentLocation` —— 外部只读文档的正文与位置通道，
   端点总数 15 → **17**。上面列出的 15 个名字是 **2026-11-22 的当时值**，历史记录不改写；现行清单以
   `LANGUAGE_SERVICE_ENDPOINTS`（17 个）与文末修订记录为准。）
5. **编辑器按语言路由**：文件编辑器只依赖「语言 id + 能力声明 + provider」，不再 import Java 桥。Java、JS/TS、Python 各自注册 `EditorRegistration`；缺语言服务时编辑器退化为语法高亮与本地名字索引，不报错。
6. **固定状态机**：`stopped → starting → indexing → ready`，失败为 `failed`（带 code/message/logTail），崩溃自动重启有次数与退避上限；空闲超过阈值自动停止；配置/tsconfig/venv 变化触发重启。状态对所有语言同形。
7. **固定设置与安装标准**：每个服务可有全局设置（服务路径/版本/安装策略/日志级别）与项目设置（tsconfig、Python 解释器/venv 等）；优先级与 ADR-0021 一致。安装必须用户显式确认；不在工作区内容里执行任意命令。
8. **语言所有权**：Node 插件保留运行时/包管理器/运行贡献；JS/TS 的语言能力（语言 id、LSP、编辑器）由新的 TS/JS 语言插件拥有；Python 插件的 python LSP 由 Python 插件拥有；Java 的 jdtls 适配器迁到 Java 插件（核心只留通用管理器）。语言 id 与运行/工具链 id 解耦。
9. **可观测性固定**：状态行、失败 code、有限日志尾、初始化耗时/索引进度；日志不进设置文件、不泄密。请求有超时与取消；消息大小/并发有上限。
10. **扩展守卫**：新增语言服务 = 新增一个 `LanguageServiceDefinition` + 可选安装器 + 设置/文案；核心与 workbench 不出现具体语言分支。用「假语言适配器 + 假 LSP server」的验收钉住。

## Considered Options

- **继续在核心加 Java 式分支**：短期最快，但每门语言都要改核心、端点和编辑器桥；与 0.6 已验证的「加语言只加包」方向相反。
- **每个语言插件自带 LSP 客户端**：进程/文档/诊断/崩溃恢复重复实现，编辑器要认识每套 API；状态与设置碎片化。
- **只做 TS，不做通用层**：Python 与后续语言会复制一遍，且 Java 永远无法迁出核心。
- **直接上完整 LSP 3.17（多根、notebook、pull-only、semantic tokens）**：超出当前需求，复杂度和风险高；v1 固定子集，其余标为能力位后续加。
- **用现成 LSP 客户端库**：可以评估，但当前仓库已有 JSON-RPC/解码器与 jdtls 会话，迁移成本更低；标准应锁在**我们的契约**上，不锁在第三方库 API 上。

## Consequences

- 新增 `shared` 语言服务契约、`runs` 通用管理器/端点、`files` 语言编辑路由、工作台语言服务设置页；`lang-java` 新增适配器；新增 `lang-typescript`；`lang-python` 新增 LSP。
- jdtls 迁移是 expand–contract：先双跑/兼容端点，再切客户端，最后删旧路径；Java 回归测试必须一直绿。
- 0.6 的 Python/Node 语言注册可能需要把 `.js` 的 language id 从 `node` 调整为 `javascript`（Node 运行时插件与语言能力解耦）；这是一次显式迁移，不静默改用户配置。
- 以后加 Go/Rust/Java 新版本等只需要适配器；语言服务设置页、状态、安装、编辑器入口自动出现。
- 本 ADR 固定的是**标准与边界**；具体服务端实现（tsserver/pyright 版本、安装位置）由票与全局设置决定，不写死。

## 0.7 收口记录（2026-11-22，票 12）

- **状态**：本 ADR 的标准已实现并冻结；0.7 以 17 包锁步 0.7.0 收口（`publish --dry-run` 17/17）。
  三门语言服务（jdtls 1.54 / tsserver 6.1 / pyright 1.1.414）真假两套验收通过，
  加语言「只写适配器」由 `test/language-service-standard.test.mjs` 永久守卫。
- **旧 `java*` 端点处置（对第 4 条的执行）**：0.7 **不删除**，18 个端点全部标 `@deprecated`、
  保留一个版本做同源兼容包装；新代码只允许 `languageService*`。逐端点替代映射、
  类文件例外（`jdt://` 无语言无关替身）与 **0.8 删除清单**见
  `.scratch/language-services/migration-java-endpoints.md`。
  「加一门语言要写什么」的实测清单见
  `.scratch/language-services/adding-a-language-service.md`。
- **已知债务（收口时记录，不是新退化）**：`shared/src/anchors.ts` 的 `GutterAnchor.kind`
  仍是含语言词的封闭联合（票 07 记录）；外壳的语法高亮表/本地名字索引/Java 类文件桥仍含语言词，
  属编辑增强与类文件例外；这些在根守卫里以精确豁免名单钉住，只许变少。
- **变更门槛**：标准语义（定义、能力位、端点名、状态机）后续变更仍须 ADR 修订；
  适配器私有能力不得私加旁路。

## 0.8 收口记录（2026-11-23，票 01–09）

- **标准未改**：`LanguageServiceDefinition`、11 个能力位、15 个 `languageService*` 端点、状态机、7 个失败码、
  安装 approval-only 语义**逐字未动**。0.8 只做了两件在标准内的事：
  1. **补全候选载荷的增量可选扩展**（共享编辑器契约，不是语言服务契约）：`EditorCompletionItem` 追加
     `textEdit?` / `additionalTextEdits?` / `filterText?` / `sortText?`，旧客户端不读、旧注册不写时行为不变；
     `languageServiceCompletion` 端点外壳与 DTO re-export 不变。
  2. **能力位打开**：TS/JS、Python 的编辑器 `completion` 位打开；`lang-java` 的适配器能力位补上 `completion`
     （10/11，`rename` 仍按 v1 不做）。
- **补全落地（A1/A2/A3/A4）**：文件编辑器接入 CodeMirror 内置补全弹窗（能力位驱动；`.`/`:`/≥2 字符约 150ms
  自动触发 + `Ctrl+Space`；内置 ↑↓/Enter/Tab/Esc；`AbortSignal` 取消、旧结果丢弃；失败/空结果安静降级；
  平台令牌配色）。`textEdit` 精确替换与 `additionalTextEdits`（自动 import）在同一编辑事务应用；非法/冲突的
  附加编辑逐条丢弃并写宿主日志。真机：tsserver 6.1 / pyright 1.1.414 / jdtls 1.54 三段 env-gated 冒烟全绿，
  验收脚本 6/6 段 PASS（63 步）；jdtls 简单项目 22/22 候选内联自动 import 编辑（Java 自动 import 真实生效）。
- **已知限制（如实记录，不是新退化）**：typescript-language-server 6.1 的 `additionalTextEdits`/`textEdit`
  只在 `completionItem/resolve` 返回，而冻结会话只发 `textDocument/completion`、不处理 resolve → **TS/JS 自动
  import 在 0.8 不生效**（候选与名字插入正常）；后续票需要 `completionItem/resolve`（客户端能力 + 选中项懒
  resolve 的桥面/交互，或服务端内联），属 v1 冻结子集之外的能力扩展，需另立票评估是否修订本 ADR 的端点/契约
  边界。GUI 弹窗外观/键盘/插入为人工闸门（`.scratch/language-services/manual-verification.md` §2）。
- **发布**：19 包锁步 0.8.0（含 `runtime-node`、`lang-node` 薄壳、`lang-vue`）；`publish --dry-run` 19/19；
  正式 publish 人工；旧 `lang-node` 薄壳保留到 0.9 删除。
- **票与证据**：`.scratch/release-0.8/issues/01…09` 全部 resolved，逐票 Comments 有命令与真实输出。


## 修订记录（2026-12-07，ADR-0027）

[ADR-0027](0027-language-service-auto-install.md) 修订了本 ADR 的两条，其余不动：

1. **第 6 条状态机**：`stopped → starting → indexing → ready` 增加 `installing` 阶段（安装是首次使用时的正常阶段，不是失败）。失败码集合不变。
2. **第 7 条安装语义**：`approval-only` 改为**策略驱动**（`installPolicy: auto | ask | manual`，默认 `auto`）；安装目标收窄为只有 `global`（删除 `devDependency`），全局根统一到 `~/.dsh/devtools/language-servers/`。

条文原文保留不改（ADR 是历史记录）；实现以 ADR-0027 为准。

## 修订记录（0.9，外部源码文档）

[ADR-0028](0028-document-identity-and-providers.md) 的「外部源码文档」修订了本 ADR 的第 2、4 条；**能力位、状态机、
7 个语言服务失败码、安装语义都不变**：

1. **第 2 条 `LanguageServiceDefinition` 新增可选钩子 `sourceRoots`**：适配器回答本服务自带且**可信**的源码根
   （服务安装根、解释器前缀、venv / 依赖目录），核心做 realpath 包含判定，作为外部 `file://` 可读的第二来源。
   - **省略时的降级**：只剩来源一（本会话语言服务在位置/诊断/符号结果里返回过的 URI）。钩子抛错按「没有根」处理
     （记 warn，不阻断读取），不升级成服务失败。
   - `LanguageServiceSourceRoot.kind` 的四个值与只读文档的 `origin` 是**同一套词表**
     （`workspace` / `server` / `toolchain` / `dependency`），核心不做第二套翻译；`label` 直接作为只读页签的来源副标题。
   - 边界不变：核心仍不认识任何具体语言；「根在哪」只有适配器知道，钩子因此留在适配器侧。
2. **第 4 条端点 15 → 17**：新增 `languageServiceDocumentContent`（按许可清单读工作区外的只读正文）与
   `languageServiceDocumentLocation`（外部文档上的 `definition` / `declaration` / `references` / `hover`，
   一个端点带 `kind`）。
   - 两者**没有能力位**（种类本身就是能力位），也**不需要适配器实现**：核心管理器直接提供。
   - 正文端点另有 **5 个内容失败码**（`not-allowed` / `not-found` / `too-large` / `binary` / `unavailable`）。
     它们是该端点的返回形状，**不是**第 6 条状态机的失败码，**不进** `LANGUAGE_SERVICE_FAILURE_CODES`
     （第 8 个语言服务失败码仍须另行修订）。
   - 允许多文件形态：一条位置结果可以是工作区外的 URI（`external: true`），外部文档允许 `didOpen`；外部文档的
     诊断默认丢弃（不透传进问题视图）。
3. **能力位未变**：仍是 11 个，顺序与成员逐字不动（`languageServiceDocument*` 不占能力位）。
4. **状态机未变**：仍是 `stopped → starting → installing → indexing → ready`（`installing` 来自 ADR-0027）/ `failed`；
   外部文档的语言服务失败仍映射到既有失败码（文档没先打开 → `unsupported-method`）。

条文原文保留不改（ADR 是历史记录）；实现以本修订记录与 ADR-0028 为准，守卫见
`test/language-service-standard.test.mjs`（17 端点四处一致）与 `test/authoring-docs.test.mjs`（17 个端点名进中英文档）。

## 增补（2026-12-08，run-failure-and-diagnostics）：诊断管道新增「启动失败 overlay」

[ADR-0030](0030-launch-attempt-and-run-failure.md) 给诊断管道加了**第三个来源**；本 ADR 的标准（定义、能力位、
端点名 / 形状、状态机、失败码）**未变**：

1. **来源与边界**：启动失败携带的诊断（`RunFailure.diagnostics`，由语言插件或构建工具解析出的
   `EditorDiagnostic[]`）由宿主核心的内存态 overlay 记录（每个工作区只保留**最近一次**失败），并入
   `languageServiceDiagnostics`。它**不算语言插件**：不要求适配器注册外部诊断 provider、不加能力位、
   不新增端点，`LanguageServiceDiagnosticsOutcome` 形状不变。
2. **合并顺序**：LSP 推送 → 启动失败 overlay → 外部检查（`mergeFailureDiagnostics()` 是唯一实现，复用既有
   `mergeDiagnosticLists` 精确去重与 `truncated` / `total` 口径）。LSP 仍是最可信来源。
3. **生命周期**：不落盘；启动成功、或新的失败（带不带诊断都算）覆盖 / 清空；宿主重启即清空。与
   「启动尝试不落盘」同一纪律。
4. **闭集边界**：`RunFailurePhase`（6 个阶段）与核心失败码（6 个）属于**启动失败契约**，不是语言服务失败码，
   **不进** `LANGUAGE_SERVICE_FAILURE_CODES`（第 8 个语言服务失败码仍须另行修订）；状态机与 11 个能力位不动。
5. **编辑器内联诊断**（CodeMirror `linter` / `lintGutter`）是该端点的又一个消费者，不是语言服务的新能力；
   无语言服务 / 无 `diagnostics` 能力位时安静降级。

条文原文保留不改（ADR 是历史记录）；边界与守卫见 [ADR-0030](0030-launch-attempt-and-run-failure.md) 与
`test/language-service-standard.test.mjs`（新增通用文件全部进 `NEUTRAL_TARGETS`）。

> 2026-12-09：本 ADR 第 2 条被 [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md) 修订（`LanguageServiceDefinition` 增加可选 `artifacts` 产物声明；条文原文保留，加法式扩展不影响旧定义）。

> 2026-12-18：外部诊断注册面已随 Problems「运行检查」与刷新入口一并移除。上面 2026-12-08 增补中的诊断来源只剩两路（LSP 推送 → 启动失败 overlay），不再有「外部检查」；标准的能力位、端点、状态机与失败码不变。

## 修订记录（2026-12-17，启动失败一次性自愈）

**第 2 条 `LanguageServiceDefinition` 新增可选钩子 `recoverStartupFailure`**（加法式，旧适配器不写时行为不变）：

1. **触发范围**：核心在进程已启动、但握手失败之后调用；`resolveServer` / 安装阶段的失败没有握手会话，不调用。
2. **语义**：钩子收到 `{ root, env, failure }`；返回 `true` 表示适配器已清理自己生成、可重建的纯缓存，核心会先收掉失败会话、等进程退出，再在同一工作区重新 `resolveServer` 并启动**一次**。返回 `false` / 抛错 / 取消 / dispose 都保留原始启动失败，不掩盖原因；同一次启动最多自愈一次。
3. **边界**：钩子只能清理本服务自己的可丢弃缓存，不得删除工作区源码或用户配置。核心与适配器边界不变：缓存长什么样、日志判据是什么，只有适配器知道。
4. **标准其余部分不变**：状态机、7 个失败码、17 个端点、11 个能力位逐字不动。

## 修订记录（2026-12-17，declaration 等价回退与 rename 端点落地）

**第 3 条的能力域补齐 + 第 4 条端点 17 → 18**：

1. **`declaration` / `implementation` 等价回退**：适配器仍须声明对应能力位（能力位契约不变）；
   服务端握手缺少 `declarationProvider` / `implementationProvider`、但声明了 `definitionProvider`
   时，能力矩阵与 `languageServiceDeclaration` / `languageServiceImplementation` 请求都回退到
   `textDocument/definition`（由定义位置承担跳转目标）。两者都没有时能力位仍为 `false`，请求返回
   `unsupported-method`。这是核心层对「该能力位承诺是否可兑现」的统一判据，不按语言分支；
   对抽象基类方法，定义回退只承诺跳到该定义，不承诺直接定位具体子类重写。
2. **新增第 18 个端点 `languageServiceRename`**（能力位 `rename`，LSP `textDocument/rename`）：
   适配器声明 `rename` 且服务端握手返回 `renameProvider` 才可用；支持可选的编辑器全文快照
   （先同步再请求）。结果映射为 `EditorWorkspaceEdit`：只接受工作区内普通文件的 `TextEdit`
   文本编辑（`changes` 或 `documentChanges` 里的 `TextDocumentEdit`），非法区间、工作区外 URI
   以及文件创建/改名/删除等资源操作整体拒绝，不返回半截编辑；空编辑集合表示该位置没有可改名内容。
3. **核心/外壳中立性不变**：新端点、类型、错误映射与文档都在通用层，不出现具体语言分支或构造。
4. **冻结清单更新**：能力位仍为 11 个（`rename` 从「只有能力位」变为有对应端点）；端点变为 18 个；
   阶段仍为 6 个、失败码仍为 7 个（重命名失败复用 `unsupported-method` 或 `timeout` 等既有码，
   不新增失败码）。

## 修订记录（2026-12-20，ADR-0034）

0.8 收口记录里 `shared/src/anchors.ts` 的 `GutterAnchor.kind` 封闭联合债务已清偿：发现与位置
判定归各语言 / 运行时插件的客户端 detector，shared 只保留通用的 package.json 脚本扫描。
见 [ADR-0034](0034-plugin-owned-run-anchor-discovery.md)。
