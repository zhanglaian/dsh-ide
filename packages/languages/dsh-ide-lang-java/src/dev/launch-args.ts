/**
 * **Java dev 启动的 argv / `@argfile`**（从构建适配器的 classpath 组装里抽出的
 * 通用 JVM 部分）。
 *
 * 这些规则与构建工具无关：JVM 参数必须在主类前、程序参数必须在主类后、classpath
 * 进 `@argfile`（ADR-0007：Windows 命令行 32767 字符上限）。构建适配器只负责
 * 算 classpath，**怎么起 JVM** 是 JVM 语言插件的事 —— 所以放在 `dev/`。
 *
 * 普通运行（`plain-launch.ts`）与热更新共用 `formatArgfile` 的引号规则，两条启动
 * 路径的转义规则不能各写一套。
 */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DevPlan, DevSettings } from '../contracts.js'
import { absDir } from '../build/paths.js'
import { formatArgfile } from './argfile.js'
import { utf8JvmArgs } from './jvm-args.js'
import { debugJdwpArg, onjcmdJdwpArg } from './jdwp-launch-args.js'

/**
 * dev 启动的 JVM 参数（`@argfile` 的内容）—— **纯函数**，单测不需要起进程。
 *
 * 顺序是有语义的，不能乱：
 * ```
 * -cp <classpath> [编码/DevTools/JDWP 开关] [JBR/JRebel] [全局 devJvmArgs]
 *   [运行配置的 jvmArgs] <主类> [运行配置的 programArgs]
 * ```
 * - JVM 参数必须**在主类之前**（包括运行配置里的 `-Xmx1g`）；
 * - 程序参数必须在主类之后（否则 `java` 会把它当成主类名）。
 * @param plan - 开发计划。
 * @param settings - 生效配置（全局 dev 段）。
 * @param debugPort - JDWP 端口（启动时定死；agent 不可卸载）。
 * @param classpath - 已拼好的 classpath 字符串。
 * @param options - suspend / 运行配置的 JVM 参数与程序参数。
 * @returns argv（未做 argfile 引号处理）。
 */
export function devArgsOf(
  plan: DevPlan,
  settings: Pick<DevSettings, 'devJrebelJar' | 'devJvmArgs'>,
  debugPort: number,
  classpath: string,
  options: {
    readonly suspend?: boolean
    readonly jvmArgs?: readonly string[]
    readonly programArgs?: readonly string[]
  } = {},
): string[] {
  const args: string[] = ['-cp', classpath]
  // Windows 控制台默认 CP936；DSH 按 UTF-8 收字节，不指定就会乱码。
  args.push(...utf8JvmArgs())
  if (plan.devtools) {
    args.push('-Dspring.devtools.restart.enabled=true')
    args.push('-Dspring.devtools.restart.trigger-file=.dsh-reload-trigger')
    args.push('-Dspring.devtools.restart.poll-interval=1s')
    args.push('-Dspring.devtools.restart.quiet-period=400ms')
  }
  /*
   * 票 06：JDWP 形态由启动意图决定，**不再无条件监听**。
   *
   * - 运行 / 热更新（suspend=n）：`onjcmd=y` 预装 —— 启动不监听、不挂起（+7ms），
   *   开热更新时 `jcmd <pid> VM.start_java_debugging` 才 bind；
   * - 调试（suspend=y）：直接监听并挂起等调试器 attach，**不带** onjcmd。
   */
  args.push(options.suspend === true ? debugJdwpArg(debugPort) : onjcmdJdwpArg(debugPort))
  if (plan.strategy === 'jbr') args.push('-XX:+AllowEnhancedClassRedefinition')
  if (settings.devJrebelJar.trim() !== '') args.push(`-javaagent:${settings.devJrebelJar.trim()}`)
  args.push(...settings.devJvmArgs)
  // 运行配置里的 JVM 参数：`java` 的 argv 就是 argfile，所以直接追加。
  // 位置在 mainClass 之前 —— JVM 参数必须出现在主类前面。
  args.push(...(options.jvmArgs ?? []))
  args.push(plan.mainClass)
  // 程序参数在主类之后：`java [jvm] Main [program args]`。
  args.push(...(options.programArgs ?? []))
  return args
}

/**
 * devtools 触发文件（工作区相对 boot 模块的 `target/classes` 下）。
 *
 * `devArgsOf` 与 `writeArgfile` 都用它；attach 会话（不重写 argfile）也要算同一个
 * 路径，否则容器重启会去 touch 一个没人读的文件。
 * @param root - 工作区根。
 * @param bootModule - boot 模块（工作区相对）。
 * @returns 绝对路径。
 */
export function devTriggerFileOf(root: string, bootModule: string): string {
  return path.join(absDir(root, bootModule), 'target', 'classes', '.dsh-reload-trigger')
}

/**
 * 写 Java 的 `@argfile`。
 *
 * 为什么不用一长串 `-cp`：Windows 命令行上限 32767 字符，多模块 + 几百个依赖的
 * classpath 很容易超；`@argfile` 没有这个限制。
 *
 * 路径统一成正斜杠（Java 在 Windows 上认），含空格的参数用双引号包住。
 * @param plan - 开发计划。
 * @param settings - 配置。
 * @param root - 工作区根。
 * @param debugPort - 实际使用的 JDWP 端口。
 * @param suspend - 是否调试启动（suspend=y）。
 * @param extra - 运行配置的 JVM / 程序参数。
 * @returns argfile 路径、trigger 文件路径、classpath 字符串。
 */
export async function writeArgfile(
  plan: DevPlan,
  settings: Pick<DevSettings, 'devJrebelJar' | 'devJvmArgs'>,
  root: string,
  debugPort: number,
  suspend = false,
  extra: { readonly jvmArgs?: readonly string[]; readonly programArgs?: readonly string[] } = {},
): Promise<{ argfile: string; triggerFile: string; classpath: string }> {
  const dir = path.join(
    os.tmpdir(),
    'dsh-devtools-dev',
    createHash('sha1').update(`${root}|${plan.bootModule}|${Date.now()}`).digest('hex').slice(0, 12),
  )
  await fs.mkdir(dir, { recursive: true })

  const triggerFile = devTriggerFileOf(root, plan.bootModule)
  await fs.mkdir(path.dirname(triggerFile), { recursive: true })
  await fs.writeFile(triggerFile, '', 'utf8').catch(() => undefined)

  const classpath = plan.classpathEntries
    .map((entry) => entry.replaceAll('\\', '/'))
    .join(path.delimiter)

  const args = devArgsOf(plan, settings, debugPort, classpath, { suspend, ...extra })

  const argfile = path.join(dir, 'dev.args')
  // 引号规则与普通运行共用（ADR-0007）：两条启动路径不能各写一套转义。
  await fs.writeFile(argfile, formatArgfile(args), 'utf8')
  return { argfile, triggerFile, classpath }
}
