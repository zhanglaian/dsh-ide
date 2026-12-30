# 文档身份是 URI，文档提供者是按 scheme 认领的注册项

> **编号说明（2026-12-30，文档清理）**：本文编号保持为 ADR-0028，内容未改。

2026-12-07 决定：编辑器里「一份文档」的身份从 `(sessionId, 工作区相对路径)` 改成 `{ sessionId, uri }`，工作区相对路径降级为区内 `file://` 的一个**投影**；能不能打开、谁来画正文，由**文档提供者注册表**按 URI scheme 决定（`jdt` 是第一个注册项）。只读是提供者声明的**能力位**，不是「路径在区外」的副作用。

## 为什么

- 现状根因只有一句：文档身份是相对路径。LSP 位置落在工作区外时，URI → 相对路径的换算返回 `undefined`（`uri.ts`，v1 路径，文件已删除），位置 DTO 只剩 `uri`；客户端拿到「有 uri 没 path」只能弹「目标不在当前工作区」。于是 Python 的 `print`（pyright 自带 typeshed）、stdlib、无本地 typescript 时的 `console`（全局 `lib.*.d.ts`）全都跳不过去。
- Java 之所以能用，是因为它**绕开**了路径模型：`jdt://` URI 直接塞进页签的 `path`，再挂一个 `virtual: ClassSourceIdentity`，正文由 `ClassSourceViewer` 画。别的来源要复用就得把编辑器再实现一遍 —— 这正是本 ADR 要消掉的东西。
- 对照 VS Code：`vscode.open` / `showTextDocument` 接受任意 URI，「在不在工作区」根本不是判据，能打开取决于有没有 provider。只要还拿相对路径当身份，每多一种外部来源就要多一条旁路。
- 只读的来由同样是路径形态：现在是「目标不在工作区 ⇒ 只读」。但区外文件将来可能可编辑（远端文件系统），所以只读必须由提供者声明，而不是从路径推断。
- 类文件读写的旧政策（[ADR-0023](0023-generic-language-service-standard.md) 的「类文件例外」）仍然是迁移期的例外；本 ADR 只改它在编辑器里的**身份与分派**位置。**端点扩展（15 → 17）与新增 `sourceRoots` 钩子见 ADR-0023 的「修订记录（0.9，外部源码文档）」**——端点事实只有一个来源，本 ADR 不重复登记。

## 决定

1. **文档身份 = URI**：`DocumentRef = { sessionId, uri }`；页签的稳定 key 就是 `uri`（`FileTarget.path`）。区内 `file://` 仍投影出相对路径，`openAt(sessionId, path, line)` 与工作区文件 API 全部保持兼容。
2. **页签只存身份**：`FileTarget.virtual?: ClassSourceIdentity` 收成 `document?: DocumentRef`。类名 / 全限定名 / 来源这些显示字段不再落盘，由提供者从 URI 推出（宿主当年也是从 URI 推的，两者同规则，标题不变）。
3. **提供者按 scheme 认领**：`DocumentProvider { id, scheme, readOnly, labelOf }` 登记在 [`documents/registry.ts`](../../packages/base/dsh-ide-files/src/client/documents/registry.ts)，`jdt` 是唯一注册项。编辑器判「这是不是文档」只问 `isDocumentUri(uri)`（scheme 分派），不再有 `jdt://` 前缀判断。
4. **只读是能力位**：`DocumentProvider.readOnly`；视图只信它，不按 URI 形状推断。只读页签不可编辑、不可保存、不执行格式化 / 代码动作 / 重命名（沿用现有 `CodeEditor` 的只读形态）。
5. **版面与内容分开**：[`view/DocumentView.tsx`](../../packages/base/dsh-ide-files/src/client/view/DocumentView.tsx) 是通用只读文档视图（标题 / 来源 / 只读徽标 / 提示条 / 正文三形态 / 页脚）；[`view/ClassSourceViewer.tsx`](../../packages/base/dsh-ide-files/src/client/view/ClassSourceViewer.tsx) 只做 jdt 的内容装配（`javaClassFile` 四态 + 缺源码下载）。正文视图由 [`view/DocumentHost.tsx`](../../packages/base/dsh-ide-files/src/client/view/DocumentHost.tsx) 按 provider id 挂上 —— 注册表本身保持**纯数据**，页签状态机才能在 Node 里被测。
6. **持久化不升键版本**：`tabs:v1` 的目标形状改为 `{ path, root, document? }`；读入同时接受旧的 `virtual`（只取 `uri`，映射成 `document`）。坏数据只降级自己那一项，不丢整组页签。
7. **核心与工作台不新增语言分支**：认 scheme 的代码只在 `documents/` 与 `view/DocumentHost.tsx`；`shared` / `runs` / `workbench` 不知道 `jdt`。

