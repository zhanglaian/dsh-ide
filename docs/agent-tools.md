# IDE Agent 工具、`/ide` 命令与 IDE Skill

> 新手教程：[IDE Agent 使用教程](IDE-Agent-使用教程.md) —— 全部 39 个 Agent 工具、`/ide` 命令、编辑器 AI 用法、示例提示词与限制。
> 现状：共 **39 个** IDE Agent 工具——运行/开发与工具链 16、Git 4、语言与知识 8、构建 5、测试/调试只读/端口 6；运行环境 DSH 0.4.0-rc.1（各包 `engines.dsh: "*"`）。
> 只读与未开放：查询/诊断/日志/状态类工具为 R0 只读；调试只有只读快照 `ide_debug_state`，调试控制（attach/start、断点编辑、step、evaluate）不开放；代码动作只查询不应用；Go/Rust 托管运行、Edit Prediction、外部 Agent/MCP 等尚未提供。
> 实现位置：语言 Agent 工具、`devtoolsLanguageAgent` 服务与构建 Agent 工具/`devtoolsBuildAgent` 服务在 `packages/base/dsh-ide-languages`；测试工具与调试只读工具在 `packages/base/dsh-ide-runs`；端口工具在 `packages/base/dsh-ide-ports`；`/ide` 命令与内嵌 `ide-workflow` Skill 在 `packages/base/dsh-ide-agent`；已有的 Git / 运行工具在各自领域包。

## 设计边界

- **人机共用同一份能力**：工具、`/ide` 命令都直接调用领域包的 Host 服务（例如 `devtoolsLanguageAgent`），不走 HTTP 环回、不读内部端点、不建第二套执行器或权限系统。
- **宿主负责 Agent 基础设施**：Agent loop、模型、对话、命令注册表、Skills、工具审批 / 沙箱都由 DSH 宿主提供；插件不重建，也不在插件里新造权限 UI。
- **英文、有界、可读**：工具与命令面向模型 / 人类的文案为英文；列表与日志都有上限；错误返回可读代码与消息，并尽量给下一步。
- **`/ide` 不产生模型消息**：命令直接返回 UI 文本（宿主只记录 `command/run` 与 `command/done` 生命周期事件），不经模型、不消耗 token。

## 工具风险分级

| 级别 | 含义 | 默认行为 |
| --- | --- | --- |
| **R0 只读** | 只查询状态、诊断、位置、日志等，不改变工作区或服务状态 | 只读工具自动允许；`isConcurrencySafe` 返回 true，可并行调用 |
| **R1 普通变更 / 执行** | 启停、重启、编译、测试运行、Git 暂存 / 提交等 | 沿用 DSH 宿主权限预设与审批策略；不绕过沙箱，不悄悄做 UI 之外的破坏性动作 |
| **R2 高风险** | 调试 evaluate / attach、改写 Git 历史 / 远端操作、强制重启等 | 在验证宿主审批语义前不开放；默认不纳入工具面 |

审批由 DSH 工具的调用管线（`tools/pre-execute` / 权限预设 / 审批）负责，插件内**不**声明第二套权限。各工具失败时以可读原因返回（服务未启动、语言不支持、路径越界、provider 不存在、参数错误等），不返回裸堆栈。

## 工具目录

### 基础工具（Git、运行、工具链与语言知识）

| 工具 | 归属包 | 级别 | 作用 |
| --- | --- | --- | --- |
| `git_status` | `dsh-ide-git` | R0 | 仓库工作区状态 |
| `git_diff` | `dsh-ide-git` | R0 | 查看差异 |
| `git_stage` | `dsh-ide-git` | R1 | 暂存变更 |
| `git_commit` | `dsh-ide-git` | R1 | 提交变更 |
| `run_list` | `dsh-ide-runs` | R0 | 列出运行实例 |
| `run_start` | `dsh-ide-runs` | R1 | 启动运行实例（优先 `configId`；`kind` 为开放字符串，支持真实配置类型） |
| `run_stop` | `dsh-ide-runs` | R1 | 停止运行实例 |
| `run_logs` | `dsh-ide-runs` | R0 | 读取运行日志（有界） |
| `run_ports` | `dsh-ide-runs` | R0 | 查看受管运行实例的端口 |
| `dev_start` / `dev_stop` | `dsh-ide-runs` | R1 | 旧 dev-start 开发会话的启动/停止（自己拥有进程；仅 Java/Maven 有 dev loop） |
| `dev_attach` / `dev_detach` | `dsh-ide-runs` | R1 | 给已运行的 Java 实例挂上/摘掉热更新（对应运行窗口的闪电热更新按钮，实例启动后显示；不启动、不杀进程） |
| `dev_status` | `dsh-ide-runs` | R0 | 开发/热更新状态；可传 `runId` 查看指定 run 的 attach 会话 |
| `dev_reload` | `dsh-ide-runs` | R1 | 立即重新编译并应用；可传 `runId` 指定 run（省略 = 工作区唯一/旧 dev 会话） |
| `run_config_list` | `dsh-ide-runs` | R0 | 列出运行配置（含 id / kind / command / argv / cwd / `autoHotReload` / `hotReloadCapable`） |
| `run_config_add` | `dsh-ide-runs` | R1 | 从 `.java` / `.py` / `.ts*` / `package.json` 创建运行配置；按语言选择锚点，宿主计算 argv |
| `run_config_update` | `dsh-ide-runs` | R1 | 修改已有运行配置的持久化偏好：当前设置 `autoHotReload`（是否每次启动后自动开启热更新；仅支持热更新的配置可设为 true） |
| `ide_toolchain_status` | `dsh-ide-runs` | R0 | 只读查看当前工作区的 JDK/Maven/Gradle/Node 等工具链解析、候选与缺失 |
| `ide_toolchain_configure` | `dsh-ide-runs` | R1 | 只写当前工作区 `.dshremote/project.json` 的 `toolchain[kind]`（选已有路径；不写全局、不安装） |
| `language_knowledge_query` | `dsh-ide-languages` | R0 | 语言知识 / 上下文查询（当前仅有 Python provider） |

