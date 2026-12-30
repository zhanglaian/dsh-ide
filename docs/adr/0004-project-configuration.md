# 项目配置按工作区存本机

> **修订（2026-11-21）**：项目配置仍是唯一项目级配置与唯一写者，环境引导只写
> 「用户选择」（工具链路径等），推导事实（项目要求的 JDK 版本）每次从构建文件读、
> 不落盘。批次 0–2 继续用 v1；v2（开放 `toolchain` map + `languages` 命名空间）
> 等第二门语言需要自己的设置时再启用，届时保留未知键、读取 `version`。详见
> [ADR-0019](0019-environment-check-ownership.md)。

2026-11-16 决定：项目配置存在工作区的 `.dshremote/project.json`，不进 git（`.dshremote` 已是项目级缓存目录，类比 `.idea`）。内容为工具链、环境变量、运行默认值，以及按语言分组（字段 schema 由语言插件声明）。入口是工作区右键菜单的「项目配置」弹窗（左侧分组、右侧表单、底部取消/应用/确定）。解析优先级：运行配置 > 项目配置 > 全局设置 > 环境变量/PATH。

## Considered Options

- **存宿主 storage 按 `ws_<hash>` 隔离**：不进仓库、换机丢失，且 DSH storage 本身没有工作区维度。
- **提交到仓库（`.dsh/devtools.json`）**：工具链路径是机器相关的，提交会互相踩。
- **`.dshremote/project.json`（采纳）**：与既有缓存目录一致，host 已有 tmp→fsync→rename 的原子写先例。

## Entry point (confirmed 2026-11-16)

DSH 0.2.2 的 `ctx.contextMenus.register({ target: 'workspace' })` 允许插件往工作区右键菜单插项；`order: 150` 正好落在「重命名」（100）与「在文件夹显示」（200）之间，target 自带 `workspaceId / path / displayTitle`，不需要「当前工作区」的概念。点击后打开**自绘弹窗**（沿用 files 插件 QuickOpen 的 `shell.overlay` + `role="dialog"` 模式）——平台只负责关菜单和回焦，Esc / 焦点陷阱 / 遮罩要自己实现。⚠️ 仓库 devDeps 里的 `dsh-client-ui-workspace` 还是 0.1.5（没有 `contextMenus` 目标），写代码前先对齐 0.2.2-rc.3。

## Consequences

- 换机器/换人需要重新配置工具链；这也是「本机配置」的预期行为。
- 工具链注册表必须从进程级单例改成「按工作区解析」，并注入 spawn、终端、jdtls、dev 编译四条路径。
- 缺配置时由消费方就地提示（Maven 工具窗、运行配置、编辑器），不制造常驻全局横幅。
