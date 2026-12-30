# JVM 启动一律写 @argfile，classpath 不进命令行

2026-11-17 决定：普通运行、调试、热更新三条 JVM 启动路径统一把 classpath、JVM 参数、主类、程序参数写进 `@argfile`，命令行只保留 `java @<file>`，并且以 `raw` 方式 spawn（不再套 `cmd /d /s /c`）。原「普通运行」把整条 classpath 放在一个 `-cp` 参数里：Windows 命令行上限 32767 字符，RuoYi 这种多模块 + 几百个 Maven 依赖的项目直接 `spawn ENAMETOOLONG`。热更新路径早就用 argfile 绕开（`classpath.ts` 的注释就写着这个上限），只是普通运行没跟上。

## Considered Options

- **继续拼命令行 + 截断/告警**：classpath 不能截断，缺一个 jar 起不来；告警对用户没有可执行动作。
- **classpath manifest jar**（`java -jar` + Class-Path）：JDK 9+ 的 argfile 更简单，且与调试参数共用同一条路径；manifest jar 只作为 JDK 8 的降级。
- **@argfile（采纳）**：无长度问题、参数可以一行一个、引号规则集中在一处；JDK 9+ 原生支持。

## Consequences

- 调试与热更新复用同一个 argfile 写入器，`suspend=y` 只是往参数表里加 JDWP 块。
- 启动前要做 argv/env 长度预检：argfile 解决 classpath，但用户 JVM 参数、程序参数、环境块仍可能超限，必须给人话错误。
- argfile 落在临时目录，随实例停止清理；UI 里展示的命令是 `java @<file>`，要在日志里说明 classpath 已入文件。
- JDK 8 项目降级为 manifest jar，并在运行日志里明示降级原因。