## Considered Options

- **升 `tabs:v2` + v1→v2 迁移**：多一套迁移代码和两套键的淘汰逻辑，收益只是「形状版本号更诚实」；本插件是客户端 bundle，不存在旧读者，就地换形状 + 双形状读入更小。
- **保留 `virtual` 字段，只加 `provider`**：页签里继续存 `className/qualifiedName/origin`，等于把 Java 的显示字段变成所有文档的包袱，且与「身份 = URI」自相矛盾。
- **把 `jdt:` 的 URI 解析搬进注册表**：注册表就变成「认识 jdt 的注册表」，加第二种来源时还得改它。现在 `documents/jdt.ts` 只声明 id / scheme / 标题，解析留在 jdt 自己的模块。
- **现在就上 `open` / `symbolsOf` 内容契约**：那是后续票（端点、许可清单、外部读取）的事；本 ADR 只搬身份与分派，不预埋空壳方法。
- **在 files 插件里开外部文件读**：[`guard.ts`](../../packages/base/dsh-ide-files/src/guard.ts) 的工作区围栏是刻意的（拆掉它删过整个项目目录）。外部读取放 runs 宿主，files 不新增权限口子。

## Consequences

- 页签持久化形状变了但键没变：`tabs:v1` 现在写 `document`、读两种形状。旧标签页（含 `jdt://`）刷新后照常恢复；本 ADR 不提供「旧客户端读新数据」的兼容（客户端只有一份）。
- 编辑器里的三处分派（`symbol-nav` / `navigate` / `nav-history`）从「`jdt://` 前缀」改为「注册表认领」；`java-api` 的端点分派改为「提供者文档走 URI 版端点」。行为不变（`jdt` 仍是唯一注册项）。
- `ClassSourceViewer` 的四种形态（源码 / 结构兜底 / 缺源码可下载 / 空态带原因）与版面文案全部保留；数据钩子 `data-files-class-source` 改名为 `data-files-document`（没有 CSS 或测试依赖旧名）。
- 留给后续票的接缝：`DocumentProvider` 加 `open` / `symbolsOf` 与 `file-external` 提供者（票 02）；`view/DocumentHost.tsx` 的映射表在正文由提供者交出来之后退场，jdt 的 URI 解析模块（`editor/class-source.ts`）并入 `documents/jdt.ts`（票 03）。
- 本 ADR 明确**没有**做（**这里记的是本 ADR 当时（票 01）的范围**，不是特性的最终范围）：外部 `file://` 的读取与
  许可清单、外部文档的 `didOpen` / 诊断传播、「允许打开任意外部文件」的开关（安全边界靠来源，不靠用户配置）。
  票 02–03 把正文与外部文档交互接上之后的实现形态见下方「收口记录」；端点与钩子的标准变更见 ADR-0023 修订记录。

## 收口记录（2026-12-07，票 01–06）

- **状态**：ADR-0028 的标准已实现并冻结；票 01–05 的合并提交在集成分支 `integ/external-source-docs`，
  票 06 补永久守卫、authoring 文档与真机清单后收口。本记录按下文「决定」逐条登记落地，并记下与决定文本的差异。
