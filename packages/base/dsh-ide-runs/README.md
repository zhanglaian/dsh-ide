[English](#english) | 简体中文

# @zhangzhian/dsh-ide-runs

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的 **启动管理**组件：运行配置、托管运行实例、日志与端口，并提供与具体语言无关的执行底座、运行领域与运行锚点注册面；语言 / 构建 / 工具链 provider 经 Language Platform v2 消费。

## 安装

通常不单独安装；安装基础组合包即可：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## 提供什么

- **运行管理**：运行配置存储与迁移、实例队列与并发上限、日志缓冲 / 落盘、端口候选；支持停止与重跑。
- **界面**：右侧栏「启动管理」页签（配置、实例、可点击 `File.java:42` 的控制台）与调试器视图（线程 / 栈帧 / 变量 / 单步）。
- **断点持久化**：断点（含条件 / 命中次数 / 日志消息）与静音断点（忽略断点）开关按工作区存入独立存储域 `devtools_debug_breakpoints`；宿主或插件重启后回读并重绘编辑器 gutter，下次调试 attach 时自动应用。静音状态会随每一帧调试事件同步（不会因后续暂停 / 继续帧丢失选中态），工具条上以平台 active 底色 + 描边 + 品牌色明确标出选中态，直到用户主动取消静音才清除。`applied` / `error` / `target` 等当前会话派生结果不落盘；存储不可用时降级为纯内存。
- **运行 / 调试工具条分工**：运行窗与构建窗只显示启动或重启（有活实例时只显示重启，同一时刻只出现一颗）、调试、停止与热更新，不再出现继续 / 暂停 / 步进等调试控制。调试窗同样提供启动或重启（无活实例时「启动调试」用调试图标并以调试模式启动，有活实例时只显示「重启」）、停止、热更新（实例启动后显示，位于停止之后）与调试控制；服务窗（服务成员的调试会话落在这里）保留调试控制、热更新与断点按钮。调试窗的「继续执行（放行）」使用独立圆环播放图标与明确文案，不复用启动的播放三角。
- **停止即刻清暂停态**：停止或重启调试实例时，客户端在请求发出时立即清掉编辑器暂停行与线程 / 变量视图，不等宿主 `exited` 事件；断点与静音状态保留。停止失败时重新对齐宿主调试状态。
- **Agent 工具**：`run_list` / `run_start` / `run_stop` / `run_logs` / `run_ports`、`run_config_list` / `run_config_add` / `run_config_update`、`ide_toolchain_status` / `ide_toolchain_configure`、`dev_start` / `dev_status` / `dev_reload` / `dev_stop` / `dev_attach` / `dev_detach`，以及 `ide_tests_list` / `ide_test_run` / `ide_test_result` / `ide_test_cancel` / `ide_debug_state`。
- **AI 托管运行与工具链**：`run_start` 的 `kind` 为开放字符串（支持 python / typescript / vue-dev / npm-script / gradle / maven / node / custom 等真实配置类型），并支持 `configId` 直接启动 `run_config_list` 中的配置（推荐；对启动时才解析 argv 的 Python / TypeScript / Vue / Java 配置尤其重要）。`run_config_add` 按入口文件选择锚点：`.java` → Java，`.py` → Python，`.ts/.tsx/.mts/.cts` → TypeScript，`package.json` → npm/pnpm 脚本；不支持的类型明确拒绝。`run_config_list` 暴露 id / kind / command / argv / cwd。对可判定的 Java/Maven/Gradle 命令，`run_start` 在没有可用工作区工具链且无 wrapper 时会在启动前返回 `missing` / `next`；`ide_toolchain_status`（只读、有界）显示已解析工具链、候选、诊断与缺失，`ide_toolchain_configure { kind, path }` 仅把选定的已有路径写入当前工作区 `.dshremote/project.json` 的 `toolchain[kind]`（保留 env / run / 其它工具链，不修改全局设置、不安装）。工具链读取/写入/启动服务缺失时给可读错误；变更类工具遵守宿主权限/审批。
- **Java 运行态热更新（attach，仅 Java/Maven）**：`dev_attach { runId }` / `dev_detach { runId }`、`dev_status { runId? }`、`dev_reload { runId? }` 对应运行实例工具条上的「热更新」开关。attach 不新起进程：挂上编译 watcher 与 JDI 后，方法体改动只局部编译并注入运行中的 JVM（`lastReload=hot-reloaded`，PID 不变）；结构/资源改动在 attach 会话下若没有 devtools/JRebel/JBR 会被拒绝（进程保持），有 `spring-boot-devtools` 时只重启 Spring 上下文（JVM 不退出）。`dev_detach` 只摘热更新、保留进程；`run_stop` 才停进程。`dev_start` / `dev_stop` 是另起/停止开发会话的另一条路径（其方法体同样走 JDI，结构/资源改动可回落上下文或进程重启）；`dev_reload` / `dev_status` 不带 runId 只作用于工作区唯一或旧 dev 会话。当前只有 Java（Maven）注册了 dev loop，其它语言会得到可读拒绝。
- **配置级自动热更新（持久化）**：运行配置新增 `autoHotReload`（缺省/`false` = 普通启动）。为支持热更新的配置（当前 Java/Maven）开启后，每次 `run_start` 成功启动都会由宿主自动调用同一套 attach（`StartRunResult.hotReload` 返回结果），无需再手动点热更新；attach 失败不影响启动，进程保持运行。Agent 工具 `run_config_update { configId, autoHotReload }` 可读写该偏好，`run_config_list` 返回 `autoHotReload` / `hotReloadCapable`；运行配置对话框对 dev-capable 配置显示“启动后自动开启热更新”开关。`dev_attach` / `dev_detach` 只影响当前 run，不改配置偏好；重跑采用宿主自动 attach 结果，不重复 attach。偏好随配置保存（跨宿主重启保留）；兜底模式与非热更新配置设 true 会被宿主拒绝。
- **JDWP 调试端口与运行端口分离**：`DevState.debugEndpoint` 的 JDWP/调试端口（如 5005）不进入 `RunRecord.ports` / `run_ports` / `dsh-ide-ports` 注册表；`RunInstance` 在 lsof 端口反查、`patchDev` 与 `dev_detach` 后的轮询中持续屏蔽它，日志端口识别忽略 JDWP 的 `Listening for transport dt_socket` 行。避免端口注册表每 2 秒的裸 TCP liveness 复验触发 `Debugger failed to attach: handshake failed - connection prematurely closed` 刷屏，也避免把 5005 误报成应用服务端口。
- **测试 / 调试 Agent 工具**：`ide_test_run` 异步启动并立即返回 `runId`；`ide_test_result` 读取有界摘要（计数、前几条失败、裁剪后的 `outputTail` 与 `truncated`）；`ide_test_cancel` 取消仍在进行的运行。句柄按会话隔离、每会话有界，插件卸载时取消进行中的运行。`ide_debug_state` 只读返回调试快照（无会话时 `ok:true` + `detached`；断点/线程/帧/变量/输出均裁剪并标记 `truncated`）。调试控制（attach/step/evaluate/断点编辑）当前不提供。
- **注册面**：`devtoolsRunDomain`（run type / via / dev loop）、`devtoolsRunAnchors`（gutter 锚点）与 `devtoolsExecution`（执行端口）；运行 / 构建 / 工具链 / 测试 / 调试 provider 经 Language Platform v2 与 `devtoolsRoleGateway` 调度。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- `@deepseek-ai/*` 由 DSH 安装提供，无额外依赖。

---

## English

# @zhangzhian/dsh-ide-runs

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **run management** component of `dsh-ide`: run configurations, managed run instances, logs, and ports, plus the language-agnostic execution substrate, run-domain registry, and run-anchor registry; language / build / toolchain providers are consumed through Language Platform v2.

## Install

Usually installed through the base bundle:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
```

## What it provides

- **Run management**: run-configuration storage and migration, instance queueing and concurrency cap, log buffers / spill files, port candidates, stop and rerun.
- **UI**: the Run Management tab in the right sidebar (configurations, instances, console with clickable `File.java:42` links) and a debugger view (threads / stack frames / variables / stepping).
- **Persisted breakpoints**: breakpoints (including condition / hit count / log message) and the Mute Breakpoints switch are stored per workspace in the dedicated `devtools_debug_breakpoints` domain. After a host or plugin restart they are restored into the editor gutter and applied automatically on the next debug attach. The mute state is carried on every debug event frame (so later pause / resume frames never erase the selected state), and the toolbar marks it clearly with the platform active fill, border, and brand color until the user explicitly unmutes. Session-derived fields such as `applied` / `error` / `target` are never persisted; without storage the registry falls back to memory.
- **Run / debug toolbar split**: Run and Build windows only show Start or Restart (a live instance shows Restart only, never both), Debug, Stop, and Hot Reload; debug controls (Resume / Pause / stepping) no longer appear there. The Debug window also provides Start or Restart (with no live instance, Start debugging uses the debug icon and launches in debug mode; with a live instance only Restart is shown), Stop, Hot Reload (shown after the instance starts, right after Stop), and debug controls. The Services window (where service-member debug sessions live) keeps debug controls, hot reload, and breakpoint buttons. In the Debug window, Continue / Resume uses its own circled-play icon and explicit label instead of reusing the Start play triangle.
- **Stop clears paused state immediately**: when a debug instance is stopped or restarted, the client clears the editor pause-line and threads / variables view as soon as the request is issued, without waiting for the host's `exited` event; breakpoints and the mute state remain. If stop fails, the debug state is re-synced from the host.
- **Agent tools**: `run_list` / `run_start` / `run_stop` / `run_logs` / `run_ports`, `run_config_list` / `run_config_add` / `run_config_update`, `ide_toolchain_status` / `ide_toolchain_configure`, `dev_start` / `dev_status` / `dev_reload` / `dev_stop` / `dev_attach` / `dev_detach`, plus `ide_tests_list` / `ide_test_run` / `ide_test_result` / `ide_test_cancel` / `ide_debug_state`.
- **AI-hosted runs and toolchain**: `run_start`'s `kind` is an open string (supports real configuration types such as python / typescript / vue-dev / npm-script / gradle / maven / node / custom) and accepts `configId` to start a configuration from `run_config_list` directly (recommended; especially important for Python / TypeScript / Vue / Java configurations whose argv is resolved only at launch). `run_config_add` picks the anchor by entry file: `.java` → Java, `.py` → Python, `.ts/.tsx/.mts/.cts` → TypeScript, `package.json` → npm/pnpm scripts; unsupported types are rejected explicitly. `run_config_list` exposes id / kind / command / argv / cwd. For decidable Java/Maven/Gradle commands, `run_start` returns `missing` / `next` before launching when no workspace toolchain is available and there is no wrapper; `ide_toolchain_status` (read-only, bounded) shows resolved toolchains, candidates, diagnostics, and missing entries; `ide_toolchain_configure { kind, path }` only writes the selected existing path into the current workspace's `.dshremote/project.json` under `toolchain[kind]` (preserving env / run / other toolchains; no global settings changes, no installs). Missing toolchain read/write/start services produce readable errors; mutating tools follow host permission / approval.
- **Java runtime hot reload (attach, Java/Maven only)**: `dev_attach { runId }` / `dev_detach { runId }`, `dev_status { runId? }` and `dev_reload { runId? }` expose the per-instance "Hot Reload" toggle/controls. Attach never starts or restarts a process: it wires a compile watcher and JDI, then method-body edits are compiled locally and injected into the running JVM (`lastReload=hot-reloaded`, same PID). Structural/resource changes on an attach session are refused when devtools/JRebel/JBR cannot handle them (process stays alive); with `spring-boot-devtools` only the Spring context restarts inside the same JVM. `dev_detach` only removes hot reload and keeps the process; use `run_stop` to stop it. `dev_start` / `dev_stop` are the separate start/stop dev-session path (method bodies also use JDI; structural/resource fallback may restart the context or process there). `dev_reload` / `dev_status` without a runId target only the workspace legacy/sole dev session. Currently only Java (Maven) registers a dev loop; other languages get a readable rejection.
- **Persisted auto hot reload (config-level)**: run configurations have `autoHotReload` (default/false = normal launch). When enabled on a hot-reload-capable configuration (currently Java/Maven), every successful `run_start` automatically attaches using the same attach path and returns the result in `StartRunResult.hotReload`; no manual hot-reload click is needed. An attach failure never fails the launch (the process keeps running). The `run_config_update { configId, autoHotReload }` Agent tool reads/writes this preference; `run_config_list` exposes `autoHotReload` / `hotReloadCapable`; the configuration dialog shows an "Enable hot reload automatically on start" switch for dev-capable configurations. `dev_attach` / `dev_detach` affect only the current run and do not change the saved preference; rerun consumes the host auto-attach result without attaching a second time. The preference is saved with the configuration across host restarts; setting it to true is rejected by the host for fallback and non-hot-reload configurations.
- **JDWP ports are not application ports**: the JDWP/debug endpoint from `DevState.debugEndpoint` (usually 5005) never enters `RunRecord.ports`, `run_ports`, or the `dsh-ide-ports` registry. `RunInstance` excludes it from lsof port probing, `patchDev`, and post-detach polling; log port detection ignores the JDWP `Listening for transport dt_socket` line. This prevents the registry's 2-second bare-TCP liveness probes from producing `Debugger failed to attach: handshake failed - connection prematurely closed` in the target console, and avoids presenting 5005 as an application port.
- **Test / debug Agent tools**: `ide_test_run` starts asynchronously and immediately returns a `runId`; `ide_test_result` reads a bounded summary (counts, first failures, clipped `outputTail`, `truncated`); `ide_test_cancel` cancels an in-flight run. Handles are session-isolated and bounded per session, and plugin unload cancels in-flight runs. `ide_debug_state` is read-only (returns `ok:true` + `detached` when no debug session exists; breakpoints/threads/frames/variables/output are clipped with `truncated`). Debug control (attach/step/evaluate/breakpoint edits) is not exposed currently.
- **Registries**: `devtoolsRunDomain` (run types / vias / dev loops), `devtoolsRunAnchors` (gutter anchors), and `devtoolsExecution` (execution port). Run / build / toolchain / test / debug providers are dispatched through Language Platform v2 and `devtoolsRoleGateway`.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- `@deepseek-ai/*` comes from the DSH installation; no extra dependencies.
