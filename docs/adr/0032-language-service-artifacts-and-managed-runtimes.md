# 语言服务产物与托管运行环境

> **状态注记（2026-12-30，文档清理加注）**：本文的 v1 契约已由
> [ADR-0035](0035-language-platform-v2.md) 取代；产物/托管根概念延续到 v2。
> 正文保留不改，仅作历史记录。

2026-12-09 决定：语言服务从「服务本体一件」扩成**产物清单**（`definition.artifacts`：恰好一件 `server` + 任意件 `runtime`），把跑服务需要的运行环境（JDK / TypeScript SDK / Python 解释器）纳入核心的托管安装、进度、失败归属、安装记录与配置页行；自动模式只用我们按 pin 装进 `~/.dsh/devtools/` 的那一份，手动模式只用用户填的路径、零校验。本 ADR 修订 [ADR-0023](0023-generic-language-service-standard.md) 第 2 条、[ADR-0027](0027-language-service-auto-install.md) 第 5 / 6 / 9 条、[ADR-0040](0040-language-service-install-owned-by-core.md) 第 3 / 4 条；状态机、7 个失败码、17 个端点名、11 个能力位**不变**。

来源：`.scratch/language-service-runtimes/spec.md`（本 spec 的 §1 / §5 / §9 是本文的实现依据）。

## 为什么

- **装完语言插件后第一次跳转仍然起不来**：真正缺的不是服务本体，而是跑服务的那件运行环境 —— jdtls 要一个 JDK 21，Volar / TypeScript 服务要一份 TypeScript SDK，pyright 要一个解释器才能解析第三方库。用户看到的却是一句他无法执行的话（「jdtls needs JDK 21+」）。
- **同一份代码在不同机器上行为不同**：Java 的运行 JDK 是「在系统里挑最高版本」（`JAVA_HOME` / 工具链 `jdk.path` / 扫盘）。换一台机器、改一次 `JAVA_HOME`、或者机器上只有 JDK 17，语言服务就从「能用」变成「不能用」。
- **手动模式名不副实**：它只能覆盖服务本体，运行环境仍然被系统探测决定；想自己指定 JDK / SDK / 解释器的用户在设置页没有地方填。
- **核心只认识「服务本体」一件东西**：`installPlan` 只能装一个包，运行环境无处声明，自然也进不了安装、进度、记录、取消与设置页。每门语言各写各的定位逻辑，与「加一门语言 = 只写适配器」冲突。

## 决定

### 1. 产物声明是契约的加法式扩展

`LanguageServiceDefinition` 新增可选 `artifacts: readonly LanguageServiceArtifact[]`：

```ts
interface LanguageServiceArtifact {
  readonly id: string                 // 定义内唯一；'server' 固定给服务本体
  readonly role: 'server' | 'runtime'
  readonly label: string              // 核心英文消息 / 日志用
  readonly labelKey: string           // UI 文案键：<statusLabelKey>.artifact.<id>.label
  readonly auto:
    | { readonly kind: 'managed'; readonly install: LanguageServiceInstallPlan }
    | { readonly kind: 'discover'; readonly reason: string }
  readonly requiredForStartup?: boolean   // 默认 true；discover 必须 false
  readonly minVersion?: string            // 只进文档 / 提示，不参与判断
  readonly inspect: (context: LspResolveContext) => Promise<LanguageServiceArtifactFact>
}
```

`LanguageServiceArtifactFact` 回答「这件产物现在是什么状态」：`available` / `path?` / `version?` / `source: 'managed' | 'project' | 'discovered' | 'configured' | 'missing'` / `reason?`。`path` 的语义是产物根（运行环境根 / SDK 包根 / 可执行文件）。

**注册期守卫**（`shared` 的注册表在落表前校验，错误在注册那一刻抛）：

