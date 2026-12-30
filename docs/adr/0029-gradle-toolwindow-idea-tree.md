# Gradle 工具窗：IDEA 形状的一棵树、官方图标与 Options 脚注

2026-12-08 决定：Gradle 工具窗从「头部 + 三个区块（Tasks / Dependencies / Options）」改成**一棵 IDEA 形状的树**——工程节点下面并排 `Tasks` / `Dependencies` 两个固定节点，任务按 IDEA 分组序挂在 `Tasks` 下、四个 classpath configuration 挂在 `Dependencies` 下，**展开 configuration 才解析**；树图标改为内联的 **IDEA 官方 SVG**（`src/client/icons.tsx`）；Options 收成面板底部的**折叠脚注**；计数与「版本 · 命令来源」统计条删除（版本只留在刷新按钮的 tooltip）。本 ADR **修订 ADR-0009** 在本工具窗图标上的口径，其余（弹窗走平台 `Modal`、自绘字形集中）不变。

## 为什么

- **用户对标的是 IDEA 的 Gradle 工具窗**（附图就是它的截图）。原来的「区块标题 + 计数 + 头部元信息」是信息架构上的自创：IDEA 里 `Tasks` / `Dependencies` 是工程节点下的两行**节点**，不是两个带标题的区块；版本号与命令来源也不在面板里。结构不一致时，即使行高、字号调对了，用惯了 IDEA 的人仍然觉得「不是那个东西」。
- **平台 primitives 的图标在 12px 下不像 IDEA**。`IconGoalOutlineRegular`（任务）、`IconLayersOutlineRegular`（configuration）、`IconFolderOpenOutlineRegular`（工程）是 16 网格的 Fluent 线性图标，缩到 12px 后笔画糊成一团、语义也对不上 IDEA 的「齿轮任务 / 文件夹+蓝色徽标」形状。用户的原话是「图标太丑了，最好用官方的」。
- **计数是假信息**。`34` / `4` 两个数字不回答问题（任务总数随插件变化，configuration 恒为四个），却把面板变成统计页；IDEA 的树里没有它们。
- **依赖必须挂在工程节点下**。只要 `Dependencies` 是「当前选中项目」的全局区块，多模块下就存在「选中 `:app` 之后根工程的依赖树也跟着变」的串味。变成每个工程自己的子节点后，「解析哪个项目」由行自身决定，不再依赖面板的选中状态。

## 决定

1. **一棵树，固定两层节点**：`project → Tasks → group → task` 与 `project → Dependencies → configuration → dependency`，`aria-level` 1/2/3/4。工程名是树的第一行，面板不再有标题栏（只保留一条 28px 工具栏，右侧放刷新）。
2. **依赖按行所属工程解析**：状态键是 `projectPath + configuration`（`dependencyStateKey`），展开哪个工程的 configuration 就解析哪个工程；`Dependencies` 节点收起时一行请求都不发。
3. **状态行是树里的一行**（`loading` / `error` + 重试 / `warning` / `empty` / `truncated` / `notResolvable`），不是区块外的 note：`role=treeitem` + `aria-disabled=true`、无 `aria-selected`，键盘可达但不参与选中。文案来自 8 语言字典（状态种类在 `gradle-view.ts`，文案在 `locale/*`）。
4. **官方图标内联，颜色走 `light-dark()`**：`gradle.svg`（工程）、`taskGroup.svg`（Tasks 与分组，`AllIcons.Nodes.ConfigFolder`）、`settings.svg`（任务行，`getTaskIcon()`）、`libraryFolder.svg`（Dependencies 与 configuration，`AllIcons.Nodes.PpLibFolder`）、`library.svg`（依赖行，`AllIcons.Nodes.PpLib`）。原文件里的固定色改成 `dsh-gradle-glyph__*` 类，`styles.ts` 用 IDEA 的明/暗两套调色板 —— 平台令牌表里没有「文件夹底色 / 徽标浅色」这一档，硬套会明显偏色。
5. **Options 删除**：IDEA 的 Gradle 工具窗里没有 Options（它的等价物在 Settings → Build Tools → Gradle 与运行配置里），用户明确要求删掉。因此 `-P` / `--offline` / `-x test` 等执行开关、`.dshremote/gradle/options.json`、`gradleOptions(Save)` 两个端点与契约字段一并移除；`gradleRun` 的 argv 只剩 `[命令, '--console=plain', ...任务路径]`。
6. **不显示计数，也不显示版本条**：版本与命令来源进刷新按钮的 `title`；「统计」这类信息一律不进树。
7. **依赖树逐层展开**：configuration 下先只列 Gradle `resolutionResult` 的第一层，展开一个节点才看到它的传递依赖（`aria-level` 随深度增长）；同一个模块再次出现标 `(*)`（`duplicate`）并且不再带子树 —— 平铺的解析结果列表既不是 IDEA 的形状，也会一次铺出几百行。依赖节点**默认收起**（`GradleCollapseState.expanded` 记"点开过"的节点），其余行默认展开。

