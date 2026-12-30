# 全局设置与工具链默认

2026-11-22 决定：新增一层**用户级全局设置**，承载 JDK / Maven / Gradle（以及后续 Python / Node 等工具链）的默认值。全局设置由核心单一写入者落盘到 `~/.dsh/devtools/settings.json`，插件用**设置描述符**声明字段与文案，外壳渲染固定行；解析优先级为「运行配置 > 项目配置 > 全局设置 > 环境变量 > 系统探测 > 产品安装」。不实现通用 JSON-Schema 表单引擎。

## 为什么

- [ADR-0004](0004-project-configuration.md) 的优先级里早就有「全局设置」，但**它没有存储、没有页面、没有契约**：JDK 的全局默认藏在 `runs` 的 `devJavaPath`，Maven 的藏在 `build-maven` 的 `mavenCommand`，Gradle 连覆盖字段都没有。用户只能改 profile 的 `cordis.patch.yml` 或环境变量。
- 0.5 的落点是「每工作区环境检查 + 项目配置单写者」（[ADR-0019](0019-environment-check-ownership.md)），全局默认被留作组件配置；`toolchain.ts` 文件头明说「等真正做『管理工具链』那一屏时再补」。
- 要加 Python / Node，每门语言都需要「全局解释器 / 包管理器 / registry」这类用户级默认；没有全局层，用户只能每个项目重复配一遍。
- 现有字段是封闭联合：项目配置只认 `jdk/maven/node`，环境动作只写这三个键；加一门语言要同时改 shared、runs、workbench 与 8 套 locale，违反「加语言不改核心/外壳」。

## 决定

1. **一个用户级存储**：`~/.dsh/devtools/settings.json`，形状 `{ version, values: Record<string, string> }`。带结构版本、原子写、未知键原样保留；损坏时按空表处理并给出可读状态。密钥类字段不落这里（标记 `secret`，后续接凭据存储）。
2. **一个宿主单写者**：`runs` 新增 `GlobalSettingsService`，独占读写该文件。插件只声明字段与默认值，**不写文件**；客户端只能通过 Remote 端点提交 patch。
3. **设置描述符由工具链规格声明**：`ToolchainSpec.settings` 是 `readonly SettingsField[]`，每项含 `key`（相对本 kind 的字段名）、`label`（稳定 key，客户端注册文案）、`type`（`path` / `string` / `enum` / `boolean`）、`default?`、`options?`（enum）、`secret?`、`validate?`。外壳按描述符渲染**固定行**，不把任意 React 或 JSON Schema 塞进核心。
4. **字段键带 kind 前缀**：落盘键为 `<kind>.<field>`（如 `jdk.path`、`maven.command`、`gradle.command`、`python.path`、`node.packageManager`）。工具链规格在解析时拿到**本 kind 的全局值切片**，不读别人的键。
5. **解析优先级（2026-12-06 修订）**：运行配置 > 项目配置 > 全局设置，**只有这三层**。环境变量（`JAVA_HOME` / `PATH`）、系统探测、"产品安装"三层已移除：用户没填就是没有，运行期因此不会出现"到底用了哪个 JDK"的歧义。来源收窄为 `project` / `global`（工作区自带的 `mvnw` 这类 wrapper 算 `project`，它不是探测）。理由与实施票见 `.scratch/toolchain-explicit/spec.md`（决策 2）。
6. **一个页面（2026-12-06 修订）**：设置 → 开发工具 →「环境与工具链」。按注册的工具链规格动态出行：一行一个工具链，填路径、保存即校验（版本或可读原因）、清除回未配置；语言自己的字段（解释器、venv、包管理器、registry）排在同一行下。**不再有**候选列表、"检测"按钮、来源徽标与横幅。不新开 rail 页签，不做常驻横幅。
7. **项目配置显示继承（2026-12-06 修订）**：项目配置弹窗里未填的工具链字段显示「继承全局：<路径>」，并提供「设为全局默认」（写全局，项目值仍优先）；不再有「检测环境」类动作。
8. **迁移旧字段**：`runs.devJavaPath` → `jdk.path`，`build-maven.mavenCommand` → `maven.command`；读取时保留旧字段兜底一个版本，设置页显示「旧覆盖（来自插件配置）」并允许一键导入。Gradle 新增 `gradle.command`。
9. **开放类型**：`ToolchainKind`、`ProjectToolchainField`、环境动作的可写键、`WorkspaceToolchainEntry.kind` 由封闭联合逐步改成开放 string；未知键保留、未知 kind 由注册面决定是否认识。`ToolchainResolvedPath` 增加可选 `source`。
10. **AI 可读**：全局设置是纯数据，后续给 AI 一个只读工具；写入仍走同一套校验与用户动作，不允许 AI 绕过。

## Considered Options

- **继续用组件配置**（`devJavaPath` / `mavenCommand`）：无 UI、无标签、无校验，用户找不到；每门语言各发明一个字段，永远统一不了。
- **每个插件各自一个设置页**：可以工作，但用户要在多个页签之间找 JDK/Maven/Python/Node；没有「这台机器的默认工具链」这一张总表。
- **照搬 VS Code 的 JSON-Schema 设置引擎**：方案 §2.2 已把「通用 JSON-Schema 表单引擎」列为非目标；我们只需要**固定类型的少量字段**，不需要任意 schema、任意 UI。
- **用 `storageDomain` 存全局设置**：可行，但该文件是跨插件、跨命令行的机器级事实，落在 `~/.dsh/devtools/` 更可检查、可备份、可给 AI 读；`storageDomain` 作为备选实现细节保留。
- **把全局设置塞进项目配置**：项目配置是「用户选择 + 每工作区」，全局默认必须跨工作区共享，语义不同。

## Consequences

本决定与 [ADR-0022](0022-python-node-project-model.md) 配套：全局设置承载工具链默认值，语言插件通过同一份设置描述符把 Python/Node 的字段接进来。

- 新增 `shared` 的设置描述符契约与 `runs` 的 `GlobalSettingsService` / 端点；`workbench` 新增「环境与工具链」设置页与项目配置的继承展示。
- `devJavaPath` / `mavenCommand` 迁移；旧配置读取兜底一个版本，之后删除（在收口票记录）。
- 加一门语言 = 新包 + 注册 `ToolchainSpec`（含 settings）+ 语言/环境/运行贡献；**不**改核心与外壳。这条由守卫与 Python/Node 两次接入验证。
- 版本线从 0.5 进入 0.6；新包与全局设置页按锁步版本发布。
- 与 ADR-0019 的单写者原则一致：项目配置仍由 `writeProjectConfig` 写，全局设置由 `GlobalSettingsService` 写，两者互不越权。
