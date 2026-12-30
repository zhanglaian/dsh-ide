# 语言身份、文件语言与包分类

> **修订（2026-12-18）**：外部诊断注册面已随 Problems「运行检查」一并移除；批量检查工具仍不是语言服务，但当前没有接入 Problems 的注册面，也不得借语言注册面接入。

2026-11-23 决定：把「语言」这个词拆成三个正交概念——**语言身份**（编程语言 / 文件语言）、**服务形态**（语言服务 / 批量检查 / 运行支撑）、**包分类**（`lang-*` / `runtime-*` / `build-*` / 平台）。`languageId` 明确为**文件语言标识**（编辑器 / VS Code 口径），不是「编程语言」；`LanguageServiceDefinition` 的准确含义是「**文件语言服务适配器**」。`lang-*` 前缀只留给注册了 `languageId` 的文件语言插件；Node 这类运行时改用 `runtime-*`；运行锚点从语言注册面拆出。ADR-0023 的契约、能力位、端点与状态机**一个都不改**。

## 为什么

- 0.7 落地后，「语言 / 语言插件 / 语言包」被同时用来指编程语言、文件格式、运行时和工具链。直接后果：`dsh-devtools-lang-node` 已经不再注册 `languageId`（只注册运行锚点、工具链、运行贡献、环境检查），却仍叫「Node 语言插件 / Node 语言支持」。
- `languageIds` 的语义是 VS Code 的 language id（`java` / `python` / `typescript` / `javascript` / `vue` / `json`…），它是**文件语言标识**。ADR-0023 没把这一点写清，容易被读成「一门编程语言一个 id」。
- Vue / Svelte / Astro 这类 **SFC / DSL 文件格式**需要语言服务（Volar 等）：它们不是编程语言，但完全符合适配器标准。没有分类时，它们会被当成「不标准」或「不该进语言包」。
- 反过来，Node 没有 `languageId`、没有 LSP，它是运行时。把它当语言会让用户期待补全/跳转，也让语言注册面继续混入运行面。
- 分类只写在文档里会漂：必须同时用**命名**（可见标识）、**注册面**（结构约束）和**守卫**（回归约束）三层固定。

## 决定

1. **两种语言身份**：
   - **编程语言**：有独立语法与语义，通常有自己的编译器/解释器（Java、Python、TypeScript、JavaScript、Go、Rust）。它**可以**有语言服务，也可以暂时没有——有没有 LSP 不是判定标准。
   - **文件语言**：编辑器 file-type 身份，由框架/DSL 定义（Vue SFC、Svelte、Astro、JSON/YAML/Markdown、JSX/TSX 方言）。内部可以嵌入其它语言，可以有 LSP（Volar 等），但**不叫编程语言**。
2. **`languageId` = 文件语言标识**（编辑器口径）：`LanguageServiceDefinition.languageIds` 指的是它；一个服务可服务多个 `languageId`（tsserver = `javascript` + `typescript`），一个 `languageId` 只归一个服务。`languageId` 与编程语言、服务 id、工具链 kind、运行配置 kind **都不是**一回事。
3. **`LanguageServiceDefinition` 的准确叫法**是「文件语言服务适配器」：Vue 这类文件语言与 Java 这类编程语言走**同一套**契约；标准不因「是不是编程语言」而分叉。
4. **运行时**（Node、将来的 Deno/Bun、Python 解释器、JDK）：没有 `languageId`，不注册语言服务/编辑器能力；只贡献工具链规格、运行贡献、运行锚点、运行时项目事实与环境检查。运行时可以「宿主」一门语言，但自身不是语言。
5. **构建工具**保持 ADR-0020 的分类（项目模型 / 构建单元 / classpath / 构建类运行配置），既不是语言也不是运行时。
6. **批量检查工具**（`tsc --noEmit`、eslint、prettier）：不是语言服务；结果走 ADR-0023 已有的**外部诊断**注册面，或未来的 lint/format 面。
7. **包分类与命名**（命名是分类的唯一可见标识，必须一致）：
   - `lang-*`：注册了 ≥1 个 `languageId` 的**文件语言服务插件**（编程语言或文件语言都算）；
   - `runtime-*`：运行时插件（0.8 起；Node 从 `lang-node` 迁到 `runtime-node`）；
   - `build-*`：构建工具包（ADR-0020）；
   - 其它：平台/通用组件/清单/共享包不套语言前缀；框架辅助（如 Spring Boot 启动兜底）不注册语言身份。
