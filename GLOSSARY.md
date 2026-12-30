# dsh-ide

这是 DSH（DeepSeek Harness）的 IDE 风格开发工具插件集合。本文件固定这些工具在讨论、issue 与代码里的叫法；实现细节不进这里。

## Language

**工作区 (Workspace)**：
一个会话绑定的根目录。本插件只支持单根，会话生命周期内不变。
_Avoid_: 仓库、repo、项目文件夹

**项目 (Project)**：
本插件语境下指「工作区 + 它的项目配置」，与工作区一一对应。
_Avoid_: 解决方案、solution

**开发面板 (Dev Panel)**：
DSH 右栏的 IDE 入口（右栏引导卡与页签显示为「IDE」）；面板内部是「左侧内容区 + 右侧图标列」。
_Avoid_: 开发页签、devtools 页签

**IDE 配置页 (IDE Config Page)**：
左侧栏的一条全局面板（排在「插件」与「自动化任务」之间）：顶部是一条**固定不滚**的页头（标题与跨域搜索）；下面是**左侧分层目录**（基础 / 扩展 → 域 → 节，分组与域都可折叠；当前域 / 节有浅底与颜色区分，右侧计数 = 该域所有节里已修改的设置行数；窄窗折成横向可滚的一行）与右侧当前域的**域头**（h2 域标题 + 一句域说明）和按 order 纵向排列的**可配置节**。选中域展开它的节目录，点节滚到对应位置并高亮；内容滚动时左侧当前节随阅读位置同步（scroll spy）。整节只读内容不进入目录、主内容区或普通搜索，页面上也不展示。域、节与只读归类都来自插件声明；页面不按语言 / 包名特判，也不认识具体插件。它只改配置、不写代码；右栏的「开发面板」是写代码的工具窗 —— 两者名字里都有 IDE，但一个在右栏、一个在左栏，**不合并**。六个旧「开发工具」设置页已全部迁入这里；旧的「环境与工具链」「语言服务」「启动管理」三个按能力模块命名的页面已按域退场，同一项设置只剩这一个入口。
_Avoid_: IDE 面板、配置页签、开发工具页（那是设置弹层里的一节）

**语言中心 (Language Center)**：
语言平台 v2 的语言服务管理面，**不再是一个全局「语言服务与工具」节**。设置在「IDE 配置」里按语言域分成「语言服务」节（`language-service.<languageKey>`），只编辑**全局设置**：读 `GET /devtools-languages/providers`、写 `POST /devtools-languages/settings` 的 global 层，展示启用 / 安装方式 / 路径与受管产物行（`artifacts*`），不读 `/servers`、不调用启停 / 日志端点。实时状态、启动 / 重启 / 停止与日志在开发面板底部的语言服务状态条及其弹层：每个语言 pack（`providerId` 的 `#` 前缀）一个图标，按根合并主服务与 companion，经 `/devtools-languages/servers`、`server-action`、`server-logs` 取数与操作。它保持语言中立，不写具体语言分支，端点不可用时只降级对应区域。
_Avoid_: 提供者设置（旧名）、「语言服务与工具」全局节、旧语言服务设置页、v1 语言服务状态条

**域 (Domain)**：
IDE 配置页左侧分层目录里的一级项，按用户心智里的语言 / 技术分组：Java、TypeScript / JavaScript、Python、Vue、编辑器、Git、账号与远程。它不是包名，也不是页面（点开不是新路由，只换右侧内容）；一个域聚合多个包贡献的节，只有至少含一个 `settings` 节时才进入主导航；只含只读诊断节的域（例如只有生效运行值的「运行」域）不进入导航，也不在页面上展示。域是节声明里的值对象（`IdeConfigDomainRef`），没有独立生命周期；同一域的所有声明必须给逐字一致的 id / order / 域标题键 / 域说明键。
_Avoid_: 分组、配置组、模块、页面、类别

**节 (Section)**：
域内的一块设置，由包在共享契约里登记（类型名仍是 `IdeConfigGroup`）；旧称「配置组」，兼容名只是类型名 / 字段名，文档与注释统一用「节」。节有标题键、域内 `order`、贡献方 `owner`、可选字段列表与 / 或节面板；页面按域聚合、域内按 order 排序。没有域声明的旧节会退化成单节域（旧插件的兼容路径）。
_Avoid_: 配置组（旧称）、模块、页签、子页面

**设置行 (Setting Row / Row)**：
节里的一项设置：键、类型（boolean / enum / number / string / path / secret / readonly）、默认值、文案键与关键词。大多数界面由外壳按声明自动渲染成行；需要复杂交互的才注册「节面板」。旧称「配置行」。
_Avoid_: 配置行（旧称）、设置项、字段、表单项（只在描述契约类型时可用 field）

**呈现面 (Surface)**：
节声明上的可选归类：`settings`（默认）进入分层目录与搜索；`diagnostics` 表示整节只读、不承担设置或操作，不进入页面展示。它只决定是否展示，不改变节的行、来源或写入契约。
_Avoid_: 只读分组、隐藏设置、诊断页签

**配置来源 (Config Source)**：
一个节的读写绑定（`IdeConfigSource`）：读快照（值、被覆盖的键、状态与可读错误）、写键值补丁（空值 = 恢复默认）、重置本节所有被覆盖键、可选订阅。插件为每种现实来源写一个薄适配（自有 Remote 调用 / 全局设置服务 / 平台设置名称空间），页面不认识它们背后的协议。
_Avoid_: 数据源、后端、store

**节面板 (Section Panel)**：
节里**非行**的整块界面（文件、键盘映射、JDTLS、工具链、语言服务，以及 Git 的提交信息编辑器与只读配置），注册进 `ide.config.panel`、**id 与节 id 相同**；节名之外的内容全由它承担，与「设置行」相对。面板槽是按 id 去重的 list：**一个节只能有一块**，同节多块内容要合成一个组件 —— 第二块注册会被静默遮蔽，不报错。复杂面板可以声明由面板承担可见标题，页面只留读屏用的无障碍标题。
_Avoid_: 组面板（旧称）、自定义面板（更旧的叫法）、设置页、插件页、页签

**配置组 (Config Group)**：
「节」的旧称。旧文档、旧代码注释与契约类型名里还能看到（`IdeConfigGroup` / group 字段保留为兼容名），新写的文档、issue 与代码注释统一用「节」。
_Avoid_: 新界面不要再用「配置组」

**组面板 (Group Panel)**：
「节面板」的旧称。旧文档与旧代码注释里还能看到，新写的文档、issue 与代码注释统一用「节面板」。
_Avoid_: 新界面不要再用「组面板」

**自定义面板 (Custom Panel)**：
「节面板」更早的旧称（先从「自定义面板」改成「组面板」，Domain-first 这一轮统一成「节面板」）。旧代码注释里还能看到，新写的文档、issue 与代码注释统一用「节面板」。它和设置行共享同一个节与同一份配置来源，不是独立页面；登录这类「不是配置」的内容不走节面板，而是页面顶部的 `ide.config.header` 账号条。
_Avoid_: 插件页、设置页签、弹窗；新界面也不要再叫「自定义面板」

**编辑器 (Editor)**：
内容区里承载「打开的文件页签 + 文件正文」的视图，平台页签上的名字就是「编辑器」（VSCode 的 editor group）。它和右栏「文件」是两回事：文件是树入口，编辑器是正文。
_Avoid_: 文件页签、文件视图、文件编辑器面板

