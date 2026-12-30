English | [简体中文](./README.md)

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
