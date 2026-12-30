# 语义 token legend 与签名提示消费约定（Language Platform v2 W3）

2026-12-25 决定：以**加法**修订 [ADR-0035](0035-language-platform-v2.md) 冻结的
`SemanticTokens` DTO —— 增加可选的 `legend` 字段；同时记录编辑器对 `semanticTokens`
与已冻结的 `signatureHelp` DTO 的通用消费约定。不新增 feature id、不改 `data` 的
五元组编码、不改 `SignatureHelp` / `SignatureHelpRequest` 形状、不改 manifest 或
provider 解析口径。

## 问题

ADR-0035 冻结的语义 token DTO 只有：

```ts
interface SemanticTokens {
  resultId?: string
  data: readonly number[]
}
```

`data` 是 LSP 相对编码的五元组 `deltaLine / deltaStart / length / tokenType /
tokenModifiers`，其中 `tokenType` 和 `tokenModifiers` 只是索引 / 位集，含义由
`initialize.result.capabilities.semanticTokensProvider.legend` 决定：

```json
{
  "tokenTypes": ["keyword", "function", "variable", "string", "comment", "type"],
  "tokenModifiers": ["declaration", "readonly"]
}
```

W3 要把 `semanticTokens` 接到编辑器做语义高亮覆盖层时，契约里没有任何字段能把
legend 传给消费方：

- LSP 引擎已保存 `serverCapabilities`，但 `semanticTokens` 响应只回传 `data`，
  editor 拿不到索引 → 类型 / 修饰符名的映射；
- 让客户端猜一份内置 LSP 标准类型表，会在服务端自有 legend（顺序不同、带自定义
  类型）上画错颜色，也违反「provider 声明什么，UI 只消费什么」；
- 让客户端额外发一次 initialize 或另立端点，会重复握手状态、扩大 v2 UI 的传输面，
  而 feature 响应本身已经够表达这一份纯数据。

`signatureHelp` 的 DTO 形状本身够用，但 W3 通用 UI 还需要把触发、active 索引归一、
参数 label 的两种形状（字符串 / `[start, end]` 偏移切片）以及关闭 / 清理时机写成
稳定约定，避免每个消费方各自解释。

## 决定

### 1. `SemanticTokens` 增加可选 `legend`

`packages/base/dsh-ide-shared/src/language-v2/dto.ts`：

```ts
interface SemanticTokensLegend {
  readonly tokenTypes: readonly string[]
  readonly tokenModifiers: readonly string[]
}

interface SemanticTokens {
  readonly resultId?: string
  readonly data: readonly number[]
  /** ADR-0037：与 LSP semanticTokensProvider.legend 同形的索引表；缺失 = 不猜索引。 */
  readonly legend?: SemanticTokensLegend
}
```

- **纯加法、向前兼容**：旧 provider / 旧缓存只返回 `{ resultId?, data }` 仍然合法；
  `isSemanticTokens` 只在 `legend` 出现时要求它是合法 legend。
- `legend.tokenTypes[i]` 是 `tokenType === i` 的类型名；`tokenModifiers` 同理，
  `tokenModifiers` 位集第 `i` 位对应 `legend.tokenModifiers[i]`。名字是任意非空
  语义字符串；服务端可只给标准 23 种类型的一部分，也可自定义。
- `validateFeatureResponse('semanticTokens', 1, value)` 接受带 / 不带合法 legend 的
  响应；`legend` 非对象、缺 `tokenTypes` / `tokenModifiers` 任一字段、字段不是
  字符串数组时拒绝（`invalid-response`）。空数组是合法退化值。
- `data` 的编码、`resultId` 与请求 DTO（只有 `uri`）都不变。

### 2. LSP 引擎从 initialize 握手取 legend 并随结果附加

`packages/base/dsh-ide-languages/src/host/lsp`：

- `semanticTokensLegendFromCapabilities(serverCapabilities)` 只读
  `semanticTokensProvider.legend`：`tokenTypes` / `tokenModifiers` 过滤成字符串数组
  （非数组字段按缺失退化）；provider 只有 `full` / `range` 等布尔或 options、没有
  `legend` 对象，或 `legend` 对象没有任何数组字段时返回 `undefined`。不伪造默认表。
- `LspSession` 在 `initialize` 成功时保存 legend，并在转换 `semanticTokens` 结果时
  把它作为 `SemanticTokens.legend` 附上（副本，不与 `serverCapabilities` 共享数组）。
  服务端没给 legend 时响应仍保留 `data` / `resultId`，只是没有 `legend`。
- `textDocument/semanticTokens/full` 的 `data` 原样保留（仍要求全部是有限数字）；
  不改变能力收窄——`semanticTokensProvider` 存在即支持 `semanticTokens`，与是否带
  legend 无关。
- 不支持 `full` 增量 / range 语义 token：v2 只请求 `full`，每次响应带完整 legend。

### 3. 编辑器对 `semanticTokens` 的消费约定（`dsh-ide-files`）

- **没有可用 legend 就不高亮**：`legend` 缺失、形状非法或 `tokenTypes` 为空时安静
  清空覆盖层，绝不猜 `tokenType` 索引。失败的响应 / 超时 / 无 provider 同样清空。