**断点行 / 暂停行 (Breakpoint Line / Paused Line)**：
编辑器里两种**行底色**，别混着叫：**断点行**是"打了断点、还没停"的那一行（很淡的错误色底 + 行号格里的实心红点）；**暂停行**是"调试器此刻停在这里"的那一行（平台的选中蓝底，压在断点底色之上）。断点行跟着文本走（行装饰 map 过文档变更），暂停行由宿主的暂停位置决定、与断点是两份数据 —— 同一行可以同时是两者。
_Avoid_: 高亮行、当前行（"当前行"在编辑器里通常指光标行）、黄色行

**键位注册表 (Keymap Registry)**：
编辑器键位的**单一事实来源**（ADR-0017）：命令表 + 键位模板 + 用户 patch，产出「每行当前生效的键与来源」、把一次按键解析成哪条命令。设置页、编辑器分派器、平台桥都只读它，不各自维护键位常量。
_Avoid_: 快捷键配置、keymap 配置对象、键位管理器

**键位模板 (Keymap Template)**：
一套预置的默认绑定（本期只有 IDEA 一套），是命令默认值的唯一来源。不按浏览器/桌面端分叉；用户 patch 优先于它。
_Avoid_: 快捷键预设、preset、默认键表

**覆盖 (Override)**：
用户为某条命令存的绑定，优先于模板默认值。
_Avoid_: 自定义键、自定义快捷键

**屏蔽 (Blocked)**：
用户把某条命令显式设为「不绑定」的状态：分派器仍吃掉模板键，但不执行任何命令 —— 否则事件会落回 CodeMirror 自带行为。恢复默认 = 删除该行的 patch。
_Avoid_: 解绑、禁用、unbind

**键帽 (Keycap)**：
一个绑定的可读显示（Windows/Linux `Ctrl+Shift+B`，macOS `⌘⇧B`）。设置页、提示、文档共用同一个格式化函数，不各写一套。
_Avoid_: 快捷键文字、按键名

**编辑器命令 (Editor Command)**：
键位注册表里由编辑器分派器执行的命令（复制行、跳转、后退……）。
_Avoid_: 快捷键动作、按键功能

**应用命令 (Application Command)**：
由平台快捷键服务执行的命令（搜索窗的「转到文件」「在文件中查找」与全局入口、运行、调试）。改键走平台 API 并带 revision，不在编辑器内分派；本插件不新增平台默认键。
_Avoid_: 全局快捷键、系统快捷键

**位置列表 (Location List)**：
一次导航命中多个位置时弹出的候选列表（文件名、行号、该行上下文），键盘选择、回车跳转、Esc 取消。不是「跳第一个 + 一句提示」。
_Avoid_: 跳转弹窗、候选列表

**运行配置 (Run Configuration)**：
一条有名字、可重复启动的配置，描述「启动什么、怎么启动、用什么环境」。
_Avoid_: 启动项、launchable、target、plan 条目

**配置能力 (Config Capability)**：
一条运行配置在启动归一化之后具备的事实能力：能否运行、能否调试、能否热更新，以及不可用时为什么。它由宿主解析，界面只读、不推导。
_Avoid_: 支持度、availability、能力标记

**启动归一化 (Launch Normalization)**：
宿主启动前把存储的运行配置整理成真正要执行的形状——旧默认值、兜底开关、模板默认策略都在这一步生效。归一化的结果是判断能力的唯一依据。
_Avoid_: 配置补全、normalize（可括注英文）

**运行实例 (Run Instance)**：
一次实际启动产生的进程组，以及它的日志和状态。一次启动一个实例；它与「控制台槽位」是两个东西。
_Avoid_: run、进程

**启动尝试 (Launch Attempt)**：
用户点了一次启动之后、仍在客户端内存里的那条瞬态记录：发出请求的同步时刻就存在（`preparing`；**不提前开窗**，窗口已打开时页签立即出现），宿主返回失败且**没有运行实例**时转为 `failed` 并携带启动失败事实，成功后静默消失、由真实运行实例接管同一个槽位。它不落盘、不是运行实例、不造伪 `RunRecord`（ADR-0010 的「实例 = 进程组」不变）；窗口归属与运行实例基本同一张路由表（ADR-0011），唯一例外是 `phase === 'prepare'`（编译 / 启动前构建）失败落构建窗（[ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)）。见 [ADR-0030](docs/adr/0030-launch-attempt-and-run-failure.md)。
_Avoid_: 启动请求、launch job、临时实例

**端口候选 (Port Candidate)**：
一条「某个端口可能正在监听」的说法，来自日志、终端输出、命令行、项目配置，或受管进程组 / 终端的监听表反查。候选不是事实：必须 TCP 实测回环端口通过，才会进「端口注册表」。
_Avoid_: 端口线索（那只是候选里的一类）、探测结果、端口列表

**归属 (Port Attribution)**：
把一条端口候选记到「哪个运行实例 / 哪个终端」名下，决定它的 `owner` 与标题。归属不到任何受管根的候选不上报（宁可漏，不可错）。
_Avoid_: 窗口归属（那是实例落到哪个底部工具窗）、端口来源（`source` 是另一回事）

**端口注册表 (Port Registry)**：
宿主进程内「当前实测在监听、且能归属到受管运行实例或终端」的端口集合，带来源、归属、存活复验与 revision，经快照与 SSE 增量暴露给客户端。它只描述自动发现，不感知、也不改写客户端已有的手动 / 静态规则。
_Avoid_: 端口快照（那只是它某一刻的导出）、转发规则表

**输出编码 (Child Output Encoding)**：
子进程往管道里写日志时用的字符集。本插件要求它是 **UTF-8**：宿主按 UTF-8 解码，编码不一致就是乱码。由 runs 在 spawn 出口统一注入（ADR-0016），不是每个插件各自记得加。
_Avoid_: 日志编码、终端编码（终端是 pty 的另一条路）

**控制台槽位 (Console Slot)**：
一个运行配置在底部工具窗里长期占用的那一个位置：同一配置再启动复用同一个槽位，先停旧实例、清空日志、从头输出，不新增行。历史实例仍可保留，槽位只有一个。没有运行配置的执行（Maven 目标、AI 直跑）也各占一个槽位。
_Avoid_: 控制台页签、日志页、tab（页签是容器，槽位是位置）

**底部工具窗 (Bottom Tool Window)**：
底部工作台上的一个具名窗口，本插件语境下有六个：终端 / 输出 / 运行 / 调试 / 构建 / 服务。默认只打开终端与输出，其余按需出现。
_Avoid_: 底部页签、panel、底部面板

**窗口归属 (Window Ownership)**：
一个运行实例（或一次尚无实例的启动尝试）该落到哪个底部工具窗。由**实例来源**与**运行模式**决定（构建 = Maven / Gradle 工具窗发起的；调试 = 调试模式的；服务成员 = 服务窗；其余 = 运行），与「用哪个引擎跑」无关。失败也走同一张表，不因失败就改投服务窗；唯一例外是启动前构建 / 编译阶段（`prepare`）失败，它按 IDEA 的 Build Output 落构建窗（[ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)）。
_Avoid_: 窗口类型、分类、tab 归属

**问题面板 (Problems)**：
底部工作台的诊断页签（id `problems`，`＋` 菜单里打开；右栏没有 Problems 页，也没有错误计数角标）。按文件分组、显示 E/W 级别、点击跳到对应行，并可按来源筛选；只聚合两路诊断：语言服务实时推送（LSP `textDocument/publishDiagnostics`，覆盖打开并同步过的文档，关闭即清）与最近一次启动 / 构建失败携带的诊断 overlay（新失败覆盖、成功清空，见「问题诊断」）。编辑器内联标注与它读同一份会话级诊断 store。见 [ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)。
_Avoid_: 问题视图、错误列表、诊断页

