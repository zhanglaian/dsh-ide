# @zhangzhian/dsh-ide-files

## 0.11.1

### Patch Changes

- @zhangzhian/dsh-ide-shared@0.11.1

## 0.11.0

### Minor Changes

- f2e98f6: 编辑器编辑体验补充：
  
  - `editing.brackets` 支持单字符对称规则（引号），编辑器据此自动补齐成对引号并把光标放在中间；Java、Python、TypeScript/JavaScript、Vue 与内置语法包补齐双引号/单引号（脚本与 Vue 另含反引号）。
  - 键盘映射新增 `editor.startNewLine`（默认 `Shift+Enter`，对齐 IDEA 的 Start New Line）：在当前行下方新起一行、保留当前行内容并保持缩进；在补全弹窗打开时也不被 `Enter` 的接受补全行为占用。补齐 8 套 locale 文案。

### Patch Changes

- f2e98f6: 修复编辑器片段补全：
  
  - 片段展开器迁到 shared 的 `./snippet` 供语言层与编辑器共用；初始光标按编号最小的非零 tabstop 定位，并选中首个占位符的默认文本（没有 tabstop 时回退 `$0` / 末尾）。
  - LSP 标记为 `snippet` 的补全项（如 JDT LS 的 `sout`、`if`、`fori`）在插入前展开 `${…}`、`$TM_SELECTED_TEXT` 等语法并设置首个占位符选区，不再原样插入占位符符号。
  - 无参方法/函数/构造器补全（如 JDT LS 的 `label()`）没有占位符时，接受后光标自动落入尾部空括号内，不再停在 `)` 后面。
  - 内置片段补全提高排序优先级，避免 `sout` / `if` 等精确片段被 `filter: false` 的语言服务普通候选压住而默认选中原文或无关类名。
- Updated dependencies [f2e98f6]
  - @zhangzhian/dsh-ide-shared@0.11.0

## 0.10.0

### Minor Changes

- f42ca1b: 测试入口迁到编辑器行号旁，移除 IDE 面板中的测试菜单：
  
  - 编辑器新增测试 gutter：Java / Python / TypeScript / JavaScript / Vue 的测试定义行号旁显示 ▶，点击先保存当前文件再运行该行对应的测试项；参数化用例同线合并为一组，运行中可点击取消，图标与 tooltip 展示运行 / 通过 / 失败 / 跳过及失败原因 / 输出尾。
  - `dsh-ide-runs` 新增 `devtoolsTest` 编辑器服务：按文件发现测试、单项 / 同线测试运行、取消、结果状态与订阅；旧的右侧 Tests 工具窗及底部工作台 tests pane 全部删除。
  - `python#test` 发现结果补齐测试定义的 `range`（顶层 / 异步 / 类方法 / 嵌套类 / 参数化），并只对默认 pytest 测试命名做文件级发现。
  - `java#test`、`typescript#test`、`vue#test` 文件级发现跳过明显非测试文件；`vue#test` 默认发现补 `--includeTaskLocation` 并修正 staticParse / runtime 两种 location 基准，保证每个测试项拿到正确的 0-based range。
- 340a6e0: 新增 Batch 3 G1 Agent 协作 UI：
  
  - G1a：`file` 右键菜单「在 IDE 编辑器中打开」，仅本地工作区内文件，复用统一打开选路（空白会话/右栏全屏等），不改变 DSH 对话文件链接默认行为；
  - G1b：会话标题栏 Follow Agent 开关（默认关闭、本地持久化），经客户端 session 事件实时跟随当前会话成功完成的 `read`/`write`/`edit`/`apply_patch`/`str_replace_editor` 调用（含 PTC 子调用）；dirty 文档不自动重载，切会话/关闭/卸载时退订并释放 retain；
  - 8 套 locale 与 48 项新测试；不重造 diff 审阅 UI，不做逐 hunk 接受/拒绝。
- 340a6e0: 修复编辑器可靠性问题（2026-12-29 真机验收与复验）：
  
  - **未保存草稿跨视图保留**：未保存文本/基线按页签身份（session + path + seq）保存在进程内草稿仓库；切到对话等视图再切回不再丢失，dirty 状态在卸载后仍成立，Follow 的 dirty 保护与页签脏圆点保持有效；保存、显式重新载入、关闭页签、会话淘汰与插件卸载时清理草稿；同页签多视图共享、不同 seq/会话隔离；
  - **草稿下打开引用/Follow 真正切回编辑区**：`activateOpenTab` 在激活已有页签后调用 `activateTab()`，避免只显示「已打开」通知却停留在对话视图；
  - **Inline Assistant 的 Esc 取消兜底**：生成时输入框禁用导致焦点可能落到页面 body，新增 document 级 Escape 监听（浮层挂载期间有效），保证 Esc 能取消生成且不写入；浮层内原有 Esc 处理保留。