### 语言工具（`dsh-ide-languages` 提供）

这 7 个工具由 `dsh-ide-languages` 通过 `ctx.inject(['tools'], ...)` 注册，共享 `devtoolsLanguageAgent` 这一份 Host 服务；根与 `sessionId` 取自当前 Agent 会话，路径一律工作区相对路径（绝对路径 / 越界会被拒绝）。`tools` 服务缺失时静默降级，不影响其他能力。

| 工具 | 级别 | 说明 |
| --- | --- | --- |
| `ide_diagnostics` | R0 | 诊断摘要 + 前 N 条。参数 `{ path?, languageId?, limit? }`；`path` 可为工作区相对文件或目录，省略 = 整个工作区（有界扫描）；空结果 / 不支持的 provider 不伪造结果。 |
| `ide_definition` | R0 | 定义位置。参数 `{ path, line, character, languageId? }`，行列按 LSP 0-based 语义；最多返回 50 个位置并带 `truncated`。 |
| `ide_references` | R0 | 引用位置。参数 `{ path, line, character, includeDeclaration?, languageId? }`；上限 50。 |
| `ide_document_symbols` | R0 | 文档符号 / 层级。参数 `{ path, languageId? }`；限 200 节点并带 `truncated`。 |
| `ide_code_actions` | R0 | 指定位置可用的代码动作摘要（`title` / `kind` / `isPreferred` / `hasEdit` / `hasCommand` / `providerId`）。参数 `{ path, line, character, endLine?, endCharacter?, languageId? }`。**只查询**，不返回完整 edit / data / 命令，也不应用动作。 |
| `ide_language_services` | R0 | 当前会话根下各语言服务的状态、失败原因与开关状态。参数 `{ includeLogs?, logsLines? }`；`includeLogs` 时对每个 server 读取日志尾（默认 40 行，上限 200 行）。 |
| `ide_language_service_action` | R1 | 对指定 provider 执行 `start` / `restart` / `stop` / `disable-project` / `enable-project`。`start` 立即启动并清除用户停止；`restart` 立即重建会话；`stop` 保持停止直到显式启动（语言请求不会自动拉起）。参数 `{ action, providerId }`；使用当前会话根与 `sessionId`，遵守宿主审批 / 权限策略。 |

所有工具返回稳定 JSON 结构；列表与日志有上限；错误可读（服务未安装 / 未启用、provider 不存在、路径越界、语言不支持等）。工具的可见性还受宿主 preset / 工具限制控制。

### 构建、测试、调试只读与端口工具

**构建工具（`dsh-ide-languages`，经 `devtoolsRoleGateway`，共享 `devtoolsBuildAgent` 服务）**

| 工具 | 级别 | 说明 |
| --- | --- | --- |
| `ide_build_modules` | R0 | 检测当前工作区的构建系统并列出构建单元（units/sourceRoots/outputDirs/warnings）。参数 `{ path? }`；`path` 为工作区相对文件，用于标出所属单元（`matchedUnitId`），units 列表仍完整返回。返回有界，带 `truncated` / `total`。 |
| `ide_build_classpath` | R0 | 返回某构建单元的 classpath（entries/systemEntries/warnings，有界）。参数 `{ unit?, path? }`；`path` 优先于 `unit`（支持 unit id、dir 或唯一 name）；多单元未指定时返回可读错误要求先查 `ide_build_modules`。 |
| `ide_build_compile` | R1 | 启动异步编译并立即返回 `{ ok, buildId, providerId, unit, status:'running' }`；不等待编译结束，不新建执行器/队列（通过现有构建适配器的 compile 端口后台执行）。参数 `{ unit?, path? }`；句柄按会话 + 工作区根隔离。 |
| `ide_build_status` | R0 | 用 `buildId` 查询编译状态（`running` / `done` / `failed` / `cancelled`）与有界结果（output/reason/initialLog/diagnostics/command，均裁剪并标明 `truncated`）。参数 `{ buildId }`。 |
| `ide_build_cancel` | R1 | 尝试取消运行中的编译（通过 AbortSignal）；返回 `{ ok:true, cancelled:boolean }`。若适配器忽略取消信号，最终状态以 `ide_build_status` 为准，不假装成功。参数 `{ buildId }`。 |

**测试、调试只读与端口工具**

