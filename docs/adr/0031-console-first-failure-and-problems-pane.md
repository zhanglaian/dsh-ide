# 失败只进控制台：编译阶段落构建窗，Problems 搬到控制台

2026-12-09 决定（用户真机反馈，承接 [ADR-0030](0030-launch-attempt-and-run-failure.md)）：启动失败不再在窗口里叠「失败条 + 重试 / 打开配置 / 复制命令 / 打开问题」这一排自定义 UI —— **错误正文只写进目标窗口的控制台**；`phase === 'prepare'`（启动前构建 / 编译）失败按 IDEA 的 **Build Output** 落**构建窗**，不进运行控制台；启动请求发出时**不提前开窗**（preparing 只写状态点与槽位记忆），结果出来才按成功 / 失败各自开一次窗。控制台里的 `path:line[:col]` **单击**跳源码（拖选复制时不抢点击）；控制台已经有错误时编辑器**不再**弹重复提示。Problems 从右栏「开发」面板搬到**底部工作台**（`＋` 菜单里的「问题」页），右栏不再有 Problems 页与计数角标；Git 底部页签删除，Git 只保留右栏开发面板入口。

## 为什么

真机截图暴露了四个问题，都指向「照搬了机制，但没照搬 IDEA 的窗口语言」：

- **失败条是多余的一层**：控制台里已经有完整正文（阶段标题 / 摘要 / 命令 / 日志尾 / 诊断行），窗口顶部再放一条 `启动前任务失败: Compilation failed (1 error)` + 四颗文字按钮，信息重复、按钮也不属于 IDEA 的运行窗工具条。用户的原话是「错误应该都是控制台里面，不要新加什么按钮」。
- **编译错误落错窗口**：`prepare` 失败根本没有进程，它是**构建**的失败，不是运行的失败。IDEA 把它放进 Build Output；ADR-0030 的「失败回发起窗口」对运行期失败是对的，对编译阶段是错的。用户的原话是「这个是在编译阶段就过不了，应该是编译控制台」。
- **控制台报错 + 编辑器再弹一次**：gutter 启动失败后编辑器弹「启动失败：完整信息已在底部工具窗打开」，而控制台正文里已经是同一件事。用户的原话是「控制台有报错了，就不要在弹窗提示了，多余」。
- **控制台链接点不动**：`path:line:col` 渲染成了链接，但只认 Ctrl/Cmd+点击；用户按普通点击（IDEA Build Output 的默认行为）没有反应，认为「不能点击跳转」。
- **Problems 的位置不对**：右栏 IDE 是「文件 / Git / Maven / 运行」的入口，诊断列表更像 IDEA 的 Problems 工具窗，应该和终端 / 运行 / 构建一起在底部。用户先要求删掉右栏 Problems，随后改为「先不要删除，放到控制台里面，加一个菜单」；底部控制台的 Git 页则明确要求删除。

## 决定