- 340a6e0: 新增 Batch 3 H Inline Assistant（编辑器选区改写）：
  
  - 编辑器工具栏选区入口与 `editor.inlineAssist` Keymap 命令（默认不占键）；指令输入浮层、diff 预览、确认后应用并保存，保留撤销栈；取消/超时/文档或磁盘变化/分栏冲突/保存失败均给出可读结果且不静默覆盖；
  - `DevtoolsFilesService` 新增 Typert Remote `inlineAssist` 与 `inlineAssistStatus`：复用文件包现有鉴权/围栏/取消，路径与选区/预算校验，通过 `ctx.llm` 在 Host 调模型（无模型/无路由/禁用/截断/空结果返回结构化失败，浏览器不接触凭据）；
  - 新增 `inlineAssistEnabled`（默认 true）与 `inlineAssistProvider` / `inlineAssistModel` / `inlineAssistReasoningEffort` 配置；8 套 locale 与相应测试；不新建聊天线程，不提供 Agent 直接调用的 Inline Assistant 工具。
- 666bc38: Language Platform v2 大切换（W7）与语言中心收口（W8），以及随后四项基础能力回归修复（W9）：语言、编辑器语言、provider 与执行领域统一走 v2 注册面，删除全部 v1 语言服务面；同时补上按语言组织的语言中心（设置 / 状态 / 日志 / 重启停止 / 受管产物安装）并把 IDE 数据根迁到 `~/.dsh/dshIDE`。W9 恢复按语言域的配置节与底部状态条、类源码 / 外部只读文档，并修复编辑器文字语法高亮。
  
  ### v2 架构
  
  - **`dsh-ide-shared`**：提供 `@zhangzhian/dsh-ide-shared/language-v2` 纯契约（manifest schema v1、身份 / 角色 / 能力词表、Feature Catalog v1、DTO、`ProviderFailure`、WorkspaceEdit v2、设置 Schema、权限端口、EditorLanguageContribution、解析纯函数）；诊断 DTO / 归一迁到 `./diagnostics`，`DebugBackendLike` 在 `./debug`，`DebugEndpoint` 在 `./dev`，运行锚点注册面 `./run-anchor` 保留；新增 `./ide-home` 服务端 helper（默认 IDE 数据根 `~/.dsh/dshIDE`、`DSH_IDE_HOME` 覆盖、缓存根 `<ideHome>/cache/`），工具链 / 语言服务 / 全局设置 / 语言平台设置 / 调试浏览器 profile 等统一经它解析默认根。
  - **`dsh-ide-languages`**（基础包）：宿主提供 `ctx.devtoolsLanguagePlatform`（v2 注册 / 解析 / 生命周期 / LSP 引擎）、`ctx.devtoolsRoleGateway`、`ctx.devtoolsKnowledge` 与只读知识工具；客户端提供 `ctx.devtoolsEditorLanguages`。保留 `POST /devtools-languages/feature`、`POST /devtools-languages/workspace-edit`、`GET /devtools-languages/providers`、`POST /devtools-languages/settings`，并新增 `GET /devtools-languages/servers`、`POST /devtools-languages/server-action`（重启 / 停止）、`GET /devtools-languages/server-logs`、`GET /devtools-languages/artifacts`、`POST /devtools-languages/artifacts/install`、`POST /devtools-languages/artifacts/cancel`。宿主新增受管产物安装器 `src/host/artifact-install/`（下载、sha256、tar.gz / zip、npm 包精确版本安装、槽位锁、取消、进度、原子落位、`runtime.json`、`registry.json`、日志脱敏），不依赖 v1 install-core。
  - **`dsh-ide-runs`**：执行底座、运行 / 调试 / 测试 UI 与远端 API 继续提供，数据源切到 v2 `devtoolsLanguagePlatform` / `devtoolsRoleGateway` 的 provider；新增运行领域注册面 `ctx.devtoolsRunDomain`（`runTypes` / `vias` / `devLoops`，核心播种通用模板 / via），保留 `devtoolsRunAnchors`、`devtoolsExecution`、`devtoolsJvmDebugBackend`。调试经 v2 `debug-adapter` provider（同进程后端 `createBackend` 或外部 DAP `resolveAdapter`）。全局设置、工具链与 IDE 缓存默认根同步切到 `~/.dsh/dshIDE`（IDE 专属缓存在 `<ideHome>/cache/`），细粒度旧环境变量继续兼容。
  - **`dsh-ide-files`**：编辑器语言层改为内置 v2 消费（`devtoolsEditorLanguages` + provider 列表 + feature / workspace-edit 端点，携带未保存 overlay）；Problems 基于 v2 聚合诊断。
  - **`dsh-ide-workbench`**：删除旧语言服务设置页、旧语言服务状态条 / 文案注册面与语言服务节；工具链节、域级高级节保留；原「提供者设置」节重构为「语言服务与工具」（节 id 仍为 `provider-settings`），按语言中心实现：按 `/devtools-languages/providers` 顶层 `languages` 分组（多语言 provider 合并、无语言归入「其它工具」），有 Schema 的渲染 Schema 表单、无 Schema 的紧凑只读行；状态卡消费 `/servers`（运行 / 停止 / 失败、重启 / 停止 / 查看日志）；受管产物行消费 `/artifacts`（安装 / 取消 / 重试、进度 / 版本 / 路径）；端点不可用时降级提示，不阻断设置。
  - **`dsh-ide-builtin-syntax`**：继续经 `devtoolsEditorLanguages` 提供内置语法与编辑元数据，含在基础 fixed 组内。
  - **语言 / 构建 / 运行时包**（`dsh-ide-lang-java` / `-python` / `-typescript` / `-vue`、`dsh-ide-build-maven` / `-gradle`、`dsh-ide-runtime-node`）：入口 v2-only；包根 `dsh-pack.json`（manifest schema v1）+ `devtoolsLanguagePlatform.register` 注册语言 / provider；运行锚点注册到 `devtoolsRunAnchors`，runTypes / vias / devLoops 注册到 `devtoolsRunDomain`；调试走 v2 `debug-adapter` provider；删除 v1 注册导出，业务模块保留在包内。内置 language-server provider 新增 v2 `settingsSchema`（`java#jdtls`、`python#pyright`、`typescript#language-server`、`vue#language-server`），并通过可选 `artifacts(context)` 在服务器缺失或禁用时仍向语言中心暴露受管产物声明（Java server / jdk、Python server / python、TypeScript / Vue server / typescript）。
  
  ### 语言中心与 v2 设置
  
  - **设置字段**：内置 language-server 的 Schema 提供 `enabled: boolean`、`binary.{path, arguments, env}`；`java#jdtls` 另有 `jdkPath` / `maxHeapMb`，`typescript#language-server` 与 `vue#language-server` 另有 `typescriptPath`。`binary.path` 为空表示自动发现 / 受管，非空表示自定义可执行文件或安装根（不需要 auto/manual 选择）；`arguments` 追加到启动参数，`env` 为 `KEY=VALUE` 字符串数组（空项 / 无 `=` 忽略，同键覆盖）。
  - **合并与生效**：设置按 Schema 默认 → 用户全局 → 工作区项目合并，项目层以工作区根为键保存在用户本机数据里、按会话 `root` 读取，多根互不串；保存后使对应 provider 的 LSP 会话失效，下次请求自动懒启动。
  - **状态 / 日志 / 重启停止**：`GET /devtools-languages/servers` 列出运行 / 停止 / 失败状态及错误与日志尾；`POST /devtools-languages/server-action` 的 `restart` / `stop` 释放会话并清除最近失败，下一次请求自动懒启动；`GET /devtools-languages/server-logs` 返回最近日志与失败 tail。失败记录与日志环在会话移除后仍保留，语言中心状态卡消费同一份视图。
  - **受管安装 / 更新**：新安装器负责下载、sha256 校验、归档 / npm 包安装、锁、取消、进度、原子落位、`runtime.json`、`registry.json` 与 redaction；受管产物落在 `<ideHome>/language-servers/<service>/<version>/` 与 `<ideHome>/runtimes/<artifactId>/<version>/`，安装记录在 `<ideHome>/registry.json`。默认只解析已有安装，**不静默联网下载**：缺服务器时在语言中心显式安装 / 取消 / 重试，自定义 `binary.path` 不触发下载；安装成功清理对应 provider 的 LSP 会话与失败记录。
  - **明确不恢复**：v1 `trace` / `installPolicy` / 版本固定 / 产物 auto-manual 表单 / 旧 v1 端点 / 状态文案注册面；旧语言服务设置命令只作一次性迁移与告警。
  
  ### W9 基础能力回归修复
  
  - **编辑器语法高亮**：修复客户端 bundle 各自内联 `@codemirror/state` 等运行时而导致语法扩展跨实例被 CodeMirror 静默拒绝的问题。`dsh-ide-files` 客户端成为唯一 CodeMirror / Lezer 运行时出口；`dsh-ide-builtin-syntax` 与 4 个语言包的浏览器 bundle 通过 `dsh.client.external: ["@zhangzhian/dsh-ide-files/client"]` 共享实例（源码与测试仍按原 import 编译）。
  - **底部语言服务状态条**：`dsh-ide-workbench` 在任务状态条恢复 v2 语言服务入口和弹层（状态 / 健康、根、失败原因、日志、重启 / 停止）；共享轮询 `/servers`，按 server 隔离错误，无 server 时安静隐藏；不恢复 v1 文案 / 图标注册面。
  - **按语言域的配置**：`dsh-ide-workbench` 由 `/devtools-languages/providers` 生成 Java、TypeScript / JavaScript、Python、Vue SFC 及动态语言的「语言服务」节（复用已有域声明，`javascript` 归并到 TypeScript 域）；默认仅显示 language-server、有 Schema 或可安装产物的 provider，只读技术 provider 折叠。原全局节改名「全部提供者与工具 / All providers & tools」并排在所有语言域之后，作为第三方 / 只读 provider 的兜底入口。工作台现有测试更新为 365 项。
  - **类源码与外部只读文档**：新增 v2 专用端点 `POST /devtools-languages/document`（`content` / `location` / `close`）。`file://` 文档沿用许可清单（本会话见过的 URI / 工作区与 provider `sourceRoots` 的 realpath 包含）及目录 / 2 MiB / 二进制 / UTF-8 防护，读取后对同一 URI+文本做 best-effort `didOpen`，关闭发 `didClose`。语言服务器 provider 新增 `documentProtocols` 声明：Java provider 按 `java/classFileContents` →（若服务端声明）`workspace/textDocumentContent` 的顺序提供类源码。客户端恢复 `documents/jdt.ts`、`ClassSourceViewer.tsx`、v2 文档 API 接线与类搜索结果打开 `jdt://`，错误均可读重试。
  
  W9 的主要验证：`dsh-ide-files` 1078 项、`dsh-ide-languages` 345 项、`dsh-ide-workbench` 365 项、`dsh-ide-shared` 22 项、`dsh-ide-builtin-syntax` 6 项测试通过；根测试 179 项中 176 通过 / 3 项原有 Windows-only skip。真实 jdtls / pyright 冒烟和 DSH Web 页面已验证：编辑器语法 token、状态条、按语言导航与只读类源码页；`/etc/passwd` 被文档端点拒绝。
  
  ### W10 自动安装、测试、调试与 Java 重构
  
  - **受管语言服务首用自动安装**：`dsh-ide-languages` 增加全局开关 `GET/POST /devtools-languages/auto-install`（持久化在 `<ideHome>/language-service-auto-install.json`，默认开启）。首次真正请求语言服务且 `resolveServer` 因缺失受管产物返回空时，按 provider 清单的**固定精确版本**自动安装缺失的 managed 产物（先 runtime 后 server）；`discover`、项目自带依赖、自定义路径（`binary.path` / `jdkPath` / `typescriptPath` 等）与 disabled 服务不触发下载。每个 `(providerId, root)` 进程内最多自动尝试一轮，失败不循环，显式 restart / 改设置 / 手动安装后可重试。`/servers` 在安装期间返回 `state: 'installing'` 与 `progress`。
  - **底部语言服务状态条改为逐服务图标**：`dsh-ide-workbench` 按 providerId 归并同一服务的多个工作区 root，每个语言服务一个可点击图标（Java / Python / TypeScript / Vue 旧版风格 SVG，未知语言兜底代码图标），状态角标覆盖 failed / installing / starting / ready 等；点击只打开该服务的弹层，列出各 root 的状态、失败原因、日志、重启 / 停止，并显示安装中进度。
  - **测试运行器**：`dsh-ide-runs` 暴露 `@Remote testDiscover / testRun / testCancel`（root 只取会话解析出的 workspaceFileScope，执行仍走 RoleGateway / provider 权限），在右栏开发面板新增「测试」rail 图标与工具窗（pytest / JUnit provider 通用；旧窗口式 workbench 仍保留 pane 注册）：测试树、全部 / provider / suite / 单测试运行、结果与耗时、失败消息、outputTail、点击定位、重跑失败、停止与切会话清理。Python 使用既有 `python#test` 并真实验证 pytest；macOS / Linux 上默认 `python` 返回 ENOENT 时 best-effort 回退 `python3` 一次；新增 Java `java#test`（Maven / Gradle，JUnit 5 与基础 JUnit 4，静态发现 + Surefire / Gradle XML 报告映射、子集重跑与可读工具级失败）；真实 Gradle 8.9 与 Maven 3.9.9 + JDK 21 + JUnit 5 夹具均通过（Maven 覆盖发现、全部 8 项、参数化子集和失败重跑、未知 id）。Java 测试默认按普通 Maven / Gradle 行为解析并下载缺失依赖（`offline` 默认 `false`，可显式设 `true` 加 `-o` / `--offline`）。
  - **调试增强**：`DebugBreakpoint` / `DebugSourcePosition` 增加 `condition`、`logMessage`（支持原地更新 `debugUpdateBreakpoint`，重连保持）；DAP `setBreakpoints` 传对应字段；Java JDI helper 支持条件判断与日志点（logMessage 支持 `{表达式}` 模板；条件错误可读并停住、日志模板错误输出并继续；求值器支持比较 / 逻辑 / 短路，不含算术与方法调用），调试输出区显示日志点与条件错误；新增每会话持久化 Watch（`localStorage`，暂停 / 选帧自动求值、编辑 / 删除、容错）、断点面板条件 / 日志徽标与编辑、gutter 右键编辑。真实 JDK 21 JDI 冒烟通过。
  - **Java 重构**：shared 的 CodeAction 保留 `data` / resolve；LSP 握手声明 `workspace.applyEdit`、`executeCommand`、`codeAction.dataSupport/resolveSupport`；核心新增 codeAction resolve、服务端 `workspace/applyEdit` → WorkspaceEditGateway、`workspace/executeCommand` 与 provider 扩展操作白名单（`POST /devtools-languages/execute-command`、`POST /devtools-languages/server-operation`），保持根白名单 / 超时 / 取消。Java provider 声明 `codeActions` 与 Change Signature 扩展操作；编辑器新增「重构…」入口（`Mod+Alt+Shift+T` 或页签工具栏）列出 jdtls 真实返回的 refactor 动作，支持 Extract Variable / Extract Method / Inline 与带表单的 Change Signature；真实 jdtls 1.54 四项重构均改写成功。
  
  W10 主要验证：`dsh-ide-shared` 22、`dsh-ide-languages` 366、`dsh-ide-files` 1089、`dsh-ide-workbench` 376、`dsh-ide-runs` 全量（client 225 + 新增 host 测试）通过；Java 包全量测试通过（真实 Gradle / Maven JUnit 5 + 真实 jdtls 重构）；根测试 179 项中 176 通过 / 3 项原有 Windows-only skip；真实 Python pytest、JDI 条件断点、jdtls 四项重构冒烟通过。仍有若干范围限制：测试先覆盖 Python + Java；重构先做 Java（Change Signature 表单不编辑异常列表，jdtls 未声明的其他重构命令给可读失败）；调试条件表达式能力按后端能力而定。
  
  ### W11 全面覆盖（2026-12-26 晚）
  
  - **四语言测试运行器**：`typescript#test` 支持 Node 内建 `node --test`（默认）与 Vitest 自动检测/设置覆盖，真实 TS/JS、嵌套 suite、失败/跳过、单项/失败重跑、超时与取消全部通过；`vue#test` 经 Vitest 在真实临时 Vue SFC 项目验收发现、运行、失败重跑与单项。测试工具窗统一展示 Java / Python / TypeScript / Vue。
  - **四语言重构**：TypeScript/JavaScript 语言服务声明 `codeActions`，真实 tsserver 的 Extract constant / function、Move to new file 经 `_typescript.applyRefactoring` → `workspace/applyEdit` 改源码；Vue SFC 真实 Volar 提供 Extract constant / function、模板组件提取、Organize Imports；Python 新增 companion LSP provider `python#refactor`（Lezer Python 安全 Extract Variable）；Java Change Signature 表单支持异常列表增删/替换并经真实 jdtls 验收。通用编辑器在有真实 edit 时忽略 `editor.action.*` 客户端提示命令，避免 Volar 动作被误回滚；宿主对 tsserver 的 `_typescript.rename` 客户端请求回 null。
  - **调用/类型层次**：shared + LSP 宿主新增 6 个层级 FeatureId；Java 由 jdtls 真实验证 prepare/incoming/outgoing/supertypes/subtypes；Python 调用层次由真实 pyright 验证、类型层次由 `python#type-hierarchy` 原生解析类继承；TS/JS 的 `typescript#hierarchy` 与 Vue 的 `vue#hierarchy` 用 TypeScript 编译器 API 原生回退（Vue 投影 SFC script；Volar 不声明半成品层级）。编辑器新增「调用层次」「类型层次」工具栏入口、方向切换、逐层展开与点击定位。
  - **安全删除**：通用 `documentSymbols` + `references` 核对后删除无引用声明（独占整行时清理缩进/换行，保留撤销并保存）；有引用拒绝并提示数量，查询失败不删。已 live 验证 Java 未使用与已引用方法两条路径。
  - **Local History**：保存前抓取旧版本（稀疏记录、去重、原子写、工作区隔离、单文件 30 条/512 KiB 及工作区总量上限）；工具栏弹窗支持只读快照、与当前内容行级 diff、确认恢复；live 已验证真实历史条目与差异。
  - **命中次数与四语言调试增强**：shared/runs/UI 增加 `hitCondition`（面板/gutter 可编辑）；JDI 自实现计数，真实 JDK 21 验证；Python debugpy 1.8.21 条件/命中日志点真实验证并声明能力；Node/Vue 共享 CDP 内核把 condition/hitCondition/logMessage 编译成 V8 原生断点条件 + output binding，真实 Node 22/24 与 Chrome headless 验证（每 5 组场景）。DAP 出站规范化裸 N→`>= N`、`= N`→`== N`、`!= N`→`@HIT@ != N`。debugpy 上游 condition+hitCondition 组合语义限制写入代码注释/README/测试。
  - **旧项目配置迁移**：项目 `mode=auto` 覆盖全局手动路径时迁为项目层显式空串（=自动），不再只 warning；项目作用域新增「重置为默认值」并保留「清除覆盖」语义，真实设置解析测试覆盖四语言。
  - **四语言受管服务真实首用自动安装**：在四个独立空 `DSH_IDE_HOME` 中通过生产同构 `LanguagePlatform`/LSP 路径真实联网完成 Java（JDK + jdtls）、Python（pyright）、TypeScript（TS runtime + language-server）与 Vue（TS runtime + Volar 2.2.12），核对固定版本/sha256/registry/runtime、installing 进度、runtime→server 顺序、二次使用不重装与进程退出；真实门控 runner 留在 `dsh-ide-languages/test/real-auto-install.test.mjs`。
  - **真实验收补充**：根测试；各包测试（见最终验证）；Java Gradle/Maven/JDI/jdtls 重构与层级；Python pytest/pyright/debugpy；TS node --test、Vitest、tsserver；Vue Vitest、Volar 与真实 Chrome CDP；Node 22/24 CDP；live DSH 已确认新工具栏入口、Java 调用层次 outgoing、安全删除持久化、历史弹窗与 Tests 面板四语言 provider。
  
  已知边界：安全删除不自动改写使用方；层级与重构是语言服务/本地解析能提供的子集（各语言 README 记录边界）；debugpy 同时设 condition+hit 为上游 OR 语义且命中先于条件；runtimes/TS/Vue 中部分原生层级分析只读磁盘（不见未保存 overlay）；R4 旧高级字段不恢复；U1 配色仍无复现证据。
  
  ### IDE 数据根与迁移
  
  - 默认 IDE 数据根从 `~/.dsh/devtools` 迁到 `~/.dsh/dshIDE`（`DSH_IDE_HOME` 覆盖）；`DSH_DEVTOOLS_TOOLCHAINS`、`DSH_DEVTOOLS_MAVEN_PROFILES`、`DSH_LANGUAGE_PLATFORM_SETTINGS` 等细粒度环境变量仍兼容。IDE 专属缓存迁到 `<ideHome>/cache/{jdtls,classpath,dependencies}`；语言服务、运行环境、工具链、`settings.json`、`language-platform-settings.json`、`registry.json` 等在同一数据根下保留原有语义。
  - 运行时插件不自动搬目录，也不新旧双写；迁移由一次性脚本显式执行，支持 dry-run、目标非空拒绝、同盘原子 rename、跨盘复制校验与失败回滚、摘要 / 备份 / 回滚说明。迁移完成后旧 `~/.dsh/devtools` 不再存在、不再读写（跨盘备份以 `.migration-backup-*` 保留在旧位置）。
  - 旧语言服务设置用 `scripts/migrate-ide-settings.mjs` 迁移：读取 `<ideHome>/settings.json` 的 `values` 与所选项目 `.dshremote/project.json` 的 `languageServices`（项目文件只读），写入 `<ideHome>/language-platform-settings.json`。映射 `enabled=false`、`server.mode=manual` + 有效路径 → `binary.path`、Java `jdk.mode=manual` + `jdk.path` → `jdkPath`、TypeScript / Vue `typescript.mode=manual` + `typescript.path` → `typescriptPath`；`version` / `installPolicy` / `trace`、Python 解释器 artifact、未知键与不可表达组合（如项目 `mode=auto` 覆盖全局手动路径）汇总 warning，不静默丢弃。写前备份、已有新设置优先、幂等、坏新设置文件拒绝迁移。
  
  ### 不兼容变更（无兼容层）
  
  - 删除 `LanguageRegistration`、`LanguageServiceDefinition`、`LanguageRegistry`、`LanguageServicesPlugin`、runs 提供的公共客户端服务 `EditorLanguageApi`、旧 `installPlan` 与 v1 语言服务 / LSP 管理器 / 构建工具 / 工具链服务实现。旧 v1 语言包必须先改写为 v2 manifest + provider，无法直接加载。
  - 删除 11 能力位、18 个 `languageService*` 端点、`editorLanguages` / `java*` 端点与 7 个失败码冻结清单；改为 Feature Catalog v1（20 个带版本 feature）+ `ProviderFailure { providerId?, domain, code, message, logTail? }` + v2 端点。
  - 删除 `devtoolsLanguages`、`devtoolsEditor`、`devtoolsRunContributions`、`devtoolsBuildTools`、`devtoolsToolchains`、`devtoolsLanguageServices`、`devtoolsLanguageServiceSettings`、`devtoolsJavaCompat`、`devtoolsJvm` 注入与 provide。
  - 删除旧语言服务设置页 / 设置键、项目配置 `languageServices.*` 字段运行时读取、`files` 的静态 `FACTORIES` / 语言专用语法表 / Java 本地兜底，以及旧语言服务状态条与 8 套 locale 中的废弃键；旧设置只由迁移脚本映射。
  - 默认数据根从 `~/.dsh/devtools` 改为 `~/.dsh/dshIDE`、IDE 专属缓存从 `~/.dsh/cache/{jdtls,devtools-dependencies,devtools-classpath}` 改为 `<ideHome>/cache/{jdtls,dependencies,classpath}`；运行时不再读写旧数据根，升级必须显式执行迁移脚本。
  - 迁移指引：v1 → v2 对照见 `docs/language-plugins/authoring.md`；新增 v2 语言包见 `docs/language-plugins/onboarding.md`；第三方 manifest / 权限 / 来源边界见 `docs/language-plugins/v2-third-party.md`；数据目录与旧设置迁移见 `docs/migrations/ide-data-dir.md`。
  
  ### 迁移命令
  
  ```sh
  # 先退出正在运行的 DSH / IDE 进程；两个脚本都可先加 --dry-run 预检
  node scripts/migrate-ide-data-dir.mjs --dry-run
  node scripts/migrate-ide-data-dir.mjs --yes
  node scripts/migrate-ide-settings.mjs --dry-run
  node scripts/migrate-ide-settings.mjs --yes
  ```
  
  `--from` / `--to`、`--project <root>` / `--no-project` 与完整安全说明见迁移文档。
  
  ### 已知限制
  
  - 新模型不恢复旧 `trace` / `installPolicy` / 版本固定；项目 `mode=auto` 覆盖全局手动路径（包括 JDK / TypeScript SDK 路径）无法用项目空值表达，迁移脚本会给出明确 warning 并跳过该项目路径覆盖，需要用户在语言中心手动调整。
  - 受管安装默认由用户在语言中心显式点击触发，不是自动静默下载；`discover` 产物只读、不可安装；自定义 `binary.path` 不触发下载；只有宿主声明的安装规格可执行（provider 不直接联网或写盘）。升级到更新版本同样不会静默联网。
  - 工具链（JDK / Python 解释器 / Node / Gradle 等）继续走现有工具链安装 / 设置链，不作为语言服务的附属产物暴露；Python 解释器 artifact（`python.mode|path`）不迁入 pyright 的 `binary.path`。
  
  ### 版本
  
  19 个公开包全部按 `minor` 记录（仓库处于 0.x 阶段）：基础 fixed 组 12 包（`dsh-ide`、`dsh-ide-shared`、`dsh-ide-runs`、`dsh-ide-files`、`dsh-ide-git`、`dsh-ide-picker`、`dsh-ide-ports`、`dsh-ide-terminal`、`dsh-ide-workbench`、`dsh-ide-config`、`dsh-ide-builtin-syntax`、`dsh-ide-languages`）锁步升版；4 个语言包、Node 运行时与 Maven / Gradle 共 7 个插件包各自独立升版。