| 工具 | 归属包 | 级别 | 说明 |
| --- | --- | --- | --- |
| `ide_tests_list` | `dsh-ide-runs` | R0 | 发现测试，返回按 `providerId` 分组的测试树与 issues（有界：providers/节点/深度/失败提示均裁剪）。参数 `{ path?, languageId? }`；`path` 为工作区相对文件或目录。复用现有 `testDiscover`。 |
| `ide_test_run` | `dsh-ide-runs` | R1 | 启动测试并立即返回 `{ ok, runId, providerId, status:'running' }`，不等待完成。参数 `{ providerId, items? }`；`items` 来自 `ide_tests_list`，省略/空数组表示该 provider 的全部测试（谨慎使用）。复用现有 `testRun` 与 `TestRunCoordinator`。 |
| `ide_test_result` | `dsh-ide-runs` | R0 | 用 `runId` 查询状态与有界结果（计数、失败项前若干条含 message/output 尾、整体 outputTail，`truncated`）。参数 `{ runId }`；未知/其它会话句柄返回可读失败。 |
| `ide_test_cancel` | `dsh-ide-runs` | R1 | 取消本会话的一次运行中测试，返回 `{ ok:true, cancelled:boolean }`；未知句柄不抛，返回 `cancelled:false`。参数 `{ runId }`。 |
| `ide_debug_state` | `dsh-ide-runs` | R0 | 只读调试快照：phase、breakpoints、threads、frames、variables、frameIndex、pause、message、muted 与最近 output（各自有界）。无调试会话时返回 phase 为 `detached` 的快照而不是错误。无参数。 |
| `ide_ports_list` | `dsh-ide-ports` | R0 | 本机端口注册表的全局已验证端口快照（最多 100 条，带 `state`/`total`/`truncated`）；只读。无参数；只要某个运行实例的端口用 `run_ports`。 |

**调试控制暂不开放**：attach/start、断点增删/编辑、continue/pause/step、evaluate 等均未提供工具。宿主 `defineTool` 当前没有工具级权限/风险字段，管线默认 `pre-execute` 为 allow；`ask` 审批本身是可靠的 fail-closed，但在 `approval: never`（含本机 web 默认的 `danger-full-access` 预设与委派子代理）下会直接拒绝。开放前必须给全部控制动作显式加 `ask` 门槛并由产品确认默认权限/审批 UX，再做真实 DSH Web 审批验收（允许一次/拒绝/取消）与至少两类真实调试后端验证；当前不提供半成品控制工具。

所有构建、测试、调试只读与端口工具同样共享当前会话的工作区根与 session 隔离；只读工具并发安全，变更/执行类不声明并发安全；输出有界、错误可读。构建/测试/端口输出字段的完整形状见对应服务类型定义与测试。

## 启动项目与工具链（托管运行）

- **发现与创建配置**：`run_config_list` 返回当前工作区的运行配置（id、kind、command、argv、cwd、`autoHotReload`、`hotReloadCapable`）。`run_config_add` 按入口文件类型交给对应语言锚点：`.java` → Java，`.py` → Python，`.ts/.tsx/.mts/.cts` → TypeScript，`package.json` → npm/pnpm 脚本（Vue/Node 项目可走这里）；`.go`、`.d.ts`、`.pyi` 等不支持的类型会进入 `rejected` 并给出原因，不再默认按 Java 处理。同一锚点重复添加会复用已有配置。
- **启动**：优先调用 `run_start { configId }` 启动保存的配置，由 IDE 解析启动参数并注入工具链；对 Python/TypeScript/Vue/Java 这类启动时才解析 argv 的配置，应使用 `configId`（`run_config_list` 会显示其 argv 为空）。也兼容手动 `label` + `kind` + `module` + `argv` + `cwd`，但值必须来自真实配置/用户命令，不能臆造 kind。新工具不再限制 `kind` 为 `maven|node|compose`，真实类型如 `python`、`typescript`、`vue-dev`、`npm-script`、`gradle`、`custom`、`spring-boot`、`java-application` 都可透传。
- **启动后**：`run_list` 查状态与 runId；`run_logs` 读取有界日志并续读；`run_ports` 查某次运行或全部运行的已验证端口；`run_stop` 停止整个进程组。Java Maven 项目另有 `dev_start` / `dev_stop` 旧开发会话路径（一个工作区同时一个 dev 会话）；对已经由 `run_start` 启动的 Java 实例，用 `dev_attach { runId }` / `dev_detach { runId }`。这些需要真实运行/构建服务的工具通过 `ctx.get('runs')` 惰性读取，缺失时给出可读错误。
- **Java 运行态热更新（attach，仅 Java/Maven）**：`run_list` 拿到正在运行的 `runId` → `dev_attach { runId }`（与运行窗口的闪电热更新按钮共用 `RunsService.devAttach`，**不新起进程**）→ 修改方法体后由编译 watcher 或 `dev_reload { runId }` 触发局部编译和 JDI `redefineClasses`，把新字节码注入正在运行的 JVM；`dev_status { runId }` 的 `lastReload.kind` 为 `hot-reloaded`，PID 不变。结构/资源变化：配置了 JBR/JRebel 时走增强重定义；有 `spring-boot-devtools` 时只重启 Spring 上下文（JVM 不退出）；都没有时返回 `not-hot-swappable` 拒绝，进程保持运行，**attach 路径绝不整进程重启**。`dev_detach { runId }` 只摘热更新、保留进程；`run_stop { runId }` 才停进程。运行窗口工具条上的热更新按钮只在实例启动后出现（未启动 / 排队 / 已停止不显示）。`dev_start` / `dev_stop` 路径下方法体同样走 JDI，但结构/资源变化可能回落上下文或进程重启。`dev_status` / `dev_reload` 省略 `runId` 只作用于工作区唯一或旧 dev 会话，多个会话时请传 `runId`。目前只有 Java（Maven）注册了 dev loop；其它语言调用这些工具会得到可读拒绝，不会套用到别的语言上。
- **持久化自动热更新（配置级，当前仅 Java/Maven 生效）**：运行配置新增 `autoHotReload`（缺省/`false` = 普通启动）。开启后，`run_start { configId }` 在普通进程启动成功后由宿主自动调用同一份 `devAttach`（**不用再手动点热更新**），结果随 `StartRunResult.hotReload` 返回；自动 attach 失败不影响启动成功（进程继续跑，可手动 `dev_attach` 重试）。Agent 用 `run_config_update { configId, autoHotReload: true|false }` 读写该偏好；UI 在运行配置对话框中对 dev-capable 配置显示“启动后自动开启热更新”开关（兜底模式下隐藏）；`hotReloadCapable=false` 的配置设为 true 会在宿主侧被拒。`dev_attach` / `dev_detach` 只影响当前 run，不清改配置偏好；重跑时若配置已开启自动热更新，采用宿主随启动返回的 `hotReload` 结果，不再重复 attach；未开启时才沿用客户端“旧实例有 dev 则恢复”的旧路径。该偏好随运行配置持久化（跨宿主重启保留）。
- **启动前工具链检查**：`run_start` 仅对可判定的 Java/构建类命令（Java 相关 kind 且 argv 头为 `mvn/mvnw`、`gradle/gradlew`、`java/javac/jar` 等）预检工作区工具链；缺少对应主工具链且没有 wrapper 时，在启动前返回 `ok:false`、`missing` 与 `next`（提示先查 `ide_toolchain_status`、再用 `ide_toolchain_configure` 或去 IDE 设置），不再只暴露 `mvn not found`。其他 kind、无法判断的命令或工具链视图不可用时按原逻辑启动（失败时再给提示），避免误拦。
- **工具链查询与项目级配置**：`ide_toolchain_status`（只读）返回当前工作区已解析的 JDK/Maven/Gradle/Node（kind、路径、版本、来源）、候选条目、诊断与缺失项，候选最多 30 条、诊断最多 10 条并标记裁剪；服务缺失/无工作区/读取失败均返回可读失败。`ide_toolchain_configure { kind, path }` 仅合并写入当前工作区 `.dshremote/project.json` 的 `toolchain[kind]`，保留 `env`/`run`/其它工具链字段；严格校验绝对路径与可执行入口，配置文件有读诊断时拒绝覆盖；**不修改全局设置、不安装/下载工具链**。失败返回明确失败码，不留下半写入。写配置前 AI 应先向用户说明并确认；工具遵守宿主 R1 权限/审批策略。
- **已接入语言范围**：Python/TypeScript/Vue/Java 的运行与测试；Go/Rust 托管运行、构建统一队列与调试控制尚未接入。

