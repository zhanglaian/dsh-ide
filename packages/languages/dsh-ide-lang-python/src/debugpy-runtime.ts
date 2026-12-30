/**
 * **托管 debugpy（零安装 Python 调试）**（票 10）。
 *
 * 第一次在 Python 上点「调试」时不该要求用户知道 pip。这里把 debugpy 装进宿主
 * 自己的目录，再用 `PYTHONPATH` 注入给**项目解释器**：
 *
 * - 只用 `python -m pip install --target <托管目录>`：产出一个可注入的库目录，
 *   不建第二套解释器，不写用户 site-packages，不改项目依赖清单；
 * - 托管目录按解释器 `major.minor` 分（`<home>/.dsh/dshIDE/python-debug/<major.minor>`）：
 *   debugpy 的轮子与解释器 ABI 绑定，3.9 和 3.11 不能共用一份；
 * - 版本用范围 `debugpy>=1.8,<2` 而不是精确 pin：新版 debugpy 要求 Python ≥ 3.10，
 *   精确 pin 会在旧解释器上装不上。
 *
 * ## 探测顺序（`ensure`）
 *
 * 1. 解释器自己 `import debugpy` 成功 → 直接用（不注入、不安装）；
 * 2. 托管目录已有 `debugpy/` → 注入；
 * 3. 允许自动安装（默认）→ 装到托管目录 → 注入；
 * 4. 否则 → `missing`（可读原因 + 可复制命令 + 是否尝试过自动安装）。
 *
 * `inspect` 只读：不建目录、不跑 pip，只回答「解释器自带 / 托管可用 / 缺失 + 命令」。
 * `DSH_PYTHON_DEBUG_INSTALL=manual` 关掉自动安装（用户想自己管）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import { homeDir } from './language-service/support.js'
import { probeDebugpy, type DebugpyProbe } from './debugpy-probe.js'

/**
 * 托管 debugpy 根（相对用户主目录；按解释器 minor 再分一层）。
 *
 * 保留这个导出名给既有调用方/展示用；真正的落盘路径由 `managedDebugpyDirOf`
 * 经 shared 的 `ideHomeDirOf` 计算，因此 `DSH_IDE_HOME` 覆盖同样生效。
 */
export const MANAGED_DEBUGPY_DIR = '.dsh/dshIDE/python-debug'

/** 安装的版本范围（范围而不是精确 pin：旧解释器要能退到旧版 debugpy）。 */
export const DEBUGPY_VERSION_RANGE = 'debugpy>=1.8,<2'

/** 安装的超时（打包 / 下载 / 解压；首次可能慢，但必须有上限）。 */
export const DEBUGPY_INSTALL_TIMEOUT_MS = 120_000

/** pip 输出只保留尾巴（日志与失败原因都不该倒一屏）。 */
const PIP_OUTPUT_LIMIT = 65_536
const PIP_TAIL_LIMIT = 512

/** 托管目录的文件系统端口（单测注入内存实现）。 */
export interface DebugpyInstallFs {
  readonly exists: (path: string) => boolean
  /** 递归创建目录（已存在时不报错）。 */
  readonly mkdir: (path: string) => void
}

/** 一条子进程的结果（`code` 为 null = 没跑完 / 起不来 / 超时）。 */
export interface DebugpyCommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
}

/** 跑一条安装命令（单测注入假 runner；生产是 async spawn，不阻塞宿主）。 */
export type DebugpyRunner = (argv: readonly string[]) => Promise<DebugpyCommandResult>

/** 安装日志面：开始 / 结束各一行，失败带 pip 输出的尾巴。 */
export interface DebugpyInstallLog {
  info(message: string): void
  warn(message: string): void
}

/** 造安装器需要的可选依赖（生产默认值见字段注释）。 */
export interface DebugpyInstallerOptions {
  /** 同步探测；缺省 = {@link probeDebugpy}（真 spawn 解释器）。 */
  readonly probe?: DebugpyProbe | undefined
  /** 安装命令执行器；缺省 = async spawn 真 pip。 */
  readonly run?: DebugpyRunner | undefined
  /** 托管目录的文件系统；缺省 = Node fs。 */
  readonly fs?: DebugpyInstallFs | undefined
  /** 用户主目录；缺省 = 本包 `homeDir()`。 */
  readonly home?: (() => string) | undefined
  /** 是否允许自动安装；缺省读 `DSH_PYTHON_DEBUG_INSTALL`（`manual` = 关闭）。 */
  readonly autoInstall?: (() => boolean) | undefined
  /** 宿主日志；缺省静默（生产入口 `index.ts` 注入）。 */
  readonly log?: DebugpyInstallLog | undefined
}

/**
 * 一次 debugpy 可用性解析（`inspect` 与 `ensure` 同一形状）。
 *
 * - `interpreter`：解释器自己就有，原样用，不注入；
 * - `managed`：用宿主托管目录里的副本，调用方把 `site` 前置进 `PYTHONPATH`；
 * - `missing`：不可用；`reason` 给人看、`command` 给用户复制、`attempted` 说明自动
 *   安装是否真的跑过（区分「装失败」与「被策略关掉」）。
 */