## Considered Options

- **继续用平台 primitives**：零新增资产，但图标和 IDEA 差得太远（任务的齿轮 vs 平台的「目标」、configuration 的库徽标 vs 「层」），用户已经明确否决。
- **保留区块标题、只换图标**：改动小，但「Tasks / Dependencies 是节点还是区块」正是这次要对齐的结构；只换图标仍是两个区块。
- **Options 留在面板里（折叠脚注）**：第一版这么做过，但用户对标 IDEA 时明确否决——工具窗里不该有执行开关。
- **Options 变成工具栏上的齿轮弹层**：更像 IDEA 的 chrome，但要在面板里再造一个浮层（定位、焦点陷阱、点外关闭），收益只是一个隐藏的开关面板。
- **把 IDEA 图标存成 `.svg` 资源、构建期内联**：需要给 `tsdown` 加 loader、给发布清单加文件；直接写成 TSX 组件是最少活动部件，也让「颜色只走类名」的守卫能静态检查。

## Consequences

- **许可证**：图标来自 JetBrains/intellij-community（Apache-2.0），模块头保留来源与许可证说明；升级 IDEA 字形是手工同步（这是内联资产的代价，写在 `icons.tsx` 头注释里）。
- **图标守卫分两类**：`test/icons.test.mjs` 新增「官方字形模块」白名单——画布 16、颜色只能走 `dsh-gradle-glyph__*`、签名里必须有来源与 `Apache-2.0`；自绘字形仍然只允许在原来的 `SVG_MODULES` 里。
- **折叠 key 变了**：configuration 行现在是 `configuration\0<projectPath>\0<name>`，跨会话的旧折叠状态不再适用（模块级 Map，关掉进程就没了，不影响持久化设置）。
- **测试**：`gradle-view.test.mjs` / `gradle-pane-aria.test.mjs` 按新层级重写（1/2/3/4、状态行 `aria-disabled`、依赖行 level 4），`bundle.test.mjs` 的面板源码断言改成「依赖用行所属工程 + 官方字形」。
- **后续加行要守层级**：任务 / 依赖永远是第 4 层；再加一层（比如依赖冲突子树）要同步改 `rowIndent`、`aria-level` 与 `stepRowKey` 的测试。

## 追加（2026-12-08）：工具窗标题行与工具栏（第一批）

用户对标 IDEA 截图，要求补上「标题行 + 工具栏」。第一批只做现有能力兜得住的六个：

