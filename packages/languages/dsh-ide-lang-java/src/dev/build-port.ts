/**
 * **dev loop 调用构建端口的上下文**：把核心注入的窄端口 + 工作区工具链 + 生效
 * 环境合到一起。
 *
 * ## 为什么上下文在这里造，而不是 core 交过来
 *
 * 契约把 `JvmBuildPort` 的成员签名保留成「上下文作为显式入参」（`BuildToolContext`：
 * root / platform / env / toolchain / signal / log）—— 消费方就是**调用方**，
 * 由它按本次动作的事实构造上下文。
 *
 * dev loop 特别需要这一点：工具链是「**每次动作现解析**」的（改了项目配置立刻
 * 生效，见 `workspaceToolchainFor` 的注释）。如果在 loop 创建时把上下文定死，
 * 用户改了 JDK/构建工具就得重启宿主。所以每次 `prepare/start/compile` 都现造一份，
 * 和改前 `prepareDevPlan` 每次现取 `host.toolchain()` 是同一个口径。
 */
import type { BuildToolContext, JvmBuildPort } from '../contracts.js'
import type { DevRuntimeHost, DevSettings, DevToolchain } from '../contracts.js'
import { toolchainPortOf } from './jvm-commands.js'

/**
 * 一次「只问构建端口」的调用面：窄端口 + 调用上下文。
 *
 * 准备步骤（`RunPreparationInput.build`，run-failure-and-diagnostics 票 06）只需要
 * 这两个成员：它拿不到 `DevRuntimeHost`，上下文里的工具链窄端口只有核心能造，
 * 所以核心把端口与上下文一起交下来。dev loop 的 {@link JvmBuildCall} 在此之上
 * 再加现解析的工具链与 dev 设置 —— 两条路径问构建工具的方式是**同一份**。
 */
export interface JvmBuildInvocation {
  /** 核心解析出的构建工具窄端口（工作区没有构建工具时根本不会有它）。 */
  readonly build: JvmBuildPort
  /** 本次调用传给端口成员的上下文。 */
  readonly context: BuildToolContext
}

/**
 * 一次 dev 动作需要的构建调用面：端口 + 上下文 + 现解析的工具链/配置。
 *
 * 工具链与配置单独带出来，是因为 `DevPlan` 还需要 javaPath / JDWP 端口 /
 * JRebel / 策略这些**非构建工具**事实（它们来自 dev 设置，不经端口）。
 */
export interface JvmBuildCall extends JvmBuildInvocation {
  /** 本次动作现解析的工作区工具链（与上下文里的 `toolchain` 同源）。 */
  readonly toolchain: DevToolchain
  /** 本次动作的 dev 配置快照。 */
  readonly settings: DevSettings
}

/**
 * 造一次 dev 动作的构建调用面。
 *
 * `env` 用工具链解析后的**生效环境**（宿主 env + 项目 env + JAVA_HOME / PATH 注入，
 * 与随后 spawn 的进程同一份）；`log` 直接转宿主日志，级别与改前一致。
 * @param host - 核心的通用能力面（工具链 / 配置 / 日志）。
 * @param root - 工作区根。
 * @param build - 核心注入的构建端口。
 * @returns 调用面。
 */
export async function jvmBuildCallOf(
  host: DevRuntimeHost,
  root: string,
  build: JvmBuildPort,
): Promise<JvmBuildCall> {
  const toolchain = await host.toolchain(root)
  const settings = host.settings()
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(toolchain.env ?? {})) {
    if (value !== undefined) env[key] = value
  }
  const context: BuildToolContext = {
    root,
    // 平台显式传入；本实现跑在宿主进程里，宿主平台就是目标平台（与改前一致）。
    platform: process.platform,
    env,
    toolchain: toolchainPortOf(toolchain, settings),
    // dev 的动作没有取消信号：改前的 classpath/编译也不可中途取消。给一个永不
    // abort 的 signal，满足契约形状，不假装支持取消。
    signal: new AbortController().signal,
    log: (level, message) => {
      host.log(level, message)
    },
  }
  return { build, context, toolchain, settings }
}