8. **注册面**：语言注册表只登记文件语言身份（`languageId` / 扩展名 / 语言服务 / 编辑器能力）；**运行锚点不属于语言身份**——0.8 起拆成独立的 `RunAnchorRegistry`（`ctx.devtoolsRunAnchors`）。0.8 过渡期内 `LanguageRegistration.anchors` 保留但标 `@deprecated`，新代码只走新注册面；0.9 删除旧字段。
9. **呈现**：插件页卡片、README、路线图按「语言服务 / 运行时与工具链 / 构建工具 / 其它」分类；运行时/构建工具的卡片标题与描述**不得**出现「语言支持 / 语言插件」；`lang-node` 改名后卡片为「Node 运行时」。
10. **迁移与兼容**：包更名 = **新包名发布 + 旧包在下一个 minor 内以 deprecated 薄壳保留**（只 re-export，不注册任何能力），不静默删除；清单包与默认 profile 切到新包；旧包下线时间与删除清单写进迁移文档。设置键（`node.*`）、工具链 kind（`node`）、运行配置 kind、锚点 `want` 值**全部不变**。
11. **守卫**：新增包分类守卫（`lang-*` 必须注册文件语言身份；`runtime-*` / `build-*` 不得注册 `languageId`；运行时/构建工具卡片不得称「语言」），与 ADR-0023 的「加语言只加适配器」守卫并列；分类表以本 ADR 与 `.scratch/language-taxonomy/` 为唯一来源。
12. **标准不变**：ADR-0023 的 `LanguageServiceDefinition`、11 个能力位、15 个 `languageService*` 端点、状态机、7 个失败码、安装 approval-only 语义**一个都不改**；本 ADR 只做术语、注册面拆分与分类，不改运行时行为。

## Considered Options

- **维持一个「语言插件」桶**（现状）：Node / Vue 都被称语言，用户预期错误，守卫无法表达判据。
- **只写文档、不落命名与守卫**：文档会漂，回归无人拦。
- **把 Node 并进 `lang-typescript`**：消除命名债，但「只装语言服务不装运行时」（浏览器项目）与「只跑 Node 不要 LSP」都做不到，且运行贡献与语言能力生命周期不同。
- **只改包名、不拆注册面**：语言注册表继续混运行锚点，分类只是表面。
- **显式分类 + 命名 + 注册面拆分 + 守卫 + 首个文件语言采用者**（选择）：代价是一次包改名迁移；收益是加 Vue/Go/Rust 时判据清晰、守卫可执行。

## Consequences

- **文档**：新增本 ADR；GLOSSARY 增「编程语言 / 文件语言 / 语言 id / 运行时插件 / 运行锚点」，并收窄「语言插件」；README、路线图、插件卡片按分类呈现。
- **0.8 票**（`.scratch/language-taxonomy/`）：运行锚点注册面拆分（先）→ `lang-node` → `runtime-node` 改名与旧包 deprecated 薄壳 → 分类守卫与呈现 → Vue 文件语言服务（首个「文件语言」采用者，验证标准不因分类分叉）。
- **包数**：0.8 临时 18（新 `runtime-node` + 旧 `lang-node` 薄壳），Vue 落地后 19；0.9 删除薄壳回到 18。
- **兼容**：直接依赖旧 `lang-node` 的用户在下一个 minor 内仍可安装；清单包/profile 迁移到新包；设置键、工具链 kind、运行配置 kind、锚点 `want` 全部不变。
- **守卫**：`test/package-taxonomy.test.mjs`（0.8）+ ADR-0023 既有守卫共同约束；「加语言只加适配器」仍然成立（Vue 只加适配器 + 文案）。
- **风险**：包改名是用户可见变更，需要 README/迁移文档/发布说明；运行锚点注册面拆分影响所有注册锚点的插件（Java/Node 等），必须一次性迁移并保留一版兼容字段。

## 0.8 收口记录（2026-11-23）

- **本 ADR 已实现并冻结**：运行锚点独立注册面（`ctx.devtoolsRunAnchors`）、`lang-node` → `runtime-node` 改名 +
  deprecated 薄壳、`lang-*`/`runtime-*`/`build-*` 命名与分类守卫（`test/package-taxonomy.test.mjs`）、首个文件语言
  采用者 `lang-vue`，19 包临时形态（`runtime-node` + `lang-node` 薄壳 + `lang-vue`）随 0.8.0 发布。
- **第 12 条继续成立**：0.8 收口批（补全 + 社区规范 + 发布）没有改动 ADR-0023 的契约/能力位/端点/状态机；
  只做了补全候选载荷的增量可选扩展与能力位打开（见 ADR-0023「0.8 收口记录」）。
- **发布**：19 包锁步 0.8.0，`publish --dry-run` 19/19；0.9 删除旧 `lang-node` 薄壳回到 18 包（`lang-node`
  在 0.8 生命周期内 deprecate，不改设置键/工具链 kind/运行配置 kind/锚点 `want`）。

## 2026-11 追加：独立产品线包 `dsh-remote`

DSH Remote 的环境侧 agent 以 `@zhangzhian/dsh-remote`（0.1.0，实验）进入本仓库工作树，
分类为 **平台/通用**（`CATEGORY.PLATFORM`，无语言身份、不参与 devtools 0.8 锁步）。
工作树包数从 19 → 20；根 README 的分类表与 `test/package-taxonomy.test.mjs` 的守卫同步更新。

## 2026-12-20 发布口径追加：`dsh-remote` 拆为独立仓库

`@zhangzhian/dsh-remote` 不再属于本仓库工作树：源码与发布都在独立的 `dsh-remote` 仓库，本仓库只保留
17 个 IDE 包的分类表与计数。基础组合包 `@zhangzhian/dsh-ide` 仍通过普通 npm 精确版本依赖
（`0.8.1`）和 `remote.patch.yml` 携带 `dsh-remote` 行，默认 `remoteAccess: false`。
`dsh-remote` 原有的 **平台/通用** 分类与无语言身份结论不变；它只是不再是本仓库的 workspace 包。