- 有 `artifacts` 时**不得**再写旧 `installPlan`（一个清单，不是两个：server 的 `auto.install` 就是过去那份计划）；
- 恰好一件 `role: 'server'`，`id` 固定 `'server'`，且 `auto.kind` 必须是 `managed`（服务本体不发现、不读用户环境）；
- `id` 匹配 `/^[a-z][a-z0-9-]*$/` 且定义内唯一（runtime 的 `id` 同时是共享目录名，跨服务同名 = 同一件共享产物）；
- `auto.kind: 'discover'` 必须写非空 `reason` 且 `requiredForStartup: false`；全仓至多一条（票 08 的仓库守卫已加码为全仓检查，见 §Consequences 的守卫清单）。

没有 `artifacts` 的旧插件**逐字不变**：定义形状、安装、解析、配置页都不变（加法式承诺）。向后兼容的旧 `installPlan` 路径保留给第三方插件。

### 2. 两条铁律

1. **自动模式的结果只取决于我们的清单**：只读 `~/.dsh/devtools/` 下按 pin 装好的副本；不读 `JAVA_HOME` / `PATH` / 系统已装运行时。产物不存在 → 安装；失败只可能是下载 / 校验 / 解包 / 包管理器这类「我们自己清单」的问题，不会出现「你的环境不满足」。
2. **手动模式责任自负，我们只给错误原文**：路径原样使用 —— 不校验它是不是运行环境根、不检查版本、不检查可执行文件存在、不回退自动、不偷偷换成托管那份。服务起不来就把服务自己的 stderr 尾 + 退出码给用户，并显示「当前用的是 <路径>」；spawn 级别的坏路径用同一句路径说明。

每件产物有 `mode: 'auto' | 'manual'` 设置键（`<serviceId>.<artifactId>.mode`）与 `path` 键；`mode`（用哪个来源）与既有 `installPolicy`（是否允许下载）正交。生效优先级仍是项目 > 全局 > 内置（[ADR-0021](0021-global-settings-and-toolchain-defaults.md)）。

**手动模式的窄例外：结构解析（不是校验）。** 「原样使用」约束的是**不校验版本 / 门槛 / 存在性**，不是"不能读目录形状"：`server` 产物是**目录 / 归档**形状，不能把目录当命令 spawn —— 必须先在用户给的路径里定位 launcher（jdtls：`plugins/org.eclipse.equinox.launcher_*.jar` + `config_*`）才能构造 argv。因此在手动模式下：

- 拼不出启动命令时才失败，消息必须带用户填的路径并说明这是**结构解析**（`cannot construct a launch command`），**不得**出现版本 / 最低 JDK / 门槛话术，也**不得**回退托管或自动来源；
- Python 的 `python.path` 历史键被工具链当解释器用，也会被 server 行回退读到；**解释器形状的路径不作为服务本体命令**（同样属于"拼不出启动命令"的结构例外）。用户要换服务本体路径，写 `python.server.path`；
- 其余手填路径照旧零校验：读得到版本只作信息，跑不起来由服务自己的 stderr / 退出码 + 「当前用的是 <路径>」回答。

### 3. `discover` 是唯一读用户环境的产物

Python 解释器**必须跟项目走**（项目 `.venv` / `python.venv` → `VIRTUAL_ENV` / `CONDA_PREFIX` → `PATH`），无法托管：声明为 `auto.kind: 'discover'`，带理由、`requiredForStartup: false`。找不到解释器**不判失败**：pyright 仍能启动，只是第三方库解析不出来。managed 产物一律不走发现路径。

### 4. 项目内容例外（已确认）

「不读用户环境」约束的是**机器环境**；**项目自带的东西是项目事实**，同一份项目在任何机器上结论相同，不违反「每台机器一致」：

- TypeScript SDK：自动模式下 TS / Vue 的 runtime 产物解析顺序为**项目自带（`node_modules/typescript`，`source: 'project'`）→ 托管**。项目自带时 `fact.available = true`，自动执行器不下载托管副本；没有项目自带才装托管那份。手动模式仍然只用配置路径（不替用户挑项目版本）。
- Python 解释器：项目 `.venv` 是项目事实（`source: 'project'`）；`VIRTUAL_ENV` / `PATH` 命中报告为 `discovered`（即第 3 条的例外）。
- **服务本体不享受这条例外**：从项目里跑服务 = 执行项目内容，与 [ADR-0040](0040-language-service-install-owned-by-core.md)「安装目标只有全局」冲突。

