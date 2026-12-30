/**
 * **JVM 工具链 → 可执行文件**的通用解析（从构建适配器的 classpath 组装里抽出的
 * 通用部分），以及给构建端口用的 `ToolchainPort` 适配。
 *
 * 为什么单独成文件：`dev/**` 不再 import 构建适配器（ADR-0018：构建工具词汇只允许
 * 出现在适配器目录），但 `java` / `javac` 的定位是 JVM 语言自己的知识：
 *
 * - `java`：dev 计划的 javaPath（运行应用）/ JDI 小工具；
 * - `javac`：JDI 重定义小工具（**不能**从 `devJavaPath` 推：JBR 不一定带 javac）。
 *
 * ## 为什么构建端口也要一个
 *
 * 构建工具适配器解析自己的可执行文件只经 `BuildToolContext.toolchain`
 * （ADR-0018 第 4 条：插件不读核心配置、不自己扫盘）。dev loop 手里的是已经合并好
 * 的 `DevToolchain`，这里把它投影成窄端口：`jdk` → java 可执行文件、构建工具
 * 种类 → 构建工具可执行文件（缺省用全局 `devMavenCommand`，与改前的命令拼法
 * 逐字节一致）。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DevSettings, DevToolchain } from '../contracts.js'
import type { ToolchainPort } from '../contracts.js'
import { BUILD_TOOL_KIND } from '../config.js'

/**
 * 找 java 可执行文件。
 *
 * 配置 → `JAVA_HOME/bin/java` → `java`（PATH）。
 * @param settings - dev 配置快照。
 * @param toolchain - 按工作区解析出的工具链（优先）。
 * @returns 路径或命令名。
 */
export function javaCommand(
  settings: Pick<DevSettings, 'devJavaPath'>,
  toolchain?: DevToolchain,
): string {
  // 工作区解析出的 JDK 优先（项目配置 > 全局设置 > JAVA_HOME）
  if (toolchain?.runtime !== undefined && toolchain.runtime !== '') return toolchain.runtime
  const configured = settings.devJavaPath.trim()
  if (configured !== '') return configured
  const home = process.env.JAVA_HOME
  if (home !== undefined && home.trim() !== '') {
    return path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  }
  return 'java'
}

/**
 * javac：优先工作区工具链的 compiler，其次 `JAVA_HOME/bin/javac`，最后 `javac`。
 *
 * ⚠️ 不要从 `config.devJavaPath` 推 javac：那是运行应用用的 JVM（可能是 JBR），
 * 而 JBR 不一定带 javac。JDI 小工具只需要一个能编译它的 JDK。
 * @param toolchain - 按工作区解析出的工具链。
 * @returns 路径或命令名。
 */
export function javacCommand(toolchain?: DevToolchain): string {
  if (toolchain?.compiler !== undefined && toolchain.compiler !== '') return toolchain.compiler
  const home = process.env.JAVA_HOME
  if (home !== undefined && home.trim() !== '') {
    const candidate = path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')
    // JAVA_HOME 可能是 JBR（不带 javac）：存在才用，否则退回 PATH 上的 javac。
    if (existsSync(candidate)) return candidate
  }
  return 'javac'
}

/**
 * 已合并的 `DevToolchain` → 构建工具端口。
 *
 * 只投影**解析**：构建工具适配器只需要「自己的可执行文件在哪」。构建工具的
 * 全局设置兜底保留在端口里，这样
 * 「工作区没解析出构建工具命令但用户配了 devMavenCommand」时的命令拼法与改前
 * 一致。
 * @param toolchain - 按工作区解析出的工具链。
 * @param settings - dev 配置快照（只用到构建工具命令兜底）。
 * @returns 工具链窄端口。
 */
export function toolchainPortOf(
  toolchain: DevToolchain,
  settings: Pick<DevSettings, 'devMavenCommand'>,
): ToolchainPort {
  return {
    async resolve(kind: string): Promise<{ readonly path: string } | undefined> {
      if (kind === 'jdk') {
        return toolchain.runtime !== undefined && toolchain.runtime !== ''
          ? { path: toolchain.runtime }
          : undefined
      }
      if (kind === BUILD_TOOL_KIND) {
        /*
         * 只有**认领这个工作区的工具确实是 Maven** 时才用这份路径：多适配器并存时
         * 核心会带上 `buildToolId`，别的工具的可执行文件（`gradle.bat`）落到 Maven
         * 的命令行上，会把整条依赖解析做废。旧宿主不填 = 沿用旧行为。
         */
        if (toolchain.buildToolId !== undefined && toolchain.buildToolId !== BUILD_TOOL_KIND) return undefined
        if (toolchain.buildTool !== undefined && toolchain.buildTool !== '') {
          return { path: toolchain.buildTool }
        }
        const configured = settings.devMavenCommand?.trim() ?? ''
        return configured === '' ? undefined : { path: configured }
      }
      // 未知种类是合法状态：适配器退回自己的兜底（例如交给 PATH 解析的命令名）。
      return undefined
    },
  }
}
