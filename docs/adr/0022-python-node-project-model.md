# Python / Node 项目模型不套用 JVM 构建工具契约

2026-11-22 决定：Python 与 Node 的「项目模型 + 包管理器」不实现 `BuildToolContribution` / `JvmBuildPort`，也不复刻 Maven 工具窗。它们由语言插件自己拥有：探测项目与包管理器、给环境检查与运行贡献提供事实、在全局/项目设置里暴露解释器与包管理器。v1 不做依赖同步、不做 Python/Node 工具窗；将来需要时用一个**通用 Project 面**（依赖 + 任务 + 同步）承接，而不是给每门语言克隆一个 Maven。

## 为什么

- [`BuildToolContribution`](0018-language-build-tool-separation.md) 是为 JVM 形状设计的：构建单元、classpath、编译、`JvmBuildPort`。Python 没有 classpath / 编译阶段；Node 也没有。硬套会造出「假的构建单元 / 空 classpath」这类概念，并把语言词带进核心。
- Python 没有 Maven 那样的单一工具：项目描述（`pyproject.toml`）、依赖锁定（uv / Poetry / PDM / Pipenv / pip-tools）、构建（setuptools / hatchling / flit）、任务（pytest / ruff / mypy）分散在不同工具上；没有标准生命周期与 profiles。
- Maven 工具窗的价值（多模块、lifecycle、profiles、effective POM、依赖树）在 Python 侧没有一一对应；直接复刻会造出用户不认识的空区块。
- 0.5（[ADR-0019](0019-environment-check-ownership.md)）只验证了「加第二个**构建工具**（Gradle）」，没有验证「加第二门**语言**」。Python 是这次的真实验收：它必须只靠语言 / 运行 / 环境 / 工具链注册面接入。

## 决定

1. **不实现 JVM 构建工具契约**：`lang-python` / `lang-node` 不注册 `BuildToolContribution`，不依赖 `JvmBuildPort`，不产生 classpath / 编译步骤。
2. **包管理器是语言自己的项目模型**：语言插件里有一个纯数据/纯函数的「项目模型」模块，负责识别项目文件（`pyproject.toml` / `package.json`）、锁文件、包管理器（uv / Poetry / PDM / Pipenv / pip；npm / pnpm / yarn）、运行时版本要求（`requires-python` / `.python-version` / `engines.node` / `.nvmrc`）与脚本/任务入口。
3. **v1 只做三件事**：环境检查（解释器 / venv / 包管理器 / 版本要求）、运行贡献（`python file` / `python -m` / `uv run` / `poetry run`；`node file` / `npm|pnpm|yarn run`）、全局/项目设置（解释器、venv、包管理器、registry）。不做依赖安装/同步、不做锁文件 UI、不做工具窗。
4. **工具窗延后**：需要时新增一个通用 **Project 面**（依赖树 + 任务 + sync），由 Python / Node 共同实现；这是一个新的注册面与 ADR，不在本计划内。Maven 工具窗保持原样，不抽象成通用构建窗。
5. **Python 先验收，Node 随后**：Python 没有核心预埋，能证明「加语言不改核心」；Node 复用已有的 `npm-script` / 包管理器探测 / `node` 工具链种类，只用来验证重复性，不能替代 Python 的验收。
6. **项目配置字段开放**：`python` / `node` 等字段 id 由语言插件声明，项目配置 schema 不再写死 `jdk/maven/node`；未知键保留（与 [ADR-0021](0021-global-settings-and-toolchain-defaults.md) 第 9 条一致）。
7. **不承诺 IDE 级语言支持**：v1 的 Python/Node 只到「能配、能检查、能跑」，加一个单文件 gutter 锚点；LSP（pyright / typescript-language-server）、调试（debugpy / DAP）、gutter 之外的新导航、终端 env 注入是后续独立路线。锚点识别目前仍在共享层内置（加语言会动 shared/runs/files 的封闭联合），这是已知债务，等插件声明式锚点描述符落地后收掉。

## Considered Options

- **复用 `BuildToolContribution`**：契约不匹配，制造假概念；还要在核心加 Python/Node 分支，违反「加语言不改核心」。
- **给 Python 复刻 Maven 工具窗**：没有 lifecycle/profiles/effective POM 的对应物；先做 UI 会锁死错误的模型。
- **只支持 uv（或只支持 Poetry）**：用户群分裂；uv 很快但不是默认，Poetry 存量很大，pip/requirements 是地板。必须探测，不能钦定。
- **先做 Node 再验收**：Node 有一半能力已在核心预埋（`npm-script`、包管理器探测、`node` 工具链种类、package.json 锚点），会掩盖全局设置/字段开放/运行表单的真实缺口。
- **把 Python 包管理器做成工具链 kind**：包管理器不是「运行时路径」，它是一组命令与项目约定；更适合放在语言项目模型 + 设置字段里。

## Consequences

- 新增 `lang-python`、`lang-node` 两个组件包；它们只走语言 / 运行贡献 / 环境 / 工具链注册面，核心与外壳零语言分支（由守卫钉住）。
- 全局设置新增 `python.*` / `node.*` 字段；项目配置新增 `python` / `node` 字段；`python` 是新的字段 id，用来验证字段开放。
- 包管理器适配是语言包内的纯模块；v1 只生成命令与检查事实，不执行安装。以后做依赖同步时，它可以直接复用。
- 如果将来做通用 Project 工具窗，需要新的 ADR 与注册面；本 ADR 只保证「不做 Maven 克隆」这条边界。
- Python 验收通过 = 「语言插件 + 工具链规格 + 环境贡献 + 运行贡献 + 设置描述符」这条扩展路径成立；Node 是第二次确认。

## 修订记录（2026-12-20，ADR-0034）

第 7 条记录的「锚点识别仍在共享层内置，加语言要动 shared/runs/files 的封闭联合」债务已收掉：
gutter 锚点的发现与位置由插件客户端 detector（`ctx.devtoolsRunAnchorDetectors`）贡献，宿主
`materialize` 与客户端共用插件包里的纯扫描函数。见
[ADR-0034](0034-plugin-owned-run-anchor-discovery.md)。
