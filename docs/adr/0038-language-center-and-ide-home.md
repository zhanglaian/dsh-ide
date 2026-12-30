# 语言中心配置、状态与 IDE 数据目录

> **状态注记（2026-12-30，后续实现变化 / 文档清理加注）**：第 1 节「不恢复每服务
> `installPolicy`」与当前实现不一致：当前每服务已有 auto/manual `installPolicy`。
> 后续实现已变化，以当前 README/authoring 为准；正文保留不改。

2026-12-26 决定。对照 `~/codes/zed` 的 language settings / `lsp` 设置 / toolchains /
LSP 状态按钮，补齐 W7 删除 v1 语言服务面后留下的用户能力缺口；同时把 IDE 自有数据根
从 `~/.dsh/devtools` 迁到 `~/.dsh/dshIDE`。

## 背景

W7 删除了 v1 的 `LanguageServiceDefinition`、18 个端点、设置页、安装器与生命周期状态
条，但 v2 只接了 `settingsSchema` 表单的后半段：

- 16 个已加载 provider 中只有 Ruff（formatter/linter）和 Python test 声明了 Schema；
- 内置语言服务器的路径/启用/堆大小等旧设置没有对应的 v2 Schema 与运行时读取；
- 旧设置文件 `settings.json` 的 `java.*` 等键与项目 `languageServices` 被静默忽略；
- 没有安装/更新、状态/日志、重启/停止入口。

这些是实现缺口，不应通过恢复 v1 字段与端点解决。

## 决定

### 1. 语言中心的信息架构

- 主要配置入口按**语言**组织（Java / Python / TypeScript / Vue …）：语言服务列表与
  状态、工具链、格式化与检查、测试、日志/重启。Provider 平铺页降为通用/第三方高级入口。
- 状态与生命周期控制不放在设置表单里：独立的「语言服务状态」区（按语言/工作区展示
  server 状态、版本、二进制来源、失败原因、日志尾部），提供重启/停止与重启生效提示。
- 用户不需要理解 v1 的 artifact 内部术语：
  - 默认使用自动发现/受管安装的二进制；填写自定义路径即覆盖，不需要选
    `artifact.mode = auto/manual`。
  - JDK、Python 解释器、Node、Gradle 等属于工具链选择，不作为语言服务的附属「安装产物」
    暴露；Java 语言服务专用并需要固定兼容 JDK 时，以 Java 的 JDK 路径高级项呈现。
  - 不恢复每服务 `installPolicy`、`trace`、`version pin`。自动安装/更新是默认；离线或
    自定义路径时不下载；日志查看替代 trace；版本固定只在有明确需求时进入高级设置。

### 2. v2 设置字段（Schema 声明，沿用 `SettingsSchema` 子集）

语言服务器 provider 至少有：

- `enabled: boolean`（默认 true）：禁用后不参与解析、不启动会话，编辑器语法/其它角色
  不受影响；平台 `setProviderEnabled` 与持久化设置保持一致。
- `binary: { path?: string, arguments?: string[], env?: string[] }`：
  - `path` 空串 = 自动发现/受管；非空 = 自定义可执行文件或安装目录（对应旧的 manual
    模式，不要求用户再填 mode/version）。
  - `arguments` 为额外 argv；`env` 为 `KEY=VALUE` 字符串数组（SettingsSchema 当前不支持
    任意键对象，先在 Schema 内用数组表达，空串忽略）。
  - 平台把 `binary` 字段映射到各语言包现有的本地设置端口/locate 逻辑，并叠加到最终
    `LanguageServerLaunchSpec.command/args/env`；不恢复 v1 注册面。
- provider 专属高级字段：
  - `java#jdtls`：`maxHeapMb`、`jdkPath`（空 = 自动/受管 JDK 运行时）；
  - `typescript#language-server`、`vue#language-server`：`typescriptPath`（空 = 项目
    自带优先，其次受管/自动）。
- `enabled`、`binary` 等设置按 **defaults → 用户全局 → 项目** 合并；项目层以工作区根为
  键保存在用户本机数据里，不写进仓库；运行期解析按会话 `root` 取对应层，多根互不串。
- 设置保存后使该 provider 的 LSP 会话失效（下次请求自动重启）；需要重新握手的字段在
  UI 标注「下次启动/重启生效」。
