/**
 * **保存时的路径校验**（票 02）：用户在设置里填了一个路径，立刻回答"能不能跑、
 * 是哪个版本"。这是用户主动发起的动作，不是检测 —— 不扫盘、不读环境变量、
 * 不猜候选。
 *
 * ## 探什么由 kind 决定
 *
 * - `jdk`：核心拥有的种类 → 看 `<home>/bin/java`（与运行期同一套路径规则），
 *   版本从 `java -version` 读（`versionOfToolchainOutput`）；
 * - 其它 kind：版本读法**完全由注册规格的 `probeVersion` 决定**（票 06 决策 6），
 *   核心不再写死 java / mvn 的正则；没有注册规格时退化成"路径存在即通过"。
 *
 * 判定与运行期的拒绝共用同一套路径规则（{@link toolchainExecutablePaths}），
 * 所以"保存时说能用"和"运行时能跑"不会出现两套结论。
 */
import { execFile } from 'node:child_process'
import type { ToolchainSpec } from '@zhangzhian/dsh-ide-shared/toolchain'
import { toolchainExecutablePaths } from './toolchain-guard.js'

/** 校验结论。 */
export type ToolchainValidation =
  | { readonly ok: true; readonly version?: string }
  | { readonly ok: false; readonly reason: 'toolchain.pathInvalid' | 'toolchain.notRunnable'; readonly detail?: string }

/**
 * 项目级工具链选择（`ide_toolchain_configure`）的严格校验结论。
 *
 * 比 `ToolchainValidation` 多带 kind / path 与可读的失败消息，供 AI 工具直接
 * 展示与重试；校验本身与设置页共用同一套路径规则（存在性 + 版本探测）。
 */
export interface ProjectToolchainValidation {
  readonly ok: boolean
  readonly kind: string
  readonly path: string
  readonly version?: string
  readonly code?: 'invalid-kind' | 'invalid-path' | 'not-found' | 'not-runnable'
  readonly message?: string
  /** 实际探测过的候选可执行文件（失败时帮助用户定位）。 */
  readonly checked?: readonly string[]
}

/** 工具链选择的纯格式校验结论。 */
export type ToolchainSelectionFormat =
  | { readonly ok: true; readonly kind: string; readonly path: string }
  | {
      readonly ok: false
      readonly kind: string
      readonly path: string
      readonly code: 'invalid-kind' | 'invalid-path'
      readonly message: string
    }

/**
 * 校验项目级工具链选择的**格式**（不碰 fs，不跑进程）。
 *
 * 项目配置存的是本机绝对路径：`kind` 必须符合项目配置的 kind id 形状，
 * `path` 必须是绝对路径（POSIX `/…`、Windows 盘符或 UNC），不能含控制字符
 * 或 `..` 段。相对路径 / 裸命令名在这里明确拒绝 —— AI 工具要求可验证的
 * 路径，不把"可能在 PATH 上"当成已经配置。
 * @param kindRaw - 模型给的 kind。
 * @param pathRaw - 模型给的路径。
 * @returns 归一后的 kind/path，或可读格式错误。
 */
export function validateToolchainSelectionFormat(
  kindRaw: unknown,
  pathRaw: unknown,
): ToolchainSelectionFormat {
  const kind = typeof kindRaw === 'string' ? kindRaw.trim() : ''
  const path = typeof pathRaw === 'string' ? pathRaw.trim() : ''
  const kindShown = kind === '' ? String(kindRaw ?? '') : kind
  const pathShown = path === '' ? String(pathRaw ?? '') : path
  if (!/^[a-z][a-zA-Z0-9_-]*$/u.test(kind)) {
    return {
      ok: false,
      kind: kindShown,
      path: pathShown,
      code: 'invalid-kind',
      message:
        `kind must be a lowercase toolchain id such as "jdk", "maven", "gradle" or "node" ` +
        `(project config schema requires /^[a-z][a-zA-Z0-9_-]*$/); got "${kindShown}"`,
    }
  }
  if (path === '') {
    return {
      ok: false,
      kind,
      path: '',
      code: 'invalid-path',
      message: 'path must be a non-empty absolute path to the toolchain installation or executable',
    }
  }
  if (/[\u0000-\u001f\u007f]/u.test(path)) {
    return {
      ok: false,
      kind,
      path: pathShown,
      code: 'invalid-path',
      message: 'path must not contain control characters or line breaks',
    }
  }
  if (path.replaceAll('\\', '/').split('/').includes('..')) {
    return {
      ok: false,
      kind,
      path: pathShown,
      code: 'invalid-path',
      message: 'path must not contain ".." segments',
    }
  }
  if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\[^\\/])/u.test(path)) {
    return {
      ok: false,
      kind,
      path: pathShown,
      code: 'invalid-path',
      message: `path must be an absolute path to the toolchain installation or executable; got "${pathShown}"`,
    }
  }
  return { ok: true, kind, path }
}

