# IDE Agent 使用教程

> 适用环境：DSH 0.4.0-rc.1（已在 DSH Remote 桌面端与真实进程环境验证）。  
> 相关参考：[IDE Agent 工具、命令与 Skill 参考](agent-tools.md)。  
> 一句话理解这套功能：**把 IDE 的查错、定位、构建、测试、运行、工具链等专业能力接给 DSH 的 AI 使用，同时让你也能直接调用同一套能力。**

先记住三个入口：

1. **对 AI 说需求**：AI 会自动调用 39 个 Agent 工具；你不需要手写 JSON，也没有必要背工具名，必要时直接点名工具即可。
2. **自己在聊天框输入 `/ide ...`**：用于查看状态、诊断、构建、测试等；结果只回 UI，不产生模型消息。
3. **在编辑器里手动使用**：Inline Assistant、Follow Agent、右键「在 IDE 编辑器中打开」。

> 升级/重启 DSH 后，如果看不到新工具或新命令，请先刷新页面或重启 DSH。当前版本工具清单为 **39 个**。

---

## 目录

- [1. 三分钟上手](#1-三分钟上手)
- [2. Agent 工具全集（39 个）](#2-agent-工具全集39-个)
  - [2.1 运行、开发模式与工具链（16 个）](#21-运行开发模式与工具链16-个)
  - [2.2 Git（4 个）](#22-git4-个)
  - [2.3 语言、导航与知识（8 个）](#23-语言导航与知识8-个)
  - [2.4 构建（5 个）](#24-构建5-个)
  - [2.5 测试、调试只读与端口（6 个）](#25-测试调试只读与端口6-个)
- [3. 人类命令 `/ide`](#3-人类命令-ide)
- [4. 自动的 Skill 与工作区事实](#4-自动的-skill-与工作区事实)
- [5. 编辑器里的 AI 功能](#5-编辑器里的-ai-功能)
- [6. 常用提示词与工作流](#6-常用提示词与工作流)
- [7. 权限与安全](#7-权限与安全)
- [8. 已知边界与限制](#8-已知边界与限制)
- [9. 更多资料在哪里](#9-更多资料在哪里)

---

## 1. 三分钟上手

| 我想做什么 | 直接这样说 / 这样做 | 实际会发生什么 |
|---|---|---|
| 查某个文件的问题 | “检查 `packages/base/dsh-ide-agent/src/context.ts` 有什么错误，先解释原因。” | AI 调用 `ide_diagnostics`，需要时再用定义/引用/符号工具定位。 |
| 查符号 | “`runIdeCommand` 在哪里定义？哪些文件引用了它？” | AI 调用 `ide_definition` / `ide_references`。 |
| 编译 | “先看这个项目怎么构建，然后编译 `app` 模块并告诉我结果。” | AI 调用 `ide_build_modules` → `ide_build_compile` → `ide_build_status`。 |
| 跑测试 | “发现当前项目的测试，运行 `java#test`，只看失败摘要。” | AI 调用 `ide_tests_list` → `ide_test_run` → `ide_test_result`。 |
| 启动项目 | “帮我启动这个项目：先看已有运行配置，没有就从入口文件创建；启动后告诉我端口和日志，最后停止。” | AI 调用 `run_config_list`，必要时 `run_config_add`，再 `run_start` / `run_list` / `run_logs` / `run_ports` / `run_stop`。 |
| Java 运行态热更新 | “先把 Java 项目 `run_start` 起来并告诉我 runId；再用 `dev_attach` 给它开热更新。我改完方法体后帮我确认 HTTP 返回变化、PID 没变；最后 `dev_detach`，再 `run_stop`。” | AI 调用 `run_start` → `dev_attach { runId }` → `dev_reload` / `dev_status { runId }` 验证 `hot-reloaded` 且 PID 不变 → `dev_detach` → `run_stop`。仅 Java/Maven 可用。 |
| 设置一次，以后自动热更新 | “以后启动这个 Java 配置都自动开启热更新，别再让我每次点：把这偏好保存到配置里，然后启动并告诉我热更新挂上没。” | AI 调用 `run_config_update { configId, autoHotReload: true }`（持久化）→ 以后 `run_start { configId }` 自动 attach 并在结果里给出 `hotReload`；无需再 `dev_attach`。 |
| Maven 找不到 | “启动失败，先查工具链状态，把候选路径告诉我；我同意后只改这个项目的配置，再试一次。” | AI 调用 `ide_toolchain_status`，经你确认后调用 `ide_toolchain_configure`，再重试 `run_start`。 |
| 改写选中代码 | 选中代码 → 点编辑器工具栏的**星形 AI 按钮** → 输入指令 → 看 diff → 点「应用」 | Inline Assistant 调用 Host 侧模型，先预览再替换；支持撤销。 |
| 跟随 AI 编辑 | 打开会话标题栏的「**跟随**」开关 | AI 用文件工具读/写/编辑成功后，编辑器自动切到对应文件。 |
| 打开文件引用 | 在对话的文件链接上**右键** → 「在 IDE 编辑器中打开」 | 在编辑器打开该文件（仅本地、工作区内）。 |
| 看 Git 改动 | “看下当前 Git 状态和差异，把这两个文件暂存并提交。” | AI 调用 `git_status` / `git_diff` / `git_stage` / `git_commit`。 |

更完整的工具清单和示例见下文。

---

## 2. Agent 工具全集（39 个）

**这些工具是给 AI 调用的，不是让你手动填 JSON。** 你只需用自然语言提需求；如果 AI 没有选对工具，可以点名，例如：“用 `ide_diagnostics` 检查一下这个文件”。

- **R0（只读）**：可以自动执行、并发调用；不修改文件、配置或运行中的服务。
- **R1（执行/变更）**：会启动进程、编译、测试、写配置、提交 Git 等，遵守 DSH 宿主的权限、沙箱和审批策略。
- 工具数量：运行/工具链 16 + Git 4 + 语言/知识 8 + 构建 5 + 测试/调试/端口 6 = **39**。
- 其中 `git_*` 和部分 `run_*` / `dev_*` 是既有工具；其余是后续补齐的 IDE Agent 工具。

### 2.1 运行、开发模式与工具链（16 个）

| 工具 | 类型 | 作用与用法 |
|---|---|---|
| `run_config_list` | R0 | 列出当前工作区的运行配置：id、kind、command、argv、cwd、`autoHotReload`（是否启动后自动热更新）与 `hotReloadCapable`（是否支持热更新）。启动前先查它。 |
| `run_config_add` | R1 | 从入口文件创建运行配置。支持 `.java`、`.py`、`.ts/.tsx/.mts/.cts`、`package.json` scripts；不支持的扩展名会进入 `rejected` 并给出原因。创建后先 `run_config_list` 取 id。 |
| `run_config_update` | R1 | 持久化运行配置偏好。当前只设置 `autoHotReload: true \| false`：开启后，每次用该配置启动成功都会自动 attach 热更新并返回 `hotReload`；仅 `hotReloadCapable=true` 的配置能设为 true。不会启动/停止进程，也不改变当前已在运行的实例；设为 false 后后续启动不再自动挂载。 |
| `run_start` | R1 | 启动运行。**推荐用法：`run_start { configId }`**，按 `run_config_list` 里的配置启动。也可手动传 `label` + `kind` + `module` + `argv` + `cwd`（必须来自真实配置，不要臆造 kind）。立即返回 `runId`；若配置 `autoHotReload=true`，宿主启动成功后自动热更新并返回 `hotReload`（失败不阻断启动）。对可识别的 Java/Maven/Gradle 命令，缺工作区工具链且无 wrapper 时会在启动前拦截并给 `missing` / `next`。 |
| `run_list` | R0 | 列出所有运行实例和状态（running / failed / stopped / queued 等），拿到 runId。 |
| `run_logs` | R0 | 读取某次运行的日志（默认最多 8000 字符，可续读）。返回 `lossy` 或 `logSpillPath` 表示日志被截断/溢出。 |
| `run_ports` | R0 | 查看**已验证正在监听**的端口。传 `runId` 只看该运行；省略看全部存活运行。已停止的运行不返回历史端口；配置里的 expectedPort 不会被当成已验证端口。 |
| `run_stop` | R1 | 停止一次运行，连同整个进程组（包括 Maven 拉起的 JVM 等）。 |
| `dev_start` | R1 | 另起一个 Java Maven 开发会话，需要 `module` + `entryPoint`（主类）。方法体修改走 JDI；结构/资源变化在需要时可能重启 Spring 上下文或进程。一个工作区同时一个 dev 会话。对**已经在运行**的实例做纯热更新请用 `dev_attach`。 |
| `dev_attach` | R1 | 给**已经运行**的 run 手动挂上热更新：参数 `{ runId }`（来自 `run_list`）。不启动/重启进程；对应运行窗口的闪电热更新按钮（实例启动后显示）。只影响当前 run，不修改配置里的 `autoHotReload`；要实现“以后每次自动开启”，用 `run_config_update`（或在配置对话框勾选）持久化。当前仅 Java/Maven 可用。 |
| `dev_detach` | R1 | 摘掉某条 run 上的热更新：参数 `{ runId }`。**只摘热更新，不停止进程，也不清除配置的 `autoHotReload` 偏好**；下次启动若偏好开启仍会自动挂载。要停进程用 `run_stop`，要永久关闭自动热更新用 `run_config_update { autoHotReload: false }`。 |
| `dev_status` | R0 | 查看开发/热更新状态（阶段、模块、最近编译/重载、警告）。可传 `{ runId }` 查看指定 run 的 attach 热更新；省略时只看工作区旧/唯一 dev 会话。 |
| `dev_reload` | R1 | 立即重新编译并应用。可传 `{ runId }` 指定某条 run（推荐）；省略时只作用于工作区旧/唯一 dev 会话。方法体改动是 JDI 热替换；attach 下结构/资源变化不会被用来重启整进程。 |
| `dev_stop` | R1 | 停止由 `dev_start` 创建的开发会话（进程树和文件监视）。**不是 detach**：不会摘掉附加在普通 run 上的热更新；停普通 run 用 `run_stop`。 |
| `ide_toolchain_status` | R0 | 查看当前工作区工具链状态：已解析的 JDK/Maven/Gradle/Node（及 Python 候选）、版本、路径、来源、缺失项和诊断。**启动 Java 前可先用它**。 |
| `ide_toolchain_configure` | R1 | 只把选定路径写入**当前工作区的 `.dshremote/project.json`**：参数 `{ kind, path }`（如 `kind:"maven"`）。保留 env/run/其它工具链字段；不改全局设置、不下载安装；无效路径会被拒。AI 应先说明要改什么、征得你确认再调用。 |

典型流程：

```text
run_config_list → （没有配置时）run_config_add → run_config_list 取 id → run_start { configId }
→ run_list / run_logs / run_ports → run_stop
```

**Java 运行态热更新（attach，不重启进程）怎么用**

适用：项目是 Java（当前 dev loop 由 Maven 工程提供），已经用 `run_start` 跑起来，想在不重启 JVM 的情况下让方法体修改生效。这是对运行窗口「热更新（闪电）」按钮的同一套能力；按钮只在实例启动后显示。

推荐做法是**设置一次、以后自动生效**：

```text
run_config_add 创建配置（仅首次；或在运行配置对话框新建）
→ run_config_update { configId, autoHotReload: true }（持久化；也可在配置对话框勾选“启动后自动开启热更新”）
→ run_start { configId }（启动成功后宿主自动 attach，返回 hotReload；无需再调 dev_attach）
→ 修改方法体；保存后等待 watcher，或手动 dev_reload { runId }
→ dev_status { runId } 看 lastReload.kind === "hot-reloaded"（PID 应保持不变）
→ dev_detach { runId } 只关当前这次；下次 run_start 仍会自动挂载（要永久关闭用 autoHotReload: false）
→ run_stop { runId }（真正停掉进程）
```

也可以对**已经在运行**的实例临时手动开启（只影响当前 run）：

```text
run_start { configId }
→ run_list 拿 runId（例如 run_xxx）
→ dev_attach { runId }
→ 修改方法体；保存后等待 watcher，或手动 dev_reload { runId }
→ dev_status { runId } 看 lastReload.kind === "hot-reloaded"（PID 应保持不变）
→ dev_detach { runId }（只摘热更新，进程继续跑）
→ run_stop { runId }（真正停掉进程）
```

要点：

- 配置里的 `autoHotReload` 会保存到运行配置（跨宿主重启保留）；当前只有 Java/Maven 的 dev loop 配置支持设为 true，`hotReloadCapable=false` 会被宿主拒绝。自动挂载由宿主在启动成功后执行，UI、重跑和 Agent 的 `run_start { configId }` 共用这一条路径。
- 自动 attach 结果放在 `run_start` 返回的 `hotReload` 里；`hotReload.ok=false` 时**进程仍然启动成功**，`run_start` 不会整体失败。此时可查看 `reason`、重试 `dev_attach`，或用 `run_config_update` 永久关闭。
- `dev_attach` 不新起进程，`dev_detach` 不杀进程；真正停进程只通过 `run_stop`。运行窗口闪电热更新按钮的开启/关闭与这两个工具等价；实例未启动 / 排队 / 已停止时该按钮不显示。
- 方法体修改：只编译变化的类，并**通过 JDI 就地注入正在运行的 JVM**；验证标志是 `dev_status { runId }.lastReload.kind` 为 `hot-reloaded`，且运行实例 PID 不变。
- 结构变化 / 资源变化：在 attach 路径下，配置了 JBR/JRebel 走增强重定义；有 `spring-boot-devtools` 时只重启 **Spring 上下文**（JVM 不退出）；都没有时明确拒绝（`not-hot-swappable`），**进程保持运行**。attach 路径不会偷偷整进程重启。
- `dev_start` / `dev_stop` 是另一条旧路径：它自己启动并拥有进程，方法体同样走 JDI，但结构/资源变化在它那里才可能回落上下文或整进程重启。
- 当前只有 Java（Maven）注册了 dev loop；其它语言调用 `dev_attach` / `dev_reload` 等会得到可读拒绝。真实 JVM 验收已覆盖方法体热替换（PID 不变）以及配置级自动热更新（独立进程重启后配置仍保留、启动后无需点击自动挂载）；结构/资源分支由单测覆盖，真机脚本未触发。
- `dev_reload` / `dev_status` 省略 runId 只用于工作区唯一或旧 dev 会话；有多个实例时请总是带 `runId`。

### 2.2 Git（4 个）

| 工具 | 类型 | 作用 |
|---|---|---|
| `git_status` | R0 | 查看当前仓库分支、ahead/behind、已暂存/未暂存/未跟踪文件和改动统计。 |
| `git_diff` | R0 | 查看某个文件的结构化差异（可选 `staged` / `repo`）。 |
| `git_stage` | R1 | 暂存或取消暂存指定文件（要明确列出路径）。 |
| `git_commit` | R1 | 提交改动，必须给出有意义的提交信息；可指定仓库、`amend`、或 `all`（包含未跟踪文件）。 |

### 2.3 语言、导航与知识（8 个）

| 工具 | 类型 | 作用与用法 |
|---|---|---|
| `ide_diagnostics` | R0 | 获取诊断（错误/警告/信息/提示）。参数 `{ path?, languageId?, limit? }`；`path` 可为工作区相对文件或目录，省略 = 整个工作区（有扫描范围限制）。 |
| `ide_definition` | R0 | 查找符号定义；需要 `path` 和 0-based `line`、`character`（LSP 语义）。最多 50 个位置，带 `truncated`。 |
| `ide_references` | R0 | 查找符号被引用的位置；参数同上，可选 `includeDeclaration`；最多 50 个。 |
| `ide_document_symbols` | R0 | 文件大纲（类、函数、成员）；传 `path`；最多 200 个节点。 |
| `ide_code_actions` | R0 | 查询某位置可用的修复/重构动作摘要（标题、kind、是否有 edit/command 等）；**只查询，不应用**。 |
| `ide_language_services` | R0 | 查看当前会话根下各语言服务的状态、健康、失败原因与 pid；可选 `includeLogs` / `logsLines`（日志默认 40 行、最多 200 行）。 |
| `ide_language_service_action` | R1 | 对语言服务执行 `start` / `restart` / `stop` / `disable-project` / `enable-project`。`start` 立即启动并清除“用户已停止”；`restart` 立即重建会话；`stop` 后保持停止，直到显式 `start` / `restart`（语言请求不会自动拉起）。`providerId` 必须来自状态列表或用户。 |
| `language_knowledge_query` | R0 | 查询语言知识/文档/上下文；参数 `{ query?, languageId?, uri?, line?, character?, kind? }`。目前仅 Python provider 提供实际数据。 |

> `/ide lsp` 人类命令只有 `status` / `logs` / `restart` / `stop`，没有 `/ide lsp start`；需要显式 `start` 时让 AI 调用 `ide_language_service_action`（R1，走宿主审批）。

### 2.4 构建（5 个）

| 工具 | 类型 | 作用与用法 |
|---|---|---|
| `ide_build_modules` | R0 | 检测项目构建系统并列出构建单元（id、名称、目录、源码根、输出目录、warning）。可传工作区相对 `path` 标出所属单元。无构建工具时返回可读错误（如 `no-build-provider`）。 |
| `ide_build_classpath` | R0 | 返回某构建单元的 classpath（entries / systemEntries，有界）。用 `{ unit }` 或 `{ path }`；`path` 优先；多个单元且没指定时会提示先查 modules。 |
| `ide_build_compile` | R1 | 启动异步编译并立即返回 `buildId`（status: running）；后台编译，不新建执行器。 |
| `ide_build_status` | R0 | 查询 `buildId` 的状态（done/failed/cancelled）、耗时、结果摘要、输出尾和诊断。 |
| `ide_build_cancel` | R1 | 请求取消编译；是否真的取消以 `ide_build_status` 为准，不要假定取消成功。 |

### 2.5 测试、调试只读与端口（6 个）

| 工具 | 类型 | 作用与用法 |
|---|---|---|
| `ide_tests_list` | R0 | 经测试 provider 发现测试树；可传 `path` / `languageId`。当前已有 Python、Java、TypeScript、Vue 测试 provider。 |
| `ide_test_run` | R1 | 启动测试运行：传 `providerId` 和来自发现结果的 `items`（空数组 = 整个 provider）；立即返回 `runId`，后台运行。 |
| `ide_test_result` | R0 | 查询 `runId` 的状态和结果：计数、前 5 条失败摘要、裁剪后的输出尾；不伪造成功。 |
| `ide_test_cancel` | R1 | 取消仍在进行的测试；最终状态看 `ide_test_result`。 |
| `ide_debug_state` | R0 | **只读**调试快照：phase、断点、线程、栈帧、变量、暂停位置、输出等（有界）。无调试会话时返回 detached。**不能 attach/start、加断点、继续、单步或求值**——调试控制当前不开放。 |
| `ide_ports_list` | R0 | 列出本机端口注册表中已验证的端口（全局，最多 100 条），与具体工作区无关；只要某次运行的端口用 `run_ports`。 |

---

## 3. 人类命令 `/ide`

这些是**你自己**在聊天框输入的 slash 命令；结果只回 UI，**不产生模型消息**，不会进入 AI 对话历史。

| 命令 | 作用 |
|---|---|
| `/ide`、`/ide help` | 查看用法摘要；**最准的入口**。 |
| `/ide status` | 查看当前会话工作区根和语言服务状态摘要。 |
| `/ide problems [path]` | 显示诊断；`path` 省略 = 整个工作区（有界显示前若干条）。 |
| `/ide lsp status` | 语言服务状态列表。 |
| `/ide lsp logs <providerId> [lines]` | 读取语言服务日志尾部（默认 40 行，最多 200 行；长行会裁剪）。 |
| `/ide lsp restart <providerId>` | 在当前会话根重启指定语言服务。 |
| `/ide lsp stop <providerId>` | 在当前会话根停止指定语言服务。 |
| `/ide build` 或 `/ide build modules [path]` | 查看构建系统与构建单元。 |
| `/ide build classpath [--unit <unit> \| --path <path>]` | 查看指定单元或文件的 classpath 摘要。 |
| `/ide build compile [--unit <unit> \| --path <path>]` | 启动异步编译，返回 `buildId`。 |
| `/ide build status <buildId>` | 查询编译状态与结果。 |
| `/ide build cancel <buildId>` | 请求取消编译。 |
| `/ide test list [path] [languageId]` | 发现测试提供方和测试树；也支持 `--path` / `--language`。 |
| `/ide test run <providerId> [items...]` | 启动测试，立即返回 `runId`；`items` 用空格或逗号分隔，省略 = 整个 provider。 |
| `/ide test result <runId>` | 查看测试状态、计数和失败摘要。 |
| `/ide test cancel <runId>` | 取消测试；最终状态用 `result` 确认。 |

说明：

- `/ide build ...` 需要宿主有 `devtoolsBuildAgent`；`/ide test ...` 需要 `runs` 的测试服务；缺失时返回可读错误并提示启用对应包。
- 命令里的路径必须是工作区相对路径；不要传绝对路径或 `..`。
- 编译/测试命令立即返回句柄（`buildId` / `runId`）；之后用 `status` / `result` 查看，用 `cancel` 取消。句柄按会话 + 工作区隔离，未知或跨会话句柄会被拒绝。
- `/ide` 命令和对应的 Agent 工具共用同一套 Host 服务；你想让 AI 代为执行时请直接用自然语言（它会调用工具），不要把自己在 `/ide` 里得到的结果当成 AI 已执行过。
- 如果输入 `/ide` 后看不到新子命令，先刷新页面或重启 DSH。

---

## 4. 自动的 Skill 与工作区事实

### 4.1 `ide-workflow` Skill

这是内嵌在 `@zhangzhian/dsh-ide-agent` 里的工作流说明，模型在需要处理 IDE 任务时使用它，你不需要手动加载。内容包括：

- 何时使用 IDE 工具（诊断 → 定位 → 修改 → 构建/测试/运行 → 复诊）；
- 语言服务状态/日志/重启；
- 构建、测试、调试只读、端口；
- **启动项目与工具链**流程（`run_config_list` → `run_config_add` / `run_start configId` → `run_list` / `run_logs` / `run_ports` / `run_stop`；工具链缺失时先 `ide_toolchain_status`，经确认再 `ide_toolchain_configure`）；
- 编辑器里的 Inline Assistant / Follow Agent 是用户动作，不是 Agent 工具；
- 路径、有界输出、错误处理和权限边界。

你可以在提示里说“按 `ide-workflow` 的流程来做”，但通常直接说需求就够了。

### 4.2 IDE 工作区事实上下文

会话会自动得到一小段只读的项目事实（不是工具，不需要调用）：

- 当前会话工作区根；
- 语言服务状态摘要；
- 测试 provider 数量；
- 构建系统/构建单元摘要（后台刷新、可能滞后）；
- 运行配置数量。

它**不包含**诊断全文、日志、编辑器打开的文件或选中文本；这些不要让 AI 凭空猜测，涉及它们时用工具或直接把文件路径/问题告诉 AI。上下文是可选的，宿主可以抑制它。

---

## 5. 编辑器里的 AI 功能

### 5.1 Inline Assistant（选中代码，让 AI 改写）

1. 在编辑器里**选中代码**；不选时使用当前行。
2. 点工具栏的**星形 AI 按钮**，或运行键盘映射命令「AI 改写选中内容」（命令 id `editor.inlineAssist`，默认没有绑定快捷键，可在键盘映射里设置）。
3. 在弹出的输入框里说明要它怎么改（例如“提取成一个函数”“改成 async/await”）。
4. 生成过程中可以点「取消」或按 **Esc** 中止，文件不会被改动。
5. 生成完成后会显示 diff 预览；点「应用」才会替换并保存选中的范围；放弃点「取消」。
6. 应用后可用 `Ctrl/Cmd+Z` 撤销，再 `Ctrl/Cmd+S` 保存。

要点：

- 只会替换选中的内容；不会新建聊天线程；模型调用在 Host 进行，浏览器不接触模型凭据。
- 可配置（loader 配置）：`inlineAssistEnabled` 默认 `true`，`inlineAssistProvider`、`inlineAssistModel`、`inlineAssistReasoningEffort` 可选；不配置时按「当前会话模型 → 部署默认」。
- 没有可用模型或功能被禁用时，按钮会禁用/给出可读提示。
- 应用前会检查文档/选区是否变化；生成期间文档被编辑或磁盘变化会拒绝应用并提示。
- 限制：撤销历史不跨编辑器卸载保留；刷新页面会丢掉进程内草稿（未保存时有离开确认）；90 秒超时/多分栏/保存失败等边缘未全部真机覆盖。

### 5.2 Follow Agent（跟随 AI 正在读写的文件）

- 位置：会话标题栏的「**跟随**」开关；默认关闭，本地持久化。
- 开启后：当当前会话的 AI 用文件工具**成功**完成 `read` / `write` / `edit` / `apply_patch` / `str_replace_editor`（含 PTC 子调用）时，编辑器自动切换到该文件。
- 更安全的行为：
  - 失败的、被拒绝的、取消的调用不会跟随；
  - 有未保存改动的文档不会被自动重载，会保留本地草稿并提示；
  - 非本地主机、工作区外的文件不跟随；
  - 它只做显示/打开，不写回文件、不拦截工具，也不会重放历史事件。
- 不支持：shell 间接改文件（如 `sed`、重定向）和子 Agent 的文件操作。
- 切会话、关闭开关或卸载插件时会释放订阅。

### 5.3 在 IDE 中打开对话里的文件

在对话里的文件链接（Markdown 链接）上**右键** → 选择「**在 IDE 编辑器中打开**」。只对本地主机、当前工作区内的文件显示；空白会话或右栏全屏时也会选择可见的落点。单击文件链接的默认预览行为不变。

### 5.4 未保存草稿保护

- 编辑后未保存，切到「对话」等视图再切回「编辑器」，文本、脏标记和「未保存」状态会保留。
- 保存成功、显式「从磁盘重新载入」、关闭页签（保存或放弃）、切换会话或卸载插件时，草稿按各自语义清理。
- 同一页签的多个视图共享同一份草稿；不同打开序号或不同会话互相隔离。
- 限制：撤销历史不跨卸载；草稿只在内存中，刷新页面会丢失（会触发离开确认）；跨会话时旧会话草稿在页签集仍缓存时会保留，直到淘汰或卸载。

---

## 6. 常用提示词与工作流

你可以直接复制并改成自己的路径/项目名。

**查错与修复**

```text
检查 <文件路径> 的诊断，先说明原因和影响；确认后按最小改动修复，再调用 ide_diagnostics 复诊，并运行相关测试。
```

**定位代码**

```text
查看 <符号名> 的定义和被引用位置；用 document_symbols 概览文件结构，再解释关键调用链。
```

**编译**

```text
用 ide_build_modules 确认构建系统和模块，再异步编译 <模块名>；轮询到完成，失败时给我核心错误摘要。
```

**测试**

```text
发现当前项目的测试，运行 <providerId>（例如 java#test、python#test）；如果时间太久请取消，并汇总失败项和输出尾。
```

**启动项目**

```text
帮我启动 <项目>。先用 run_config_list 看已有运行配置；没有就根据入口文件用 run_config_add 创建；用 run_start configId 启动，告诉我 runId、端口和关键日志；确认服务工作后停止。
```

**Maven/JDK/Gradle 工具链**

```text
启动失败时先调用 ide_toolchain_status 看看缺什么、有哪些候选路径。把候选和影响说明给我；我确认后，只用 ide_toolchain_configure 把需要的工具链写入当前项目配置，再重试启动。
```

**Java 运行态热更新（不重启）**

一次性设置、以后自动开启：

```text
我希望以后每次启动 <Java 配置名> 都自动开启热更新，不想每次再点。请先用 run_config_list 确认它的 hotReloadCapable=true，再用 run_config_update 把 autoHotReload 设为 true（持久化保存）。之后 run_start { configId } 应在启动成功后自动 attach，并把结果放在 hotReload 里；如果 hotReload.ok=false，请告诉我原因，不要重启进程，也不要谎称热更新已开启。我改完方法体后，请用 dev_reload / dev_status 验证 hot-reloaded 且 PID 没变。
```

只想临时给当前已经在运行的实例开热更新时：

```text
先确认 <Java 项目> 已经在跑：用 run_list 找到 running 的 runId；调用 dev_attach { runId } 挂上热更新（不要重启进程）。我改完方法体后，请触发 dev_reload { runId }，确认 dev_status { runId } 显示 hot-reloaded、PID 没变，并调用应用接口确认返回的是新内容。最后 dev_detach { runId }，保留进程；停进程另说。
```

> 只有方法体的小改动适合这种热替换；如果改了类结构/字段/资源，先让 AI 说明会被拒绝还是只重启 Spring 上下文（取决于是否有 devtools/JBR/JRebel），不要让它谎称已生效。

**Git**

```text
先看 git_status 和关键文件 git_diff；只暂存这几个文件：<列表>；给出提交信息建议，我确认后提交。
```

**调试只读**

```text
用 ide_debug_state 看当前调试状态：停在哪、调用栈顶部几帧和变量值是什么？只读查看，不要控制调试器。
```

**Inline Assistant**

```text
选中一段代码 → 点星形按钮 → 输入：“把这段改成 async/await，保留原缩进，只输出替换代码。” → 看 diff → 应用 → Cmd+Z 撤销检查。
```

---

## 7. 权限与安全

- **R0 只读工具**：诊断、定义/引用、符号、代码动作查询、构建查询、日志、状态、端口等，可自动执行、可并发。
- **R1 工具**：编译、测试运行、启动/停止进程、重启语言服务、写工具链配置、Git 提交/暂存、开发模式与热更新操作（含 `run_config_update`、`dev_attach` / `dev_detach` / `dev_reload`）等，会遵守 DSH 宿主的权限预设、沙箱和审批策略。插件不新造一套权限 UI，也不要让 AI 绕过审批或沙箱。
- 如果你的 DSH 当前是「全权限且从不询问」，R1 工具不会弹审批而会直接执行；如果不希望这样，请把 DSH 的权限/审批模式调到更保守的设置。特别是 `git_commit`、`run_stop`、`ide_language_service_action`、`ide_toolchain_configure` 这类动作，建议先看 AI 的说明再同意。
- AI 在调用 `ide_toolchain_configure` 之前应先向你说明要改当前项目的哪项配置并得到确认；它只写 `.dshremote/project.json`，不改你的全局设置。
- 如果工具返回审批被拒、服务缺失或失败，不要强行绕过；按提示切换设置、补服务或选择其他工具。

---

## 8. 已知边界与限制

**未提供 / 暂不开放的功能**

- **调试控制**：attach/start、断点增删编辑、continue/step、evaluate 都没有开放；只有 `ide_debug_state` 只读快照。
- **写代码动作**：`ide_code_actions` 只返回动作摘要，不会应用修复/重命名/格式化；没有 `ide_apply_code_action` / `ide_rename` / `ide_format` 工具。
- **Go / Rust 托管运行**：未支持；当前运行入口覆盖 Java、Python、TypeScript、Vue 和 `package.json` scripts。
- **编辑器上下文**：自动把编辑器当前文件/选区持续注入上下文未做；选中代码改写请用 Inline Assistant，或把文件路径/代码告诉 AI。
- **构建统一队列**：编译仍由构建适配器后台执行并返回 `buildId`，未接入运行队列。
- **审阅与扩展能力**：逐 hunk 接受/拒绝、Edit Prediction、外部 Agent/MCP 暴露与外部 Agent 托管（含只读 MCP）都未实现。
- **Follow** 不跟随 shell 间接文件操作和子 Agent；连接 reset 只在单测覆盖。

**真实验证过的边界**

- 真实自动化验证过：Python/TypeScript/Vue/Java 的配置创建、启动、日志、端口、停止；Maven 工具链缺失拦截、项目级配置、配置后真实启动；Gradle/TypeScript/Vue/Python 测试后端（具体结果见仓库验证报告）。
- 真实 JVM 验证过 Java attach 热更新（含真实端口注册表）：`run_start` 启动真实 HTTP 服务 → `dev_attach { runId }` → 只改方法体 → `dev_reload { runId }` 返回 `hot-reloaded`、HTTP 从 `V1` 变 `V2`、PID 不变 → 等待 6 秒日志无 `handshake failed`，`run_ports` / 端口注册表不含 JDWP 5005 → `dev_detach` 后进程仍运行 → `run_stop` 清理（7/7 步骤通过）。未在真机触发结构/资源变化分支；其它语言没有 dev loop，未做 attach 真机验证。
- 真实 JVM 验证过配置级自动热更新（含真实端口注册表）：`run_config_update` 持久化 `autoHotReload=true` → 独立 Node 进程重启宿主后回读配置仍在 → `run_start { configId }` 自动 attach（无需 `dev_attach`，`hotReload.ok=true`）→ 改方法体后 `hot-reloaded` 且 PID 不变 → 等待 6 秒无握手错误、注册表不含 JDWP 5005 → `dev_detach` 不清除配置偏好，再次启动仍自动挂载 → 关闭偏好后启动不再自动挂载（8/8 步骤通过）。自动挂载失败不会阻断进程启动；结构/资源变化分支仍未在真机触发。
- **JDWP 调试端口不暴露为应用端口**：`DevState.debugEndpoint` 的端口（通常是 5005）不会进入 `run_ports` / 端口注册表 / 运行窗口的端口列表；JDWP 的 `Listening for transport dt_socket` 日志行也不会被当作服务端口。修复了端口注册表每 2 秒对它做裸 TCP 复验、导致控制台刷 `Debugger failed to attach: handshake failed - connection prematurely closed` 的问题。
- Vue 的运行验收使用真实常驻 Node HTTP 服务作为 dev 脚本，**未验证真实 Vite/SFC/HMR**；TypeScript 实际走 `tsc → node` 路径，**未覆盖 tsx/ts-node**。
- Gradle 取消在测试 provider 层真实验证，**未通过 `ide_test_cancel` 再跑一次 Gradle 端到端**；Python/Node 调试后端未验证，Java 调试只验证了 JDI 只读快照。
- 未在 Windows 上验证；真实模型输出质量/延迟取决于你的 provider。
- 其余环境限制见 [agent-tools.md](agent-tools.md) 的“当前验证覆盖与已知边界”与各包 README。

---

## 9. 更多资料在哪里

- 技术参考与工具 API：`docs/agent-tools.md`（同目录）
- 运行与工具链：`packages/base/dsh-ide-runs/README.md`
- Agent 命令与 Skill：`packages/base/dsh-ide-agent/README.md`
- 语言与构建工具：`packages/base/dsh-ide-languages/README.md`
- 硬件/语言服务、编辑器、测试/调试等其它功能：各包 README
- 在 DSH 中直接输入 `/ide help` 查看当前宿主已注册的命令。