**空窗隐藏 (Empty-window Hiding)**：
没有内容的底部工具窗不占页签；页签只在被用户动作或手动打开之后出现。
_Avoid_: 懒加载页签、隐藏面板

**会话页签 (Session Tab)**：
一个窗口内代表一个运行配置（槽位）的标签；多个应用同时跑就有多个标签，点它切换这个会话的视图内容。重跑同一配置复用同一个标签。
_Avoid_: 会话列表、槽位行

**窗口会话 (Window Session)**：
四个底部工具窗共用的**视图模型**：一个槽位在窗口里要么有运行实例、要么只有一次启动尝试（preparing / failed），两者同时存在时仍只占一个会话。它是在既有槽位分组（`slotGroupsOf`）之上叠加尝试的结果，由纯函数 `windowSessionsOf` 产出——页签、状态点、标题、排序与关闭记忆都从这里算，组件不各自推导。没有实例的失败尝试因此也能出现在**正确的窗口**里（ADR-0030；编译阶段失败落构建窗，见 ADR-0031）。
_Avoid_: 会话对象、tab 模型、窗口状态

**视图页签 (View Tab)**：
同一个会话的不同展示，如「线程与变量」与「控制台」；只有提供两个以上视图的窗口才出现这一行。
_Avoid_: 子页签、面板页签

**会话视图 (Session View)**：
会话页签 + 工具栏 + 视图页签 + 视图内容拼成的可复用整块；运行 / 调试 / 构建 / 服务四个窗口都复用它，不各写一套。
_Avoid_: 会话面板、workspace view、窗口正文

**Maven 工具窗 (Maven Tool Window)**：
开发面板中操作 Maven 的视图：顶部是 Profiles，主体是模块树。
_Avoid_: Maven 页、maven pane（代码名可保留）

**模块树 (Module Tree)**：
Maven 工具窗的主体，按聚合关系自顶向下展开：项目 → 模块 → 分组；父子关系来自 pom 的 `<modules>` 声明，不是目录结构。
_Avoid_: 模块列表、模块下拉

**模块 (Module)**：
一个 pom 所描述的构建单元，也是模块树里的一层节点；根聚合 pom 是模块树的顶层节点。
_Avoid_: 子项目、submodule、工程

**Gradle 任务模型 (Gradle Task Model)**：
Gradle 工具窗的数据形状：一次 init script 运行收集的项目 → 任务 → configuration 快照（`dshGradleModel` 打印的 base64 负载）。它只含 Gradle 给出的事实，分组顺序、路径归一等产品口径在宿主侧投影；不是「项目模型」——后者是构建单元及其源根 / 输出目录。
_Avoid_: Gradle 项目模型（易与「项目模型」混淆）、Tooling API 模型

**configuration**：
Gradle 的依赖声明 / 解析配置（`compileClasspath` / `runtimeClasspath` 等）。Gradle 工具窗的 `Dependencies` 节点只展示 IDEA 的四个 classpath configuration（`compileClasspath` / `runtimeClasspath` / `testCompileClasspath` / `testRuntimeClasspath`），展开时才解析。
_Avoid_: 依赖配置、profile（那是 Maven 的叫法）

**命令来源 (Command Source)**：
Gradle 命令来自哪一层：`wrapper`（工作区 `gradlew` / `gradlew.bat`）、`configured`（项目配置或全局设置里填的路径 / 命令名）、`installed`（产品自装目录）；探针在没解析出来时给 `none`。它是刷新的 tooltip 与空态用的三值，不是核心工具链的 `project` / `global` 两层。
_Avoid_: 工具链来源（那是核心两层）、检测结果

**构建单元 (Build Unit)**：
一个文件所属的可构建目录（Maven 里就是模块），由构建工具的项目模型给出，不靠目录结构猜。运行配置判断「启动前要不要编译」只看它：**不属于任何构建单元是合法状态**（工作区没有构建体系），此时走单文件运行，而不是去调构建工具。
_Avoid_: 项目根、工作区模块、target

**项目模型 (Project Model)**：
构建工具对工作区的理解：一组构建单元，以及每个单元的源根、资源目录与输出目录。
_Avoid_: 模块树（那是 UI 的形状，不是模型）

**单文件运行 (Single-file Run)**：
不经构建体系、直接把一个源码文件交给本语言运行时执行（Java 的 `java Foo.java`、Node 的 `node foo.js`、Python 的 `python foo.py`）。它不编译到 `target/classes`、不热更新，是「没有构建单元」时的正常路径。
_Avoid_: scratch（IDEA 的叫法，仅可括注）、裸跑

**准备步骤 (Preparation)**：
启动前要做的一件可列举的事（编译、装依赖）。v2 由 `run` provider 的 `prepare` 提供（`RunPreparationResult`），失败时报的是准备失败，而不是配置错误；失败与展示语境见「启动前任务」。
_Avoid_: 预构建、build 钩子

**启动前任务 (Before-launch Task)**：
一次启动在起进程 / 进调试之前必须完成的可列举的事（编译、装依赖……），由宿主编排、按运行配置模板与运行贡献注册。它失败时是启动失败的一个阶段（`prepare`），产出的是启动失败事实而不是「配置错误」；异常与细节进日志尾，不逼 UI 认识具体工具。见 [ADR-0030](docs/adr/0030-launch-attempt-and-run-failure.md)。
_Avoid_: build 钩子、before launch（IDEA 叫法，可括注；本仓库正式名是启动前任务）

**分组 (Group)**：
模块节点下固定的三项：Lifecycle / Plugins / Dependencies；没有内容的分组也保留。分组头不带计数。
_Avoid_: 段、section、页签

**服务成员 (Service Member)**：
被显式加入「服务」窗口的运行配置。成员身份跟配置走、跨会话记住；成为成员后其实例（以及它的启动尝试 / 失败）不再出现在运行与调试窗口，而是落在服务窗。
_Avoid_: 服务项、add service（口语可以）

**当前模块 (Current Module)**：
模块树里被选中的那个模块，全面板只有一份选中。
_Avoid_: 选中项、active module

**工具链缺口 (Toolchain Issue)**：
运行期发现"这次启动需要的工具链不可用"时的结构化结论：`kind` + `code`（没配 / 路径无效 / 版本不符）+ 期望与实际 + **唯一修复入口**（设置里的那一行）。它是产品里唯一会主动谈环境的地方，也是设置页保存校验与 AI 读取的同一份形状。
_Not_: 环境检查、缺件提示

**启动失败 (Run Failure)**：
结构化的失败事实 `RunFailure`：阶段 `phase`（configuration / toolchain / prepare / spawn / attach / runtime）、稳定码 `code`、一句话 `message`、可选命令 / 日志尾 / 诊断 / 工具链缺口。只在内存里随启动尝试流转，不落盘、不进历史。`code` 的**核心闭集**（6 个）才进 8 语文案；插件自定义码（如 `compile-failed`）只透传，UI 用 `message`。旧接缝的 `reason: string` 永久保留作兜底——社区语言包不升级也仍有正确窗口与可读文本。控制台正文与诊断管道消费的是同一份事实，语言插件只填数据；日志尾与失败原文在宿主失败出口统一截断 + 脱敏（spec §4.2）。见 [ADR-0030](docs/adr/0030-launch-attempt-and-run-failure.md)、[ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)。
_Avoid_: 错误码（`code` 只是其中一部分）、失败原因字符串、异常对象