- 五元组按 LSP 相对编码解码：行号 / 列号是 0-based，列与 `length` 是 UTF-16 code
  unit（与 CodeMirror `Text` 索引一致）。行内起始列或结束列越出该行、行号超出文档、
  `length <= 0`、delta 或字段非非负整数时丢弃对应 token；负 / 非整数 delta 使后续
  位置不可信，停止解码。单次解码最多 100,000 枚 token。
- 语义高亮是**覆盖层**：只生成 `Decoration.mark({ class })`（StateField 提供
  `EditorView.decorations`），不删改语法高亮、不替换文本、不提供 widget。class 为
  `dsh-files-sem-tok` + `dsh-files-sem-tok-<type>`（仅对一组标准常见类型定义专属
  颜色），未知类型 / 越界 `tokenType` 退化为 `dsh-files-sem-tok-unknown`；命中的
  modifier 位按名追加 `is-<name>`（只接受安全标识符）。颜色 / 样式规则在
  `packages/base/dsh-ide-files/src/client/styles.ts`，只用平台 `--dsw-*` 令牌。
- 打开文件即请求；文档变化时先丢弃旧覆盖层（位置已不可信），debounce 250ms 后按新
  文档全文重请求；旧请求作废，迟到响应不写回。切文件 / 重配 / 卸载取消定时器与
  在途请求。请求与状态更新均不在 `ViewPlugin.update` 中同步 `dispatch`（避免
  CodeMirror 更新期间重入），清空由 StateField 对 `docChanged` 自动完成。
- 默认开启；本地键 `dsh-devtools:files:semantic-tokens:v1`（`'0'` 关闭），调用方可传
  `isEnabled` 覆盖；关闭时不发请求并清空已有覆盖层。
- 该模块只消费 `SemanticTokens` 的结构形状，不 import `dsh-ide-languages` 运行时。

### 4. 编辑器对 `signatureHelp` 的消费约定（`dsh-ide-files`）

DTO 与请求上下文沿用 ADR-0035 冻结的形状，不改线协议：

- **触发**：编辑器检测文档变更后、光标前文本去掉尾随空白以 `(` 或 `,` 结尾，且该
  字符不在字符串 / 行注释 / 块注释中、最近未闭合的括号是 `(` 时，请求
  `signatureHelp`，`position` 为 0-based line / UTF-16 character，
  `context = { triggerKind: 'triggerCharacter', triggerCharacter: '(' | ',' }`；
  手动触发（`invoke`）用 `triggerKind: 'invoked'`。词法扫描是通用简单实现，不按
  语言分支。`)`、普通字符、字符串 / 注释内、数组 / 对象字面量内的逗号不触发。
- **归一**：`SignatureHelp | null` 中 `activeSignature` 非整数或越界回退 0；
  `activeParameter` 先截断为整数，再相对选中签名的参数数校验，越界或缺失回退 0；
  没有合法签名 / null 时安静隐藏。参数 `label` 为 `[start, end]` 时按签名 `label`
  切片（非法偏移 → 空文本且不高亮）；为字符串时保留文本，并在签名第一个 `(` 之后、
  上一个参数命中位置之后按序查找区间（重复参数名各落各位；找不到不高亮）。按设计
  不解析 Markdown，也不消费 `documentation` 的富文本，只作可选纯文本字段保留。
- **展示**：在光标处用 CodeMirror `showTooltip` 展示选中签名的 `label` 分段（active
  参数带 `is-active`）、参数列表（active 参数带 `is-active`，空 label 显示省略号）；
  多个签名时显示 `activeSignature+1 / signatures.length` 计数。样式只看平台令牌。
- **刷新 / 关闭**：文档变化时 tooltip 状态立即清空，触发字符会发起新的
  `triggerCharacter` 请求；`)` 等非触发输入、选区移动、失焦、Esc（仅可见时消费）、
  切文件 / 重配 / 卸载都会隐藏并使在途请求作废。请求失败 / 超时 / 无 provider /
  空结果安静隐藏，不抛、不阻塞编辑。所有请求带单调令牌，响应后再校验光标位置与
  触发上下文，避免旧签名画到新位置。
- 无独立持久化开关；`signatureHelpExtension` 只在调用方确认文件有 v2 languageId
  且会话 / 路径齐全时安装。

## 影响

- 旧服务端 / 旧响应不需要改动即可继续工作（无 legend → 无语义覆盖层）；新 LSP 引擎
  对正常提供 legend 的服务端自动让编辑器获得准确类型映射，不依赖任何具体语言。
- 第三方 UI 可直接消费 `FeatureResponse<'semanticTokens'>.legend`，不需要再复制
  内置类型表；不提供 legend 的 provider 只是没有语义高亮，不会被判为失败。
- 本次不包含增量 / range 语义 token、多行 token（客户端能力声明
  `multilineTokenSupport: false`）、legend 变更单独通知或独立设置页；后续若需要，
  仍以加法字段 / 新 ADR 扩展。
- 验证边界：契约、LSP 引擎、编辑器 module 级测试（Node + DOM 桩）通过；真实浏览器
  像素 / 主题对比度与真实语言服务器（如 pyright、tsserver）的 legend / signatureHelp
  行为尚未在本工作包内验收。