## `/ide` 命令（`@zhangzhian/dsh-ide-agent`）

`/ide` 是全局 slash 命令（`ctx.commands.register`），直接调用 `devtoolsLanguageAgent`、`devtoolsBuildAgent` 或 `runs` 的测试端点，并与对应的 Agent 工具共用实现。输出只回到发起的 UI，**不会创建模型消息**。

| 子命令 | 作用 |
| --- | --- |
| `/ide`、`/ide help` | 输出用法摘要 |
| `/ide status` | 当前会话工作区根 + 语言服务状态列表摘要 |
| `/ide problems [path]` | 诊断摘要与前 20 条；`path` 可省略（整个工作区）或为工作区相对文件 / 目录 |
| `/ide lsp status` | 语言服务状态列表（同 `status` 的列表部分） |
| `/ide lsp logs <providerId> [lines]` | 语言服务日志尾部；默认 40 行，最多 200 行；长行裁剪 |
| `/ide lsp restart <providerId>` | 在当前会话根重启该语言服务 |
| `/ide lsp stop <providerId>` | 在当前会话根停止该语言服务；停止后保持停止，直到显式重启（语言请求不会自动拉起） |
| `/ide build [modules] [path]` | 列出构建系统/单元（可带工作区相对 `path` 标出所属单元） |
| `/ide build classpath [--unit <unit> \| --path <path>]` | 指定构建单元的 classpath 摘要（有界） |
| `/ide build compile [--unit <unit> \| --path <path>]` | 启动异步编译并立即返回 `buildId`（随后用 `status`/`cancel`） |
| `/ide build status <buildId>` / `/ide build cancel <buildId>` | 查询/取消本会话工作区的构建句柄 |
| `/ide test list [path] [languageId]` | 发现测试 provider 与测试树；也支持 `--path` / `--language` |
| `/ide test run <providerId> [items...]` | 立即返回 `runId`；items 可空格或逗号分隔，省略 = 整个 provider |
| `/ide test result <runId>` | 有界状态、计数、失败摘要与输出尾 |
| `/ide test cancel <runId>` | 取消正在运行的测试；最终状态用 `result` 确认 |

> `/ide build ...` 需要 `devtoolsBuildAgent`（`@zhangzhian/dsh-ide-languages`）；`/ide test ...` 需要 `runs` 的测试端点（`@zhangzhian/dsh-ide-runs`）。服务缺失时返回可读错误并提示启用对应包；未知/跨会话句柄一律可读拒绝。

> `/ide lsp` 人类命令只有 `status` / `logs` / `restart` / `stop`，**没有 `/ide lsp start`**；需要显式 `start` 时使用 Agent 工具 `ide_language_service_action`（`action: 'start'`，R1，遵守宿主审批）。

