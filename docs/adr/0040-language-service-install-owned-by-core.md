# 语言服务安装归核心（适配器只声明 pin）

> **编号说明（2026-12-30，文档清理）**：本文原编号为 ADR-0030，与
> [ADR-0030](0030-launch-attempt-and-run-failure.md) 重号；现改为 ADR-0040，内容未改。

> **状态注记（2026-12-30，文档清理加注）**：本文的 v1 安装契约已由
> [ADR-0035](0035-language-platform-v2.md) 取代（v1 `installPlan` 已删除；
> 「安装归核心、适配器只声明」的原则延续到 v2）。正文保留不改，仅作历史记录。

2026-12-08 决定：语言服务的安装从「适配器自己下载」收回到核心。适配器只声明**从哪来的哪个版本、哈希是多少、装在哪算装好**（`installPlan`），下载、校验、解包、包管理器执行、全局安装根、并发锁、安装记录、进度、取消与重试全部由核心做。本 ADR 把 [ADR-0027](0027-language-service-auto-install.md) 第 1/4/5/6/8 条的落地形状具体化，替换它的命令式钩子 `ensureInstalled`。

## 为什么

- **两个半成品并存**：ADR-0027 落地时只给 Java 写了 `ensureInstalled`，另外三个 npm 服务只留了旧的 `install` 计划。结果是 Java 能自动装但设置页没有安装器（不能重试、没有命令、没有记录），TypeScript / Python / Vue 反过来 —— 标着「自动」，点跳转什么都不发生，而「安装」按钮只在 `ask` 下渲染。默认策略又是 `auto`，所以默认配置下这三个服务处于死胡同。
- **加语言要重写一套安装**：`ensureInstalled` 把下载能力直接交给每个适配器。仓库里已经出现两份互不相干的下载器（jdtls 一份多 Range、cloudflared 一份多镜像），第三份、第四份只是时间问题；每份都有自己的校验、超时、取消和清理逻辑，而这些东西的正确性不该由「加语言的人」重新证明。
- **自动安装的准入条件落不了地**：ADR-0027 第 6 条要求 `auto` 强制 sha256 且来自 pinned 清单，但那是「声明」层面的要求，钩子层面无从检查 —— 钩子想下什么就下什么。

## 决定

1. **一个声明，不是两个字段**。`LanguageServiceDefinition.installPlan` 是判别式联合：
   - `kind: 'artifact'`：候选清单（`version` / `url` / `sha256` / `archive` / 可选的 `executable` 与 `requires`），由适配器按探测选（平台、架构、工具链主版本、项目目标）。
   - `kind: 'package'`：`manager` / `package` / **精确版本** / `bin` / 校验档；`--prefix` 目标由核心算。
   旧 `install`（approval-only 计划）与 `ensureInstalled`（命令式钩子）删除；注册表曾在过渡期拒绝两者与 `installPlan` 并存。
2. **边界：适配器可读，核心可写可联网**。适配器可以用探测上下文（工作区根、已合并环境、平台、架构）选候选，但不得写盘、不得联网；下载与落盘只有核心一个执行者。这条由守卫强制（适配器禁止 import 网络模块、禁止直接用 `fetch`）。
3. **全局安装根与安装记录**：`~/.dsh/devtools/language-servers/<serviceId>/<version>/`，配套 `registry.json`（版本 / 来源 / sha256 / 时间 / 结果）与 `locks/<serviceId>.lock`。只有核心写。旧路径（`~/.dsh/devtools/jdtls/`、`language-services/`）继续只读识别一个 minor，不迁移、不删除。
4. **校验三档**，由声明选择、核心执行：
   - `sha256`：整包（归档）哈希必须等于 pin。
   - `root-sha256`：核心先下根包 tarball、校验，再交给包管理器安装本地文件；传递依赖由包管理器按 registry integrity 校验。**这是包管理器分发的默认档**。
   - `manager`：只做精确版本 + `--ignore-scripts` + 装完读回版本比对；**必须在声明里给出非空理由**，是显式豁免而不是默认。
