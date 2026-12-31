# @zhangzhian/dsh-ide-agent

## 0.11.1

### Patch Changes

- @zhangzhian/dsh-ide-shared@0.11.1

## 0.11.0

### Patch Changes

- f2e98f6: 语言服务面板合并与显式生命周期：
  
  - 底部弹层按“语言服务在该工作区根下一行”展示：同一根的主服务与 companion provider（如 `python#pyright` + `python#refactor`）合并状态、操作与日志，任一 provider 失败都会抬到该行；后台仍保留各自 provider，不再表现为两个服务。
  - 语言服务动作新增显式 `start`：停止后操作区只显示“启动”，重启会立即重建会话并产生新进程；`stop` 后语言请求不会再把服务偷偷懒启动，直到显式启动 / 重启。`ide_language_service_action` 同步支持 `start`。
  - 整组操作会下发到该语言服务的全部 provider，日志按 provider 分段合并；忙碌 / 失败状态按逻辑服务行隔离。
- Updated dependencies [f2e98f6]
  - @zhangzhian/dsh-ide-shared@0.11.0

## 0.10.0

### Minor Changes

- 3d5a79c: 运行配置支持持久化的“启动后自动开启热更新”：
  
  - `LaunchConfig` 新增 `autoHotReload`（运行配置表单对支持热更新的配置显示开关，持久化随配置保存）。
  - Java/Maven 配置开启后，`run_start { configId }` / 运行配置启动成功后由宿主自动 attach 热更新，结果通过 `StartRunResult.hotReload` 返回；自动 attach 失败不阻断启动，也不重启进程。
  - 新增 Agent 工具 `run_config_update { configId, autoHotReload }`，`run_config_list` 暴露 `autoHotReload` / `hotReloadCapable`；`run_start` 返回并渲染自动热更新结果；`ide-workflow` Skill 同步说明持久化工作流。
  - `dev_attach` / `dev_detach` 保持只影响当前运行实例，不修改配置偏好；重跑在配置开启自动热更新时采用宿主返回结果，避免第二次 attach。
  - 运行配置行改为单击直接打开编辑弹窗（行内运行 / 调试 / 编辑 / 更多按钮仍各自生效，不再冒泡）；运行窗口的热更新按钮移到「停止」之后并改用闪电图标，仅在实例已启动后显示（无实例 / 排队 / 已停止时隐藏）。
- 340a6e0: 补齐 `/ide build` 与 `/ide test` 人类命令（只回 UI、不创建模型消息）：
  
  - `/ide build [modules] [path]`、`classpath`、`compile`、`status <buildId>`、`cancel <buildId>`，复用 `devtoolsBuildAgent`；compile 异步返回 buildId，输出有界；
  - `/ide test list|run|result|cancel`，复用 `runs` 的测试发现/运行/取消端点；run 立即返回 runId，运行记录按会话有界（50 条），result 返回有界摘要，取消后结果以查询为准；
  - 更新 `ide-workflow` Skill、包 README；新增解析/格式化/句柄/取消/跨会话测试，共 67 项通过。
- 340a6e0: 更新 `ide-workflow` Skill：补充“启动项目与工具链”标准流程（`run_config_list` → `run_config_add` / `run_start configId` → `run_list` / `run_logs` / `run_ports` → `run_stop`），说明支持 `.java` / `.py` / `.ts*` / `package.json` 入口、工具链状态查询与项目级配置步骤（先向用户确认再调用 `ide_toolchain_configure`），并同步 Skill 描述。
- 3d5a79c: 补齐 AI 可用的 Java 运行态热更新（与底部控制台火苗按钮同一套 attach 能力）：
  
  - 新增 `dev_attach { runId }` / `dev_detach { runId }`：挂到已经运行的 Java 实例上，或只摘掉热更新而保留进程；不新起、不杀进程。
  - `dev_status` / `dev_reload` 支持可选 `runId`，可查看/重载指定运行实例上的 attach 热更新；省略时仍按工作区旧/唯一 dev 会话处理。
  - `ide-workflow` Skill 补充 Java attach 热更新流程：`run_list` → `dev_attach { runId }` → 修改方法体（watcher 或 `dev_reload { runId }`）→ `dev_status { runId }` 确认 `hot-reloaded` 且 PID 不变 → `dev_detach` / `run_stop`。
  - 当前只有 Java（Maven）注册 dev loop；其它语言调用得到可读拒绝。attach 路径方法体修改为局部编译 + JDI 热替换，不重启 JVM；结构/资源变化被拒绝或仅由 devtools 重启 Spring 上下文，绝不整进程重启。

### Patch Changes

- 340a6e0: 新增纯宿主包 `@zhangzhian/dsh-ide-agent`：注册全局 `/ide` 命令（`status`、`problems [path]`、`lsp status|logs|restart|stop`、`help`）、内嵌 `ide-workflow` Skill，并通过 `ctx.systemPrompt.context` 注入有界的 IDE 工作区事实（语言服务/测试 provider/构建单元/运行配置摘要；异步刷新、可被宿主抑制）。命令通过 `devtoolsLanguageAgent` 服务复用语言平台诊断与语言服务状态 / 日志 / 重启 / 停止，不产生模型消息，输出有界且错误可读。基础组合包接入该组件行与依赖，并更新文档、README 与包分类守卫。
- Updated dependencies [590cbe8]
- Updated dependencies [340a6e0]
- Updated dependencies [666bc38]
- Updated dependencies [a241c39]
  - @zhangzhian/dsh-ide-shared@0.10.0
