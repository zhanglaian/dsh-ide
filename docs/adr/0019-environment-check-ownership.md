# 环境检查由插件声明、核心聚合、外壳渲染

> **已被取代（2026-12-06）**：环境检查、环境报告、设置计划与引导标记整套被
> `.scratch/toolchain-explicit/spec.md`
> 收敛掉。产品改为**显式配置工具链**（全局设置 + 项目配置两层），不自动检测、
> 不主动提示，只在运行失败时由控制台说一句。本 ADR 保留为历史决策。

2026-11-21 决定：环境检查按「插件注册贡献 → 核心并行聚合 → 外壳渲染固定行」实现；全新机器的设置计划分**宿主内部形态**（含执行闭包）与**线上视图形态**（纯数据）两种。契约在 `shared`，聚合与执行在 `runs`，渲染在 `workbench`。核心是单写者，安装/下载必须显式授权。

## 为什么

- 现状环境提示写死在 `workbench`：只认 `jdk` / `maven`（`workbench/src/client/environment-hint.tsx:115-116`）、文案与按钮按 Java 场景裁好（`:553-635`）、指纹在**客户端**拼（`:148-151`）。加一门语言或一个构建工具要改外壳。
- 宿主侧只有两条 HTTP 路由（`workbench/src/routes.ts:56,67`）读写 `~/.dsh/devtools/environment-checks.json`，标记只有 `checkedAt + fingerprint`（`environment-checks.ts:30-35`），粒度是整份工具链，不是单条检查。
- `runs` 已有一批**工具专属**的检查/安装实现（`javaCheck:2603`、`javaGlobalCheck:2629`、`javaInstall:2381`、`mavenInstall:2216`、jdtls 安装器），但它们是端点，不是可聚合的检查。
- `SetupStep.run` 是函数，`SetupPlan` 不可能跨 Remote 序列化；而方案 §10.4 又要求 `setupPlan(sessionId)` 端点。契约本身不自洽，必须现在定型。

## 决定

1. **检查归属**：任何插件向 `devtoolsEnvironments` 注册 `EnvironmentContribution`；一个贡献对应一个能力面（`java`、`maven`、`jdtls`……），`owner` 用于分组与诊断，同一插件可注册多条。`EnvironmentCheck` / `EnvironmentCandidate` / `EnvironmentFix` / `EnvironmentReport` 都是纯数据，可跨进程；`inspect` / `act` 是宿主内闭包。
2. **核心聚合**：`runs` 的 `EnvironmentService` 并行调用所有贡献，每贡献单独超时（默认 1.5–2s）、`allSettled`；单个贡献抛错或超时只把自己的检查标 `unknown` 并写诊断，其它照常。报告缓存 30s，`apply`、项目配置保存、注册面变化、显式 rescan 时失效。
3. **`revision` 由核心算**：贡献的 `id + version` 排序、每条检查的 `id:status:value:expected`、影响检查的配置段（`toolchain`、语言设置）；**不含**候选列表、时间戳、扫描顺序。客户端不再自己拼指纹（推翻现状）。
4. **检查里不跑重命令**：不执行 `mvn` / `npm` 这类外部命令，复用工具链 60s 发现缓存与已有的 locate/inspect 结果。
5. **单写者**：只有核心的 `writeProjectConfig` 写 `.dshremote/project.json`。检查带 `store: { area, key }`，`apply` 动作只提交候选 id 或值，由核心校验后写入；插件不碰文件。
6. **设置计划两形态**：`shared` 同时定义 `SetupPlan`（宿主内部：步骤含 `run` / `verify` 闭包）与 `SetupPlanView`（线上 DTO：步骤的 id / kind / title / requires / requiresApproval / 状态 / 日志尾，无函数）。执行只按 `stepId` 引用步骤；Remote 端点只返回 `SetupPlanView`。
7. **授权单**：执行前列出所有需要下载/安装/执行外部程序的步骤（来源、大小、许可证、目标目录）。AI 触发的安装走**同一张**授权单，不能绕过；确定性「配置并运行」是底座，AI 是增强。
8. **文案归属**：宿主只给结构（`detail.code` + `params`），插件客户端注册自己的 presentation（`checkId → 标题/描述/动作标签`，用 thunk 读当前语言），外壳只 join 与渲染；没有 presentation 时用 `check.label` 或 id 兜底。8 种语言键集必须齐。
9. **首次标记升级**：`environment-checks.json` 从 `{checkedAt, fingerprint}` 升级为 `{checkedAt, revision, outcome: dismissed|completed}`；展示规则 = 有 required 且非 ok 的检查，且（无标记或标记 revision ≠ 报告 revision）。全部就绪不展示。
10. **UI 落点**：不新开 rail 页签。首次是内容区上方展开卡，之后压缩成一行状态条，面板头部一个小的环境入口；设置页与项目配置弹窗复用「重新检测/检查环境」。当前 `DevPanel` 没有头部槽、环境提示是壳里硬编码的兄弟节点（`client/index.tsx:440-447`），这部分在批次 2 实现。

## Considered Options

- **`workbench` 自己探测**：渲染层需要宿主 IO 与跨插件的检查集合，等于把注册面做进外壳；加语言要改外壳。
- **每个 fix 一个 Remote 端点**：端点爆炸；用 `environmentAct(checkId, action)` 一个 union 动作覆盖 apply / pick / install / open-config / rescan。
- **`SetupPlan` 单一形态**：函数过不了 wire；要么退化成「每步一个端点」，要么客户端无法展示计划。
- **指纹继续在客户端拼**（现状）：客户端看不到「哪些贡献、什么版本」，装/卸插件与检查状态变化都漏掉。
- **把环境检查挂到语言注册面**：Maven 检查不属于 Java；没有 Java 语言插件时 Maven 检查消失。

## Consequences

- 批次 0 只立契约、注册面、假实现与守卫，**不改用户可见行为**：现有 Java 环境横幅与两条路由原样保留，批次 2 再重写。
- `runs` 新增 `EnvironmentService`（聚合，批次 2 落地行为；批次 0 只留注册面与空骨架）与 `devtoolsSetup` 执行器（批次 3）；`runs` 命名空间新增 `environmentReport` / `environmentAct` / `setupPlan` / `setupRun` / `setupCancel` / `setupStatus`，锁步发布、不做旧客户端探测。
- `workbench` 客户端需要新增一个 presentation 注册表（批次 2），现有 `summarizeEnvironment` 删除。
- `project.json` 的未知键当前会被写回丢弃、`version` 只写不读；环境引导的 `apply` 依赖「只存选择、保留未知键」，这项修复是批次 2 的前置，不进行为冻结的批次 0。
- 环境标记文件格式变化需要一次性迁移读（缺 `outcome` 视为未看），批次 2 处理。