### 5. 系统 JDK 发现退出自动路径

jdtls 的 `java.configuration.runtimes` 过去由「扫系统 JDK」填充（ADR-0027 补充条款），这是「同一份代码在不同机器上行为不同」的具体来源。本 ADR 把**系统 JDK 发现从自动路径删除**：

- 自动模式：`java.configuration.runtimes` 只含托管 JDK（标记 default）；
- 手动模式：只含用户填的那一个 JDK（标记 default）；
- `discoverJdkRuntimes` / `pickJdkRuntimeForJdtls` / 门槛检查从 Java 适配器的启动与安装路径**整体退役**（`15664a9` 引入的该行为回退；同一提交的 Windows 启动修复保留）。

已知后果（接受并记录为风险）：目标 Java 8 / 17 的老工程若需要「另一个 JRE」才能解析，自动模式下只剩托管 JDK 可用。后续若要恢复，正确方向是「托管多版本 JDK 作为多件 runtime 产物」，而不是重新扫系统（见 Out of Scope）。

### 6. 托管、落位与记录

- 运行环境落 `~/.dsh/devtools/runtimes/<artifactId>/<version>/`，写 `runtime.json` 回执（artifactId / version / source / sha256 / at / license）后才原子 `rename`；并发锁 `runtimes/locks/<artifactId>.lock`（共享产物只装一次）。
- 服务本体位置与锁**不动**：`language-servers/<serviceId>/<version>/` 与 `language-servers/locks/<serviceId>.lock`。
- 统一安装记录 `~/.dsh/devtools/registry.json`，条目带 `scope: 'server' | 'runtime'` 与 `ownerId`；旧台账 `language-servers/registry.json` 只读兼容一个 minor，不静默迁移。
- 只写 `~/.dsh`：不改项目、不写 `package.json` / `node_modules`、不需要 sudo（ADR-0027 第 4 条继续有效）。
- 安装顺序归管理器：先所有 `runtime`（按声明顺序）、再 `server`；第一件失败即停，已装好的保持。解包、sha256、包管理器 argv、取消与台账仍只由核心做（ADR-0040 第 5 / 7 条不变）。
- zip 归档（Windows 版 JDK）改为**内置解包**（`node:zlib` + 中央目录解析）：Windows 没有 `unzip`，Linux GNU tar 不认 zip；条目校验与解压体积上限是第二道防线（sha256 是主防线）。`stripComponents` 剥掉归档的顶层目录。

### 7. 载荷扩展，冻结面不动

- `LanguageServiceInstallProgress` 加可选 `artifactId` / `labelKey`（页面把「正在安装 X」本地化，`message` 继续作兜底）；
- `LanguageServiceFailure` 加可选 `artifactId`（失败归属到配置页哪一行）；
- `ArtifactCandidate` 加可选 `sizeBytes` / `stripComponents` / `license`，`PackageInstallSpec` 加可选 `sizeBytes` / `license`（都是 pin 元数据，不是新机制）。`license` 的值来自发行方自己的声明（Adoptium 的 `GPL-2.0 WITH Classpath-exception-2.0`、npm 精确版本 `package.json` 的 `license` 字段），安装器原样写进 `runtime.json`，pin 没写就省略 —— 不推断、不补全；
- `LanguageServiceInstallPlan` 仍是**唯一被执行的安装形状**，只是现在可以出现在每件产物的 `auto.install` 上；
- 状态机阶段、7 个失败码、17 个端点名、11 个能力位、`languageServiceInstall` 的两阶段语义**全部不变**（describe / execute 只扩 payload）。

### 8. 对既有 ADR 的修订

