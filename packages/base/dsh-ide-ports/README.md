[English](#english) | 简体中文

# @zhangzhian/dsh-ide-ports

![DSH IDE 主界面](../../../docs/images/dsh-ide-main.png)

`dsh-ide` 的**端口注册表**（纯宿主组件，无客户端半）：把远端可转发端口变成可订阅的事实，供客户端发现与转发。

## 安装

安装基础组合包即可；也可单独安装：

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# 或
dsh plugin --profile web add @zhangzhian/dsh-ide-ports
```

## 提供什么

- **三条路由**：`GET /__dsh_remote/ports` 全量快照、`GET /__dsh_remote/ports/events` SSE 增量、`POST /__dsh_remote/ports/report` 客户端候选上报。
- **存活验证**：端口经 TCP 实测才入表，每 2 秒复验，连续失败才移除。
- **来源**：运行实例、终端上下文与项目配置；通过系统工具识别监听端口归属，只上报能归属到受管根的端口。
- **围栏**：三条路由都要求回环 Host 与 `X-DSH-Remote: 1`；`report` 额外限制方法、JSON 字段白名单与上报频率。
- **Agent 工具**：`ide_ports_list` 只读返回本机已验证端口快照（最多 100 条，全局注册表）；只要某个运行的端口时用 `run_ports`。

## 要求

- DSH 不限版本（`engines.dsh: "*"`）。
- 路由挂在 DSH 自带 Web 服务器上，不新开端口、不写快照文件、不起守护进程。
- 进程归属使用系统自带工具（POSIX `lsof` / `ps`，Windows `netstat` / CIM）。

---

## English

# @zhangzhian/dsh-ide-ports

![DSH IDE main window](../../../docs/images/dsh-ide-main.png)

The **port registry** of `dsh-ide` (host-only, no client half): turns forwardable remote ports into a subscribable fact for client discovery and forwarding.

## Install

Install the base bundle, or this package alone:

```bash
dsh plugin --profile web add @zhangzhian/dsh-ide
# or
dsh plugin --profile web add @zhangzhian/dsh-ide-ports
```

## What it provides

- **Three routes**: `GET /__dsh_remote/ports` full snapshot, `GET /__dsh_remote/ports/events` SSE deltas, and `POST /__dsh_remote/ports/report` for client candidate reports.
- **Liveness**: a port enters the registry only after a real TCP probe and is re-checked every 2 seconds; it is removed only after consecutive failures.
- **Sources**: run instances, terminal context, and project config; system tools attribute listening ports, and only ports attributable to a managed root are reported.
- **Fence**: all routes require a loopback Host and `X-DSH-Remote: 1`; `report` also enforces method, a JSON field whitelist, and rate limits.
- **Agent tool**: `ide_ports_list` returns a bounded read-only snapshot of verified ports (at most 100, the global registry); use `run_ports` for one run's ports.

## Requirements

- Any DSH version (`engines.dsh: "*"`).
- Routes ride DSH's own web server; no extra listening port, snapshot file, or daemon.
- Process attribution uses built-in system tools (POSIX `lsof` / `ps`, Windows `netstat` / CIM).
