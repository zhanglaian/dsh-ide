# 语言接入文档索引

本目录是新增或替换语言集成（内置包 / 第三方包）的入口，面向人类开发者与 AI Agent。**事实来源仍是源码与根守卫**：`packages/base/dsh-ide-shared/src/language-v2/`、`packages/base/dsh-ide-languages/`、`packages/base/dsh-ide-runs/` 与 `test/*.test.mjs`；文档与实现冲突时以源码为准。

## 先读哪一份

| 你要做的事 | 文档 |
| --- | --- |
| 完整接入一整套语言能力，对标 Java 现状（构建 / 工具链 / 运行 / 测试 / 调试 / 热更新 / Agent 工具面 / 客户端适配 / 发布） | [完整语言接入蓝图](full-integration.md) |
| 按步骤操作（Python 示例，含 manifest、provider、注册、LSP、编辑器贡献、测试与真实工具验收；也覆盖只接语言服务的最小闭环） | [新增 v2 语言包指南](onboarding.md) · [English](onboarding.en.md) |
| 给新语言写片段补全（snippet JSON、占位符、光标/选区语义、限制与测试） | [新增指南 §6.1](onboarding.md#snippet-authoring) · [English](onboarding.en.md#snippet-authoring) |
| 第三方语言包：manifest、权限、来源、安装与边界 | [第三方语言包接入](v2-third-party.md) |
| 契约地图与 v1 → v2 迁移对照 | [接入与迁移参考](authoring.md) · [English](authoring.en.md) |
| Language Platform v2 的历史设计与决策背景（非当前指南） | [Language Platform v2 实施方案](language-platform-v2.md) |

## 给 AI Agent 的阅读顺序

1. 先读 [完整语言接入蓝图](full-integration.md)：§0 口径 → §1 工作拆解（WBS）→ §1.5 Agent 工具面 → §2 开发顺序与依赖 → §5 第三方开发者说明 → §6 DoD → 附录 A 契约速查。
2. 再读 [第三方语言包接入](v2-third-party.md)（权限、来源、安装边界）与 [新增 v2 语言包指南](onboarding.md)（Python 完整样例的操作细节）。
3. 写代码前核对事实来源：`packages/base/dsh-ide-shared/src/language-v2/`（ids / manifest / roles / features / dto / editor / workspace-edit / settings-schema / ports / errors / resolver）、`packages/base/dsh-ide-languages/src/host/`、`packages/base/dsh-ide-runs/src/`；Agent 工具清单见 [`docs/agent-tools.md`](../agent-tools.md)。
4. 文档里已经标明的平台边界（`run_config_add` 入口类型硬编码、工具链 Agent 摘要范围、调试控制工具未开放、写动作工具未提供、`dev_*` 当前仅 Java/Maven 验证等）不要当成语言包缺陷，也不要自造绕过方案；需要变更时走平台 ADR / 补丁。

## 契约同步

当前 `features.ts` 的 Feature Catalog v1 为 **26 个** feature（含 call / type hierarchy 六项）；本目录的现行指南已按此同步（历史记录 `language-platform-v2.md` 与 `docs/adr/0035-language-platform-v2.md` 保留原“20 个”表述，不再回改）。任何计数、角色或能力词表以共享契约与根守卫为准。

## 图表与源文件

- 完整蓝图的 4 张图（功能全景 / 开发顺序 / 调用链 / Agent）及语言包接入流程图都在 [`assets/`](assets/) 下；每张图同时保留 `*.png`（文档嵌入）、`*.svg`（矢量）与 `*.json`（图源，便于后续修改）。
- 文档内嵌图使用相对路径；移动文档或改文件名时请同步更新链接，并保持 `docs/language-plugins/README.md` 的索引可用。
