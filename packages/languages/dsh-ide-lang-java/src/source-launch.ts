/**
 * **单文件直跑**（`via: 'source'`，ADR-0012）。
 *
 * ## 这是什么
 *
 * JDK 11+ 的「单文件源码启动」：`java Foo.java` 在内存里编译并执行，不需要
 * `target/classes`、不需要项目模型、不需要 classpath 解析。IDEA 里对应的是
 * scratch file + 只挂 JDK 的临时模块。
 *
 * ## 为什么 argv 在这里算而不是在 materialize
 *
 * 建配置时（gutter ▶）拿不到工作区工具链 —— `java` 的绝对路径要等核心解析
 * 项目配置 / `JAVA_HOME` / 探测结果之后才有。所以配置里 `argv` 留空、
 * `via: 'source'` 声明 `argvAtLaunch`，启动时核心回调这里（见
 * `RunTypeRegistration.resolveArgv`）。
 *
 * ## 为什么带编码参数
 *
 * 和普通启动共用 `utf8JvmArgs()`：Windows 上不给 `stdout.encoding`，中文输出
 * 就是 GBK 乱码。这条路径同样由宿主按 UTF-8 收字节。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { LaunchArgvResolution, RunArgvInput } from './contracts.js'
import { utf8JvmArgs } from './dev/jvm-args.js'
import { debugJdwpArg } from './dev/jdwp-launch-args.js'

/**
 * 算出一条单文件启动的 argv：`java [vmArgs] [编码参数] [JDWP] <绝对路径> [程序参数]`。
 * 调试启动（`mode: 'debug'`）多一段宿主定好端口的 `-agentlib:jdwp=…suspend=y`。
 *
 * ★ 用**绝对路径**：`java` 对相对路径的解析基准是进程 cwd，而 cwd 是配置里的
 *   另一个字段（用户可以改）；把路径定死就不会因为 cwd 漂移而 `file not found`。
 * @param input - 运行配置 + 工具链。
 * @returns argv；文件不存在时给可读原因。
 */
export async function resolveJavaSourceArgv(input: RunArgvInput): Promise<LaunchArgvResolution> {
  const file = input.config.anchor?.file ?? ''
  if (file.trim() === '') {
    return { ok: false, reason: 'this single-file configuration has no source file (its anchor is empty)' }
  }
  const absolute = path.resolve(input.root, file)
  try {
    const stat = await fs.stat(absolute)
    if (!stat.isFile()) return { ok: false, reason: `the source file "${file}" is not a regular file` }
  } catch {
    return { ok: false, reason: `the source file "${file}" does not exist (or cannot be read)` }
  }
  const java = input.toolchain.runtime ?? 'java'
  /*
   * ★ 调试启动（`mode: 'debug'`）：单文件没有 dev loop，但 JDWP 只要在启动参数里
   *   带上就行 —— 端口由宿主选好（`debugPort`），插件只负责拼参数。`suspend=y`
   *   让 JVM 停在 main 之前，宿主在进程起来后自动 attach，断点不会漏。
   */
  const debug = input.mode === 'debug' && input.debugPort !== undefined ? [debugJdwpArg(input.debugPort)] : []
  return {
    ok: true,
    argv: [java, ...input.config.vmArgs, ...utf8JvmArgs(), ...debug, absolute, ...input.config.programArgs],
    display: `java ${file}`,
  }
}
