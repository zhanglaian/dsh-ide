/**
 * **debugpy 探测**（票 06 / 票 10）。
 *
 * 只回答两件事：这个解释器上有没有 debugpy、解释器自身的 `major.minor`（托管目录
 * 按它分）。探测必须是**同步**的：`DebugAdapterDefinition.resolveAdapter` /
 * `inspect` 在标准里同步返回（核心直接读返回值，没有 await），而「有没有 debugpy」
 * 只有问解释器自己才知道 —— 生产探测用 `spawnSync(python, ['-c', 固定脚本])`，
 * 参数数组、不经 shell，解释器路径只作为 argv[0]。单测注入假 probe，不 spawn 任何
 * 进程。
 *
 * 为什么探测脚本先打印解释器版本：托管目录是 `<major.minor>` 分的，explain
 * "debugpy 缺失"时也得知道该往哪个目录装。放在 debugpy import **之前**，缺失
 * （进程以非 0 退出）时 stdout 里仍然有版本。
 */
import { spawnSync } from 'node:child_process'

/** 探测结果：可用时带版本；缺失时带可读原因；解释器版本用于定位托管目录。 */
export interface DebugpyProbeResult {
  readonly available: boolean
  /** debugpy 的版本（可用时）。 */
  readonly version?: string
  /** 解释器自身的 `major.minor`（探不到时省略；托管目录按它分）。 */
  readonly pythonVersion?: string
  /** 给人看的一句话（不把 python 的原始输出直接倒给用户）。 */
  readonly reason?: string
}

/** 同步探测一个解释器上有没有 debugpy（单测注入假实现）。 */
export type DebugpyProbe = (python: string) => DebugpyProbeResult

/**
 * 生产探测脚本：固定不变，不拼接任何用户输入。
 *
 * 先打解释器 `major.minor`，再 import debugpy 并打它的版本；debugpy 缺失时
 * stdout 仍有第一行（Python 退出时会 flush 标准流）。
 */
const DEBUGPY_PROBE_SCRIPT =
  'import sys; print("%d.%d" % sys.version_info[:2]); import debugpy; print(debugpy.__version__)'

/**
 * 从探测输出里取解释器的 `major.minor`（找第一行形如 `3.9` 的内容）。
 * @param stdout - 探测脚本的标准输出。
 * @returns `major.minor`；找不到时 undefined。
 */
function pythonVersionOf(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^(\d+)\.(\d+)$/u.exec(line.trim())
    if (match !== null) return `${match[1]}.${match[2]}`
  }
  return undefined
}

/**
 * 从探测输出里取 debugpy 版本（解释器版本行的下一行）。
 * @param stdout - 探测脚本的标准输出。
 * @returns 版本；没有时 undefined。
 */
function debugpyVersionOf(stdout: string): string | undefined {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const index = lines.findIndex((line) => /^\d+\.\d+$/u.test(line))
  if (index === -1) return lines[0]?.split(/\s+/u)[0]
  return lines[index + 1]?.split(/\s+/u)[0]
}

/**
 * 生产 debugpy 探测（同步；解释器固定用 `-c` 跑一段常量脚本）。
 * @param python - 解释器路径 / 裸命令。
 * @returns 可用（含版本）或缺失（含原因），两者都尽量带上解释器版本。
 */
export function probeDebugpy(python: string): DebugpyProbeResult {
  try {
    const result = spawnSync(python, ['-c', DEBUGPY_PROBE_SCRIPT], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    })
    const stdout = result.stdout ?? ''
    const pythonVersion = pythonVersionOf(stdout)
    const versionField = pythonVersion === undefined ? {} : { pythonVersion }
    if (result.error !== undefined) {
      return {
        available: false,
        ...versionField,
        reason: `could not run ${python} to check debugpy (${result.error.message})`,
      }
    }
    if (result.status !== 0) {
      return { available: false, ...versionField, reason: `debugpy is not installed for ${python}` }
    }
    const version = debugpyVersionOf(stdout)
    return {
      available: true,
      ...versionField,
      ...(version === undefined || version === '' ? {} : { version }),
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return { available: false, reason: `could not run ${python} to check debugpy (${message})` }
  }
}
