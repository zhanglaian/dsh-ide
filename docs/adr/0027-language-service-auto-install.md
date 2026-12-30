# 语言服务的自动安装与全局安装根

> **状态注记（2026-12-30，文档清理加注）**：本文的 v1 自动安装决定已由
> [ADR-0040](0040-language-service-install-owned-by-core.md)、
> [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md) 修订，
> v1 `installPlan` 已由 [ADR-0035](0035-language-platform-v2.md) 删除；
> 正文保留不改，仅作历史记录。

2026-12-07 决定：语言服务的安装从「必须用户确认」改为**策略驱动**（`installPolicy: auto | ask | manual`，默认 `auto`），并新增 `installing` 生命周期阶段；同时把安装目标收窄为**只有全局**——所有语言服务装进 `~/.dsh/devtools/language-servers/`，永不写进工作区。本 ADR **修订 ADR-0023 第 6、7 条**，其余标准（契约、能力位、端点、失败码分类）不变。

> 2026-12-08 更新：第 1/4/5/6/8 条的**落地形状**由 [ADR-0040](0040-language-service-install-owned-by-core.md) 具体化 —— 安装执行者从适配器的 `ensureInstalled` 钩子收回核心，适配器只声明 `installPlan`（artifact | package）。第 7/9/11 条（失败语义、按 JDK 选版本、不支持 Pylance）继续有效。

## 为什么

- 现状的 approval-only 把「第一次跳转」变成六步操作：去设置页、从 Eclipse 页面复制一个 tar.gz 地址、填 URL、可选填 sha256、点安装、回来再点一次。VS Code 里同一件事是零步——装上扩展就已经能跳。这是用户明确要求补齐的差距。
- 但**不能照抄「扩展打包 Pylance」**：Pylance 是闭源二进制，授权只允许在 VS Code 及其官方产品内使用，且会校验宿主。本仓库的 Python 服务是 pyright（开源、npm 分发），所以「自动下载」的目标是 pyright 而不是 Pylance；这条边界必须写进标准，避免后来者反复提议搬运 Pylance。
- 自动下载的前提是**下载时机不能更频繁地拉起服务**。真机实测（本机 jdtls 1.54，`-Xmx1024m`）：两文件的最小 Maven 工程稳态 RSS 876 MB，五模块 Spring 夹具峰值 1005 MB / 稳态 879 MB，`-Xmx2048m` 下 935 MB —— 常驻量与工程大小几乎无关，是 JDT 基线。所以自动安装必须配**懒启动 + 首次用到才下**，不能做成「打开工作区就预取」。
- 镜像/内网环境（`download.eclipse.org` 常被墙）决定了下载失败必须是一等公民：可读原因、可重试、可换镜像，而不是一个转圈的按钮。

## 决定

1. **策略三档，默认 `auto`**：`LanguageServiceInstallSpec.approval: 'required'` 删除，改为由 `installPolicy` 决定执行时机。`auto` = 首次需要时自动安装；`ask` = 弹一次确认（保留现有 approval-only 行为）；`manual` = 只展示命令。生效值仍按 项目 > 全局 > 内置（ADR-0021），语言服务与工具链同一套优先级。
2. **触发点是「首次用到」，不是「打开工作区」**：只在 `ensureSession` 里 `resolveServer` 返回 `undefined` 且定义有 `install` 时触发。不做 `workspaceContains:pom.xml` 预取——实测内存表明服务一旦起来就是 ~0.9 GB，为没写 Java 的用户预取并常驻是不可接受的代价。
3. **状态机加第 6 阶段 `installing`**：`stopped → starting → installing → indexing → ready`，失败仍是 `failed`。`installing` 携带 `{ percent?, receivedBytes?, totalBytes? }` 进度；状态查询在安装期间照常返回（编辑器退化为语法高亮，与现有「服务未就绪」一致）。新增阶段属于状态机语义变更，故走本 ADR 而非普通票。
4. **全局安装根唯一**：`~/.dsh/devtools/language-servers/<serviceId>/<version>/`；清单 `~/.dsh/devtools/language-servers/registry.json` 记录版本、来源、sha256、时间、结果（即 GLOSSARY 的「安装记录」）。`LanguageServiceInstallSpec.target` 收窄为 `'global'`——**删除 `devDependency`**：语言服务永不写进项目，不改 `package.json`、不落 `node_modules`，与 VS Code 把服务装进自身扩展目录同构。
5. **npm 系不再用系统全局前缀**：`npm install --global` 会写进用户的 npm prefix（部分机器需 sudo），改为 `--prefix <全局根>/<serviceId>/<version>`，依赖只落在该目录下。`pip`/`uv` 同理落在同一根。
6. **`auto` 强制 sha256，且校验值来自适配器 pinned 清单**：不是用户输入、不是运行时抓取。缺失 sha256 → 自动降级为 `ask`，不静默放行。下载必须 HTTPS、有大小上限、重定向上限、超时与 `AbortSignal` 取消；校验失败即丢弃临时文件。这条比 VS Code 严（VS Code 对 jdtls 不校验哈希）。
7. **失败语义沿用现有倒退避让**：每个（根, 服务）在进程内最多自动尝试一次；失败进 `failed` 并保留可读原因与日志尾，手动 `restart()` 才清零。自动安装失败**不**进崩溃重启退避（那是重启风暴的另一种写法）。
8. **并发去重**：同一服务跨多个工作区/窗口只允许一次安装，落盘用锁文件 + 进程内 promise 表；后到者等待同一结果。
9. **版本选择按 JDK 选，不抓 latest**：jdtls 的版本与 JDK 强耦合（1.64 要 Java 25、1.54 要 Java 21，实测 code 13）。`lang-java` 提供 pinned 清单（version / requiresJava / url / sha256），运行时按检测到的 JDK 主版本选第一个可用项。**不自动安装 JDK**：给「需要 JDK 21+，当前 17」的可读提示与链接。
10. **旧安装路径只读兼容一个 minor**：`~/.dsh/devtools/language-services/` 与 `~/.dsh/devtools/jdtls/<version>/` 继续被定位逻辑识别，新装一律写新根，不静默删除、不静默迁移。
11. **Pylance 明确不支持**：标准里写死「闭源、仅限 VS Code 授权」的判据；Python 的自动下载目标只能是 pyright 或同类开源实现。
12. **可观测性**：`installing` 进度进状态接口；安装动作进 `registry.json`；失败带 code + message + 有限日志尾（沿用 ADR-0023 第 9 条）。