- **落地范围**：
  1. **文档身份 = URI**：页签目标 `FileTarget` 的 `virtual?: ClassSourceIdentity` 收成
     `document?: DocumentRef`（`{ uri, provider }`；会话在页签目标上）。`tabs:v1` 就地换形状 + 双形状读入，
     旧 `jdt://` 页签刷新后可恢复；坏数据只降级自己那一项。
  2. **提供者注册表**：`files/src/client/documents/registry.ts` 按 scheme 分派；未知 scheme / 未登记提供者 id
     一律 `undefined`（不猜、不抛），同 scheme 先登记者优先。内置两个提供者：`jdt`（类源码，
     `navigation: 'class-bridge'`）与 `file-external`（区外 `file:`，`claims()` 排除工作区，
     `navigation: 'language-service'`）。认 scheme 的代码只在注册表与提供者。
  3. **内容来源**：jdt 走宿主旧类文件桥（`javaClassFile` 保留一版）；外部 `file:` 走 runs 的
     `languageServiceDocumentContent` —— 读盘与许可清单只存在于宿主，files 不新增外部读取权限。
     `LanguageServiceDefinition.sourceRoots` 是新增的**可选标准钩子**：适配器回答解释器前缀 / 服务安装根
     （`lang-python`、`lang-typescript` 已实现；`lang-java` 返回空数组），核心做 realpath 包含判定。
  4. **语言服务**：位置 DTO 的区外目标带 `external: true` 并保留 `uri`；外部文档 `didOpen` / `didClose`
     与正文同一 URI；外部文档上的 `languageServiceDocumentLocation` 支持 definition / declaration /
     references / hover；外部文档诊断默认丢弃（不进问题视图）。
  5. **只读是能力位**：`DocumentProvider.readOnly`；`DocumentHost` 按 provider id 挂视图，
     `ClassSourceViewer` 保留类源码四态，`FileExternalView` 负责外部只读正文；外部页签不可编辑、不可保存、
     不执行格式化 / 代码动作 / 重命名。
- **端点（15 → 17）**：新增 `languageServiceDocumentContent`（只读正文）与
  `languageServiceDocumentLocation`（外部文档上的位置类请求，带 `kind`）。两者**没有能力位**，也
  **不需要适配器实现**：核心管理器直接提供。共享常量、宿主 `@Remote`、客户端 descriptor、客户端入口
  四处 17/17 逐字一致（`test/language-service-standard.test.mjs`）；`docs/language-plugins/authoring.md`
  与 `authoring.en.md` 已同步为 17，根守卫 `test/authoring-docs.test.mjs` 钉住「17 个端点名都进中英文档」。
  ADR-0023 / 0024 / 0027 里的「15 个端点」是**当时的历史值**，本 ADR 不改写历史记录。
- **许可清单（外部 `file://`，唯一判据是来源）**：
  - 来源一：本会话语言服务在位置/符号结果里返回过的 URI（有界环形 256、去重、服务重启/会话结束清空）；
  - 来源二：realpath 落在工作区 / 服务安装根 / 解释器根（`sourceRoots`）之内；
  - 都不满足 → `not-allowed`，不打开（终端里用户手打的 `/etc/passwd:3` 仍是原拒绝行为）；
  - 正文防护对来源一同样生效：目录拒绝、单文件上限 2 MiB（恰好 2 MiB 可读）、前 8 KiB 含 NUL 视为二进制、
    非 UTF-8 按 `binary`、读取失败给可读原因；超限不截断。
  - 矩阵测试：`packages/dsh-devtools-runs/test/language-service-document-content.test.mjs`（区内 / 安装根 /
    解释器根 / 服务返回过 / 软链逃逸（服务根与工作区各一条）/ 目录 / 超 2 MiB / 恰好 2 MiB / 8 KiB 窗口 /
    二进制 / 非 UTF-8 / 读失败）。
- **永久守卫（票 06 新增/加固）**：
  - `packages/dsh-devtools-files/test/client/documents-providers.test.mjs`：scheme 分派、未知 scheme 拒绝、
    `claims()` 边界（根自身、前缀相似路径、空根、坏 `file:` 形状）、只读能力位、同 scheme 优先级、
    导航通道、泛型编辑器无 jdt 特判；并扫描 `src/client/**` 源码，`jdt://` 字面量只许出现在
    `documents/jdt.ts` 与 `editor/class-source.ts`（搜索侧改为复用 `isClassSourceUri`，行为不变）。
  - `packages/dsh-devtools-files/test/client/external-document-copy.test.mjs`：两类失败分支、8 语言键集、
    来源副标题，以及**旧键 `symbol.outsideWorkspace` 已退休**（8 个字典里不得再出现）。
  - `test/language-service-standard.test.mjs`：冻结端点 17 四处一致；`test/authoring-docs.test.mjs`：
    17 个端点名进中英文档、文档不得再写「固定 15 个端点 / 第 16 个端点」。
