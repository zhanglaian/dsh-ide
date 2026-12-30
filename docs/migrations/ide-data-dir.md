# 迁移：IDE 数据根 `~/.dsh/devtools` → `~/.dsh/dshIDE`

对应决策见 [ADR-0038](../adr/0038-language-center-and-ide-home.md)。这是一个**一次性、
显式执行**的目录迁移：插件运行时不会自动搬目录，也不会新旧双写；迁移完成后旧目录不再
读写。

## 改了什么

| 旧位置 | 新位置 |
| --- | --- |
| `~/.dsh/devtools/`（整棵树：`settings.json`、`language-servers/`、`runtimes/`、`toolchains/`、`jdtls/`、`language-services/`、`python-debug/`、`chrome-profile/`、`bin/`、`maven-profiles.json`、`registry.json`、`environment-checks.json` 等） | `~/.dsh/dshIDE/`（同名子目录原样保留） |
| `~/.dsh/cache/jdtls/` | `~/.dsh/dshIDE/cache/jdtls/` |
| `~/.dsh/cache/devtools-dependencies/` | `~/.dsh/dshIDE/cache/dependencies/` |
| `~/.dsh/cache/devtools-classpath/` | `~/.dsh/dshIDE/cache/classpath/` |

旧的 v1 子目录（`jdtls/`、`language-services/`）不会丢弃：整棵树原样搬走，定位代码在
新根下继续只读识别它们。

迁移完成后，内置 Java jdtls 位于 `~/.dsh/dshIDE/jdtls/<version>/`（沿用旧安装根），
Python pyright 位于 `~/.dsh/dshIDE/language-servers/python/<version>/`（具体版本以已安装
的为准）；缓存位于 `~/.dsh/dshIDE/cache/{jdtls,classpath,dependencies}/`。

**不在迁移范围**：`~/.dsh/toolchains/`（外部工具链目录）、DSH profile、`~/.dsh/storages/`
等 DSH 自有数据。

### 覆盖与兼容

- 新默认根是 `~/.dsh/dshIDE`；可用 `DSH_IDE_HOME` 显式覆盖（trim 后非空即按给定值使用）。
- 已有细粒度环境变量继续有效、名字暂不改：`DSH_DEVTOOLS_TOOLCHAINS`、
  `DSH_DEVTOOLS_MAVEN_PROFILES`、`DSH_DEVTOOLS_DEPENDENCY_CACHE`、
  `DSH_DEVTOOLS_CLASSPATH_CACHE`、`DSH_LANGUAGE_PLATFORM_SETTINGS` 等。它们的默认值已
  切到新根；后续是否统一成 `DSH_IDE_*` 另行决定。
- 只读旧安装根（`jdtls/`、`language-services/`）的语义不变。

## 怎么迁移

先升级到包含本说明的版本，然后**退出正在运行的 DSH / IDE 进程**（`dsh web`、终端里的
IDE 插件等），避免迁移期间旧进程继续写入。

```sh
# 1. 预检：只打印将要移动的内容与字节数，不改任何文件
node scripts/migrate-ide-data-dir.mjs --dry-run

# 2. 确认 DSH 已退出后执行；非交互环境必须加 --yes
node scripts/migrate-ide-data-dir.mjs --yes
```

脚本默认源是 `~/.dsh/devtools`、目标是 `~/.dsh/dshIDE`；设置了 `DSH_IDE_HOME` 时默认
目标改为它的值。也可用 `--from <dir>` / `--to <dir>` 显式指定（旧缓存按
`<from>/../cache` 推导）。`--help` 列出全部选项。

同盘迁移完成后旧 `~/.dsh/devtools` 目录不再存在；跨盘复制留下的备份以
`<源>.migration-backup-<时间>` 形式留在旧位置，确认新版可用后可自行删除。插件运行时
不会回退读写旧目录，也不会新旧双写。

### 安全行为

- 目标数据根已存在且**非空**时拒绝迁移并说明原因，不会覆盖或合并；空目录允许替换。
  （旧缓存逐项同样检查目标；目标非空项拒绝。）
- 源与目标在同一文件系统：`renameSync` 原子移动。
- 跨盘：先复制到目标旁的临时目录，校验条目数、字节数与相对路径清单一致，再把源改名为
  备份、临时目录改名为目标；任何失败都会清理临时目录并按相反顺序回滚本次已完成的条目
  （不会半迁移，也不会丢源数据）。
- 非交互环境缺少 `--yes` 默认拒绝；交互环境会先警告并询问 `yes`。
- 迁移完成后再次运行不会重复改动：源已不存在而目标有数据时报告「已迁移 / 无需迁移」。

### 摘要、备份与回滚

迁移把摘要写到 `<新根>/migration-report.json`，并在标准输出打印同样内容：移动了哪些条目、
条目数、字节数、使用的路径（rename / copy）、源备份位置与逐条回滚命令。