1. **标题行与动作合并成一行**：左边 `Gradle`，右边刷新 / 展开全部 / 收起全部 / 离线模式 / Gradle 设置 / 更多（守护进程状态、停止守护进程）。不照搬 IDEA 的两行（窄面板里两行 chrome 吃掉 56px）。
2. **刷新 = 重读构建文件 + 解析并下载依赖**：模型查询按 ADR-0039 不解析依赖，所以刷新额外跑一次 `dshGradleResolve`（一次 Gradle 进程解析四个 classpath，`configuration.files` 触发构件下载）。失败的 configuration 逐条给原因，不把整次刷新缩成一句「失败」。
3. **离线模式是工作区级开关**：`<root>/.dshremote/gradle/settings.json` 的 `offline`，打开后模型 / 依赖 / 执行 / 解析都带 `--offline`；工具栏按钮是 `aria-pressed` 的开关，不再有面板里的 Options 段。
4. **守护进程**：`gradle --status` / `--stop` 原样执行，输出进一个贴着工具栏的弹层（portal、点外 / Esc 关闭）。
5. **明确不做（第一批）**：链接 / 取消链接工程（工作区只有一个根工程，没有「已链接构建」模型）、下载源码（需要 sources 下载管线）、依赖分析器（大功能）、composite build（ADR 已排除）、排序/分组（固定 IDEA 分组序）。

### Consequences

- 新增四个端点：`gradleResolve` / `gradleOffline` / `gradleOfflineSet` / `gradleDaemon`；`remote-parity` 的 `minMethods` 从 6 提到 10。
- 刷新会额外起一次 Gradle 进程（冷 daemon 几秒、下载视依赖量而变）；只在显式点刷新时发生，打开面板仍然懒加载。
- 离线开关进模型缓存指纹（在线/离线各一份缓存）。
- **Maven 同步**：Reload 也改成「重读 pom + 检查依赖」——把每个模块放进依赖队列（宿主按工作区 pom 指纹缓存，没改动的模块不启 Maven），面板显示「正在检查依赖（剩余 n 个模块）」。

## 追加（2026-12-08）：Maven 工具窗对齐同一套形状

用户要求 Maven 页也按 IDEA 的 Maven 工具窗（同一份视觉语言）改：

- **分组回到四项**：`Lifecycle` → `Plugins` → `Repositories` → `Dependencies`。上一批 devtools-ux-pass 票 02 曾把 Repositories 从 UI 移除（宿主字段保留），这次按 IDEA 的树恢复渲染（空仓库仍保留分组，显示空态）。
- **视觉与 Gradle 同口径**：24px 行高、16px 图标、12px 起步 + 19px/级缩进、16px chevron；标题行同样是「标题 + 动作」一行（Reload / 展开全部 / 收起全部 / Skip Tests）。Profiles 段仍按「有 profile 才渲染」，但行样式与树一致。
- **展开/收起全部**：`expandAllModules` / `collapseAllModules`（模块 + 分组；依赖子树保持默认收起）。
- **刷新语义与 Gradle 对齐**：重读 pom 之后把所有模块放进依赖队列（缓存命中不启 Maven），见上一节。

## 追加（2026-12-08）：刷新进「后台任务」，面板不闪不抖

用户要求：刷新这种有活的任务放到最下面后台任务条里，不要整页重绘（会闪烁、抖动）。

- **工作台服务新增 `tasks`**：`devtoolsWorkbench.tasks.begin/update/finish`，映射到任务中心的 store（`source: 'external'`）。Maven / Gradle 客户端在 `index.tsx` 里动态 inject 工作台后装进各自的 `background.ts`，面板通过它报送刷新任务；没装工作台时静默跳过。
- **Gradle 刷新是静默的**：已有模型时**不切 loading 骨架**、不写提示条；已加载的依赖结果标 `stale` 继续显示，后台重取回来再替换（`GradleDependencyState.ready.stale`）。失败只把任务标红（带原因），不把整棵树换成错误态。
- **Maven 刷新是静默的**：不清空依赖缓存、不清下载状态、不收起已展开的依赖行（去掉了原来的 `clearDependencyExpansion`/`reset`），改用 `DependencyLoader.refresh(dir)` —— 旧树留在屏幕上，新结果回来再替换；进度进任务条。
