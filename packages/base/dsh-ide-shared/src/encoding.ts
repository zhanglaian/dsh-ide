/**
 * 子进程输出的**编码**：从源头强制 UTF-8（所有 run 共用，见 ADR-0016）。
 *
 * ## 为什么必须在源头修
 *
 * 宿主（`dsh-subprocess-local`）把管道字节按 **UTF-8** 解码成文本再交给插件
 * （`Buffer.toString('utf8')`）。中文 Windows 上，Maven / javac / 任何 JVM 的
 * `System.out` 默认走 **GBK（CP936）**，于是 `[INFO] 构建成功` 到了工作台就变成
 * `[INFO] 鏋勫缓鎴愬姛` —— 一旦按 UTF-8 解码错，字节信息就丢了，客户端再怎么
 * "猜"也还原不回来。所以唯一可靠的做法是让子进程**吐 UTF-8**。
 *
 * ## 为什么用 `JAVA_TOOL_OPTIONS`
 *
 * Maven 自己是一个 JVM，它 fork 出去的 surefire / spring-boot:run / javac 又是
 * 另外的 JVM。`MAVEN_OPTS` 只覆盖第一个，`-D` 参数也传不进 fork。而环境变量
 * `JAVA_TOOL_OPTIONS` 会被**每一个** JVM 启动时读取 —— 包括 Gradle daemon、
 * Kotlin、以及以后任何新插件起的 JVM 工具。这是"以后不要再出现"的那道闸门，
 * 所以放在共享包、由 runs 的 choke point 统一注入。
 *
 * ## 只改控制台流，不改文件编码
 *
 * 参数刻意**不含** `-Dfile.encoding=UTF-8`：
 * - `stdout.encoding` / `stderr.encoding`（JDK 19+）和
 *   `sun.stdout.encoding` / `sun.stderr.encoding`（更老的 JDK）只决定控制台流；
 * - 加 `file.encoding` 会改应用读写文件的默认字符集 —— 一个按 GBK 读配置的
 *   Spring 应用会因此读坏文件。日志是日志，文件是文件。
 *
 * ## 代价：JVM 会打印一行 "Picked up JAVA_TOOL_OPTIONS: …"
 *
 * 每个 JVM 启动时往 stderr 打一行提示，这不是乱码但属于噪音。{@link OutputBannerFilter}
 * 在 run 的日志入口把这一行摘掉（只摘这一行，别的输出原样透传）。
 */

/** JVM 启动时因环境变量注入而打印的提示行（完整行前缀）。 */
const BANNER_LINE = /^\s*(?:Picked up (?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS):|NOTE: Picked up JDK_JAVA_OPTIONS:)/u

/**
 * 可能是上面那些提示行**前半截**的文本（chunk 边界刚好切在行中间时先攒着）。
 *
 * 只有"整行看起来还可能是 banner"时才 hold；别的半行立刻原样输出 —— 不能让
 * Maven 的 `Downloading from …` 进度行因为等换行而延迟（它会用 `\r` 刷同一行）。
 */
const BANNER_PREFIXES = ['Picked up JAVA_TOOL_OPTIONS:', 'Picked up JDK_JAVA_OPTIONS:', 'Picked up _JAVA_OPTIONS:', 'NOTE: Picked up JDK_JAVA_OPTIONS:']

/**
 * 让 JVM 的**控制台流**用 UTF-8 的参数。
 *
 * 四个属性覆盖 JDK 19+ 与更老的 JDK：新 JDK 认 `stdout.encoding`，老 JDK 认
 * `sun.stdout.encoding`；都给不会报错（不认识的就是一条普通系统属性）。
 */
export const UTF8_CONSOLE_ARGS: readonly string[] = [
  '-Dstdout.encoding=UTF-8',
  '-Dstderr.encoding=UTF-8',
  '-Dsun.stdout.encoding=UTF-8',
  '-Dsun.stderr.encoding=UTF-8',
]

/**
 * 造一份"让子进程吐 UTF-8"的环境变量增量（**只含要覆盖的键**，交给 provider
 * 合并到父环境上）。
 *
 * 只在 Windows 上注入：POSIX 的 JVM / Python 默认就是 UTF-8，强行改反而可能
 * 改变依赖 locale 的工具行为。中文 Windows 是唯一会把 GBK 写进管道的平台。
 *
 * `JAVA_TOOL_OPTIONS` 里用户已有的内容**保留**（可能有 `-Xmx`、代理设置），
 * 我们的参数追加在后面，并且去重（重复注入不会越拼越长）。
 *
 * @param base - 现有的环境变量（默认 `process.env`；调用方可以传合并后的表）。
 * @param platform - 平台（测试注入用）。
 * @returns 要覆盖的环境变量；不需要时是空对象。
 */
export function utf8OutputEnv(
  base: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): Record<string, string> {
  if (platform !== 'win32') return {}
  const existing = (base['JAVA_TOOL_OPTIONS'] ?? '').trim()
  const present = new Set(existing.split(/\s+/u).filter((part) => part !== ''))
  const missing = UTF8_CONSOLE_ARGS.filter((arg) => !present.has(arg))
  return {
    JAVA_TOOL_OPTIONS: [...(existing === '' ? [] : [existing]), ...missing].join(' '),
    // Python 3 在管道里默认按 locale（CP936）写 stdout；这里只改 stdio，不动文件编码。
    PYTHONIOENCODING: 'utf-8',
  }
}

/**
 * 日志入口的 banner 过滤器（有状态：chunk 边界可能把一行切成两半）。
 *
 * `push` 吐**已经确定**的文本：完整行里的 banner 被摘掉；结尾若是一个"还可能是
 * banner"的半行，就攒着等下一段（其余半行立刻输出，不拖日志）。
 */
export class OutputBannerFilter {
  /** 等下一段补齐的半行（只有可能是 banner 时才非空）。 */
  private hold = ''

  /**
   * 喂一段日志文本。
   *
   * @param chunk - 新读到的文本（可能不含完整行）。
   * @returns 要展示的文本（可能为空串）。
   */
  push(chunk: string): string {
    if (chunk === '') return ''
    const all = this.hold + chunk
    this.hold = ''
    const lastNewline = all.lastIndexOf('\n')
    if (lastNewline < 0) {
      // 整段没有换行：可能是 banner 的前半截，也可能只是普通半行。
      if (looksLikeBannerPrefix(all)) {
        this.hold = all
        return ''
      }
      return all
    }
    const complete = all.slice(0, lastNewline + 1)
    const tail = all.slice(lastNewline + 1)
    if (tail !== '' && looksLikeBannerPrefix(tail)) this.hold = tail
    const kept = complete
      .split('\n')
      // 保留行尾换行：`split` 的最后一个元素是 ''（因为 complete 以 \n 结尾），join 回来即可。
      .filter((line) => !BANNER_LINE.test(line))
      .join('\n')
    return this.hold === '' ? kept + tail : kept
  }

  /**
   * 收尾：把攒着的半行吐出来（进程退出时用）。
   *
   * @returns 剩余文本。
   */
  flush(): string {
    const rest = this.hold
    this.hold = ''
    return rest
  }
}

/**
 * 一段文本看起来像 banner 的前半截吗（大小写敏感，JVM 的提示是固定大小写）。
 *
 * @param text - 半行。
 * @returns 需要等下一段补齐时为 true。
 */
function looksLikeBannerPrefix(text: string): boolean {
  if (text === '' || text.includes('\n')) return false
  const trimmed = text.trimStart()
  if (trimmed === '') return true
  return BANNER_PREFIXES.some((prefix) => prefix.startsWith(trimmed))
}
