# @zhangzhian/dsh-ide

## 0.11.1

### Patch Changes

- Updated dependencies
  - @zhangzhian/dsh-ide-config@0.11.1
  - @zhangzhian/dsh-ide-git@0.11.1
  - @zhangzhian/dsh-ide-agent@0.11.1
  - @zhangzhian/dsh-ide-builtin-syntax@0.11.1
  - @zhangzhian/dsh-ide-files@0.11.1
  - @zhangzhian/dsh-ide-languages@0.11.1
  - @zhangzhian/dsh-ide-picker@0.11.1
  - @zhangzhian/dsh-ide-ports@0.11.1
  - @zhangzhian/dsh-ide-runs@0.11.1
  - @zhangzhian/dsh-ide-terminal@0.11.1
  - @zhangzhian/dsh-ide-workbench@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [5f30f54]
- Updated dependencies [f2e98f6]
- Updated dependencies [f2e98f6]
- Updated dependencies [f2e98f6]
  - @zhangzhian/dsh-ide-config@0.11.0
  - @zhangzhian/dsh-ide-files@0.11.0
  - @zhangzhian/dsh-ide-languages@0.11.0
  - @zhangzhian/dsh-ide-workbench@0.11.0
  - @zhangzhian/dsh-ide-agent@0.11.0
  - @zhangzhian/dsh-ide-builtin-syntax@0.11.0
  - @zhangzhian/dsh-ide-git@0.11.0
  - @zhangzhian/dsh-ide-picker@0.11.0
  - @zhangzhian/dsh-ide-ports@0.11.0
  - @zhangzhian/dsh-ide-runs@0.11.0
  - @zhangzhian/dsh-ide-terminal@0.11.0

## 0.10.0

### Minor Changes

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

- 590cbe8: 兼容 DSH 0.4.0-rc.1 的 Workspace Files 协议变更：
  
  - `workspaceFiles` 的 `list` / `read` / `readBytes` / `stat` / `changes` 调用改为 `WorkspaceLocation`（`{ path, hostId? }`）并发送绝对路径；通过 Web 启动清单的宿主版本自动兼容旧版裸路径参数（<= 0.4.0-alpha.1）。
  - 新增 `workspaceRootOf` / `workspaceFileScopeOf` 兼容新旧 `WorkspaceFileScope`：新版读取 `roots` 绑定，旧版回退 `workspaceRoot`；Git、运行、Maven/Gradle、语言服务与文件服务的宿主侧读根统一走该 helper。
  - 修复 DSH 0.4.0-rc.1 下文件树/编辑器因 `wire field "location" failed boundary validation` 报错不可用的问题，并补充新旧协议回归测试。
- 340a6e0: 新增纯宿主包 `@zhangzhian/dsh-ide-agent`：注册全局 `/ide` 命令（`status`、`problems [path]`、`lsp status|logs|restart|stop`、`help`）、内嵌 `ide-workflow` Skill，并通过 `ctx.systemPrompt.context` 注入有界的 IDE 工作区事实（语言服务/测试 provider/构建单元/运行配置摘要；异步刷新、可被宿主抑制）。命令通过 `devtoolsLanguageAgent` 服务复用语言平台诊断与语言服务状态 / 日志 / 重启 / 停止，不产生模型消息，输出有界且错误可读。基础组合包接入该组件行与依赖，并更新文档、README 与包分类守卫。
- Updated dependencies [adfce8c]
- Updated dependencies [340a6e0]
- Updated dependencies [3d5a79c]
- Updated dependencies [590cbe8]
- Updated dependencies [f42ca1b]
- Updated dependencies [8e5f437]
- Updated dependencies [3d5a79c]
- Updated dependencies [f66b7b5]
- Updated dependencies [c88971e]
- Updated dependencies [3d5a79c]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [c2a2fb9]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [340a6e0]
- Updated dependencies [3d5a79c]
- Updated dependencies [5623037]
- Updated dependencies [5623037]
- Updated dependencies [666bc38]
- Updated dependencies [6a04afa]
- Updated dependencies [939571f]
- Updated dependencies [7c6264e]
- Updated dependencies [7450060]
- Updated dependencies [a241c39]
- Updated dependencies [de8f418]
- Updated dependencies [a241c39]
- Updated dependencies [afba322]
- Updated dependencies [20fa6b8]
  - @zhangzhian/dsh-ide-files@0.10.0
  - @zhangzhian/dsh-ide-git@0.10.0
  - @zhangzhian/dsh-ide-runs@0.10.0
  - @zhangzhian/dsh-ide-agent@0.10.0
  - @zhangzhian/dsh-ide-picker@0.10.0
  - @zhangzhian/dsh-ide-ports@0.10.0
  - @zhangzhian/dsh-ide-terminal@0.10.0
  - @zhangzhian/dsh-ide-workbench@0.10.0
  - @zhangzhian/dsh-ide-config@0.10.0
  - @zhangzhian/dsh-ide-builtin-syntax@0.10.0
  - @zhangzhian/dsh-ide-languages@0.10.0

## 0.9.2

### Patch Changes

- 04d025d: 不再限制 DSH 版本：所有包声明 `engines.dsh: "*"`，`@deepseek-ai/dsh-*` peer 区间统一改为 `"*"`，DSH 后续升级不会再被兼容性门禁拒装。目录选择器同时补上 DSH 0.4 新增的 `workspace.dialogs.directoryFlow` 槽，编辑工作区的「添加文件夹」不再缺失。同步更新发布清单守卫测试与包 README / 语言插件编写规范。
- 58dc9d2: 升级 `@zhangzhian/dsh-remote` 依赖到 `0.8.3`；`dsh-remote` 0.8.3 放宽了 DSH 版本限制。
- Updated dependencies [431ebd7]
- Updated dependencies [431ebd7]
- Updated dependencies [431ebd7]
- Updated dependencies [04d025d]
  - @zhangzhian/dsh-ide-files@0.9.2
  - @zhangzhian/dsh-ide-git@0.9.2
  - @zhangzhian/dsh-ide-config@0.9.2
  - @zhangzhian/dsh-ide-picker@0.9.2
  - @zhangzhian/dsh-ide-ports@0.9.2
  - @zhangzhian/dsh-ide-runs@0.9.2
  - @zhangzhian/dsh-ide-terminal@0.9.2
  - @zhangzhian/dsh-ide-workbench@0.9.2

## 0.9.1

### Patch Changes

- c5f6b07: 升级 `@zhangzhian/dsh-remote` 依赖到 0.8.2。
- @zhangzhian/dsh-ide-config@0.9.1
  - @zhangzhian/dsh-ide-files@0.9.1
  - @zhangzhian/dsh-ide-git@0.9.1
  - @zhangzhian/dsh-ide-picker@0.9.1
  - @zhangzhian/dsh-ide-ports@0.9.1
  - @zhangzhian/dsh-ide-runs@0.9.1
  - @zhangzhian/dsh-ide-terminal@0.9.1
  - @zhangzhian/dsh-ide-workbench@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies
  - @zhangzhian/dsh-ide-runs@0.9.0
  - @zhangzhian/dsh-ide-files@0.9.0
  - @zhangzhian/dsh-ide-config@0.9.0
  - @zhangzhian/dsh-ide-git@0.9.0
  - @zhangzhian/dsh-ide-picker@0.9.0
  - @zhangzhian/dsh-ide-ports@0.9.0
  - @zhangzhian/dsh-ide-terminal@0.9.0
  - @zhangzhian/dsh-ide-workbench@0.9.0