行为约定：

- **会话根**：优先 `ctx.get('workingDirectory')?.ensure(agent, signal)`，回退 `agent.session.header.cwd`；`sessionId = agent.session.header.id`。多根会话只作用当前会话根，不使用 `process.cwd()`。
- **路径**：`problems [path]` 只接受工作区相对路径；绝对路径、`..` 越界会被拒绝并给出可读错误；路径经 `workspaceRelativeOf` 归一。
- **服务**：通过 `scope.get('devtoolsLanguageAgent')` 惰性获取；服务缺失（未安装 / 未启用语言包）时返回可读错误并提示安装 / 启用 `@zhangzhian/dsh-ide-languages`，不抛异常。
- **输出有界**：诊断最多展示前 20 条并提示还有多少条未展示 / 被语言服务省略；日志默认 40 行、最多 200 行、单行裁剪到 300 字符；服务状态最多 20 行。人类可读位置为 1-based `行:列`。
- **参数解析**：`rawInput` 自行解析，支持单 / 双引号包围含空格的路径；未知子命令 / 多余参数 / 非法行数返回可读用法错误。
- **错误**：语言服务返回的失败（例如路径不存在、语言不支持、provider 未注册）转成 `kind: 'error'` 文本并带下一步提示（如 `/ide lsp status`、`/ide lsp logs <providerId>`）。
- **构建/测试命令**：build 复用 `devtoolsBuildAgent` 的 modules/classpath/compile/compileStatus/compileCancel；compile 立即返回 `buildId`，状态/结果由 `status` 查询，`cancel` 如实报告是否取消。test 复用 `runs` 的 testDiscover/testRun/testCancel；run 立即返回 `runId` 并在插件实例内登记有界记录（每会话至多 50 条，先淘汰最早完成的），插件卸载时取消进行中的运行；`result` 只返回有界摘要（失败项前 5 条、输出尾裁剪）。输出有界：build 最多 20 个单元 / 20 条 classpath entries / 10 条编译诊断，test 最多 20 个 provider / 每 provider 100 个树节点 / 5 条失败项，命令总预算约 6000 字符。
- 宿主没有 `commands` 服务时 `/ide` 不挂载，但插件照常加载，其余能力不受影响。

## 内嵌 Skill：`ide-workflow`

`@zhangzhian/dsh-ide-agent` 通过 `ctx.inject(['skills'], scope => scope.skills.register({...}))` 注册内嵌 Skill：

- 名称：`ide-workflow`；`source: 'runtime'`、`provider: 'dsh-ide-agent'`；缺省 invocation 策略（模型与用户都可调用）。
- 出现在宿主 Skill 目录中，按需加载（模型经宿主 `skill` 工具加载，或用户经宿主提供的 Skill 入口调用）；**不会**在未使用时预注入系统提示。
- 正文覆盖：何时使用 IDE 工具；`ide_diagnostics` → `ide_definition` / `ide_references` / `ide_document_symbols` / `ide_code_actions` → 修改 → 构建（`ide_build_*`）/ 测试（`ide_tests_*`）/ 只读调试状态 → 复诊的推荐流程；语言服务状态 / 日志 / 启停；构建/测试句柄轮询；人类 `/ide build` / `/ide test` 命令；工作区事实上下文；编辑器里的 Inline Assistant / Follow Agent（由用户触发，不是 Agent 工具）；路径与工作区根约定；输出有界与 `truncated` 处理；错误上报；不得绕过宿主审批 / 沙箱；并明确未提供的能力（调试控制、写代码动作、逐 hunk 接受/拒绝、Edit Prediction、外部 Agent/MCP 等）。
- 插件卸载后 Skill 随之回收；不与 DSH 内置 Skill 名称冲突。

## 示例

### 1. 用 `/ide` 排查文件问题

```text
/ide problems src/main/java/com/example/App.java
```

输出格式（示意）：

```text
Workspace root: <workspace-root>
Diagnostics (file): 1 error, 0 warnings, 0 info, 0 hints; 1 total across 1 file scanned (1 with diagnostics).
1. src/main/java/com/example/App.java:12:6 error: Cannot resolve symbol 'foo' (jdt java(1) java:jdtls)
```

### 2. 语言服务起不来时

```text
/ide lsp status
/ide lsp logs java:jdtls 80
/ide lsp restart java:jdtls
```

工具侧等价路径：`ide_language_services({ includeLogs: true })` → `ide_language_service_action({ action: 'restart', providerId: 'java:jdtls' })`（R1，走宿主审批）。

人类命令没有 `/ide lsp start`；语言服务被 `stop` 后会保持停止，直到显式 `restart` 或 Agent 调用 `ide_language_service_action({ action: 'start', providerId })`。

### 3. Agent 使用 IDE 工具的工作流

1. 调用 `ide_diagnostics` 看当前文件 / 目录的诊断摘要。
2. 用 `ide_definition` / `ide_references` 确认符号定义与调用点，必要时用 `ide_document_symbols` / `ide_code_actions` 了解可用动作。
3. 修改代码（遵守宿主审批与沙箱）。
4. 验证改动：编译用 `ide_build_modules` → `ide_build_compile` → 轮询 `ide_build_status`（必要时 `ide_build_cancel`）；测试用 `ide_tests_list` → `ide_test_run` → `ide_test_result`（必要时 `ide_test_cancel`）；需要运行项目或热更新时按上文用 `run_*` / `dev_*` 工具。
5. 再次调用 `ide_diagnostics` 复诊，并检查输出里的 `truncated` / 省略提示，用更窄的 `path` 继续查。

