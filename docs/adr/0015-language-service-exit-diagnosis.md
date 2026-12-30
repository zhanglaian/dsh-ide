# 语言服务起不来时按它自己的日志判因；坏索引自动隔离重建

2026-11-20 决定：jdtls 启动失败（进程退出 / 握手没应答）时，**不再按退出码猜原因**，而是读它自己的 Eclipse 日志（`<dataDir>/.metadata/.log`）分类，只把日志里**错误级**的证据当死因；判出来是「工作区索引坏了」时，把 `.metadata` 改名隔离并自动重启一次。进程输出的解码也一并改为「UTF-8 → 平台 ANSI 代码页」两级，并在启动参数里把子 JVM 的输出编码钉成 UTF-8。

## 为什么

真机事件（2026-11-20，中文 Windows + JDK 21 + jdtls 1.54.0 快照）：设置页显示

> 失败 `D:\codeData\dzdprint\ruoyi-vue-pro`
> jdtls exited (code 13): `��U:` Registered provider … in bundle ch.qos.logback.classic
> · recent jdtls snapshots need a newer JDK (JavaSE 25); install JDK 25 …

三个问题叠在一条消息里：

1. **判因是猜的**。退出码 13 在 Equinox 里只表示「启动失败」；`13` + 一次 grep 到 `JavaSE 25` 就被写死成"装 JDK 25"。而同一个安装包在本机 JDK 21 上**起得来**——用户照着装 JDK 25 只会白忙。
2. **真凶在日志里**。`.metadata/.log` 写着 `ObjectNotFoundException: Tree element '/yudao-module-infra/target/test-classes/sql/create_tables.sql' not found`：索引里的旧资源树还记着被 `mvn clean` 删掉的文件，Eclipse 打不开工作区 → `org.eclipse.core.resources` / `jdt.core` / `jdt.ls.core` 连锁启动失败 → 启动器 exit 13。删掉 `.metadata` 后同一份字节的 jdtls 立刻正常（实测）。
3. **乱码**。子 JVM 的 `System.err` 用平台编码（GBK）写，宿主按 UTF-8 解，中文就成了 `��`。而 stderr 的"最后一行"永远是无害的 SPI 注册日志，把它当原因等于没原因。

日志里那条 `org.eclipse.jdt.core.javac` 要 JavaSE 25 的记录是**警告级**（片段不加载，服务照跑），把它当死因正是问题 1 的来源。所以判据必须区分严重级。

## Considered Options

- **继续按退出码映射建议**（被否）：退出码没有足够信息量，13 既可能是 JDK 版本也可能是坏索引/磁盘满；提示会持续误导用户。
- **只改文案，不做自动恢复**（被否）：坏索引是**用户修不了**的状态（要他手动去 `~/.dsh/cache/jdtls/<ws>/.metadata` 删目录），而这恰恰是最常见的一种失败。只给提示等于把内部结构泄漏给用户。
- **失败就把整个 `-data` 目录删掉**（被否）：`-data` 里还有别的状态；删整目录既慢又不可回溯。只改名 `.metadata`（同卷目录改名 O(1)）并保留 `.metadata.broken-<时间戳>`，出问题还能回看。
- **每次按键都重试启动**（被否）：jdtls 一次 500MB–1.5GB、几十秒，会把机器拖死。改为 60s 冷却：修好环境后下一次跳转就能生效，又不会连点连起。
- **采用**：分类 + 一次性自愈 + 冷却重试 + 输出编码两级兜底。

## Consequences

- `resetIndex` 只在日志证据明确（`ObjectNotFoundException` / `SaveManager.restore` / 资源插件激活失败）时为 true；JDK 版本不够、堆不够**不重建索引**（重建既没用又白丢一份能用的索引）。
- 每个工作区最多自愈一次（`javaIndexRebuilt`）：真坏（磁盘满、工作区不可读）时不进入"重建 → 还是坏 → 再重建"的循环。
- 索引被隔离 = 该工作区要重新索引（大仓库几分钟）。状态行必须说明"索引重建过、旧的在哪儿"，否则用户会以为语言服务变慢了。
- 判不出来时明说判不出来，并给出日志路径——不要编故事。这条对后续所有"起不来"类问题都成立。
- 子 JVM 的输出编码：只设 `-Dstdout.encoding` / `-Dstderr.encoding`（JDK 18+）与 `-Dsun.*.encoding`（17），**不设** `-Dfile.encoding`——那会改 jdtls 读写源码的默认编码，老工程的 GBK 源码会被读错。
- 契约不变：`JavaStatus` 仍是 `{phase, message}`，客户端不需要改。