**失败条 (Attempt Banner)**（已删除）：
2026-12-08 曾在窗口工具栏下方放一行启动尝试状态（preparing「正在启动…」/ failed 的标题 + 摘要 + 重试 / 打开问题 / 打开运行配置 / 复制命令等按钮）。2026-12-09 用户真机反馈「错误应该都是控制台里面，不要新加什么按钮」后整块删除：失败正文只写进同槽位控制台的正文，attempt 态继续用常规工具条（▶ = 重试）。见 [ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)。
_Avoid_: 错误条、通知条、toast（toast 是另一条通道）

**显式三层 (Explicit Chain)**：
工具链解析的全部来源：运行配置 > 项目配置 > 全局设置。不读环境变量、不扫盘、不猜；工作区自带的 `mvnw` / `gradlew` 算工作区事实（`project`），不算探测。
_Avoid_: 解析链（旧五层说法）

**工具链 (Toolchain)**：
一组被解析出来的可执行环境，如 JDK、Maven、Node。
_Avoid_: SDK（IDEA 叫法，本插件不用）

**工具链规格 (Toolchain Spec)**：
一种工具链种类的声明：种类名、全局设置字段、路径归一化、版本读法、显式三层解析、可选安装。核心不再内置具体种类，插件也不再声明候选发现或环境检查。
_Avoid_: SDK 表、工具链类型表

**全局设置 (Global Settings)**：
用户级（机器级）的工具链默认与插件设置，跨工作区共享；存在 `~/.dsh/dshIDE/settings.json`（`DSH_IDE_HOME` 可覆盖数据根，[ADR-0038](docs/adr/0038-language-center-and-ide-home.md)），由核心单写者落盘；语言平台 v2 的 provider 设置另存 `<ideHome>/language-platform-settings.json`。解析优先级只有三层：运行配置 > 项目配置 > 全局设置。
_Avoid_: 用户偏好、全局配置（易与项目配置混淆）

**设置描述符 (Settings Descriptor)**：
工具链规格声明的一组全局设置字段（键、文案 key、类型、默认值、枚举候选、是否密钥），外壳按它渲染固定行；不是通用 JSON-Schema 引擎。
_Avoid_: 设置 schema、配置表单

**项目配置 (Project Configuration)**：
工作区级的工具链、环境变量与运行默认值；存在 `.dshremote/project.json`，不进 git。
_Avoid_: 工作区设置、项目设置（易与 DSH 设置页混淆）

**语言项目模型 (Language Project Model)**：
运行时/语言生态插件对自己生态的项目事实的只读归纳：项目文件、锁文件、包管理器、运行时版本要求、脚本/任务入口。它属于运行时/生态插件，**不要求**该插件拥有 languageId 或语言服务；不是 JVM 构建工具契约，也不产生 classpath / 编译步骤。
_Avoid_: 项目模型（本仓库的「项目模型」专指构建工具对工作区的理解）、构建模型

**包管理器适配 (Package Manager Adapter)**：
语言插件内部把识别到的包管理器翻译成运行/检查命令的纯模块（uv / Poetry / PDM / Pipenv / pip；npm / pnpm / yarn）；v1 只生成命令与检查事实，不执行依赖安装。
_Avoid_: 包管理插件、依赖管理器

**热更新 (Dev Mode)**：
保存后重新编译，并把变化的类就地替换进运行中的 JVM。换不了的变化（结构、资源）按实例能力处理：调试启动的实例走容器重启，普通运行的实例明确拒绝并要求重跑——不许偷偷杀进程。
_Avoid_: 热部署、hot reload（文档里可括注英文）

**热更新开关 (Dev Toggle)**：
会话视图工具栏上表达**某一条运行实例**热更新状态并开关它的控件，三态：关、开、失败。它挂在实例上，不挂在配置上，也不是一条常驻状态条。
_Avoid_: 开发状态条、热更新面板、热更新日志、状态条

**编程语言 (Programming Language)**：
一门有独立语法与语义的语言，通常有自己的编译器或解释器（Java / Python / TypeScript / JavaScript / Go / Rust）。它可以有语言服务，也可以暂时没有——**有没有 LSP 不是判定标准**。与文件语言、运行时的区别见 [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md)。
_Avoid_: 把 Vue/JSON 这类文件格式叫编程语言；把 Node 运行时叫语言

**文件语言 (File Language)**：
编辑器/文件层面的语言身份（VS Code 口径的 language id）：一种被某个框架或 DSL 定义的文件格式，内部可嵌入其它语言，如 `.vue`（Vue SFC）、`.svelte`、`.astro`、`.json`、`.yaml`、`.md`、JSX/TSX 方言。它通常有自己的语言服务（Volar 等），但**不是编程语言**；v2 中与编程语言一样由 manifest 的 `languages` 声明（`LanguageDescriptor`），服务能力由 `language-server` 等 provider 按 `languageId` 提供。
_Avoid_: 编程语言（Vue 不是）、框架（那是生态身份）

**语言 id (Language Id)**：
文件语言标识（`LanguageId`，字符串），如 `java` / `python` / `typescript` / `javascript` / `vue` / `json`。v2 中由 manifest 的 `languages` 声明，provider 用 `languages` 清单声明自己服务哪些语言 id（如 tsserver 同时服务 `javascript` 与 `typescript`）；同一语言可注册多个 provider，按 feature 解析。不是编程语言 id，也不是 `providerId`（`<pack>#<localId>`，如 `java#jdtls`）、工具链 kind 或运行配置 kind。
_Avoid_: 编程语言（不是）、providerId（那是 provider 寻址）、工具链 kind

**语言服务索引 (Language Service Index)**：
语言服务自己在磁盘上维护的工作区状态（jdtls 的 `-data` 目录，里面是 `.metadata`）。它不是我们的数据，坏了也不值得修：确认坏了就**隔离重建**（原名后缀 `.metadata.broken-<时间戳>`），让语言服务重新扫一遍工作区。判据来自语言服务自己的日志，不来自退出码。
_Avoid_: 缓存（会让人以为可以直接删）、索引文件夹

**语言插件 (Language Plugin)**：
一个独立安装的 DSH 语言包：用 `dsh-pack.json` manifest 声明**文件语言**身份（`languages`：languageId / 扩展名）与编辑器贡献（`editor`），并用 `providers` 注册语言服务等能力；编程语言与 Vue/Svelte 这类文件格式都用它。运行时、构建工具、框架插件**不是**语言插件；包名前缀 `lang-*` 专供它（[ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md)）。
_Avoid_: 语言包、extension（VS Code 叫法）；把 Node 运行时叫「Node 语言插件」

**运行时插件 (Runtime Plugin)**：
通过 v2 manifest / provider 提供运行与工具链能力，并可注册运行锚点、贡献语言项目模型的插件；**没有 languageId、没有语言服务与编辑器能力**。Node 是典型：包名 `runtime-*`（`@zhangzhian/dsh-ide-runtime-node`）。运行时可以「宿主」一门语言，但自身不是语言。
_Avoid_: 语言插件、语言支持

**运行贡献 (Run Contribution)**：
一份「可启动的东西」的登记：运行模板、启动前准备与 argv 解析由 v2 `run` provider（`templates` / `prepare` / `resolveArgv`）提供，额外运行领域元数据（via、兜底 argv、dev loop）由 `devtoolsRunDomain` 登记。语言插件、运行时插件与构建工具插件用同一套 provider / 领域注册，不各自维护执行底座。旧的 v1 运行贡献注册面已删除。
_Avoid_: 运行配置模板（那只是其中一类）