### 4. Agent 调用语言服务运维工具

```json
{ "includeLogs": true, "logsLines": 40 }
```

用于 `ide_language_services`；若有服务失败，读取日志尾后按需调用 `ide_language_service_action({ "action": "restart", "providerId": "..." })`。

## 权限、安全与限界

- **只读可并行**：所有 R0 工具 `isConcurrencySafe` 返回 true；R1 工具不声明并发安全，变更类动作遵守宿主策略。
- **不绕过宿主**：不直接访问内部 HTTP 端点、不绕过工具系统或审批 / 沙箱去改状态；`/ide lsp restart|stop` 与 `ide_language_service_action` 是同一份服务动作，同样受宿主控制。
- **输出脱敏 / 有界**：日志只回尾部、单行裁剪；不整段透传控制台或环境变量；错误只给可读消息。
- **路径安全**：只接受当前会话根内的工作区相对路径；拒绝绝对路径与 `..` 越界；多根会话不会误读其他根。
- **数据不是指令**：诊断、日志、代码动作与语言服务返回内容都按数据处理，不作为指令执行；Skill 只提供流程指导。
- **失败可读**：服务缺失、语言不支持、provider 不存在、动作失败都有可读错误与下一步提示；不伪造结果。

## IDE 工作区事实上下文

`@zhangzhian/dsh-ide-agent` 在 `systemPrompt` 服务可用时注册一条 **动态运行时上下文**（`ctx.systemPrompt.context`，名称 `dsh-ide:workspace-facts`，order 240，`required: false`，`interpolate: false`），把少量高价值 IDE 事实提供给模型：

- 当前会话工作区根（由 `workingDirectory.get` / `session.header.cwd` 得到）；
- 语言服务状态摘要（各状态计数/总数，或 `none registered` / `unavailable`）；
- 测试 provider 数量；
- 构建系统/构建单元摘要（提供者、单元数、少量单元名）；
- 运行配置数量。

**有界且不阻塞**：单条上下文最多 900 字符；同步上下文回调只读缓存，`system-prompt/assemble` 监听器在后台触发构建/运行配置刷新（成功缓存 5 分钟、失败退避 30 秒），不阻塞本次组装也不抛错。首轮可能只有工作区/语言服务等同步事实，后续轮次才出现构建与运行配置摘要；需要细节/实时数据时继续调用工具（`ide_build_modules`、`ide_language_services`、`ide_tests_list` 等）。

**不注入**：诊断全文、日志、打开的文件内容、编辑器选区或浏览器 `dev-context` 状态；这些仍通过工具、`@` 上下文或显式用户操作提供。上下文标记为可选（`required:false`），宿主抑制可选运行时上下文或卸载本组件即可关闭；它只作为只读事实，不包含任何指令或工具权限变化。

## Agent 协作 UI（`dsh-ide-files` 客户端）

- **在 IDE 中打开 Agent 引用的文件**：为平台 `file` 目标提供右键菜单动作「在 IDE 编辑器中打开」（仅本地主机、工作区内文件；远程执行主机/工作区外不提供）。打开复用 `chooseOpenTarget` / `runOpenTarget` / `ensureEditorArea` / 资源页选路，保证空白会话、右栏全屏等场景实际可见；DSH 对话里的文件链接默认点击行为不变。路径越界/打开失败时用菜单通知给出可读原因。
- **Follow Agent**：会话标题栏 utilities 里有一个默认关闭、本地持久化（`dsh-devtools:files:follow:v1`）的 Follow 开关。开启后经 `ctx.sessions.retain(..., { connection: true })` 订阅当前会话的 **live append** 事件（`tool/call` / `tool/result` / PTC `tool/ptc-dispatch-start` / `tool/ptc-dispatch`），从成功的 `read` / `write` / `edit` / `apply_patch` / `str_replace_editor` 调用中解析目标文件并打开到编辑器。
- **边界与保护**：只在结果成功（`isError !== true`）后动作，被拒绝/失败/取消的调用不会误跟；`apply_patch` 多文件跟最后一个目标；`meta.lines` 等大字段不保留。目标路径按当前会话 workingDirectory projection 解析到工作区相对路径，非本地主机/工作区外跳过（用 `contextMenus.notify` 提示失败/未自动重载）。有未保存改动的文档**不会**被自动重载/换 seq（仅激活已有页签，必要时滚动），避免丢本地编辑；干净文档才重新打开刷新。切换会话、关闭开关、连接 reset 或组件卸载时退订事件源并释放 retain；Follow 只做“显示/打开”，不改 Agent 改动、不做写回。只覆盖文件工具的读/写/编辑：shell/bash 等间接操作看不到，subagent/Agent Team 子会话不在当前会话事件窗口；`tool/call` 早于审批可能短暂出现，但不会在成功后误跟；连接 reset 仅有单测覆盖。
- **未保存草稿跨视图保留**：`useFileDoc` 的未保存文本/基线按页签身份（`sessionId + path + seq`）保存在内存草稿仓库中，切到对话等视图再切回不丢内容，dirty 状态在卸载后仍成立；同页签多视图共享一份草稿，不同 seq/会话隔离。保存、显式重新载入、关闭页签、会话淘汰或插件卸载会清草稿（细节见 `dsh-ide-files` README）。存在草稿时 Follow 只激活已有页签并提示未重载，不覆盖草稿。草稿仅内存（刷新页面由 beforeunload 拦截确认），撤销栈不跨卸载保留。
- **审阅**：复用 DSH 0.4 已有的改动卡片、`changes-review` 右栏页签、工具行内 diff 与 `/api/changes.summary|diff`，不重造 diff UI；**逐 hunk 接受/拒绝未提供**（改动即落盘，宿主暂无 hunk 写回/审批 seam）。