/**
 * 校验一个**项目级**工具链选择：格式、存在性、可执行入口与版本。
 *
 * 与设置页的 {@link validateToolchainPath} 相比更严格：
 * - 路径必须存在**可执行的入口**（JDK 看 `bin/java`，Maven 看 `bin/mvn`，
 *   Gradle 看 `bin/gradle` 或项目 wrapper，Node 看可执行文件或 `<dir>/bin/node`；
 *   插件 kind 用规格自己的 `normalizePath`，没有规格的 kind 要求路径本身存在）；
 * - 目录本身存在不再等于"可用"（例如一个空的 `/opt/gradle` 目录会失败）。
 *
 * 纯注入依赖（fs 探测 / run 注入点），单测不需要真实执行工具。
 * @param input - kind、路径、平台、工作区根、存在性探测、规格与取消信号。
 * @returns 校验结论。
 */
export async function validateProjectToolchainPath(input: {
  readonly kind: string
  readonly path: string
  readonly platform: string
  readonly root: string
  readonly exists: (absolutePath: string) => Promise<boolean>
  /**
   * 这个绝对路径是不是普通文件（用来区分"安装目录叫 gradle"与"可执行文件叫
   * gradle"）。省略时对没有 `bin/` 段的裸命令名路径按目录处理（更严格）。
   */
  readonly isFile?: ((absolutePath: string) => Promise<boolean>) | undefined
  readonly spec?: Pick<ToolchainSpec, 'probeVersion' | 'normalizePath'> | undefined
  readonly signal?: AbortSignal | undefined
  readonly run?: ToolchainVersionRun | undefined
}): Promise<ProjectToolchainValidation> {
  const format = validateToolchainSelectionFormat(input.kind, input.path)
  if (!format.ok) {
    return {
      ok: false,
      kind: format.kind,
      path: format.path,
      code: format.code,
      message: format.message,
    }
  }
  const { kind, path } = format
  const existsAt = async (target: string): Promise<boolean> => {
    try {
      return await input.exists(target)
    } catch {
      return false
    }
  }
  const isFileAt = async (target: string): Promise<boolean> => {
    if (input.isFile === undefined) return false
    try {
      return await input.isFile(target)
    } catch {
      return false
    }
  }

  let candidates: string[]
  if (kind === 'jdk') {
    // JDK 的 `<home>/bin/java` 规则与运行期拒绝共用（目录 / bin / bin/java 三种写法都认）。
    candidates = [...toolchainExecutablePaths('jdk', path, input.platform, input.root)]
  } else if (kind === 'maven' || kind === 'gradle') {
    /*
     * 安装目录本身存在不算可用：目录必须真的带 `bin/mvn`（或 `bin/gradle`），
     * 直接指向可执行文件 / wrapper 时才检查该文件。与 `toolchainExecutablePaths`
     * 的宽松规则不同，这里不把"目录存在"当作"工具链存在"。
     */
    const trimmed = path.replace(/[/\\]+$/u, '')
    const base = trimmed.split(/[/\\]/u).pop()?.toLowerCase() ?? ''
    const sep = input.platform === 'win32' ? '\\' : '/'
    if (kind === 'maven') {
      const directShape =
        base === 'mvnw' ||
        base === 'mvnw.cmd' ||
        base === 'mvn.cmd' ||
        base === 'mvn.bat' ||
        base === 'mvn.exe' ||
        /[/\\]bin[/\\][^/\\]+$/u.test(trimmed)
      candidates = directShape
        ? [trimmed]
        : base === 'mvn' && (await isFileAt(trimmed))
          ? [trimmed]
          : base === 'bin'
            ? [`${trimmed}${sep}mvn`, `${trimmed}${sep}mvn.cmd`]
            : [`${trimmed}${sep}bin${sep}mvn`, `${trimmed}${sep}bin${sep}mvn.cmd`]
    } else {
      const directShape =
        base === 'gradlew' ||
        base === 'gradlew.bat' ||
        base === 'gradlew.cmd' ||
        base === 'gradle.bat' ||
        base === 'gradle.cmd' ||
        base === 'gradle.exe' ||
        /[/\\]bin[/\\][^/\\]+$/u.test(trimmed)
      candidates = directShape
        ? [trimmed]
        : base === 'gradle' && (await isFileAt(trimmed))
          ? [trimmed]
          : base === 'bin'
            ? [`${trimmed}${sep}gradle`, `${trimmed}${sep}gradle.bat`]
            : [`${trimmed}${sep}bin${sep}gradle`, `${trimmed}${sep}bin${sep}gradle.bat`]
    }
  } else if (kind === 'node') {
    const trimmed = path.replace(/[/\\]+$/u, '')
    const base = trimmed.split(/[/\\]/u).pop()?.toLowerCase() ?? ''
    if (
      (base === 'node' || base === 'node.exe') &&
      (/[/\\]bin[/\\]node(?:\.exe)?$/u.test(trimmed) || (await isFileAt(trimmed)))
    ) {
      candidates = [trimmed]
    } else {
      const sep = input.platform === 'win32' ? '\\' : '/'
      candidates = [
        `${trimmed}${sep}bin${sep}node`,
        `${trimmed}${sep}bin${sep}node.exe`,
        `${trimmed}${sep}node`,
        `${trimmed}${sep}node.exe`,
      ]
    }
  } else if (input.spec !== undefined) {
    const normalized = input.spec.normalizePath(path, input.platform).trim()
    candidates = [normalized === '' ? path : normalized]
  } else {
    candidates = [path]
  }

  let found: string | undefined
  for (const candidate of candidates) {
    if (await existsAt(candidate)) {
      found = candidate
      break
    }
  }
  if (found === undefined) {
    return {
      ok: false,
      kind,
      path,
      code: 'not-found',
      checked: candidates,
      message: `no ${kind} executable was found at ${path} (checked: ${candidates.join(', ')})`,
    }
  }

  // 存在性已确认；复用运行期校验拿版本 / 判 notRunnable（同一套规则）。
  const validation = await validateToolchainPath({
    kind,
    // 传命中的可执行入口：既能处理用户给的是安装目录 / bin 目录，也避免把
    // 再到"目录存在"的宽松分支里走一遍。
    path: found,
    platform: input.platform,
    root: input.root,
    exists: input.exists,
    ...(input.spec === undefined ? {} : { spec: input.spec }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.run === undefined ? {} : { run: input.run }),
  })
  if (!validation.ok) {
    if (validation.reason === 'toolchain.notRunnable') {
      const detail = validation.detail === undefined ? '' : ` (${validation.detail})`
      return {
        ok: false,
        kind,
        path,
        code: 'not-runnable',
        checked: candidates,
        message: `${kind} at ${path} was found but could not be run${detail}`,
      }
    }
    return {
      ok: false,
      kind,
      path,
      code: 'not-found',
      checked: candidates,
      message: `no usable ${kind} executable was found at ${path} (checked: ${candidates.join(', ')})`,
    }
  }
  return {
    ok: true,
    kind,
    path,
    ...(validation.version === undefined ? {} : { version: validation.version }),
  }
}