**运行锚点 (Run Anchor)**：
编辑器 gutter ▶ 的登记，分发现与材质化两半：**发现**（哪个文件的哪一行有 ▶、hover 文案、点击发哪个 `want`）由各语言 / 运行时 / 框架插件的客户端半注册 detector 到 `RunAnchorDetectorRegistry`（`ctx.devtoolsRunAnchorDetectors`）；**材质化**（`want` + `matches(file)` + 宿主侧 `materialize()` 生成运行配置）登记在 `RunAnchorRegistry`（`ctx.devtoolsRunAnchors`）。它属于**运行**能力、与语言身份解耦：`.js` 的锚点由 Node 运行时插件提供，语言能力归 TS/JS 语言插件。两半共用插件包里的同一份纯扫描函数（[ADR-0034](docs/adr/0034-plugin-owned-run-anchor-discovery.md)）；基础 `dsh-ide-shared/anchors` 只保留与语言无关的 package.json 脚本判据。
_Avoid_: 语言锚点、gutter 入口（那指 UI，不是登记）

**构建工具插件 (Build Tool Plugin)**：
一个向核心注册项目模型、构建单元解析、classpath、编译与构建类运行配置的插件；它不认识语言语法。
_Avoid_: 构建插件、Maven 插件

**构建工具包 (Build Tool Package)**：
一个独立安装的组件包，实现某一构建工具的适配器（`dsh-ide-build-maven` / `dsh-ide-build-gradle`，见 [ADR-0020](docs/adr/0020-build-tool-packages-and-gradle-adapter.md)）。语言插件不认识它，核心只按注册面解析。
_Avoid_: 构建插件包、Maven 插件（语言与构建是两层）

**构建适配器 (Build Adapter)**：
构建工具包里的实现：项目模型、文件→构建单元、classpath、编译、构建类运行贡献与工具链规格。同一个契约可被多个适配器实现；加适配器不改核心。
_Avoid_: 构建实现、构建驱动

**构建元数据约定 (Build Metadata Conventions)**：
语言插件读取「项目对语言版本的要求」时依赖的一组已知常量（构建描述文件名、版本属性键、历史 fallback 值）。它是**临时债务**：等构建工具注册面能声明元数据后应删除（ADR-0020）。
_Avoid_: 构建常量表、pom 约定

**框架插件 (Framework Plugin)**：
一个声明框架识别与启动兜底的插件（例如 Spring Boot 的启动方式），不负责语言与构建。
_Avoid_: 框架包

**注册面 (Registration Surface)**：
核心提供、插件写入的登记接口。v2 经 `dsh-pack.json` manifest 与 `platform.registerManifest` / `registerProvider`（各包的 `registerXxxV2`）登记语言、provider、运行领域与运行锚点；登记随插件卸载自动撤销，没装或被禁用时核心照常工作。旧的 v1 注册面已删除。
_Avoid_: 注册表（那是实现类）、扩展点

**类源码页签 (Class Source Tab)**：
在编辑器里打开的 jar / JDK 类源码的只读页签。它是**文档提供者 `jdt` 的一个实例**：文档身份是 `jdt://` URI（[文档身份](docs/adr/0028-document-identity-and-providers.md)：URI 是身份，相对路径只是区内投影），所以正文与位置请求走 `POST /devtools-languages/document`（正文由 provider `documentProtocols` 声明的内容请求读取，位置走 `location` 动作），不能用 `file://` 拼；页签里可以继续 Ctrl+点击（和 IDEA 一样），只是不能编辑。
_Avoid_: 反编译视图（不是反编译，是 jdtls 给的源码）、虚拟文件、`virtual` 字段（已退休的旁路）

**扫描器 (Scanner)**：
已退役的 Rust sidecar，曾负责后台识别可运行目标。
_Avoid_: 扫码器、scan

**启动列表 (Launch List)**：
已退役的持久化启动项集合，被运行配置取代。
_Avoid_: plan、启动清单

**运行模式 (Launch Mode)**：
一次启动的意图，只有两种：运行、调试。运行只起进程；调试以挂起方式起 JVM 并自动接调试器。热更新不是第三种启动方式，而是挂在已运行实例上的运行态开关（见「热更新」）。
_Avoid_: 启动类型、启动方式（易与执行策略的 via 混淆）

**调试 (Debug)**：
以调试方式启动目标的运行模式，支持断点、变量与断点跳源。Java 是 JDWP 挂起 + 宿主自动 attach；其它语言由各自的 `debug-adapter` provider 决定怎么起（见 [ADR-0033](docs/adr/0033-generic-debug-backend-and-adapter-standard.md)）。
_Avoid_: 远程调试（那是另一个场景）

**调试后端 (Debug Backend)**：
核心与某一种调试器实现之间的端口：断点、继续/暂停/单步、线程/栈帧/变量/求值、事件与生命周期。JDI 是一个后端；DAP 是后端的传输形状，不是标准本身。
_Avoid_: 调试器（那是用户看到的东西）、调试引擎（太泛）

**调试适配器 (Debug Adapter)**：
v2 `debug-adapter` provider：manifest 声明 role、语言、`capabilities`（九项能力词表）与 `targetKinds`；运行时实现 `resolveAdapter`（外部 DAP 启动规格，核心拉起并做传输）或 `createBackend`（同进程 `DebugBackend`，如 Java JDI / Node CDP / Vue 浏览器 CDP），至少一个，两者都有时优先 `createBackend`。一语言可有多个适配器，按场景 / 目标类型选择；v1 语言插件注册调试适配器的面已删除。见 [ADR-0033](docs/adr/0033-generic-debug-backend-and-adapter-standard.md)。
_Avoid_: 调试插件（插件是包，适配器是注册面）

**调试端点 (Debug Endpoint)**：
运行实例声明的调试目标连接事实：`{ transport: 'tcp' | 'stdio'; host?; port? }`。Java dev loop 填 JDWP 的回环 TCP 端点，Python 填 debugpy `--listen` 的端口；核心不解释协议字段，只把它交给调试后端（[ADR-0033](docs/adr/0033-generic-debug-backend-and-adapter-standard.md) 第 7 条）。
_Avoid_: JDWP 端口、调试端口（`port` 只是其中一种 transport 的字段）

**调试能力位 (Debug Capability Flag)**：
`debug-adapter` provider 的九项能力词表（`attach` / `launch` / `conditionalBreakpoints` / `hitCondition` / `logPoints` / `evaluate` / `setVariable` / `exceptionBreakpoints` / `hotSwap`）：manifest 的 `capabilities` 只能从词表里取，解析时按能力筛选候选。与语言语义能力（Feature Catalog 当前 26 个 feature）是两套表，不要混；v1 的固定 11 能力位已删除。
_Avoid_: 能力位（那通常指语言服务/编辑器那套——现为 Feature Catalog）

**DAP (Debug Adapter Protocol)**：
调试器与调试客户端之间的 JSON 协议。在本插件里它是 `DebugBackend` 端口的一种**传输实现**（`DebugProtocolBackend`，stdio 或回环 TCP），不是标准本身（[ADR-0033](docs/adr/0033-generic-debug-backend-and-adapter-standard.md)）。
_Avoid_: 把 DAP 当调试标准；调试协议（太泛）

**运行条 (Run Bar)**：
运行页头部显示当前运行配置、运行/调试按钮与解析后工具链的一行控件。
_Avoid_: 工具条、top bar

**开发上下文 (Dev Context)**：
会话级共享的选择状态：当前工作区与模块、选中的运行配置与运行实例、当前文件。各工具只读它，并通过统一命令改它。
_Avoid_: 全局状态、选中的 tab

