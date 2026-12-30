# 参与贡献

感谢你愿意改进 DSH IDE。无论是 Bug 报告、文档修订、UI 细节，还是一门新语言的语言包或 provider，都欢迎提交。

English contributors: see [CONTRIBUTING.en.md](CONTRIBUTING.en.md).

## 开始之前

- 先搜索已有的 Issue / PR，避免重复。可复现的问题请附上：DSH 版本、相关插件包及版本、操作系统、Node / JDK / Python 版本、复现步骤、预期与实际结果。
- 提交日志、截图或配置前请先脱敏：不要包含访问令牌、API Key、私有源码、真实用户名或本机绝对路径。
- **安全漏洞**不要先在公开 Issue 里披露细节；请按 [SECURITY.md](SECURITY.md) 通过 GitHub 私密漏洞报告提交。公开 Issue 适合普通功能缺陷和使用问题。
- 提交贡献即表示你同意按仓库的 [MIT 许可证](LICENSE) 授权该贡献。

## 开发环境

当前仓库在 **Node.js 24** 与 **pnpm 12.6** 下开发与验证（实测 Node v24.22.0 / pnpm 12.6.0）；未固定其它版本的兼容性。开始前还需要：

- 一份可运行的本机 DeepSeek Harness（DSH）安装；
- 该安装带有 `@deepseek-ai/*` 包，以及 `dsh-client-ui-primitives` / `dsh-client-ui-slots` 两个客户端类型包。仓库的 `scripts/dev-link.mjs` 会把这份安装里的依赖链接到仓库的 `node_modules`，不必从 npm 另装一套可能不匹配的 `@deepseek-ai/*`。

```bash
# Fork 后克隆你的仓库，并进入目录
git clone <your-fork-url>
cd dsh-plugins

# 让 postinstall 自动寻找 PATH 上的 dsh；找不到时用 DSH_INSTALL 指定目录
DSH_INSTALL=/path/to/dsh-install pnpm install

# 如果安装时没有运行 postinstall，或之后换了 DSH 安装：
DSH_INSTALL=/path/to/dsh-install pnpm run dev-link

pnpm build
pnpm typecheck
pnpm test
```

`DSH_INSTALL` 指向包含 `package.json` 与 `node_modules/@deepseek-ai` 的 DSH 安装目录。客户端类型包缺失时 `pnpm build` 会在 `tsc -p tsconfig.client.json` 报 TS2307；请换一份类型齐全的 DSH 安装或先补齐这两个包。

如果 `pnpm <script>` 在执行前自动触发安装并卡在 `postinstall`，请确认 `DSH_INSTALL` 仍指向上述安装根目录；也可以按 `docs/releasing.md` 的说明设置 `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` 跳过这一步。

只跑一个包或一组守卫：

```bash
# 单个包（示例：文件与编辑器）
pnpm --filter @zhangzhian/dsh-ide-files test

# 根级分类、发布清单、本地化与语言中立性守卫
node --test test/package-taxonomy.test.mjs test/publish-manifest.test.mjs test/locale.test.mjs test/language-platform-neutrality.test.mjs

# 全部根级守卫（或用 pnpm test 跑全部）
node --test test/*.test.mjs
```

## 架构约定

先读 [GLOSSARY.md](GLOSSARY.md) 了解术语，再按改动领域查阅 [ADR 索引](docs/adr/README.md)。几条最重要的边界：

- **核心与外壳保持语言中立。** 语言能力只通过 Language Platform v2 的 manifest / provider（`devtoolsLanguagePlatform`）与编辑器贡献（`devtoolsEditorLanguages`）注册；核心 JS/TS 与渲染层不得出现具体语言分支。`test/language-platform-neutrality.test.mjs`、`test/package-taxonomy.test.mjs` 与 `test/contract-dependencies.test.mjs` 等守卫会检查这一点。
- **分类不混用。** `lang-*` 专指声明了 `languageId` 的文件语言服务；Node 是 `runtime-*`，Maven / Gradle 是 `build-*`。准则见 [ADR-0024](docs/adr/0024-language-taxonomy-and-package-categories.md)。
- **构建与语言解耦。** 语言包不直接读构建文件；构建工具通过 `build-*` 包的 v2 `BuildProvider` 提供项目模型、classpath 和编译。加 Maven / Gradle 不应改语言包。
- **工具链与产物有来源。** IDE 数据根默认 `~/.dsh/dshIDE/`（`DSH_IDE_HOME` 可覆盖），IDE 专属缓存放 `<ideHome>/cache/`；受管语言服务产物安装器与语言中心的设置 / 状态 / 日志端点由 `dsh-ide-languages` 宿主提供。provider 只声明 `settingsSchema` / `artifacts`（及纯 `inspect`），不得自行联网、安装或写盘——进程 / 读取 / 网络走权限端口，项目写入走 WorkspaceEdit 网关，核心也不硬编码某个语言的产物名。
- **共享代码走 `@zhangzhian/dsh-ide-shared`。** 不要把跨包契约复制到多个包里；共享包有运行时改动时，依赖它的插件也要在 changeset 中登记并重建客户端产物。

