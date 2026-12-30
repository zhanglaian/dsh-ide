/**
 * Java 启动参数的 `@argfile`（见 ADR-0007）。
 *
 * ## 为什么所有启动都写 argfile
 *
 * Windows 的 CreateProcess 命令行上限 32767 字符，Linux/macOS 的 ARG_MAX 也远小于
 * "把几百个 jar 的 classpath 拼进一条命令"。RuoYi 这类多模块项目 classpath 很容易
 * 几万字符，普通运行因此直接 `spawn ENAMETOOLONG`。argfile 把参数写进文件，
 * 命令行只剩 `java @<file>`，长度与依赖数量无关。
 *
 * ## 一套引号规则
 *
 * dev 启动与普通运行共用这里的格式化函数，避免两条路径的转义规则漂移。
 * Java 的 argfile：一行一个参数，含空白/引号的参数用双引号包住，反斜杠要转义。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** argfile 里一行参数的写法：含空白/引号时用双引号包住。 */
export function quoteArgfileLine(value: string): string {
  if (!/[\s"']/u.test(value)) return value
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * 把参数表格式化成 argfile 内容。
 *
 * @param args - 一个参数一项（顺序即 JVM 看到的顺序）。
 * @returns 以换行结尾的文件内容。
 */
export function formatArgfile(args: readonly string[]): string {
  return `${args.map(quoteArgfileLine).join('\n')}\n`
}

/** 一次 argfile 写入输入。 */
export interface JavaArgfileInput {
  /** 用途标签（`plain` / `dev`），只影响目录名，便于排查。 */
  readonly tag: string
  /** 工作区根（与其它启动区分目录）。 */
  readonly root: string
  /** 参数表（不含 `java` 本身）。 */
  readonly args: readonly string[]
}

/**
 * 写一个 Java argfile。
 *
 * 目录按 `tag + root + 时间` 哈希：同一次启动写一份，互不影响；调用方负责在
 * 实例结束时清理（见 `removeJavaArgfile`）。
 *
 * @param input - 标签、工作区与参数表。
 * @returns argfile 绝对路径。
 */
export async function writeJavaArgfile(input: JavaArgfileInput): Promise<string> {
  const digest = createHash('sha1').update(`${input.tag}|${input.root}|${Date.now()}`).digest('hex').slice(0, 12)
  const dir = path.join(os.tmpdir(), 'dsh-devtools-dev', `${input.tag}-${digest}`)
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'args')
  await fs.writeFile(file, formatArgfile(input.args), 'utf8')
  return file
}

/**
 * 清理一个 argfile（连同它的临时目录）。
 *
 * 失败不抛：临时目录清不掉不是启动失败的理由。
 * @param file - `writeJavaArgfile` 的返回值。
 */
export async function removeJavaArgfile(file: string): Promise<void> {
  const dir = path.dirname(file)
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * 这个 JDK 支持 `@argfile` 吗（JDK 9+）。
 *
 * 不跑 `java -version`（每次启动多一次进程太贵），直接读 JDK 的 `release` 文件；
 * 读不到就按"支持"处理 —— 现代环境几乎都是 11+，真遇到 JDK 8 会在启动时报错，
 * 调用方再用命令行 classpath 兜底。
 * @param javaPath - `java`/`java.exe` 的路径（可为裸命令名）。
 * @returns 是否按 argfile 启动。
 */
export async function javaSupportsArgfile(javaPath: string): Promise<boolean> {
  if (!path.isAbsolute(javaPath)) return true
  const home = path.dirname(path.dirname(javaPath))
  let text: string
  try {
    text = await fs.readFile(path.join(home, 'release'), 'utf8')
  } catch {
    return true
  }
  const version = /JAVA_VERSION="([^"]+)"/u.exec(text)?.[1]
  if (version === undefined) return true
  const parts = version.split('.')
  const major = parts[0] === '1' ? Number(parts[1] ?? '0') : Number(parts[0] ?? '0')
  return Number.isFinite(major) ? major >= 9 : true
}