/** 跑一条命令读版本的注入点（单测给假实现；生产走 `execFile`）。 */
export type ToolchainVersionRun = (
  argv: readonly string[],
  signal: AbortSignal,
) => Promise<{ readonly code: number | null; readonly out: string; readonly err: string } | undefined>

/**
 * 从 `java -version` 的输出里抠版本号。
 *
 * `java -version` 把版本打到 stderr（`openjdk version "21.0.4" 2024-07-16`）。
 * 其它工具链的版本读法属于规格自己的 `probeVersion`，核心不再按工具写正则。
 * @param output - 合并后的输出文本。
 * @returns 版本串；读不出来 undefined。
 */
export function versionOfToolchainOutput(output: string): string | undefined {
  const java = /version\s+"([^"]+)"/u.exec(output)
  if (java !== null) return java[1]
  return undefined
}

/**
 * 生产用的 `run`：跑一次命令并按信号取消。
 * @param argv - 命令与参数。
 * @param signal - 取消信号。
 * @returns 合并输出；跑不起来时 undefined。
 */
async function execFileRun(
  argv: readonly string[],
  signal: AbortSignal,
): Promise<{ readonly code: number | null; readonly out: string; readonly err: string } | undefined> {
  const [executable, ...args] = argv
  if (executable === undefined) return undefined
  return await new Promise((resolve) => {
    execFile(executable, [...args], { timeout: 10_000, signal, windowsHide: true }, (error, stdout, stderr) => {
      const text = `${stdout ?? ''}${stderr ?? ''}`
      if (text.trim() !== '') {
        resolve({ code: error === null ? 0 : 1, out: stdout ?? '', err: stderr ?? '' })
        return
      }
      resolve(error === null ? { code: 0, out: '', err: '' } : undefined)
    })
  })
}