- **ADR-0023 第 2 条**：`LanguageServiceDefinition` 增加可选 `artifacts`（加法式，旧定义不变）。
- **ADR-0027 第 5 / 6 / 9 条**：安装对象从「服务本体」扩到「服务本体 + 运行环境」；自动模式不再按系统 JDK 选 jdtls 版本、不再做门槛检查；校验仍是「精确版本 + sha256，来源是 pin 清单」。
- **ADR-0040 第 3 / 4 条**：落位增加 runtime 槽位与 `runtime.json`；台账归并到 `~/.dsh/devtools/registry.json`；安装执行者仍是核心，适配器只声明（`installPlan` 可以出现在每件产物上）。
- 其余条文不变；ADR-0023 / 0027 / 0040 的条文原文保留不改，实现以本文与各 ADR 修订记录为准。

## Considered Options

- **只给 Java 装 JDK，其它语言维持现状**：解决一个语言，TS / Vue / Python 的第一跳仍然死胡同；「加语言只写适配器」在运行环境这条线上继续不成立。
- **沿用 / 自动安装系统 JDK**：改动最小，但「每台机器行为一致」直接失效；系统 JDK 的版本与安装位置不可控，门槛话术也仍然要写。
- **让适配器自己下载运行环境**：与 ADR-0040 冲突 —— 每个适配器重写下载器 / 校验 / 取消 / 清理，自动安装的准入条件在钩子层面无法检查。
- **把项目 `node_modules` 当自动来源**：对 TypeScript SDK 是项目事实例外（采纳）；对服务本体则等于执行项目代码，与 ADR-0040 冲突，拒绝。
- **恢复系统 JDK 发现当多 JRE 方案**：会把机器差异重新引进来；正确方向是「托管多版本 JDK 作为多件 runtime 产物」（本期不做，见 Out of Scope）。
- **不设 `discover`**：Python 解释器的版本 / venv 必须跟项目走，拒绝托管之外的唯一现实形态只会逼出旁路实现；因此保留但限定「全仓至多一条」。
- **把运行环境打进语言插件包**：每个语言包体积翻十倍，且无法按平台 / 架构选候选；pin 清单 + 核心下载更适合本仓库的分发方式。
- **托管 Node**：本期不做，用宿主 `process.execPath`（DSH 自己的运行时，不属于用户环境）。

## Consequences

- `shared`：新增 `LanguageServiceArtifact` / `LanguageServiceArtifactFact` / `LanguageServiceDefinition.artifacts?` 与载荷可选字段；注册表在落表前校验产物声明（加语言只写适配器，不再改核心 / 外壳）。
- `runs`：安装器两个槽位与统一台账、自动执行器按产物顺序执行、配置页产物行、进度 / 失败带产物归属。
- 四个语言适配器：声明产物并切解析；Java 的系统 JDK 发现与门槛检查退出；TS 与 Vue 声明**同一个** `typescript` runtime 产物（pin 必须同步，全仓守卫会红）；Python 声明唯一一条 `discover`。
- 每台机器都会下一次托管 JDK（约 190 MB，即使本机已有）：已评估接受，换来每台机器一致；`ask` 可先报体积，默认仍是静默 `auto`。
- 风险：Java 8 / 17 老工程的第二 JRE 解析在自动模式下可能降级；内置 zip 解包是安全敏感新代码（sha256 + 条目校验 + 体积上限）；旧台账只读兼容一个 minor，不允许「两本账各写一半」。
- 迁移：expand–contract 五步（契约与守卫 → 核心安装器 runtime 槽位 → 设置与配置页 → 自动执行器 → 四个适配器迁移 → 收口），每步独立可合并 / 可回滚；旧 `installPlan` 兼容分支不删。
- 守卫：仓库标准守卫扩展为「产物声明合法性 / artifacts 与旧 installPlan 不得并存 / 全仓唯一 discover / 共享 runtime pin 一致 / 核心·外壳中立性词表 / 文档产物表与声明对账」，每条都有人造违规的红色证明。

## 修订记录