1. **失败呈现只有一种：控制台正文。** 删除 `attempt-view.tsx`（`AttemptBanner` / `AttemptToolbar`）与 `SessionView` 的 `banner` 槽；四个窗口在 attempt 态继续用**常规** `SlotToolbar`，不再出现「重试 / 打开配置 / 复制命令 / 打开问题 / 打开环境设置」这一排自定义按钮。失败尝试没有实例、但配置还在时，▶ / 调试按配置能力保持可用 —— 点它就是重试；停止 / 重跑 / 热更新照常禁用（没有进程 / 实例）。工具链缺口的原因仍作为控制台正文的一行出现（`failureConsoleLinesOf`）。
2. **编译阶段失败落构建窗。** `windowOfLaunchAttempt()` 在尝试已失败且 `failure.phase === 'prepare'` 时，把本来会去运行 / 调试窗的尝试改投 `build`；服务成员（它的家是服务窗）与构建工具来源（本来就在构建窗）不覆盖，保持 `routeRunWindow()` 的既有优先级。运行 / 调试窗不再出现这次编译失败的页签或控制台槽位；构建窗的会话页签用配置名、失败状态点，控制台正文就是编译输出与诊断行。
3. **preparing 不开窗。** `beginAttemptAndRoute()` 只写槽位记忆与页签状态点，`routeLaunchAttempt(..., { open: false })`；成功由 `revealAfterLaunch()` 打开运行 / 调试窗，失败由 `failLaunchAndRoute()` 按最终阶段打开一次（`prepare` → 构建，其余 → 发起窗口）。不再「先弹运行窗、编译失败再跳构建窗」留下空窗。页签状态点与「正在启动…」仍在窗口已经打开时立刻可见。
4. **控制台文件链接单击打开。** `logs.tsx` 的 `renderLogLine()` 去掉 Ctrl/Cmd 修饰键要求；如果用户正在拖选（`Selection` 非折叠）则不抢点击，保证复制日志照常。tooltip 文案同步从「Ctrl/Cmd+点击…」改为「点击在编辑器中打开」（8 语）。
5. **控制台已有错误时不再弹提示。** gutter 的 `showEditorNotice`、工具栏的 `ToolbarNotice`、全局快捷键的 `reportFailure` 都只在 `outcome.windowId === undefined`（失败没有落到任何控制台）时显示；典型仍会提示的是「同配置已在跑被拒、reveal 现有实例」与「没有选中配置」。`run.failureOpenedHint` 文案删除（8 语）。
6. **Problems 搬到控制台。** `ProblemsPanel` 不再注册进右栏 `devtools.panel.pane`，也不再注册 `devtools.panel.badge` 角标（`ProblemsBadge` 组件、样式与 `problems.badgeAria` 文案一并删除）。files 包通过动态 `inject(['devtoolsWorkbench'])` 注册底部页签：`id: 'problems'`、`order: 96`、标题跟随语言、图标是自绘的 `IconProblems`；`＋` 菜单里打开，正文读的仍是同一个会话级诊断 store（与编辑器内联标注同源）。工作台缺席时静默不注册，文件包其余功能照常。
7. **Git 只留在右栏。** 删掉 Git 包向底部工作台注册的 `id: 'git'` 页签（order 100）与相关类型 / 注释。右栏开发面板里的 Git 页保持不变。

## 与既有 ADR / spec 的关系

- **修订 ADR-0030 的第 1、5 条**：第 1 条的「发出请求的同步时刻窗口与页签立即出现」改为「preparing 只写状态点，结果出来才开窗」；第 5 条的「失败条 + 同槽位控制台是四个窗口共用的呈现」改为「控制台正文是唯一呈现；`prepare` 失败落构建窗」。「尝试是一等瞬态对象」「`RunFailure` 契约」「诊断 overlay」「语言插件只产数据」全部不变。
- **ADR-0010 / 0011（底部窗口 / 窗口归属）**：不变。构建窗本来就有控制台与会话页签；本 ADR 只把「编译阶段失败」归到构建窗，仍走同一张路由表的优先级。
- **ADR-0023（通用语言服务标准）**：不变。Problems 仍消费同一个 `languageServiceDiagnostics` 端点；只是挂载点从右栏换到控制台。
- **`.scratch/run-failure-and-diagnostics/spec.md`**：其 §4.5「失败条（工具栏下方一行）」与票 01 的「运行窗立即打开、失败条可重试」验收已被本 ADR 取代；其余（尝试对象、结构化失败、诊断管道、脱敏、中立守卫）继续有效。

## 后果

- 删除：`runs/src/client/attempt-view.tsx`、`SessionView.banner` 与其样式、`ProblemsBadge` 与 `problems-badge` 样式/测试、`run.failureOpenedHint`、`problems.badgeAria`、六个 `launch.failed.*` 按钮文案。
- 新增：`windowOfLaunchAttempt()` 的 prepare 例外、`routeLaunchAttempt(..., { open })`、`failLaunchAndRoute()`、`applyPendingLaunch` / `servicesActionsOf({ pendingLaunch })`、files 的底部 `problems` 页签与 `IconProblems`。
- 测试面：`launch-attempts`（prepare 路由）、`context-reveal`（preparing 不开窗 / prepare 失败开构建窗 / 控制台正文）、`bundle`（四个窗口不再有失败条 / 自定义按钮，prepare 失败在构建窗）、`files bundle`（Problems 只在底部注册、右栏无 badge）、`git bundle`（底部无 Git 页）、中立守卫（`attempt-view.tsx` 从目标清单移除）。
- 已知取舍：服务成员的编译失败仍落服务窗（路由优先级 / 服务成员的家），控制台正文在服务窗默认的「线程与变量」视图下需要 `attemptIntentOf` 的 effect 切到控制台；构建窗的页签标题仍用配置名（没有新增「Build」前缀）；控制台链接的拖选判定依赖浏览器 `Selection` API。