/**
 * 校验一个工具链路径。
 *
 * - 路径上找不到可执行文件 → `pathInvalid`（用户可以改）；
 * - 有可执行文件但跑不起来 / 读不出版本（JDK）→ `notRunnable`（带一句原始输出）；
 * - 裸命令名（`mvn`）无法在无 PATH 的前提下验证 → 视为通过、不给版本。
 * @param input - kind、路径、平台、工作区根、存在性探测、可选规格与取消信号。
 * @returns 结论。
 */
export async function validateToolchainPath(input: {
  readonly kind: string
  readonly path: string
  readonly platform: string
  readonly root: string
  readonly exists: (absolutePath: string) => Promise<boolean>
  /**
   * 注册的工具链规格（版本读法 + 路径归一化）。
   *
   * 省略 = 这个 kind 没有插件声明（JDK 由核心自己认；其它 kind 退化成
   * "路径存在即通过"）。
   */
  readonly spec?: Pick<ToolchainSpec, 'probeVersion' | 'normalizePath'> | undefined
  readonly signal?: AbortSignal | undefined
  /** 读版本的执行器（省略 = `execFile`）。 */
  readonly run?: ToolchainVersionRun | undefined
}): Promise<ToolchainValidation> {
  const raw = input.path.trim()
  if (raw === '') return { ok: false, reason: 'toolchain.pathInvalid' }
  const run = input.run ?? execFileRun
  const signal = input.signal ?? new AbortController().signal

  if (input.kind !== 'jdk' && input.kind !== 'maven') {
    /*
     * 其它 kind：探什么完全由规格决定。没有规格 = 只判"这个路径在不在"，因为
     * 核心不认识它的可执行文件叫什么。
     */
    const normalized = input.spec?.normalizePath(raw, input.platform) ?? raw
    const candidate = normalized.trim() === '' ? raw : normalized
    const found = (await input.exists(candidate)) || (candidate !== raw && (await input.exists(raw)))
    if (!found) return { ok: false, reason: 'toolchain.pathInvalid' }
    const version = await probeVersionOf(input.spec, candidate)
    return version === undefined ? { ok: true } : { ok: true, version }
  }

  const targets = toolchainExecutablePaths(input.kind, raw, input.platform, input.root)
  // 裸命令名（`mvn`）无法在无 PATH 的前提下验证：按用户声明算通过、不给版本。
  if (targets.length === 0) return { ok: true }
  let executable: string | undefined
  for (const target of targets) {
    if (await input.exists(target)) {
      executable = target
      break
    }
  }
  if (executable === undefined) return { ok: false, reason: 'toolchain.pathInvalid' }

  if (input.kind === 'maven') {
    // Maven 的版本读法在规格里（`probeVersion` 自己拼 `bin/mvn -v`）。
    const version = await probeVersionOf(input.spec, executable)
    return version === undefined ? { ok: true } : { ok: true, version }
  }

  const result = await run([executable, '-version'], signal)
  if (result === undefined) return { ok: false, reason: 'toolchain.notRunnable' }
  const output = `${result.out}${result.err}`
  const version = versionOfToolchainOutput(output)
  if (version === undefined) {
    const detail = output.trim().split('\n')[0]
    return { ok: false, reason: 'toolchain.notRunnable', ...(detail === undefined || detail === '' ? {} : { detail }) }
  }
  return { ok: true, version }
}

/**
 * 用规格读版本（任何失败都只丢版本，不把"读不出版本"说成"跑不起来"）。
 * @param spec - 工具链规格。
 * @param executable - 要读版本的路径。
 * @returns 版本；没有规格 / 读不出来 undefined。
 */
async function probeVersionOf(
  spec: Pick<ToolchainSpec, 'probeVersion'> | undefined,
  executable: string,
): Promise<string | undefined> {
  if (spec === undefined) return undefined
  try {
    return await spec.probeVersion(executable)
  } catch {
    return undefined
  }
}