- 同盘 rename 的条目：回滚即把目标移回旧位置。
- 跨盘 copy 的条目：旧位置的 `<源>.migration-backup-<时间>` 备份**默认保留**（摘要里
  `backupLocations` / `rollback` 给出具体路径）；确认新版使用正常后可自行删除备份。
- 回滚前先退出 DSH；按摘要里 `rollback` 数组**从后往前**执行即可（数组已按逆序生成）。
  若摘要文件不可用，可按上面的映射表手工把新位置移回旧位置；跨盘备份在旧路径的同级
  `.migration-backup-*`。

## 旧语言服务设置迁移

数据目录迁完后，再迁移旧语言服务设置：默认读取 `<ideHome>/settings.json` 的 `values`，
写入 `<ideHome>/language-platform-settings.json`（与 v2 设置存储同一格式：
`{ version: 1, global: {...}, project: { <工作区根>: {...} } }`）。

```sh
# 预检：只打印迁移计划，不创建 / 修改 / 备份 / 写报告
node scripts/migrate-ide-settings.mjs --dry-run

# 确认后执行；非交互环境必须显式 --yes
node scripts/migrate-ide-settings.mjs --yes
```

如果还没搬目录，可用 `--from ~/.dsh/devtools/settings.json --to ~/.dsh/dshIDE/language-platform-settings.json` 显式指定。脚本默认只处理当前目录的
`.dshremote/project.json`（存在时）中的 `languageServices`；用可重复的 `--project <root>`
指定其它项目根，`--no-project` 关闭项目处理。`--from` / `--to`、`DSH_IDE_HOME` 与
`DSH_LANGUAGE_PLATFORM_SETTINGS` 的解析规则见 `node scripts/migrate-ide-settings.mjs --help`。

**映射**（旧服务 id → canonical providerId）：`java → java#jdtls`、
`python → python#pyright`、`typescript → typescript#language-server`、
`vue → vue#language-server`。

| 旧设置 | 新字段 |
| --- | --- |
| `<service>.enabled=false` | `enabled: false` |
| `server.mode=manual` + 有效 server 路径（含旧规则的服务级 `path` 回退） | `binary.path` |
| `java.jdk.mode=manual` + `java.jdk.path` | `jdkPath` |
| `typescript` / `vue` 的 `typescript.mode=manual` + `typescript.path` | `typescriptPath` |
| 项目层 `mode=auto` 覆盖全局手动路径（`server.mode` / `java.jdk.mode` / `typescript.mode`） | 项目层显式空串：`binary.path: ""` / `jdkPath: ""` / `typescriptPath: ""`（空 = 自动，覆盖全局） |

- **项目层显式空串 = 重置为自动**：字段缺省（不写该键）才继承全局；项目层显式写 `""`
  （`binary.path` / `jdkPath` / `typescriptPath`）会覆盖全局手动路径并回到自动。旧项目
  `mode=auto` 覆盖全局 manual 路径迁成这种项目覆盖，不再 warning；在设置 UI 的项目作用域
  可用「重置为默认值」（或清空输入并保存）写入同样的显式空串；「清除覆盖」删除项目字段，
  才会回退继承全局。
- **不迁移并汇总 warning**：`version`（版本固定）、`installPolicy`、`trace`、Python 解释器
  artifact（`python.mode|path`；解释器归工具链 / 自动发现，`binary.path` 只用于 pyright
  本体）、未知服务 / artifact / 字段；`mode=auto` 下的旧 path、`manual` 但没有有效路径
  也会给出明确 warning 并保留现状。全局 `python.path` 含义不明确时不迁为 pyright 的
  `binary.path`。旧 v1 `installPolicy` 不会自动迁移（其取值与 v2 语义不同）；v2 的每服务
  「安装方式：自动 / 手动」请在语言服务卡片中重新选择。
- **不覆盖已有新设置**：目标层某个 provider 已有非空新设置时，整个 provider 跳过并
  warning 列出保留值；其它 provider / 工作区根 / 未知字段原样保留。若已有值已包含本次
  要迁移的全部字段，按已迁移处理（幂等，不重复告警）。
- **安全与备份**：新设置文件坏 JSON / 结构不合法时拒绝迁移且不改文件；写入前备份为
  `<file>.bak-<时间>`，同目录临时文件 + rename 原子写，权限 `0600`；摘要写到目标设置
  文件同目录的 `language-settings-migration-report.json`。第二次运行无新迁移时不重写、
  不重复备份。项目配置只读，绝不改写。

## 历史说明

`docs/adr/` 里的历史 ADR（如 0019、0021、0027、0030、0032 等）仍保留当时确定的旧路径
`~/.dsh/devtools`，属于决策历史，不回写；当前有效约定以 [ADR-0038](../adr/0038-language-center-and-ide-home.md)
和本迁移说明为准。`docs/adr/0004-project-configuration.md` 中的 `.dsh/devtools.json` 是
项目级配置文件名，不是数据根，未改变。
