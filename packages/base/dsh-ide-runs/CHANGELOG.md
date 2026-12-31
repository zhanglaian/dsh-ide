# @zhangzhian/dsh-ide-runs

## 0.11.1

### Patch Changes

- @zhangzhian/dsh-ide-ports@0.11.1
  - @zhangzhian/dsh-ide-shared@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [f2e98f6]
  - @zhangzhian/dsh-ide-shared@0.11.0
  - @zhangzhian/dsh-ide-ports@0.11.0

## 0.10.0

### Minor Changes

- 3d5a79c: 运行配置支持持久化的“启动后自动开启热更新”：
  
  - `LaunchConfig` 新增 `autoHotReload`（运行配置表单对支持热更新的配置显示开关，持久化随配置保存）。
  - Java/Maven 配置开启后，`run_start { configId }` / 运行配置启动成功后由宿主自动 attach 热更新，结果通过 `StartRunResult.hotReload` 返回；自动 attach 失败不阻断启动，也不重启进程。
  - 新增 Agent 工具 `run_config_update { configId, autoHotReload }`，`run_config_list` 暴露 `autoHotReload` / `hotReloadCapable`；`run_start` 返回并渲染自动热更新结果；`ide-workflow` Skill 同步说明持久化工作流。
  - `dev_attach` / `dev_detach` 保持只影响当前运行实例，不修改配置偏好；重跑在配置开启自动热更新时采用宿主返回结果，避免第二次 attach。
  - 运行配置行改为单击直接打开编辑弹窗（行内运行 / 调试 / 编辑 / 更多按钮仍各自生效，不再冒泡）；运行窗口的热更新按钮移到「停止」之后并改用闪电图标，仅在实例已启动后显示（无实例 / 排队 / 已停止时隐藏）。
- f42ca1b: 测试入口迁到编辑器行号旁，移除 IDE 面板中的测试菜单：
  
  - 编辑器新增测试 gutter：Java / Python / TypeScript / JavaScript / Vue 的测试定义行号旁显示 ▶，点击先保存当前文件再运行该行对应的测试项；参数化用例同线合并为一组，运行中可点击取消，图标与 tooltip 展示运行 / 通过 / 失败 / 跳过及失败原因 / 输出尾。
  - `dsh-ide-runs` 新增 `devtoolsTest` 编辑器服务：按文件发现测试、单项 / 同线测试运行、取消、结果状态与订阅；旧的右侧 Tests 工具窗及底部工作台 tests pane 全部删除。
  - `python#test` 发现结果补齐测试定义的 `range`（顶层 / 异步 / 类方法 / 嵌套类 / 参数化），并只对默认 pytest 测试命名做文件级发现。
  - `java#test`、`typescript#test`、`vue#test` 文件级发现跳过明显非测试文件；`vue#test` 默认发现补 `--includeTaskLocation` 并修正 staticParse / runtime 两种 location 基准，保证每个测试项拿到正确的 0-based range。
- 340a6e0: 完善 AI 对照管运行的调用与工具链检查：
  
  - `run_start` 的 `kind` 改为开放字符串并新增 `configId`（按已保存配置启动），支持 Java / Python / TypeScript / Vue 等已接入语言的配置；对可判定的 Java/Maven/Gradle 命令在缺少工作区工具链且无 wrapper 时进行启动前检查，返回 `missing` 与可操作的 next steps；
  - `run_config_add` 按入口文件类型选择正确锚点（`.java` / `.py` / `.ts*` / `package.json`），不支持的类型明确拒绝；`run_config_list` 补充返回 argv / cwd / entryPoint / expectedPort；
  - 新增 Agent 工具 `ide_toolchain_status`（只读、有界）与 `ide_toolchain_configure`（仅写当前工作区 `.dshremote/project.json` 的 `toolchain[kind]`，保留其它字段，不写全局设置、不安装）。
  - `run_ports { runId }` 不再对已停止的运行返回历史端口（只返回 starting/running 的已验证端口；未知 id 仍报错）。