5. **包管理器 argv 只由核心构造**：allow-list 内的 manager、精确版本、`--prefix <版本目录>`、`--ignore-scripts`；适配器给的字符串永不直接进 argv（包名与版本先做合法性校验）。装完读回实际版本，不符即删除该版本目录并判失败。
6. **策略由声明派生**：有 `installPlan` = 一定能装，`auto | ask | manual` 三档都成立；没有声明 = 没有安装器，等效 `manual`，设置页明说原因。这样「标着自动但没人能装」在类型与 UI 上都不再可能。
7. **取消是一等公民**：管理器持 `AbortController`，`stop` / `dispose` 真正中断下载与包管理器子进程；取消后清临时目录、不写安装记录、不动已装版本、**不记失败**（不进退避循环）。
8. **并发去重**：进程内按 `serviceId` 合流（promise 表），跨进程按锁文件串行；后到者等同一结果。每个（工作区, 服务）在一次进程生命周期内最多自动尝试一次，手动重试才清零。
9. **定位 helper 收回 shared**：`globalServerCandidatesOf` 统一「全局安装根下按版本目录从新到旧找可执行文件」+ 旧布局只读候选；适配器只提供可执行文件名。此前三个包各复制一份 `homeDir` / 根常量 / 候选表（约 248 行），版本目录排序还各写各的。
10. **端点保留、执行换芯**：冻结的 `languageServiceInstall` 保持名字与两阶段语义（describe → 确认 → execute），`execute` 改为调用核心安装器；describe 的 payload 扩展了 `kind`、放宽了 `argv` 等字段（artifact 档没有可执行命令）。

## Considered Options

- **保留 `ensureInstalled`，只给另外三个语言各写一个**：改动最小，但每加一种语言就多一份下载器与一套校验，且 ADR-0027 第 6 条在钩子层面无法强制 —— 正是本 ADR 要终结的形态。
- **npm 系用整树 lockfile（每个依赖的 tarball 哈希都钉住）**：可复现性最强，但维护成本按月跟上游发版走，且 4.8KB 的入口壳（如 `@vue/language-server`）本来就只是版本号与入口。选 `root-sha256`：钉住我们声明的那一个包，传递依赖交给包管理器自己的 integrity。
- **豁免 npm 系、全部走 `manager` 档**：最省事，但等于放弃 pin 清单，把「自动下载可执行文件」退化成「自动下载任意当前版本」。
- **把安装器放进 `shared`**：适配器与核心都能 import，方便过渡期复用旧下载器；但 `shared` 是契约包，放执行器会诱导适配器直接调用，边界规则就守不住了。选 `runs`（核心运行时），过渡期允许 `lang-java` 暂时保留自己的下载副本，收口时删除。

## Consequences

- `shared`：新增 `LanguageServiceInstallProbe` / `ArtifactInstallSpec` / `ArtifactCandidate` / `PackageInstallSpec` / `LanguageServiceInstallPlan`；删除 `LanguageServiceInstallSpec`、`install`、`ensureInstalled`、`approval`、`target: 'devDependency'`。
- `runs`：新增 `language-service/install-core/`（下载器、解包、包管理器、锁、记录、路径）；删除旧的 npm `--global` describe/execute 与 `GLOBAL_LANGUAGE_SERVICE_TOOLS_ROOT`。
- `lang-java`：`ensureInstalled` / `install()` / `installed()` / `installApproval()` 与自带下载器删除；安装落位新全局根，旧根只读。
- `lang-typescript` / `lang-python` / `lang-vue`：`^6` / `^1` / `^2` 换成精确版本 + 根包 sha256（`6.1.0` / `1.1.414` / `2.2.12`），定位改用 shared helper。
- 守卫：pin 格式（https、64 位 hex、精确 semver）、豁免档必须带理由、适配器不联网、「加语言只写适配器」的负面证明。
- 已知取舍：`root-sha256` 档的传递依赖仍由包管理器按 registry integrity 校验，弱于整树 lockfile、强于旧的 `npm install --global`。
- 迁移：expand–contract 五步（契约 → 核心安装器 → 管理器接线 → 两个适配器族迁移 → 收口），每步独立可合并、可回滚。

## 修订记录

- 2026-12-08：首版。修订 ADR-0027 第 1/4/5/6/8 条；实现见 `.scratch/language-service-install-core/`（spec 与六张票）。

> 2026-12-09：本 ADR 第 3 / 4 条被 [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md) 修订（落位增加 runtime 槽位与 `runtime.json`；台账归并到 `~/.dsh/devtools/registry.json`；`installPlan` 仍是被执行的唯一形状，只是现在可以出现在每件产物上）。