- 2026-12-09：首版。修订 ADR-0023 第 2 条、ADR-0027 第 5 / 6 / 9 条、ADR-0040 第 3 / 4 条；实现票见 `.scratch/language-service-runtimes/issues/`（票 01 契约 + ADR，票 02–08 逐步落地）。
- 2026-12-09：**两轴评审修复**。手动模式补「结构解析」窄例外（第 2 条：失败消息带路径、只解释"拼不出启动命令"、不回退自动；Python 解释器形状路径保留拒绝并在此记录）；`ArtifactCandidate` / `PackageInstallSpec` 增加可选 `license` pin 元数据并写进 `runtime.json`（四个内置 pin 落真实许可）；多计划安装批次只接受报告级合并 `planToken`（单计划批次保留旧客户端豁免）；配置页整卡状态条显示本地化的「正在安装 X」（进度载荷的 `artifactId` / `labelKey` 不再被页面模型丢弃）；体积显示收敛到 shared 的唯一格式化实现（十进制 SI，不知道就不写，不再回到「约 190 MB」这类估算）。
- 2026-12-09：**票 08 收口**。四个内置适配器全部声明 `artifacts` 并切解析（Java 系统 JDK 发现退役；TS/Vue 共享 `typescript` pin；Python 唯一 `discover`）；标准守卫收口为「内置适配器必须用 `artifacts` / 全仓至多一条 `discover` / 共享 runtime pin 一致 / 产物 id 与 server 形态 / 核心·外壳中立性词表含产物词 / 适配器不联网不写盘」，每条都有人造违规的红色证明；产物声明校验对「`auto` 缺失 / 未知 kind」给可读守卫错误（不是 TypeError）；authoring 新增 §5.7 与**由声明生成的**「每门语言需要什么产物」表（`scripts/language-service-artifacts.mjs --check` 对账）；GLOSSARY / README 同步。旧顶层 `installPlan` 兼容分支继续保留（第三方旧插件行为不变）；人工真机矩阵 A1–A11 仍未执行。
- 2026-12-09：**票 09 真实网络修复（受限网络的下载源与传递依赖）**。真实网络验证 R7/R8 暴露两个阻塞项，本修订只加两个**声明式**形状，不新建机制、不改失败码 / 状态机 / 端点名：

  1. **`ArtifactCandidate.mirrors?: readonly string[]`** —— 同一字节内容的备选 HTTPS 源（顺序即回退顺序，`url` 仍是首选源）。安装器按 `url` → `mirrors` 依次下载，**网络错误与 sha256 不符都换下一个源**，每个源重新校验同一个 `sha256`；全部失败时消息列出试过的源与各自原因（网络类错误归一成「检查网络 / 代理」+ 下层原因）；成功时台账与 `runtime.json` 的 `source` 记录**实际命中**的 URL。换源不放松完整性：镜像必须与首选逐字节相同，pin 仍只有一个 `sha256`。落地：Java Temurin pin 5 个平台各加 NJU（南京大学开源镜像，Adoptium 同步）备选源。
  2. **`PackageInstallSpec.overrides?: { packages: Readonly<Record<string, string>>; reason: string }`** —— 声明式 npm `overrides`，`reason` 必填（与 `verification:'manager'` 的豁免理由同一模式），`packages` 的值必须是**精确 registry 版本**（拒绝 `git:` / `ssh:` / `file:` / URL / 范围：那等于绕开 registry 解析）。带 `overrides` 时安装器先写 staging 的 `package.json`（`{ private: true, overrides }`，已有文件则合并）再执行 `npm install <本地根包 tarball> --prefix …`；装后回读版本校验不变；`overrides` 进 describe 的 `planToken`。落地：Vue 的 `@vue/language-server@2.2.12` 传递依赖 `@emmetio/css-parser`（上游 `volar-service-emmet@0.0.64` 声明为 GitHub git shorthand）钉到 registry `0.4.1`（上游 `volar-service-emmet@0.0.72` 已改用 `^0.4.1` 同一版本线）。

  两者都只允许**同一个发行文件 / 同一个 registry 包**换来源，不改变「只装我们 pin 的那份东西」；R7/R8 的真实网络复验待合入后由 lead 执行（本 ADR 不预填结果）。