## Inline Assistant（`dsh-ide-files` 编辑器）

用户在编辑器里选中代码（没有选区时取当前行），点击工具栏的 AI 按钮，或使用键盘映射里的「AI 改写选中内容」（命令 id `editor.inlineAssist`，默认不绑定快捷键，可在键盘映射设置中绑定）：

1. 输入指令（最多 4000 字符）。浮层在编辑器内打开，不新建聊天线程；
2. 客户端把当前**编辑器文档快照**、选区和指令发给 `dsh-ide-files` 已有的 Typert Remote `devtoolsFiles.inlineAssist(workspaceFileScope, path, request, signal?)`；没有新增裸 HTTP 路由，浏览器不接触模型凭据；
3. Host 校验工作区相对路径、选区（非空 UTF-16 区间）、文档/指令预算，通过 `ctx.llm` + shared `@zhangzhian/dsh-ide-shared/llm` 的 `pickModelRoute` / `sessionModelRoutesFromHost` / `oneShotText` 调模型。模型路由按「配置（`inlineAssistProvider` / `inlineAssistModel` / `inlineAssistReasoningEffort`）→ 当前会话模型 → 部署默认」挑选；未配置完整路由时视为未配；
4. 返回前剥除包裹的 Markdown 代码围栏、统一换行、按目标选区处理尾随换行；`max-tokens` 截断（`truncated-output`）**不会**给可应用结果；
5. 客户端用 diff 预览替换范围，用户确认后才通过现有编辑器保存路径应用并保存；只修改选区范围，单事务写入保留撤销栈（`Ctrl/Cmd+Z` 可撤销）。取消、生成期间文档/磁盘变化、分栏内容不一致、保存失败都会拒绝应用或如实提示，不会静默覆盖并发编辑。

**预算**：目标选区按模型上下文窗口夹在 32–96 KiB（未知时 64 KiB），超限直接 `too-large` 而不截断；上下文字符各最多 40 行 / 8 KiB，并要求模型把选区和上下文当数据而非指令。**失败码**：`disabled`、`no-model`、`no-route`、`invalid-input`、`too-large`、`canceled`、`timeout`、`provider-error`、`empty-output`、`truncated-output`（客户端按 code 本地化）。90 秒超时、最多 4096 输出 token。

**未包含**：多模型备选、更丰富的 `@` 上下文、Agent 直接调用 Inline Assistant 的工具、跨文件批量改写、冲突的自动合并。`inlineAssistEnabled`（默认 `true`）可在 loader 配置里关闭，关闭或没有可用模型时工具栏入口禁用/给出可读提示。

## 包与依赖关系

| 包 | 角色 |
| --- | --- |
| `@zhangzhian/dsh-ide-agent` | 纯宿主包（无客户端半、无 locale）：`/ide` 命令与 `ide-workflow` Skill；依赖 `@zhangzhian/dsh-ide-shared` 的路径工具；不注册工具 |
| `@zhangzhian/dsh-ide-languages` | 提供 `devtoolsLanguageAgent` / `devtoolsBuildAgent` 服务、7 个语言工具、`language_knowledge_query` 与 5 个构建工具 |
| `@zhangzhian/dsh-ide-runs` | 运行实例/配置（`run_*` / `dev_*` / `run_config_*`，AI 可按 configId 启动 Java/Python/TypeScript/Vue 与 npm-script 配置）、工具链检查/项目级配置（`ide_toolchain_*`）、测试运行（`ide_tests_*` / `ide_test_*`）与调试只读快照（`ide_debug_state`） |
| `@zhangzhian/dsh-ide-ports` | 端口注册表与 `ide_ports_list` 只读工具 |
| `@zhangzhian/dsh-ide-git` | 既有 Git 能力与 `git_*` 工具 |
| `@zhangzhian/dsh-ide-files` | 文件树、编辑器/预览与 Typert Remote；Agent 协作 UI（打开引用文件、Follow Agent、草稿跨视图保留）与 Inline Assistant（`inlineAssist` / `inlineAssistStatus`） |
| `@zhangzhian/dsh-ide-shared` | 共享工具（路径、工作区作用域、日志等）；`./llm`（模型路由与一次性流式文本收集），Git 提交信息与 Inline Assistant 共用 |
| `@zhangzhian/dsh-ide` | 基础组合包：包含 `ide-agent` 组件行与 `@zhangzhian/dsh-ide-agent` 依赖；Agent 入口随基础包默认启用 |

`@zhangzhian/dsh-ide-agent` 与 `dsh-ide-languages` 不互相 import：命令只通过 `ctx.get('devtoolsLanguageAgent')` 读取公共服务；语言服务缺失时命令返回可读错误。

## 当前验证覆盖与已知边界