- 语言级服务优先级/禁用沿用平台已有的 `setUserOrder` / `setProviderEnabled` /
  `setOptInEnabled` 能力；初始实现至少持久化 `enabled` 与按语言的顺序，开放 opt-in
  server 的显式启用。

### 3. 受管二进制安装与更新

- v2 `LanguageServerArtifact` 是声明；宿主提供执行器管理下载、校验、解压、落位、取消、
  失败清理与更新。只由核心执行，provider 不直接联网或写盘。
- 默认受管模式自动解析已有安装，不主动联网；缺失时由状态/语言服务界面提供显式安装或
  自动安装一次（用户触发/已启用自动管理时），错误可读。
- 自定义 `binary.path` 时不触发下载；清空后回到自动/受管。
- 工具链（JDK/Python/Gradle 等）继续走现有工具链安装/设置链，不纳入语言服务产物列表。

### 4. 状态、日志与控制面

- 保留 v2 内部路线：LSP engine 已有懒启动/退出移除/空闲回收；新增只读状态与少量操作
  路由（`/devtools-languages/servers` 列表、`server-action` 重启/停止、日志尾与最后
  错误），不恢复 v1 端点名。
- 失败信息保留 `ProviderError.failure`（code/message/logTail）并在后续查询中可读，不因
  会话被移除就丢失。
- 设置页不放启停/状态；语言中心与状态面板消费同一份 provider 视图。

### 5. IDE 数据根 `~/.dsh/dshIDE`

- 默认根：`~/.dsh/dshIDE`，服务器端统一解析 helper（shared 子路径；支持 `DSH_IDE_HOME`
  覆盖）。已有细粒度环境变量（`DSH_DEVTOOLS_TOOLCHAINS`、`DSH_DEVTOOLS_MAVEN_PROFILES`、
  `DSH_LANGUAGE_PLATFORM_SETTINGS` 等）继续兼容。
- 子目录保持语义稳定：`language-servers/`、`runtimes/`、`toolchains/`、`jdtls/`、
  `language-services/`（只读旧安装根）、`python-debug/`、`chrome-profile/`、`bin/`、
  `settings.json`、`language-platform-settings.json`、`maven-profiles.json`、`registry.json`
  等。
- IDE 专属缓存放 `<ideHome>/cache/`：`jdtls/`、`classpath/`、`dependencies/`（原
  `~/.dsh/cache/...` 下的 IDE 缓存）。
- 迁移由 `scripts/migrate-ide-data-dir.mjs` 显式执行：支持 dry-run、目标非空拒绝、同盘
  原子 rename、跨盘复制校验、备份与失败回滚；运行时插件不自动搬目录，不做新旧双写。
  旧目录迁完后不再写入；文档和 release note 给出一次迁移命令。
- 历史 ADR 只加注记，不改写当时决策。

## 验收

- 内置 Java/Python/TypeScript/Vue 语言服务在「语言服务」入口可见：状态、启用/禁用、
  自定义二进制路径/参数/env（适用字段）、项目/全局覆盖来源；自定义路径后真实 LSP
  进程从该路径启动。
- 默认路径/空路径仍自动发现已有安装；缺失时可从界面安装并看到进度/可读错误；自定义
  路径不下载。
- 设置保存触发会话失效/重启；多根工作区项目层设置互不串。
- 状态面能列出运行中/失败/已停止 server，查看失败原因与日志尾部，执行重启/停止。
- 旧设置不会静默消失：可映射项迁移，新设置不被覆盖，其余项给出汇总告警。
- 默认数据、配置、语言服务器、运行环境、工具链与缓存均在 `~/.dsh/dshIDE`；旧
  `~/.dsh/devtools` 无新读写；迁移失败可回滚。
- 全量包测试、根守卫、真实 jdtls/pyright/tsserver/volar 冒烟、真实 DSH GUI 检查通过。

## 明确不做

- 不恢复 v1 的 `devtoolsLanguages` / `devtoolsLanguageServices` / 18 端点 / 状态文案
  注册面 / `installPolicy`·`trace` 表单 / 每服务 artifact auto-manual 选择。
- 不把旧设置页面与旧状态条原样搬回，也不做无 UI 意义的字段兼容。
- 不修改 `~/codes/zed`；仅作设计与交互参照。