**工具动作 (Tool Action)**：
工具向运行体系贡献的可执行动作（运行、调试、重跑、停止、打开日志、定位实例），带来源工具与图标，由统一运行视图展示与分派。
_Avoid_: 按钮、命令（命令是平台快捷键层的叫法）

**实例来源 (Run Origin)**：
一个运行实例由哪个入口发起：gutter、运行页、Maven 工具窗、服务窗口或 AI 工具。用于统一视图分组与排查「这是谁起的」。
_Avoid_: 来源页签、owner

**服务窗口 (Services)**：
底部工具窗之一，只展示**服务成员**（显式加入服务的运行配置）的实例、启动尝试及其控制台、线程；不是所有运行实例的集合视图。启动失败不再由它兜底：失败和成功一样按窗口归属路由到发起它的窗口（运行 / 调试 / 构建 / 服务），只有服务成员自己的失败才落在这里（原来的全局失败红字已删除，见 [ADR-0030](docs/adr/0030-launch-attempt-and-run-failure.md)）。服务成员的编译阶段失败仍留在服务窗（服务成员优先），正文在控制台视图里；它不是服务成员的编译失败则落构建窗（[ADR-0031](docs/adr/0031-console-first-failure-and-problems-pane.md)）。
_Avoid_: 服务页、启动面板（旧扫描面板）、失败兜底面

> **已退休术语附录**：以下 15 个术语的注册面、端点、代码与界面均已删除，仅保留名称供对照旧文档 / 旧票，不要再实现或引用。`工具链候选`、`环境*`、`设置计划`、`授权单` 随环境 v2 退休（[ADR-0019](docs/adr/0019-environment-check-ownership.md) 已被取代；见 [ADR-0021](docs/adr/0021-global-settings-and-toolchain-defaults.md)、[ADR-0032](docs/adr/0032-language-service-artifacts-and-managed-runtimes.md)）；`计划提供者`、`失败码`、`设置审计`、`确定性一键` 同属旧 setup-plan 体系（当前代码已无引用）；`语言服务文案注册表`、`降级模式` 随 v1 语言服务面在 W7 删除（[ADR-0035](docs/adr/0035-language-platform-v2.md)）。

| 已退休术语 | 旧体系 | 旧义（仅历史对照） |
| --- | --- | --- |
| **工具链候选 (Toolchain Candidate)** | 环境 v2 / 显式三层 | 工作区里可被选用的工具链安装项（种类、版本、路径、来源、可用性）；候选枚举的契约、端点与界面已删除，解析只剩显式三层。 |
| **环境贡献 (Environment Contribution)** | 环境 v2 | 一个插件向环境检查面登记的一组检查与动作，按能力面划分；owner 用于分组与诊断（_Avoid_: 环境插件、检测器）。 |
| **环境检查 (Environment Check)** | 环境 v2 | 一条「这个能力在当前工作区需要什么、现在什么状态、缺了怎么修」的检查项，状态 ok / missing / mismatch / unknown（_Avoid_: 检测项、环境配置项）。 |
| **环境报告 (Environment Report)** | 环境 v2 | 核心并行检查所有环境贡献后得到的快照，带稳定指纹 revision；引导标记与缓存以它为准（_Avoid_: 环境清单、检查结果页）。 |
| **环境动作 (Environment Action)** | 环境 v2 | 用户对一条环境检查可执行的动作：应用候选、选择、安装、打开项目配置、重新检测（_Avoid_: 修复按钮）。 |
| **环境引导 (Environment Guide)** | 环境 v2 | 首次打开工作区且有必填检查未满足时展示的展开卡与常驻小入口；不是向导（_Avoid_: 向导、wizard）。 |
| **引导标记 (Guide Mark)** | 环境 v2 | 每个工作区记录「看过的报告 revision 与用户结论（稍后 / 完成）」的标记（_Avoid_: 检测缓存）。 |
| **设置计划 (Setup Plan)** | 环境 v2 / 旧 setup-plan | 全新机器上按依赖排序的一组安装、配置、导入、验证与启动步骤，附一张授权单；宿主内部持有可执行形态，跨进程只见可序列化视图（_Avoid_: 安装向导、一键脚本）。 |
| **授权单 (Approval Sheet)** | 环境 v2 / 旧 setup-plan | 执行设置计划前一次性列出所有要下载、安装、执行外部程序的步骤（来源、大小、许可证、目标目录）的确认页；「一键」= 一次授权，不是零授权（_Avoid_: 确认框、安装弹窗）。 |
| **计划提供者 (Setup Provider)** | 旧 setup-plan | 插件向设置计划登记的一步能力（安装 / 配置 / 导入 / 启动）：匹配检查与修法、授权元数据、造步骤闭包，核心只做编排与执行（_Avoid_: 安装器、步骤模板）。 |
| **失败码 (Setup Failure Code)** | 旧 setup-plan | 设置失败 / 启动失败的稳定分类（network / checksum / permission / verify / start-failed / not-ready 等）与「下一步动作」映射（_Avoid_: 错误信息、报错类型）。 |
| **设置审计 (Setup Audit)** | 旧 setup-plan | 对安装与执行外部程序动作的记录：来源（用户 / AI）、动作、结果、版本、时间、稳定失败码；不含 secret（_Avoid_: 操作日志、安装历史）。 |
| **确定性一键 (Deterministic One-click)** | 旧 setup-plan | 不依赖 AI 的「配置并运行」：检查 → 计划 → 授权 → 执行 → 启动（_Avoid_: 智能一键）。 |
| **语言服务文案注册表 (Language Service Copy Registry)** | v1 语言服务（W7 删除） | v1 客户端注册面（语言插件注册状态文案键前缀 + 翻译函数）；v2 由 workbench 按通用 provider 元数据 / 状态 / 日志渲染，不恢复旧状态条（_Avoid_: 翻译文件合并、全局字典）。 |
| **降级模式 (Language Service Mode)** | v1 语言服务（W7 删除） | v1 设计中的受限环境运行期模式（`full` / `diagnostics` / `navigation`）；当前代码无引用，未在 v2 保留（_Avoid_: 关闭语言服务、失败态）。 |

**语言服务 (Language Service)**：
面向**文件语言**（编程语言，或 Vue 这类文件格式）的语义能力进程，通过 LSP 提供补全、跳转、悬停、诊断等；v2 由内核 LSP 引擎按需启动并管理会话，manifest 里的 `language-server` provider 负责定位 / 启动规格与产物声明。不是「语言插件」本身，也不是编辑器。v2 契约见 [ADR-0035](docs/adr/0035-language-platform-v2.md)；语言身份 / 文件语言 / 运行时的区分见 [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md)。
_Avoid_: LSP 插件、语言服务器插件

**语言服务定义 / 语言适配器 / 服务 id / 能力位 (Language Service Definition / Language Service Adapter / Service Id / Capability Flag)（v1，已删除）**：
v1 的 `LanguageServiceDefinition`（口语「语言适配器」）声明服务 id（`java` / `typescript` …）、`languageIds`、启动 / 安装方式与固定 11 个能力位；`LspServerSpec` 是其解析出的启动规格。这套注册面、服务 id 寻址与固定能力位已随 v1 在 W7 整体删除。v2 改为 `dsh-pack.json` manifest + provider：canonical `providerId` 形如 `java#jdtls` / `python#pyright`（`<pack>#<localId>`）；语义能力由 Feature Catalog v1 声明（当前 26 个 feature，逐 feature 协商并由握手收窄）。
_Avoid_: 拿 v1 术语指代现行实现；`providerId` 不是语言 id 或工具链 kind

