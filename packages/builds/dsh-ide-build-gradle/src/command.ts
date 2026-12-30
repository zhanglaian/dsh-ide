/**
 * Gradle 可执行文件的**统一解析**（构建工具 / 运行贡献 / 目标发现共用）。
 *
 * 为什么单独一层：命令从哪来必须三处同源。工具链窄端口（核心按工作区给）优先；
 * 没有端口时退回工作区事实（`gradlew` / `gradlew.bat`），最后才是 PATH 上的
 * `gradle`。目标发现拿不到平台，所以两种 wrapper 都探测。
 */
import { existsAsFile, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { ToolchainPort } from './contracts.js'

/** 工具链种类（与 `toolchain/spec.ts` 的 `kind` 一致）。 */
export const GRADLE_TOOLCHAIN_KIND = 'gradle'

/** 解析命令需要的事实（全部显式传入，不读进程环境）。 */
export interface GradleCommandInput {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 宿主平台；省略 = 两种 wrapper 都探测（目标发现不知道平台）。 */
  readonly platform?: string | undefined
  readonly fs: FsLike<unknown> | undefined
  /** 核心注入的工具链窄端口；拿不到时退回 wrapper / PATH。 */
  readonly toolchain?: Pick<ToolchainPort, 'resolve'> | undefined
}

/** 当前平台要看的工作区 wrapper（按优先级）。 */
function wrappersOf(platform: string | undefined): readonly { readonly file: string; readonly argv0: string }[] {
  if (platform === 'win32') return [{ file: 'gradlew.bat', argv0: 'gradlew.bat' }]
  if (platform !== undefined) return [{ file: 'gradlew', argv0: './gradlew' }]
  return [
    { file: 'gradlew', argv0: './gradlew' },
    { file: 'gradlew.bat', argv0: 'gradlew.bat' },
  ]
}

/**
 * 解析这个工作区该用的 Gradle 命令。
 * @param input - 工作区根 / 平台 / fs / 工具链端口。
 * @returns 可执行文件路径、wrapper argv0，或 PATH 上的 `gradle`。
 */
export async function resolveGradleCommand(input: GradleCommandInput): Promise<string> {
  if (input.toolchain !== undefined) {
    try {
      const resolved = await input.toolchain.resolve(GRADLE_TOOLCHAIN_KIND)
      const candidate = resolved?.path.trim() ?? ''
      if (candidate !== '') return candidate
    } catch {
      // 端口解析失败（项目配置坏了 / 规格没注册）不拖垮命令：退回工作区事实。
    }
  }
  const fs = input.fs
  if (fs !== undefined) {
    for (const wrapper of wrappersOf(input.platform)) {
      if (await existsAsFile(fs, input.root, wrapper.file)) return wrapper.argv0
    }
  }
  return 'gradle'
}

/**
 * Gradle 可执行文件的**可复制展示形式**（run-failure-and-diagnostics 票 03）。
 *
 * 用户要能照着控制台里的命令块复制回去自己跑：工作区的 `gradlew` wrapper 是
 * 可复制入口（`./gradlew`），工具链却可能把它解析成 `/w/gradlew`、甚至解析到
 * `~/.gradle/wrapper/dists/…/bin/gradle` 这种缓存绝对路径 —— 那种路径换台机器
 * 就没了，不该出现在「复制命令」里。规则：
 *
 * - 结尾是 `gradlew` / `gradlew.bat`：归一成 `./gradlew` / `./gradlew.bat`；
 * - wrapper 缓存里的 `gradle` / `gradle.bat`（`…/wrapper/dists/…`）：同样归一成
 *   工作区 wrapper 形式（wrapper 就是用户实际该敲的那个命令）；
 * - 其余（PATH 上的 `gradle`、用户配置的全局可执行文件）：原样返回 —— 那是
 *   真能复制的命令。
 *
 * @param command - 实际 argv[0]。
 * @returns 展示 / 可复制形式。
 */
export function displayGradleCommand(command: string): string {
  const normalized = command.replaceAll('\\', '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (base === 'gradlew') return './gradlew'
  if (base === 'gradlew.bat') return './gradlew.bat'
  if ((base === 'gradle' || base === 'gradle.bat') && /(^|\/)wrapper\/dists(\/|$)/u.test(normalized)) {
    return base === 'gradle.bat' ? './gradlew.bat' : './gradlew'
  }
  return command
}

/**
 * 一条 Gradle 命令的展示 argv（argv[0] 换成可复制形式，参数原样）。
 * @param argv - 实际 argv。
 * @returns 展示 argv（新数组）。
 */
export function displayGradleArgv(argv: readonly string[]): string[] {
  const [command, ...args] = argv
  if (command === undefined) return [...argv]
  return [displayGradleCommand(command), ...args]
}