export type DebugpyResolution =
  | {
      readonly kind: 'interpreter'
      readonly version?: string
    }
  | {
      readonly kind: 'managed'
      readonly site: string
    }
  | {
      readonly kind: 'missing'
      readonly reason: string
      readonly command: string
      readonly attempted: boolean
    }

/** 托管 debugpy 的定位 / 安装面（`inspect` 只读，`ensure` 可能安装）。 */
export interface DebugpyInstaller {
  /** 同步只读探测：解释器自带 / 托管可用 / 缺失 + 命令。 */
  readonly inspect: (python: string) => DebugpyResolution
  /** 保证可用（`inspect` 之后可能自动安装）；只在 debug 启动路径调用。 */
  readonly ensure: (python: string) => Promise<DebugpyResolution>
}

/** 归一成 `major.minor`（`3.9.6` → `3.9`）；非法版本返回 undefined。 */
function majorMinorOf(version: string | undefined): string | undefined {
  if (version === undefined) return undefined
  const match = /^(\d+)\.(\d+)/u.exec(version.trim())
  return match === null ? undefined : `${match[1]}.${match[2]}`
}

/**
 * 托管目录：`<home>/.dsh/dshIDE/python-debug/<major.minor>`。
 * @param home - 用户主目录。
 * @param pythonVersion - 解释器版本（探不到时 undefined）。
 * @returns 绝对路径；主目录或版本缺失时 undefined（不产生 `/.dsh/...` 这种根候选）。
 */
export function managedDebugpyDirOf(home: string, pythonVersion: string | undefined): string | undefined {
  const userHome = home.trim().replace(/[/\\]+$/u, '')
  const version = majorMinorOf(pythonVersion)
  if (userHome === '' || version === undefined) return undefined
  return join(ideHomeDirOf(userHome), 'python-debug', version)
}

/**
 * 安装一条 debugpy 的 argv（不经 shell；解释器路径只作为 argv[0]）。
 * @param python - 解释器路径 / 裸命令。
 * @param target - 托管目录（`--target`）。
 * @returns 交给解释器的参数数组。
 */
export function debugpyInstallArgv(python: string, target: string): readonly string[] {
  return [
    python,
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--target',
    target,
    '--upgrade',
    DEBUGPY_VERSION_RANGE,
  ]
}

/** 路径有空白 / 引号时加双引号（可复制的命令行用）。 */
function quotedPart(value: string): string {
  const trimmed = value.trim()
  return /[\s"]/u.test(trimmed) ? `"${trimmed.replaceAll('"', '\\"')}"` : trimmed
}

/**
 * 把安装 argv 写成一条用户能直接复制的命令。
 * @param python - 解释器路径 / 裸命令。
 * @param target - 托管目录；省略时不给 `--target`（只在探不到解释器版本时）。
 * @returns 完整命令。
 */
export function debugpyInstallCommand(python: string, target?: string): string {
  const command = python.trim() === '' ? 'python' : python.trim()
  const parts = [quotedPart(command), '-m', 'pip', 'install', '--disable-pip-version-check']
  if (target !== undefined && target.trim() !== '') parts.push('--target', quotedPart(target))
  parts.push('--upgrade', `"${DEBUGPY_VERSION_RANGE}"`)
  return parts.join(' ')
}

/**
 * 自动安装是否允许：只有显式 `DSH_PYTHON_DEBUG_INSTALL=manual` 关掉。
 * @param value - 环境变量原始值。
 * @returns 允许 = true。
 */
export function autoInstallAllowedOf(value: string | undefined): boolean {
  return value?.trim().toLowerCase() !== 'manual'
}

/** 生产文件系统（Node fs）。 */
const NODE_FS: DebugpyInstallFs = {
  exists: (path) => existsSync(path),
  mkdir: (path) => {
    mkdirSync(path, { recursive: true })
  },
}

/** 缺省日志面（没注入 logger 时静默）。 */
const QUIET_LOG: DebugpyInstallLog = {
  info() {},
  warn() {},
}

/** 只保留输出尾巴（pip 可能刷很多进度行）。 */
function tailAppend(current: string, chunk: string): string {
  const next = current + chunk
  return next.length <= PIP_OUTPUT_LIMIT ? next : next.slice(next.length - PIP_OUTPUT_LIMIT)
}

/** 失败原因里只带一小段尾巴（可读性 + 不把原始输出倒给用户）。 */
function outputTailOf(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= PIP_TAIL_LIMIT ? trimmed : `…${trimmed.slice(trimmed.length - PIP_TAIL_LIMIT)}`
}

/**
 * 生产安装执行器：async spawn（不阻塞宿主事件循环），有超时，输出只留尾巴。
 * @param argv - `debugpyInstallArgv` 的结果。
 * @returns 退出码与输出（超时 / 起不来时 code 为 null）。
 */
function runDebugpyInstall(argv: readonly string[]): Promise<DebugpyCommandResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(argv[0] ?? '', argv.slice(1), {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      resolve({ code: null, out: '', err: message })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    /**
     * 收口一次（error / close / 超时谁先到算谁）。
     * @param code - 退出码。
     */
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, out, err })
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(null)
    }, DEBUGPY_INSTALL_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      out = tailAppend(out, chunk)
    })
    child.stderr?.on('data', (chunk: string) => {
      err = tailAppend(err, chunk)
    })
    child.on('error', (cause) => {
      err = tailAppend(err, cause.message)
      finish(null)
    })
    child.on('close', (code) => {
      finish(code)
    })
  })
}