**补全候选 (Completion Item)**：
语言服务补全请求返回的一条候选项；v2 契约是 shared `dto.ts` 的 `CompletionItem`：`label` 必填，`kind` / `detail` / `documentation` / `insertText` / `insertTextFormat` / `textEdit`（精确插入范围）/ `additionalTextEdits`（附加编辑，典型用途是自动 import）/ `filterText` / `sortText` / `command` / `data` 可选；位置坐标是 LSP 的 0-based line / character（UTF-16 码元）。编辑器经 Feature 管线取得并归一为自己的补全项；v1 的 `EditorCompletionItem` 线形 DTO 已删除。
_Avoid_: 补全项、自动完成（候选是被选择的数据，不是命令）

**插入编辑 (Insert Edit)**：
接受一条补全候选时对文档做的一组文本替换：**主插入**（有 `textEdit` 时按它的精确区间替换，否则在触发区间插入 `insertText ?? label`）与**附加编辑**（`additionalTextEdits`，典型是自动 import 语句）。两者在**同一个编辑事务**里应用；附加编辑非法、越界或与主插入或先保留的附加编辑重叠时逐条丢弃、保留主插入并写警告日志。
_Avoid_: 自动导入（那只是附加编辑的一种用途）、补全应用

**语言服务状态机 (Language Service State Machine)**：
v2 LSP 会话的生命周期：starting → ready，失败为 failed，停止为 stopped，禁用为 disabled；受管产物安装是独立 job（running / succeeded / failed / cancelled，带进度百分比），不作为会话状态（`/servers` 在安装中另报 `installing` 与进度）。`start` 立即启动并清除用户停止标记；`restart` 立即重建匹配会话（先停旧会话再启动）；`stop` 立即释放会话、清除最近失败并记住该根由用户停止，之后该根的语言请求不会自动拉起，直到显式 `start` / `restart`；空闲回收（10 分钟）仍是可懒启动的正常回收，与用户停止不同。状态 / 最近失败 / 日志尾由 `GET /devtools-languages/servers`、`server-logs`、`POST /devtools-languages/server-action` 与底部语言服务状态条 / 弹层消费（[ADR-0038](docs/adr/0038-language-center-and-ide-home.md)）。
_Avoid_: LSP 状态、服务状态（太泛）

**产物 (Artifact)**：
语言服务跑起来需要的一件东西，由 language-server provider 声明（启动规格的 `artifacts` 或可选 `artifacts(context)`），带 `id`、`role: server | runtime`、`label`、`auto.kind`（`managed` / `discover`）、可选 `install` 规格与纯探测 `inspect`。v2 没有每产物的 `mode` 设置键：来源由每服务的 `installPolicy` 决定（显式 `auto` 用受管、`manual` 用自定义路径；缺省时按每件产物路径是否非空推断）；`discover` 产物只探测、不下载。托管安装由 `dsh-ide-languages` 宿主的 `artifact-install` 执行，语言中心的产物行据此显示安装 / 取消 / 重试、进度、版本与路径。
_Avoid_: 依赖、组件、安装包（那是安装形态，不是「跑服务需要什么」的抽象）

**托管 (Managed)**：
产物的一种自动来源：按安装规格（精确版本 / URL / sha256 / npm 包等）装进 `<ideHome>` 的那一份（默认 `~/.dsh/dshIDE`，[ADR-0038](docs/adr/0038-language-center-and-ide-home.md)）。是否自动安装由语言服务的 `installPolicy` 管理：`auto` 忽略自定义路径、由 IDE 管理，在首次真正使用且受管产物缺失时按固定 pin 自动安装；`manual` 只用自定义路径、不下载（空值也不回退自动）；缺省时按每件产物路径是否非空推断手动 / 自动。也可在语言中心显式安装 / 取消 / 重试。
_Avoid_: 全局安装（那只说了位置）、自动下载（那是动作）、系统运行时（那是被明确排除的来源）

**指定 (Configured)**：
自定义路径（v2 `binary.path` / `jdkPath` / `typescriptPath` 等；显式 `installPolicy: manual` 或未显式设置且路径非空时生效，v1 对应 `mode: 'manual'`）下用户填的那条路径，事实来源标记为 `configured`。**原样使用、零校验**：不检查它是不是运行环境根、不读版本做门槛、不检查可执行文件存在、不回退自动；跑不起来就把服务自己的 stderr / 退出码与「当前用的是 <路径>」给用户（责任自负）。`server` 是目录 / 归档形状时（旧称「窄例外 = 结构解析，不是校验」）只做结构解析（定位 launcher 以拼出启动命令；拼不出时失败消息带用户路径并明确说 `cannot construct a launch command`），不是版本 / 门槛校验；Python 的 `python.path`（工具链解释器字段）不作为服务本体命令。服务本体产物不再回退旧 `<serviceId>.path`；迁移脚本按旧规则一次性映射。
_Avoid_: 自动发现、用户环境（那是 `discovered`）、自定义（太泛）

**pin**：
托管产物清单里的一条固定声明：**精确版本** + 来源 URL（**必须 https**）+ **sha256**（64 位 hex）+ 归档格式 / 包管理器档规则；另可带 pin 元数据 `sizeBytes` / `stripComponents` / `license`（体积知道才写；许可取发行方自己的声明，写进 `runtime.json`，没有就省略——不推断）。pin 是代码里的常量（不是运行时抓 latest），是自动模式「结果只取决于清单」的根据；同一 runtime `id` 被两个服务声明时（TS/Vue 的 `typescript`）pin 必须逐字一致，仓库守卫会红（[ADR-0027](docs/adr/0027-language-service-auto-install.md) 第 6 条）。
_Avoid_: 版本范围、latest、锁文件条目（那是包管理器语义）

**运行环境根 (Runtimes Root)**：
托管运行环境的落盘根 `<ideHome>/runtimes/<artifactId>/<version>/`（默认 `~/.dsh/dshIDE`，per-user、跨工作区共享，`DSH_IDE_HOME` 可覆盖）。每棵树里有一份 `runtime.json` 安装回执（artifactId / version / source / sha256 / at / license；`license` 来自 pin 元数据，pin 没写就省略），写回执后才原子 `rename`；并发锁按产物 id 一把（`runtimes/locks/<artifactId>.lock`），共享产物跨服务只装一次。服务本体不在这个根里（见「全局安装根」）。
_Avoid_: SDK 目录、缓存目录、全局安装根（那是服务本体的位置）

**受管产物安装规格 (Artifact Install Spec)**：
v2 `LanguageServerArtifact.auto.install` 的形状，判别为 `artifact`（候选清单：版本 / URL / sha256 / 归档格式，按探测选）或 `package`（包管理器 + 精确版本 + 根包哈希）。provider 只声明「从哪来的哪个版本、哈希是多少、装在哪算装好」，下载 / 校验 / 解包 / 包管理器 / 并发 / 记录 / 取消 / 进度 / 原子落位全归宿主 `dsh-ide-languages` 的 `host/artifact-install/`（[ADR-0038](docs/adr/0038-language-center-and-ide-home.md)）。是否自动安装由 v2 每服务的 `installPolicy`（`auto` / `manual`，可选、无默认值）决定：显式 `auto` 自动安装缺失受管产物，显式 `manual` 只走自定义路径且不下载，缺省按每件产物路径是否非空推断；也可在语言中心显式安装 / 取消 / 重试。注意区分：v1 的 `installPlan` 与 v1 的 `installPolicy`（`auto` / `ask` / `manual`）已随 v1 删除；v2 同名的 `installPolicy` 是重新提供的设置字段，不是恢复 v1 契约。
_Avoid_: LSP 安装器、静默下载、`ensureInstalled`（命令式钩子已取消；受管安装必须有固定 sha256 与安装记录）