### Patch Changes

- adfce8c: 修复 DSH 0.4 下的基础打开链路：
  
  - 平台资源地址（文件树全屏 / 空白会话的官方预览、Git 的图片/PDF/Office 预览）先把工作区相对路径接到会话根，不再向宿主发送相对路径导致 `path must be an absolute path`；
  - 普通宽度右栏单击已选中的文件仍然打开/聚焦，不再只清选区而吞掉“打开”；
  - 右栏全屏时打开 Git diff 会退出全屏，内容区 diff 不再被遮挡。
- 590cbe8: 兼容 DSH 0.4.0-rc.1 的 Workspace Files 协议变更：
  
  - `workspaceFiles` 的 `list` / `read` / `readBytes` / `stat` / `changes` 调用改为 `WorkspaceLocation`（`{ path, hostId? }`）并发送绝对路径；通过 Web 启动清单的宿主版本自动兼容旧版裸路径参数（<= 0.4.0-alpha.1）。
  - 新增 `workspaceRootOf` / `workspaceFileScopeOf` 兼容新旧 `WorkspaceFileScope`：新版读取 `roots` 绑定，旧版回退 `workspaceRoot`；Git、运行、Maven/Gradle、语言服务与文件服务的宿主侧读根统一走该 helper。
  - 修复 DSH 0.4.0-rc.1 下文件树/编辑器因 `wire field "location" failed boundary validation` 报错不可用的问题，并补充新旧协议回归测试。