## Considered Options

- **保持 approval-only，只把默认值改成 ask**：改动最小，但用户要的「装完就能用」仍然差一次点击加一次设置页往返；且 `ask` 之后仍要手填 URL，问题不在确认那一下。
- **扩展发版时把服务打包进 VSIX（VS Code 的 Pylance 模型）**：我们不是单扩展，`lang-*` 是按语言独立安装的包；把 40–200MB 二进制塞进 npm 包会让每个语言包的发版体积翻十倍，且无法按 JDK 选版本。仅适用于闭源不可下载的 Pylance，而 Pylance 我们不支持。
- **打开工作区就预取**：首用最快，但给所有 Java 项目（包括只读仓库）增加 40MB 下载 + ~0.9GB 常驻，与「懒启动」的既有决定冲突。
- **装进项目 `node_modules`（保留 devDependency）**：会改用户清单、产生每项目多份副本、且执行工作区脚本的风险最高；VS Code 也不这么做。
- **自动装 JDK**：把「下个语言服务」升级成「装整个运行时」，信任与体积都不可控；给明确提示即可。

## Consequences

- ADR-0023 第 6 条（状态机 5 阶段）与第 7 条（approval-only）由本 ADR 修订；第 1–5、8–12 条不变。能力矩阵、15 个端点、失败码集合不动（`install-failed` 已存在，不新增码）。
- `shared` 的 `LANGUAGE_SERVICE_PHASES` 加 `installing`；`LanguageServiceInstallSpec` 去掉 `approval`、`target` 收窄；`runs` 的策略枚举加 `auto`；`install.ts` 的 argv 模板改为 `--prefix`。
- 现有守卫（`test/language-service-standard.test.mjs` 的 approval-only 断言、`test/build-neutrality.test.mjs`）需要按三策略重写；「加语言只写适配器」的守卫不变。
- 设置页从「展示命令等确认」变成「策略 + 进度 + 取消 + 重试」，8 套文案同步。
- 磁盘策略：每个服务保留当前 + 上一版，`registry.json` 可枚举清理。
- 迁移：expand–contract，先双读、后只写新根、最后停读旧路径；不破坏已装环境（本机已装 jdtls 1.54 必须继续可用）。

## 修订记录

- 2026-12-07：首版。修订 ADR-0023 第 6、7 条；实现票见 `.scratch/language-service-auto-install/`。

## 补充（2026-12-07）：项目目标版本与 `java.configuration.runtimes`

第 9 条只说了「按 JDK 选 jdtls 版本」，落地时发现两件事必须补，否则「兼容 JDK 8/17/24」只是口号：

1. **`supportsJava`**：清单每条同时声明「跑它要几」和「懂到几」。只判前者会出现「能启动但读不懂项目语法」的静默错误。选版本 = `运行 JDK ≥ requiresJava` 且 `项目目标 ≤ supportsJava`。
2. **项目目标版本由构建工具给**：解析构建文件是 `build-*` 包的职责（ADR-0018/0020），语言插件通过既有 `buildSettingsFor` 消费 `javaTarget: { major, evidence }`，不自己读构建文件、也不新增跨包依赖。
3. **下发 `java.configuration.runtimes`**：只给 jdtls 一个运行 JDK 会让 JDK 8 工程报「没有兼容 JavaSE-1.8 的 JRE」。本机 JDK 发现走 `ProbeFs` 纯探测（`JAVA_HOME` / `jdk.path` / 常见安装根），`JavaSE-1.8` 用 Eclipse 写法，跑 jdtls 的 JDK 标 `default`。

实现补充：构建工具按 `<modules>` 递归读模块 pom 取**最大**目标版本；无构建文件的工程读 `.java-version` / `.tool-versions` / `.sdkmanrc` 兜底；构建工具事实优先。已知限制：父 pom 在仓库外读不到，Gradle 只做根脚本的文本 best-effort（见票 08）。

> 2026-12-09：本 ADR 第 5 / 6 / 9 条被 [ADR-0032](0032-language-service-artifacts-and-managed-runtimes.md) 修订（安装对象从服务本体扩到服务本体 + 运行环境产物；自动模式不再按系统 JDK 选 jdtls 版本、不再做门槛检查；校验仍是精确版本 + sha256 且来源是 pin 清单）。
