# 发布流程

从 0.9 这一轮起，`dsh-ide` 基础包和语言 / 运行时 / 构建插件**不再全仓锁步同一个版本**：

- **基础组（fixed，锁步，13 个）**：`dsh-ide-shared`、`dsh-ide-runs`、`dsh-ide-files`、`dsh-ide-git`、
  `dsh-ide-picker`、`dsh-ide-ports`、`dsh-ide-terminal`、`dsh-ide-workbench`、`dsh-ide-config`、
  `dsh-ide-languages`、`dsh-ide-builtin-syntax`、`dsh-ide-agent`、清单包 `dsh-ide`。它们在 `.changeset/config.json`
  的 `fixed` 组里，任何一包升版都会整组同版本；与 `test/package-taxonomy.test.mjs` 的 platform
  分类（13 包）一致。
- **插件组（独立版本）**：`dsh-ide-lang-java`、`-lang-python`、`-lang-typescript`、`-lang-vue`、
  `dsh-ide-runtime-node`、`dsh-ide-build-maven`、`dsh-ide-build-gradle`。各自按 changeset 升版本、各自发布。

插件组对 `shared` / `runtime-node` 的内部依赖用 `workspace:^`（发布时 pnpm 会改写成 `^x.y.z`），
基础组内部继续用 `workspace:*`。**注意 `shared` 会被内联进客户端 bundle**：`shared` 有运行时改动时，
即使某个插件源码没改，也要把它写进 changeset，重建并发布它的客户端产物。

## 日常流程

```bash
# 0. 看现在 npm 上是什么、本地哪些包没发、有哪些待发 changeset
pnpm release:status

# 1. 改动提交时写 changeset（选择受影响的包与 patch/minor/major）
pnpm changeset

# 2. 准备发布：只升 changeset 里列出的包（固定组一起升），并生成各包 CHANGELOG.md
pnpm changeset version
git add -A && git commit -m "chore(release): ..."

# 3. 演练：只打包 target 包、不推 registry（工作区不干净时临时加 --allow-dirty）
pnpm release --dry-run

# 4. 真发：默认只发「当前版本还没上 npm」的包；也可以显式点名
pnpm release
pnpm release --filter @zhangzhian/dsh-ide-lang-java,@zhangzhian/dsh-ide-lang-python

# 5. 提交台账并推送（发布脚本已经打了 per-package tag）
git add docs/releases.json
git commit -m "chore(release): 记录发布台账"
git push --follow-tags
```

## `pnpm release` 的行为

- 不传参数：按 `package.json` 的当前版本，选所有 `包名@版本` **还没上 npm** 的包（`changeset version`
  刚升过版本的就是这些）。
- `--filter a,b` / `--all`：显式点名。点名的包当前版本已发布会直接报错（防止本地改了但忘了升版本）；
  重试已经发过一部分的批次时加 `--resume` 跳过已发布版本。
- **依赖闭包**：目标包依赖的工作区包如果当前版本也还没发布，自动纳入本次并排在前面；已经发布则不需要重发。
- `--dry-run`：只构建 / 测试 / 打 tarball / 校验 `exports` 与 README；不发布、不打 tag、不写台账。
- 保留原有 npm 2FA 流程、`--otp`、`--skip-tests`、`--allow-dirty`。
- 成功发布后：为每个包打 tag `包名@版本`（如 `@zhangzhian/dsh-ide-lang-java@0.9.0`），并把
  `包名 / 版本 / tag / commit / publishedAt / integrity` 追加到 `docs/releases.json`（按 name@version 幂等）。
- 发布前要求工作区干净（`--allow-dirty` 可临时跳过）；如果本次要打的 tag 已存在且不在当前 HEAD，
  会在发布前直接报错。

## 查询发布状态

```bash
pnpm release:status        # 表格
pnpm release:status --json # 机器可读
npm view @zhangzhian/dsh-ide-lang-java version time --json  # 单个包的 npm 事实
```

`release:status` 只读，不改文件、不发布。它把本地 `package.json` 和 npm registry 对照，列出本地版本、
npm latest、最新发布时间、本版本是否已发布、待发 changeset、**上次发布后改动**（该包自身目录 +
工作区传递依赖，如内联的 `shared` / `runtime-node`，自最近一次 per-package tag 以来的改动文件数）与
自动算出的**状态**：

| 状态 | 含义 | 下一步 |
| --- | --- | --- |
| `可发布` | 本地版本还没上 npm（版本已升好） | `pnpm release --dry-run` → `pnpm release` |
| `待升版本（changeset: …）` | 有 changeset，但还没执行 `changeset version` | `pnpm changeset version` |
| `有更新（需补 changeset 并升版本）` | git 看到改动，但没有 changeset、版本也还是已发布版本 | 补 `pnpm changeset` 后升版 |
| `无更新` | 最新 tag 后没有改动，版本已发布 | 不需要发 |

所以**不需要靠记忆或手写 changeset 才能知道有没有更新**：只要在提交后看 `pnpm release:status`，
git diff 会按每个包最近一次发布 tag 自动列出自上次发布以来的改动（含共享依赖传播）；
`*` 标出工作区有未提交改动的包。npm registry 的 `time` 字段是「什么时候发的」的最终事实；
git tag 与 `docs/releases.json` 负责把已发布的版本对应回 commit。旧 0.8.1 的 17 个 per-package tag
已回填到发布提交 `1d8d1e6f`，所以从安装这套工具起就能自动比较。

> 本机若 `pnpm <script>` 触发了依赖校验（`verifyDepsBeforeRun`）并因 `scripts/dev-link.mjs` 选到
> runtime 安装而失败，可以按既有约定先 `export PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false`，或直接
> `node scripts/release-status.mjs` / `node scripts/publish.mjs`。