- 8e5f437: 编辑器人工保存不再继承智能体会话的只读沙箱：
  
  - 编辑器保存与恢复历史版本固定以「本会话工作区可写」策略交给文件系统，不再因为当前会话是 `read-only` 而报 `file access denied under read-only mode`；
  - 工作区边界、软链接检查、版本守卫、原子写与本地历史保持不变；
  - Agent 的文件 / 命令工具仍使用自己的会话沙箱策略，只读会话仍然拒绝 Agent 写入。
- Updated dependencies [590cbe8]
- Updated dependencies [340a6e0]
- Updated dependencies [666bc38]
- Updated dependencies [a241c39]
  - @zhangzhian/dsh-ide-shared@0.10.0

## 0.9.2

### Patch Changes

- 431ebd7: 文件树右键菜单改用平台组件并补齐每一项的图标，以对齐 Git 面板样式；支持再次点击已选行、点击空白处或按 Esc 取消选中；文件与目录统一为「在文件夹显示」，均通过系统文件管理器定位（reveal）。
- 04d025d: 不再限制 DSH 版本：所有包声明 `engines.dsh: "*"`，`@deepseek-ai/dsh-*` peer 区间统一改为 `"*"`，DSH 后续升级不会再被兼容性门禁拒装。目录选择器同时补上 DSH 0.4 新增的 `workspace.dialogs.directoryFlow` 槽，编辑工作区的「添加文件夹」不再缺失。同步更新发布清单守卫测试与包 README / 语言插件编写规范。
- Updated dependencies [04d025d]
  - @zhangzhian/dsh-ide-shared@0.9.2

## 0.9.1

### Patch Changes

- @zhangzhian/dsh-ide-shared@0.9.1

## 0.9.0

### Minor Changes

- 运行锚点的发现与位置判定从基础包迁回各语言 / 运行时插件：新增客户端 detector 注册表
  `devtoolsRunAnchorDetectors`，shared 的 `anchors` 只保留通用 npm 脚本判据并移除旧的
  `anchorsOf` / `GutterAnchor` 导出。修正 Python `__main__` guard 行号与保存的
  `anchor.line` 不一致、Vue package.json 脚本行号重复计算、TypeScript 声明文件被当成
  可运行入口等问题。gutter 左键恢复直接运行，右键仍弹菜单。
  
  语言插件对 shared 的依赖改为 `workspace:^`（发布为兼容范围），构建插件同步转为
  `workspace:^`；基础组与清单包仍按 Changesets fixed 组锁步发布。

### Patch Changes

- Updated dependencies
  - @zhangzhian/dsh-ide-shared@0.9.0
