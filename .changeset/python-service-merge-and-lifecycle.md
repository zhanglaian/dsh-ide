---
"@zhangzhian/dsh-ide-languages": patch
"@zhangzhian/dsh-ide-workbench": patch
"@zhangzhian/dsh-ide-agent": patch
---

语言服务面板合并与显式生命周期：

- 底部弹层按“语言服务在该工作区根下一行”展示：同一根的主服务与 companion provider（如 `python#pyright` + `python#refactor`）合并状态、操作与日志，任一 provider 失败都会抬到该行；后台仍保留各自 provider，不再表现为两个服务。
- 语言服务动作新增显式 `start`：停止后操作区只显示“启动”，重启会立即重建会话并产生新进程；`stop` 后语言请求不会再把服务偷偷懒启动，直到显式启动 / 重启。`ide_language_service_action` 同步支持 `start`。
- 整组操作会下发到该语言服务的全部 provider，日志按 provider 分段合并；忙碌 / 失败状态按逻辑服务行隔离。