**全局安装根 (Global Install Root)**：
语言服务在本机的落盘位置，per-user、跨工作区共享，只有宿主写（[ADR-0038](docs/adr/0038-language-center-and-ide-home.md)）：服务本体在 `<ideHome>/language-servers/<packId>/<version>/`（`packId` = `providerId` 的 `#` 前缀，并发锁 `locks/<packId>.lock`），托管运行环境在「运行环境根」；统一安装记录 `<ideHome>/registry.json`（条目带 `scope: server|runtime` 与 `ownerId`，去重键 `(scope, ownerId, version)`）。默认 `ideHome = ~/.dsh/dshIDE`（`DSH_IDE_HOME` 覆盖）；旧 `~/.dsh/devtools` 不再读写，由 `scripts/migrate-ide-data-dir.mjs` 一次性迁走。旧安装根 `jdtls/` 与 `language-services/` 在新根下继续只读识别。语言服务**永不**装进项目（无 `node_modules`、不改 `package.json`）。
_Avoid_: 项目依赖、devDependency、语言服务缓存目录

**问题诊断 (Problems Diagnostics)**：
Problems 面板只聚合两路诊断：语言服务实时推送（LSP `textDocument/publishDiagnostics`，只覆盖编辑器打开并同步过的文档，关闭文档即清掉该文件的诊断）与最近一次运行/构建启动失败携带的诊断（宿主内存 overlay，新失败覆盖、成功清空，见 [ADR-0030](docs/adr/0030-launch-attempt-and-run-failure.md)）。面板只读展示、点击跳转，不提供「运行检查」或手动刷新入口；核心没有外部诊断注册面，也不接按需批量检查。
_Avoid_: 外部诊断（该注册面与「运行检查」已移除）

**类文件例外 (Class-file Exception)**：
旧名：0.7 曾把 `jdt://` 虚拟文档（JDK / 依赖 jar 的类源码）上的读取 / 跳转保留在 Java 专属旧桥，作为迁移期唯一记录在案的例外。该旧桥已删除；v2 类源码页签通过 `POST /devtools-languages/document` 走 provider 声明的 `documentProtocols`（Java 为 `java/classFileContents` 等内容请求）读取正文与位置信息，`file://` 外部只读文档走同一端点的许可清单校验。保留本词条仅用于对照旧票。
_Avoid_: Java 特例、补充端口（旧迁移期说法，不是现行标准）

**文档身份 (Document Identity)**：
编辑器里「一份文档」的身份是 `{ sessionId, uri }`（实现：会话在页签目标上，文档引用只存 `{ uri, provider }`）；页签的稳定 key 就是 URI。工作区相对路径只是**区内 `file://` 的一个投影**，不再是身份本身（[ADR-0028](docs/adr/0028-document-identity-and-providers.md)）。
_Avoid_: 文件身份、路径身份（那只覆盖区内文件）

**文档提供者 (Document Provider)**：
按 URI scheme 认领文档、给出标题与**文档内导航能力位**的注册项（内置 `jdt` 与 `file-external`；只读是提供者声明出来的能力位，正文由提供者对应的视图/宿主端点提供）。加一种外部来源 = 加一个提供者，不改编辑器；认 scheme 的代码只出现在注册表与提供者里。
_Avoid_: 文件来源、虚拟页签（`virtual` 字段是已退休的旁路）

**外部源码文档 (External Source Document)**：
URI 不在工作区内的只读文档：工具链自带的存根（如 pyright 的 typeshed）、解释器 stdlib、JDK / Maven 依赖的类源码。它能打开是因为**有文档提供者认领**（外部 `file://` 还要通过宿主许可清单），不是因为路径碰巧在区外。
_Avoid_: 外部文件、库源码页签（都不是一类文档身份）

**许可清单 (Allowlist)**：
外部 `file://` 文档**可读**的判据，由宿主按**来源**判定：本会话语言服务刚返回过的目标，或 realpath 落在已知根（工作区 / 服务安装根 / 解释器根）之下。不满足就拒绝打开 —— 它是"来源可信"，不是路径白名单，也不是用户开关。
_Avoid_: 白名单路径、允许列表（会让人以为可以把任意目录加进去）

**搜索窗 (Search Everywhere)**：
一个覆盖层弹窗，页签由「搜索数据源」注册出来（0.9：全部 / 类 / 文件 / 文本），`All` 是合并视图；双击 `Shift` 打开，各页签有直达键（类 = 编辑器内 `Ctrl+N`）。它不是「模式」：没有"进入某个搜索模式"这回事，切换的只是页签。
_Avoid_: 快速打开（0.9 起被它取代）、搜索模式、全局搜索框

**搜索数据源 (Search Contributor)**：
向搜索窗注册一个页签的数据源（`SearchContributor`：id / 标题 / 顺序 / 在 `All` 里的参与方式 / `search()`）。数据源缺席 = 页签不出现，不是报错；加数据源只注册，不改搜索窗。
_Avoid_: 搜索模式、插件、provider（太泛）

**声明索引 (Declaration Index)**：
宿主按工作区**常驻**的本地索引：工程打开后在后台扫描源码、按扩展名规则抽出类型声明，请求只读快照、不阻塞（`phase`：cold / building / warm）；建完留在内存，写操作就地 patch 单文件、外部变更靠 watch 或 30s TTL 校验增量维护。`version` 是内容身份，客户端带 `since` 轮询、版本没变就不重渲染。它不依赖语言服务；与「语言服务索引」是两回事：后者由语言服务自己维护 `.metadata`，坏了只能隔离重建。
_Avoid_: 符号索引、代码索引、类索引（只说类会漏掉 interface / enum / type）、按需扫描（它不是每次请求现场扫一遍）

**索引进度 (Index Progress)**：
声明索引的对外状态 `phase`（cold / building / warm）与 `scanned`（已读文件数）的组合。构建中结果区用它画占位行「正在建立声明索引 · 已扫描 N 个文件」，壳按 `retryable` 退避重查，warm 后自动换成结果。它是事实陈述，不是错误态，也不是百分比进度条。
_Avoid_: 索引状态（太泛，会混进「语言服务状态机」）、加载中（那只是一次请求在途）

**限定名 (Qualifier)**：
类名之前的语言惯用前缀，用于副标题展示与限定名查询过滤：Java / Kotlin / Scala / C# = 包名（`com.shop.order`），Python = 模块路径（`app.services.orders`，`__init__.py` 取目录），Go = 目录最后一段（`orders`，即包名），TS / JS = 相对目录（`src/app`）。由 shared 的 `qualifierOf` 按扩展名数据表推导，核心代码不判语言。
_Avoid_: 包名（只对 Java 系成立）、命名空间（TS 的 namespace 是另一回事）

**最近记录 (Search Recents)**：
搜索窗在空输入时展示的最近打开文件 / 类，按工作区分组、本地持久化；不是"历史搜索词"。
_Avoid_: 搜索历史、最近搜索

**全局搜索键 (Global Search Key)**：
不依赖编辑器的搜索入口（0.9 起默认 `Cmd/Ctrl+N`）。平台把 `Mod+N` 给了「新建会话」，所以插件走**观察式接管**（`keydown` 捕获阶段吃掉按键，不注册平台默认键）；桌面外壳首次启动会把「新建会话」让到 `Mod+Alt+N`。用户一旦在平台快捷键设置里给 `devtools-search.open` 绑了键，就改由平台分发（改键即平台改键）。
_Avoid_: 全局快捷键、系统快捷键（那是平台命令层的叫法）