- 340a6e0: 新增 Batch 2 测试与调试只读 Agent 工具：
  
  - 测试：`ide_tests_list`、`ide_test_run`（异步返回 runId）、`ide_test_result`（有界摘要）、`ide_test_cancel`；复用现有测试服务/协调器，句柄按会话隔离并有界清理；
  - 调试只读：`ide_debug_state` 返回有界调试快照（无会话时 detached）；
  - 调试控制类动作（attach/step/evaluate/断点编辑）按审批门槛暂不开放，不提供半成品工具。
- 3d5a79c: 补齐 AI 可用的 Java 运行态热更新（与底部控制台火苗按钮同一套 attach 能力）：
  
  - 新增 `dev_attach { runId }` / `dev_detach { runId }`：挂到已经运行的 Java 实例上，或只摘掉热更新而保留进程；不新起、不杀进程。
  - `dev_status` / `dev_reload` 支持可选 `runId`，可查看/重载指定运行实例上的 attach 热更新；省略时仍按工作区旧/唯一 dev 会话处理。
  - `ide-workflow` Skill 补充 Java attach 热更新流程：`run_list` → `dev_attach { runId }` → 修改方法体（watcher 或 `dev_reload { runId }`）→ `dev_status { runId }` 确认 `hot-reloaded` 且 PID 不变 → `dev_detach` / `run_stop`。
  - 当前只有 Java（Maven）注册 dev loop；其它语言调用得到可读拒绝。attach 路径方法体修改为局部编译 + JDI 热替换，不重启 JVM；结构/资源变化被拒绝或仅由 devtools 重启 Spring 上下文，绝不整进程重启。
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

- 340a6e0: 修复 DSH 下运行类 Agent 工具的注册：
  
  - 移除 `run_config_list` / `run_config_add` 输出 schema 中对象节点顶层的 `required` 数组，改用逐字段 `required: true`；
  - 移除参数 schema 中数组 `items` 上的 `required` 标记（必填由字段自身的 `required: true` 表达）；
  - 避免首个 `defineTool` 抛 `JsonSchemaError` 导致整组 `run_*` / `dev_*` / `run_config_*` 工具注册回滚；
  - 新增 runs / git / 根级工具注册守卫测试，直接走真实 DSH `defineTool`。
- 590cbe8: 兼容 DSH 0.4.0-rc.1 的 Workspace Files 协议变更：
  
  - `workspaceFiles` 的 `list` / `read` / `readBytes` / `stat` / `changes` 调用改为 `WorkspaceLocation`（`{ path, hostId? }`）并发送绝对路径；通过 Web 启动清单的宿主版本自动兼容旧版裸路径参数（<= 0.4.0-alpha.1）。
  - 新增 `workspaceRootOf` / `workspaceFileScopeOf` 兼容新旧 `WorkspaceFileScope`：新版读取 `roots` 绑定，旧版回退 `workspaceRoot`；Git、运行、Maven/Gradle、语言服务与文件服务的宿主侧读根统一走该 helper。
  - 修复 DSH 0.4.0-rc.1 下文件树/编辑器因 `wire field "location" failed boundary validation` 报错不可用的问题，并补充新旧协议回归测试。
- 3d5a79c: 修复 JDWP 调试端口被当成应用端口导致的握手失败日志刷屏：
  
  - `RunInstance` 记住 `DevState.debugEndpoint` 的 TCP 端口（如 5005），在 lsof 端口反查、`patchDev`、`dev_detach` 后的轮询与接管记录中排除它；`run_ports` / 运行面板不再暴露 JDWP 端口，`dsh-ide-ports` 注册表也不会再对它做 2 秒一次的裸 TCP 存活复验。
  - `readLogFacts` 忽略 `Listening for transport dt_socket at address: …` 行，避免日志端口识别把 JDWP 当成应用服务端口。