新增语言包请从[新增 v2 语言包指南（Python 示例）](docs/language-plugins/onboarding.md) / [English onboarding guide](docs/language-plugins/onboarding.en.md) 开始，并先读[第三方语言包接入：manifest、权限与来源](docs/language-plugins/v2-third-party.md)。它按 manifest → provider 注册 → 运行 / 构建 / 工具链 / 测试 / 调试 / 知识 → 客户端编辑器贡献 → 测试与真实验收的顺序，说明每一步写在哪、注册给谁、如何判定完成；契约地图与 v1 → v2 迁移对照见[接入与迁移参考](docs/language-plugins/authoring.md)。若要按 Java 接入深度完整接入一整套能力（构建 / 运行 / 测试 / 调试 / 热更新 / Agent 工具面），先读[完整语言接入蓝图](docs/language-plugins/full-integration.md)。

**数据与设置迁移。** 旧 `~/.dsh/devtools` 数据根与旧语言服务设置使用一次性脚本迁移：`scripts/migrate-ide-data-dir.mjs` 和 `scripts/migrate-ide-settings.mjs`（都先 `--dry-run` 预检）；详见[迁移说明](docs/migrations/ide-data-dir.md)。运行时插件不自动搬目录，也不新旧双写。

## 测试与文档

- 测试使用 Node 内置的 `node:test`，测试文件命名为 `*.test.mjs`；客户端测试在需要时通过 `tsc --noEmit false --outDir .scratch/client` 编译后再运行（见各包的 `test` 脚本）。
- 涉及 UI 的改动请按[新增 v2 语言包指南](docs/language-plugins/onboarding.md)的「测试与真实验收」「验收清单」与相应包 README 的验收清单检查；若环境无法跑真机或 GUI 验收，请在 PR 描述里写明未验证项。
- 修改某个包的 README 时，要同时修改 `README.en.md`，然后运行 `pnpm readme:sync`，把英文内容同步到该包的 `README.md`。`test/publish-manifest.test.mjs` 会检查中英两份一致、安装段与文件都存在。
- 根目录 `README.md` / `README.en.md` 不参与 `readme:sync`，但请保持两边内容一致。
- 截图与演示素材放进 `docs/images/` 并压缩；不要提交带真实会话、用户目录、凭据或内部 IP 的截图。

## Changeset 与发布

- 影响任何公开 npm 包的改动都要添加 changeset：`pnpm changeset`。基础组（13 个平台包，含 `dsh-ide-languages`、`dsh-ide-builtin-syntax`）在 `.changeset/config.json` 中固定版本一起发布；4 个语言包、Node 运行时、Maven / Gradle（7 个插件包）独立升版。0.x 阶段新能力与破坏性切换按 `minor` 记录，破坏性变更要写清删除了什么、如何迁移。
- 只改根目录文档或 CI 配置通常不需要 changeset；不确定时请先看 [docs/releasing.md](docs/releasing.md)。
- 发布前检查 `pnpm release:status`、`pnpm build`、`pnpm typecheck`、`pnpm test` 与 `pnpm release --dry-run`。正式发布由维护者执行，不要在 PR 中执行 `npm publish`。

## 不要提交这些

- 构建产物：各包的 `lib/`、`client/`、`dist/`、`*.tsbuildinfo`（分别由 `pnpm build` 重新生成）。
- 本地证据与临时文件：`.tmp/`、`.scratch/` 下未纳入版本的私有记录、`.publish/`、`.agents/`、`.dshremote/` 缓存、`.env` 或任何真实凭据。
- 未经脱敏的日志与截图，或从他人机器上拷来的绝对路径与用户目录。

## Pull Request 检查清单

- [ ] 改动聚焦，没有顺手混入无关重构。
- [ ] 新增 / 修改行为有测试覆盖，相关包测试与守卫通过；无法运行的验收已在 PR 中说明。
- [ ] 涉及的包 README 中英同步（`pnpm readme:sync`），根 README 两边一致。
- [ ] 影响公开包时已添加 changeset；未修改无关版本号。
- [ ] 没有提交密钥、个人数据、真实截图或构建产物。

谢谢你的贡献！