- **与决定文本的差异（如实记录，不改写原决定）**：
  - 决定 3 写「`jdt` 是唯一注册项」——票 02 之后是 `jdt` + `file-external` 两个；这句保留为当时的迁移起点。
  - Consequences 里「`editor/class-source.ts` 并入 `documents/jdt.ts`」**没有做**：jdt 的 URI 解析仍留在
    `editor/class-source.ts`（`documents/jdt.ts` 只声明 id / scheme / 标题 / 导航位），因为它同时被搜索、打开
    与宿主侧规则复用。「认 scheme 只在 documents/ 与提供者」仍成立：scheme 字面量只在
    `editor/class-source.ts`（jdt 的解析器）与 `documents/registry.ts`（scheme 分派）。
  - `DocumentProvider` 最终没有 `open` / `symbolsOf` 方法：正文由 `files` 的视图 + 宿主端点提供，注册表保持
    纯数据（页签状态机要在 Node 里 import 它）。这是比 spec Contract 更小的接口，行为一致。**为什么正文按来源
    分视图而不是统一 `open()`**：两种来源的取内容**生命周期根本不同**——
    - `jdt:` 走**内容协议**（宿主旧类文件桥 `javaClassFile`，四态：源码 / 结构兜底 / 缺源码可下载 / 空态原因）。
      它是"向服务要一段内容"，同一 URI 的内容可能稍后才下载到，需要刷新与下载动作；
    - 外部 `file:` 走**许可清单读盘**（`languageServiceDocumentContent`：许可 → realpath → 大小/二进制/编码 → 读全文，
      并把同一份正文 `didOpen`）。它没有"稍后才有"的形态，失败是稳态的可读拒绝（`not-allowed` 等 5 码）。

    把这些都塞进一个 `open()`，要么提供者被迫实现另一来源的四种状态，要么 `open()` 的返回形状退化成
    "一个可能还需要再问一次的句柄"——两者都会把"加一种来源"重新变成"实现一遍视图生命周期"。所以注册表只留
    **认领 / 标题 / 只读能力位 / 文档内导航通道**，正文视图按 provider id 在 `view/DocumentHost.tsx` 挂载；
    `DocumentRef` 是 `{ uri, provider }`（会话在页签目标上），失败 DTO 用 `message`。spec 的 Contracts 一节已按
    实现形状改写（不再是 `open` / `symbolsOf` / `watch` 三方法）。
- **既有失败与债务（不是本特性引入，收口时保留原样）**：根守卫最终 **170 tests / 163 pass / 4 fail / 3 skip**；
  4 条失败的数量与断言文本与票 03 记录一致（唯一名称变化：`authoring-docs` 守卫标题里的端点数 15 → 17）：
  1. `★ 冻结清单与文档一致` → `冻结阶段必须是 5 个`（`6 !== 5`；ADR-0027 的 `installing` 让契约变 6，本特性不动状态机）；
  2. `★ 语言插件源码零构建工具词` → `dsh-devtools-lang-java/src/dev/loop.ts: mvn, pom`；
  3. `★ 反规避：转义写法不能藏构建工具词` → 同上同一处 offender；
  4. `★ 注释债务棘轮` → `runs/src/language-service/manager.ts: 语言词 5 > 豁免名额 3`、
     `files/src/client/editor/symbol-nav.ts: 语言词 8 > 豁免名额 7`。
  包测试：`files` 753/753、`runs` 全绿（含 client 144/144）。
- **未验真机项**：spec 的 7 条 GUI 点验**全部待人工**（当前 0/7 勾选）；前置条件、操作与期望见
  `.scratch/external-source-documents/manual-verification.md`。
  自动用例只证明「服务端供给 → 管理器 → DTO/端点 → 客户端模型」这一层，页签外观、只读行为、`Alt+←` 与
  终端拒绝文案必须人眼确认。
- **票与证据**：`.scratch/external-source-documents/issues/01…06`；票 01–05 的合并记录（提交、命令、既有失败
  归属）在各自 Comments；票 06 的守卫与文档清单见本记录与 ticket 06 Comments。