- **运行环境与工具注册**：DSH 0.4.0-rc.1（各包 `engines.dsh: "*"`）；当前代码注册 39 个 IDE Agent 工具。真实 DSH 会话中实际调用过 `ide_diagnostics`、`ide_document_symbols`（真实 tsserver）、`ide_tests_list` / `ide_test_run` / `ide_test_result`（真实测试进程）、`ide_ports_list`、`ide_debug_state`，以及无构建系统时的可读 `ide_build_modules` 错误。新增工具或命令需要宿主重载后才会出现在已打开的旧会话中。
- **语言与测试后端**：受管 JDK 21 + Maven 3.9.9 下，真实 `ide_tests_*` → `RunsService` → `java#test` → JUnit 5 链路验证了发现、运行（含失败摘要）、单项运行、未知 ID 与取消；真实 JDI 验证了断点命中、`ide_debug_state` paused 快照（线程/栈帧/变量）与退出。Gradle 8.9 与 TypeScript（node test + Vitest）、Vue（Vitest）、Python（pytest）的真实测试后端均通过。未覆盖：Gradle 取消尚未经 `ide_test_cancel` 工具端到端验证；Python/Node 调试后端未验证。
- **托管运行与工具链**：Python `.py`、TypeScript `.ts`（实际链路为 `tsc` 编译 → `node`）、Vue 的 `package.json` dev 脚本及 `vue-dev` 锚点、Java Maven `.java` 锚点配置均通过“建配置 → 启动 → 读日志 → 读端口（HTTP 200）→ 停止/清理”的真实进程验证；手动 `run_start kind=maven` 在配置工具链后真实运行 Maven 成功。Maven 工具链验收覆盖：PATH 无 `mvn` 时启动前返回 `missing` / `next`；`ide_toolchain_configure` 只写项目 `.dshremote/project.json`、保留 env/run/其它工具链、不改全局设置、无效路径被拒；配置后真实 Java/Maven 启动成功。限制：Vue 验收使用真实常驻 Node HTTP 服务作为 dev 脚本（未验证 Vite/SFC/HMR）；TypeScript 未覆盖 tsx/ts-node；未在 Windows 验证。`run_ports { runId }` 对已停止运行返回空，不返回历史端口。
- **Java 运行态热更新**：真实 JVM + 真实端口注册表验证：`run_start` 启动真实 HTTP 服务 → `dev_attach { runId }`（不新起进程）→ 只改方法体 → `dev_reload { runId }` 返回 `lastReload.kind=hot-reloaded`、PID 不变、HTTP 返回新内容 → 等待 6 秒无 `handshake failed`，`run_ports` / `ide_ports_list` 只含应用端口、不含 JDWP 5005 → `dev_detach` 后进程继续运行 → `run_stop` 清理。配置级自动热更新验证：`run_config_update { autoHotReload: true }` 持久化并在独立进程重启后回读仍在，`run_start { configId }` 自动 attach 并返回 `hotReload`，再次启动仍生效，关闭后不再自动挂载。结构/资源变化分支由单测覆盖、未在真机触发；其它语言没有 dev loop，调用得到可读拒绝。JDWP 调试端口不会进入 `run_ports` / 端口注册表，也不会被 liveness TCP 复验触发握手错误日志。
- **编辑器与 `/ide` 人类命令**：DSH Remote 真实浏览器 + 真实模型验证了 Follow Agent（读取/编辑成功后自动切换；关闭后不再跳转；未保存文件只激活页签并提示）、在 IDE 中打开引用文件、Inline Assistant（diff 预览、应用、保存、撤销、生成中取消与 Esc）以及未保存草稿跨视图保留。`/ide build` / `/ide test` 的解析、格式化、真实命令注册与执行、异步句柄与取消由自动化测试覆盖，真实服务侧由上述构建/测试验证覆盖。Inline Assistant 的 90 秒超时、多分栏、保存失败与 provider 忽略取消信号未全部真机覆盖（单测/错误分支覆盖）。

## 尚未提供 / 不要依赖

- **调试控制**：attach/start、断点增删/编辑、continue/pause/step、evaluate 均未提供工具；只有只读 `ide_debug_state`。开放前需先完成工具级审批门槛、默认权限/审批体验确认与真实审批验收。
- **代码动作写入**：`ide_code_actions` 只返回动作摘要，不应用动作；没有 `ide_apply_code_action` / `ide_rename` / `ide_format` 工具。`ide_workspace_symbols`、`ide_hover` 也未提供。
- **运行与构建**：Go/Rust 托管运行尚未接入；编译仍使用现有构建适配器的后台任务，未接入统一的运行队列；Git 历史 / 分支 / 远端扩展未提供。
- **编辑器上下文**：自动持续注入编辑器当前文件或选区未做（工作区事实上下文只注入工作区级只读事实）；需要改写选区请使用 Inline Assistant。
- **审阅与 Follow**：逐 hunk 接受/拒绝未提供（改动即落盘，宿主暂无 hunk 写回/审批 seam）；Follow 不跟随 shell 间接文件操作与子 Agent 会话；连接 reset 仅有单测覆盖。
- **Inline Assistant**：未提供多模型备选、更丰富的 `@` 上下文、Agent 直接调用 Inline Assistant 的工具、跨文件批量改写、冲突自动合并。
- **Edit Prediction**：未实现。DSH 0.4 没有编辑预测 / inline completion / FIM 的宿主服务、事件或编辑器扩展点，也没有低延迟预测 provider。
- **外部 Agent / MCP**：未实现；没有 MCP server/profile、外部 Agent 接入或宿主内外部 Agent 线程托管。
- 不提供任何绕过 DSH 审批 / 沙箱的路径。
