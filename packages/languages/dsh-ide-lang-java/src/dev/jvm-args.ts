/**
 * **JVM 子进程的编码参数（唯一一份）**。
 *
 * 为什么必须集中：普通运行、调试、热更新、构建工具、javac 都是"宿主 spawn 出去的
 * 子进程"，宿主按 UTF-8 收字节；任何一条路径漏掉编码参数，中文就会变成
 * `鍙...` 这种乱码。这份参数以前被复制在三处（dev 启动、plain 启动、构建工具
 * 环境变量），plain 那一份就是这么漏掉的。
 *
 * 为什么是三个而不是一个：
 * - `file.encoding` 只决定 `File`/`Reader`/`new String(bytes)` 的默认字符集；
 * - JDK 19+ 的 `System.out` / `System.err` 看的是 `stdout.encoding` /
 *   `stderr.encoding`（JEP 400 之后 `file.encoding` 默认 UTF-8，但控制台流仍
 *   跟随 `native.encoding`，中文 Windows 上是 CP936）；
 * - 只给 `file.encoding` 不够，stdout 照样是 GBK。
 *
 * @returns 应用 JVM 的编码参数（可展开进 argv）。
 */
export function utf8JvmArgs(): string[] {
  return ['-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8']
}

/**
 * 构建工具 fork 与 javac 额外要的编码参数。
 *
 * `sun.stdout.encoding` / `sun.stderr.encoding` 是 JDK 19 之前的旧属性名，
 * 老版本构建工具的 fork 仍会读它；多给不会报错。
 *
 * @returns 可拼进构建工具环境变量的参数。
 */
export function utf8ToolArgs(): string[] {
  return [...utf8JvmArgs(), '-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8']
}
