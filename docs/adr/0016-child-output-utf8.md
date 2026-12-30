# 子进程输出从源头钉成 UTF-8；日志入口摘掉注入带来的 banner

2026-11-20 决定：所有**非交互式** run 的子进程环境统一叠加「让输出变成 UTF-8」的变量（Windows 上用 `JAVA_TOOL_OPTIONS` + `PYTHONIOENCODING`），并在 run 的日志入口把 JVM 因该变量打印的 `Picked up …` 提示行摘掉。注入点是 `RunInstance.start`（所有 run 的同一个出口）和 `environmentOf`（工具链直接 spawn 的那批命令）。交互式终端不注入。

## 为什么

真机事件（2026-11-20，中文 Windows）：Maven 工具窗执行 phase，工作台日志里的中文是乱码。用户原话：

> maven 现在输出到工作台的日志，有些是乱码的，这种日志输出实现不想说第二遍了，以后都不要出现了，后续的其他插件也不要出现。

根因不在客户端：宿主 `dsh-subprocess-local` 把管道字节按 **UTF-8** 解码（`Buffer.toString('utf8')`），而中文 Windows 上 JVM 的 `System.out` 默认按 **GBK（CP936）** 写。一旦按 UTF-8 解码错，字节信息就丢了（非法序列变成 `�`），客户端再"猜编码"也还原不回来。jdtls 那条线上次（ADR-0015）只修了它自己的子 JVM 和本地解码兜底，**Maven / javac / Gradle / 以后任何新插件起的 JVM 工具仍然会乱码**。

上一轮的经验已经写明：把「编码参数」复制到每个调用方，必然漏（`jvm-args.ts` 文件头记录了 plain 启动漏过一次）。所以这次不再逐点修，而是找**所有 run 都经过的那个出口**。

## Considered Options

- **在客户端把乱码"解回来"**（被否）：宿主交过来的是已经按 UTF-8 解码过的字符串，非法字节已变成 U+FFFD，不可逆。
- **改宿主解码器（UTF-8 → 平台代码页兜底）**（被否，至少不在本仓库做）：那是 DSH 自身的行为，插件仓库改不了；而且"猜编码"对混合输出（一段 UTF-8、一段 GBK）仍然会错。源头统一才是唯一稳的。
- **只给 Maven 加 `MAVEN_OPTS`**（被否）：`MAVEN_OPTS` 只作用于 Maven 自己的 JVM；它 fork 出去的 surefire / `spring-boot:run` / javac 是另外的 JVM，参数传不进去。Gradle daemon 同理。
- **给每个调用方加环境变量**（被否）：就是这次要消灭的"复制三份"模式。
- **采用**：`JAVA_TOOL_OPTIONS` 注入到**每个**非终端 run 的环境里。每个 JVM（包括 Maven fork 的子 JVM）启动时都会读它，Gradle / Kotlin / 未来插件的 JVM 工具自动受益。参数只含控制台流编码（`stdout.encoding` / `stderr.encoding` / `sun.*.encoding`），**不含** `file.encoding`（沿用 ADR-0015 的理由：那会改变应用读写文件的默认字符集）。

## Consequences

- 新插件不需要记得加编码参数：`RunInstance.start` 是唯一出口，所有 run（运行配置 / Maven 目标 / AI 直跑 / 未来的 run 类型）自动获得 UTF-8 输出。
- 工具链直接 spawn 的命令（`mvn dependency:tree` / `help:effective-pom` / 下载）走 `workspaceEnvironment` → `environmentOf`，同一份 `utf8OutputEnv` 在那里再叠一次；两处口径一致，且**幂等**（参数不重复追加）。
- `JAVA_TOOL_OPTIONS` 会让每个 JVM 往 stderr 打一行 `Picked up JAVA_TOOL_OPTIONS: …`。`OutputBannerFilter` 在日志入口按行摘掉它（有状态：chunk 边界切在行中间时先攒住，普通半行立刻输出，不拖 Maven 的 `\r` 进度行）。
- **交互式终端不注入**：`terminal: true` 是用户自己的 shell，往里塞变量会改变他终端里的 Java 行为、还会多打提示行；终端有自己的 pty 解码路径，不属于 run 日志这条链路。
- 只在 Windows 注入：POSIX 的 JVM / Python 默认就是 UTF-8，强行改可能影响依赖 locale 的工具。
- 这条规则对"后续其他插件"成立的方式是**结构性的**：只要它通过 runs 起进程，就在出口被覆盖；直接 `ctx.subprocess.spawn` 的新插件仍然要自己调 `utf8OutputEnv`，所以共享包里导出的是可直接复用的函数，不是 runs 私有逻辑。