- c88971e: 修复 IDE 断点重启丢失与运行 / 调试工具条混淆：
  
  - 断点（含条件 / 命中次数 / 日志消息）与静音断点（忽略断点）开关按工作区持久化到独立存储域 `devtools_debug_breakpoints`；宿主或插件重启后回读并重绘编辑器 gutter，下次调试 attach 时自动应用。`applied` / `error` / `target` 等会话派生字段不落盘，存储不可用时降级为纯内存。
  - 修复调试事件流后续帧丢失 `muted` 导致「忽略断点」实际仍生效但按钮选中态 / 编辑器静音圆点消失的问题；静音态在每一帧带上，直到用户主动取消。工具条开关选中态改为平台 active 底色 + 描边 + 品牌色，明显可辨。
  - 运行窗与构建窗只保留生命周期工具条（启动或重启 / 调试 / 停止 / 热更新），不再出现继续 / 暂停 / 步进等调试按钮；有活实例时只显示「重启」，没有活实例时只显示「启动」，两者互斥交替。
  - 服务窗使用独立的 `services` 工具条变体，保留调试控制（服务成员的调试会话落在服务窗）；调试窗同样提供互斥交替的「启动调试 / 重启」，其中启动使用调试图标并以调试模式启动。
  - 调试窗与服务窗的「继续执行（放行）」改用独立的圆环播放 `IconResume` 与明确文案，不再复用启动的播放三角。
  - 调试窗补齐热更新开关（实例启动后显示在停止之后，三态与运行 / 服务窗共用同一组件和 `toggleDev` 链路）。
  - 停止 / 重启调试实例时立即清掉编辑器暂停行与线程 / 变量状态，不再等待宿主 `exited` 事件才消失；断点与静音状态保留，停止失败时重新向宿主对齐状态。
- 3d5a79c: 修复编辑器 gutter「打开运行配置」要先进一次「运行」页才弹窗：
  
  - 工作台服务新增 `selectDevPanelPane(sessionId, paneId)`，供兄弟包请求把右栏 IDE 面板切到指定内部页（写入会话记忆并通知已挂载的 DevPanel；未挂载时留给首次挂载消费）。
  - `devtoolsRun.openConfig` 打开「打开运行配置」时，先 `sidebarRight.openTab('devtools-panel')`，再通过工作台服务切到 `run` 页，确保运行配置面板挂载并消费 `requestRunConfigEdit` 的待打开请求；旧工作台无该成员时保持原有降级。
- 5623037: 修复 Java 调试启动后断点不命中的竞态：JDI 桥 attach 到 `suspend=y` 的 JVM 时会把 JDI 的 VMStart 事件集自动 resume，目标在宿主装断点之前就执行完 `main`。现在桥保留启动挂起，直到宿主（`openDebugSession`）装好断点并明确发 `resume`/CONT 后再放行，因此 `main` 起始行的断点也能稳定命中。
- afba322: 修复 Maven / Gradle 工具窗在设置里已配置可用工具链时仍报 `mvn: not found`：`runs` 合并多个 v2 toolchain provider 的环境时，不再用后一个 provider 的 `PATH` 覆盖前一个 provider 的前置目录，而是依次前置；Maven / Gradle / Node / Python 的可执行文件都能保留在运行环境中。
- Updated dependencies [590cbe8]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [666bc38]
- Updated dependencies [a241c39]
  - @zhangzhian/dsh-ide-shared@0.10.0
  - @zhangzhian/dsh-ide-ports@0.10.0

## 0.9.2

### Patch Changes

- 04d025d: 不再限制 DSH 版本：所有包声明 `engines.dsh: "*"`，`@deepseek-ai/dsh-*` peer 区间统一改为 `"*"`，DSH 后续升级不会再被兼容性门禁拒装。目录选择器同时补上 DSH 0.4 新增的 `workspace.dialogs.directoryFlow` 槽，编辑工作区的「添加文件夹」不再缺失。同步更新发布清单守卫测试与包 README / 语言插件编写规范。
- Updated dependencies [04d025d]
  - @zhangzhian/dsh-ide-ports@0.9.2
  - @zhangzhian/dsh-ide-shared@0.9.2

## 0.9.1

### Patch Changes

- @zhangzhian/dsh-ide-ports@0.9.1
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
  - @zhangzhian/dsh-ide-ports@0.9.0