/**
 * 造托管 debugpy 的定位 / 安装器。
 * @param options - 探测 / runner / fs / 主目录 / 策略 / 日志（单测注入）。
 * @returns `inspect`（只读）与 `ensure`（可能安装）。
 */
export function createDebugpyInstaller(options: DebugpyInstallerOptions = {}): DebugpyInstaller {
  const probe = options.probe ?? probeDebugpy
  const run = options.run ?? runDebugpyInstall
  const fs = options.fs ?? NODE_FS
  const home = options.home ?? homeDir
  const autoInstall = options.autoInstall ?? (() => autoInstallAllowedOf(process.env.DSH_PYTHON_DEBUG_INSTALL))
  const log = options.log ?? QUIET_LOG

  const targetOf = (pythonVersion: string | undefined): string | undefined =>
    managedDebugpyDirOf(home(), pythonVersion)

  /** 托管目录里已有 debugpy 包。 */
  const managedInstalled = (target: string | undefined): target is string =>
    target !== undefined && fs.exists(`${target}/debugpy`)

  const missing = (
    python: string,
    target: string | undefined,
    input: { readonly reason: string; readonly attempted: boolean },
  ): DebugpyResolution => ({
    kind: 'missing',
    reason: input.reason,
    command: debugpyInstallCommand(python, target),
    attempted: input.attempted,
  })

  const inspect = (python: string): DebugpyResolution => {
    const probed = probe(python)
    if (probed.available) {
      return probed.version === undefined
        ? { kind: 'interpreter' }
        : { kind: 'interpreter', version: probed.version }
    }
    const target = targetOf(probed.pythonVersion)
    if (managedInstalled(target)) return { kind: 'managed', site: target }
    return missing(python, target, {
      reason: probed.reason ?? `debugpy is not installed for ${python}`,
      attempted: false,
    })
  }

  const ensure = async (python: string): Promise<DebugpyResolution> => {
    const probed = probe(python)
    if (probed.available) {
      return probed.version === undefined
        ? { kind: 'interpreter' }
        : { kind: 'interpreter', version: probed.version }
    }
    const target = targetOf(probed.pythonVersion)
    if (managedInstalled(target)) return { kind: 'managed', site: target }
    if (target === undefined) {
      return missing(python, undefined, {
        reason:
          probed.reason ??
          `could not determine the Python version of ${python}; debugpy cannot be installed automatically`,
        attempted: false,
      })
    }
    if (!autoInstall()) {
      return missing(python, target, {
        reason:
          `${probed.reason ?? `debugpy is not installed for ${python}`}; ` +
          'automatic installation is disabled by DSH_PYTHON_DEBUG_INSTALL=manual',
        attempted: false,
      })
    }

    const started = Date.now()
    log.info(`python debug: installing ${DEBUGPY_VERSION_RANGE} for ${python} into ${target}`)
    try {
      fs.mkdir(target)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      log.warn(`python debug: could not create ${target} for ${python}: ${message}`)
      return missing(python, target, {
        reason: `could not create the managed debugpy directory ${target} (${message})`,
        attempted: false,
      })
    }
    const result = await run(debugpyInstallArgv(python, target))
    const elapsedMs = Date.now() - started
    if (result.code === 0 && fs.exists(`${target}/debugpy`)) {
      log.info(`python debug: installed debugpy for ${python} into ${target} in ${elapsedMs}ms`)
      return { kind: 'managed', site: target }
    }
    if (result.code === 0) {
      log.warn(
        `python debug: pip reported success but ${target}/debugpy is missing for ${python} (${elapsedMs}ms)`,
      )
      return missing(python, target, {
        reason: `pip finished successfully but debugpy is not present in ${target}`,
        attempted: true,
      })
    }
    const tail = outputTailOf(result.err.trim() === '' ? result.out : result.err)
    log.warn(
      `python debug: debugpy install failed for ${python} (exit ${String(result.code)}) in ${elapsedMs}ms: ` +
        (tail === '' ? '(no output)' : tail),
    )
    return missing(python, target, {
      reason:
        `debugpy could not be installed for ${python} (pip exited with code ${String(result.code)})` +
        (tail === '' ? '' : `: ${tail}`),
      attempted: true,
    })
  }

  return { inspect, ensure }
}
