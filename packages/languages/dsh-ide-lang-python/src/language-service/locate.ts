/**
 * **pyright 的定位、版本、项目事实与解释器发现**（票 07；ADR-0032）。
 *
 * 这一层只做纯 fs / 纯 env 的**只读**探测（fs 注入，便于单测），不做进程/协议
 * （那是核心的通用管理器）。回答四个问题，每个都带**来源**（配置页/状态里要
 * 显示"当前生效来源"）：
 *
 * 1. `pyright-langserver` 在哪：**自动模式只认全局安装根**（托管新布局
 *    `<根>/python/<version>/` + 只读旧布局）；项目 `node_modules` / 项目 venv /
 *    PATH 不是候选（执行项目里的服务 = 执行项目内容，spec §5.1）。**手动模式只认
 *    配置路径**（`python.server.path`，回退既有 `python.path`），原样使用、不校验；
 *    解释器形状的路径仍被拒绝（那是工具链字段，不是服务本体）。
 * 2. 服务版本（读 package.json，不 spawn `--version`）；
 * 3. 用哪个 Python 解释器/venv —— `discover` 产物（全方案唯一读用户环境的例外，
 *    spec §5.3）：项目 `.venv`（项目内容例外 → `project`）→ `VIRTUAL_ENV` /
 *    `CONDA_PREFIX` → PATH（→ `discovered`）→ 没有（不判失败）；手动模式原样用
 *    用户路径（`configured`，不校验）。
 * 4. 项目有没有 `pyrightconfig.json` / `pyproject.toml [tool.pyright]`（pyright
 *    自己会读它们；适配器只如实报告，不重复解析成第二套配置）。
 *
 * ## 解释器/venv 为什么从 env 派生（同源，不是第二套解析）
 *
 * 0.6 的解释器解析在 `src/toolchain.ts`（`ToolchainSpec.resolve`）：项目配置 →
 * 全局设置 → 设置 venv。核心在每次动作时组装 `ToolchainResolveContext` 调用这个
 * 规格，并把 `spec.envOf(resolved)` 叠加进**工作区环境**
 * （`runs.workspaceEnvironment()`，运行/终端/语言服务共用同一份）。语言服务管理器
 * 把这份合并 env 交给适配器的 `resolveServer(context)` —— 所以 `context.env` 里
 * 已经带着 0.6 解析结果的两个指纹：
 *
 * - `PATH` 的最前面被 `envOf` 前置了解释器所在目录（`<venv>/bin` 这类）；
 * - 解释器在虚拟环境里时，`envOf` 还导出了 `VIRTUAL_ENV`。
 *
 * 本模块因此**只读这份 env** 推导解释器（PATH 顺序优先 —— 它才是"这一次解析的
 * 结果"；`VIRTUAL_ENV` 作为无效/有效 venv 的事实来源），不重跑优先级链。项目
 * `.venv` 是项目事实（spec §5.4），所以排在环境之前、报告为 `project`。
 * 单测用**真的** `createPythonToolchainSpec()` 解析 + `envOf()` 产出 env，再断言
 * 两边结论一致（见 `test/language-service.test.mjs` 的同源表）。
 *
 * ## 已知边界
 *
 * - 用户把项目解释器配成一个"目录里没有 python3/python、只有自定义文件名"的
 *   可执行文件时，PATH 扫描按标准解释器名找不到它（`10%` 的边缘）；此时
 *   `inspect` 如实说"没找到解释器"，pyright 仍会启动并按自己的探测工作。
 * - pip 安装的 `pyright-langserver`（venv/bin 的 Python 启动器）版本读不到
 *   package.json → `version` 省略；不影响能力/诊断。
 * - Windows 的 `.cmd`/`Scripts` 候选按平台生成，只在 macOS/Linux 跑过
 *   （票 11 人工覆盖）。
 */

import {
  globalLanguageServersRoots,
  globalServerCandidatesOf as sharedGlobalServerCandidatesOf,
  serverBinaryNamesOf as sharedServerBinaryNamesOf,
} from './support.js'

import type { LanguageServiceArtifactMode } from './ports.js'

/** 需要探测的文件系统能力（注入，便于单测）。 */
export interface ProbeFs {
  /** 路径存在（文件或目录）。 */
  exists(path: string): Promise<boolean>
  /** 读文本文件；读不到（不存在/损坏）返回 undefined。 */
  readText(path: string): Promise<string | undefined>
  /** 可选：区分文件/目录（给了就能拒绝把目录当可执行文件）。 */
  stat?(path: string): Promise<{ readonly type: 'file' | 'directory' } | undefined>
  /** 列目录（枚举全局安装根下的版本目录；读不到返回空数组）。 */
  readDir(path: string): Promise<readonly string[]>
}

/** 服务二进制的生效来源（票 07：自动 = 托管全局目录；手动 = 配置路径）。 */
export type ServerSource = 'global' | 'configured'

/** 一个可用的服务二进制。 */
export interface ServerLocation {
  readonly command: string
  readonly source: ServerSource
  /**
   * 命中的是不是**旧安装根**（`~/.dsh/dshIDE/language-services/`；只读兼容，不迁移）。
   *
   * 与 TS / Vue 的 `ServerLocation.legacyRoot` 同一口径：`inspect` 据此给产物事实附
   * reason「legacy install root」（spec §3）。
   */
  readonly legacyRoot?: boolean
}

/** `pyright-langserver` 的可执行文件名（平台决定后缀）。 */
export const PYRIGHT_LANGUAGE_SERVER = 'pyright-langserver'

/** 服务 id（v2 provider / 产物设置键的前缀）。 */
export const PYTHON_SERVICE_ID = 'python'

/**
 * 安装声明：npm + **精确版本**的 `pyright`（npm 包自带的 bin 是 `pyright-langserver`）。
 *
 * 版本线钉 1.x：pyright 的 1.1.x 是当前 LSP 线，2.x 尚未出现；精确版本 + 根包哈希是
 * `auto` 策略的准入条件（ADR-0027 第 6 条）。开源 pyright 而非闭源 Pylance。
 *
 * 票 07 起它不再挂在定义顶层的 `installPlan`，而是 `server` 产物的
 * `auto.install`（一个清单，不是两个；spec §6）。
 */
export const PYRIGHT_INSTALL_PLAN = Object.freeze({
  kind: 'package' as const,
  manager: 'npm' as const,
  package: 'pyright',
  version: '1.1.414',
  integrity: {
    url: 'https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz',
    sha256: 'bf5f473f6167c0d14175492c3263d783b4489a6956e1c06c18e15228e3a3fa42',
  },
  // 包名是 pyright，可执行名是 pyright-langserver（同包名会定位到不存在的 bin）。
  bin: PYRIGHT_LANGUAGE_SERVER,
  verification: 'root-sha256' as const,
  // 出处：registry.npmjs.org/pyright/1.1.414 的 package.json `license`。
  license: 'MIT',
})

/**
 * 某个平台的服务可执行文件名候选（平台后缀规则由 shared 定）。
 *
 * @param platform - `process.platform`。
 * @returns 文件名（`win32` 先 `.cmd` / `.exe`；POSIX 只有裸名）。
 */
export function serverBinaryNamesOf(platform: string): readonly string[] {
  return sharedServerBinaryNamesOf(PYRIGHT_LANGUAGE_SERVER, platform)
}

/** 去掉尾部分隔符（`/` 与 `\` 都算）。 */
function trimTrailingSlash(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/** 一个候选二进制（来源 + 绝对路径）。 */
export interface ServerCandidate {
  readonly command: string
  readonly source: ServerSource
  /** 命中的是不是旧安装根（只读兼容；见 {@link ServerLocation.legacyRoot}）。 */
  readonly legacyRoot?: boolean
}

/**
 * 全局安装根里的 server 候选（托管新布局的版本目录从新到旧 + 两条旧布局）。
 *
 * **自动模式唯一的服务本体来源**（spec §5.1）：只读我们按 pin 装的那一份；项目
 * `node_modules` / 项目 venv / PATH 里的 pyright 一律不认（执行项目内容 = 执行
 * 项目代码，与 ADR-0040「安装目标只有全局」冲突）。
 *
 * @param options - 主目录 / 平台 / 列目录端口。
 * @returns 候选（`source: 'global'`）。
 */
async function globalServerCandidates(options: {
  readonly home: string
  readonly platform: string
  readonly readDir: (path: string) => Promise<readonly string[]>
}): Promise<ServerCandidate[]> {
  const candidates = await sharedGlobalServerCandidatesOf({
    home: options.home,
    serviceId: PYTHON_SERVICE_ID,
    binNames: [PYRIGHT_LANGUAGE_SERVER],
    platform: options.platform,
    readDir: options.readDir,
  })
  // 旧安装根 = shared 给的第二条根（`~/.dsh/dshIDE/language-services`）；命中它时
  // 产物事实要附 reason「legacy install root」（spec §3），新布局不算旧根。
  const legacyRoot = trimTrailingSlash((globalLanguageServersRoots(options.home)[1] ?? '').replaceAll('\\', '/'))
  return candidates.map((candidate) => ({
    command: candidate.command,
    source: candidate.source,
    ...(legacyRoot !== '' && candidate.command.replaceAll('\\', '/').startsWith(`${legacyRoot}/`)
      ? { legacyRoot: true }
      : {}),
  }))
}

/**
 * 这个路径是不是一个 **Python 解释器**（而不是语言服务可执行文件）。
 *
 * 为什么需要它：`python.path` 这一个设置键被两件事共用 —— Python 工具链把它当
 * 解释器（`/usr/bin/python3`、venv 的 `bin/python`），语言服务的标准字段
 * `<serviceId>.path` 又把它当服务器可执行文件（手动模式会回退到它）。没有这道
 * 判断时，用户一旦设了 `python.path`（很常见）又把手动模式打开，`resolveServer`
 * 就会把解释器当服务器返回，核心据此 spawn `python3 --stdio` —— 11 毫秒退出、
 * 退出码 2。手动模式的「原样使用」是给**产物**的，不是给「解释器当服务本体」的。
 *
 * @param path - 设置里给的路径。
 * @returns 看起来是解释器时 true。
 */
export function looksLikePythonInterpreter(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/u, '')
  const slash = normalized.lastIndexOf('/')
  const name = slash === -1 ? normalized : normalized.slice(slash + 1)
  return /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/iu.test(name)
}

/**
 * `<serviceId>.server.path` 设置值的候选解释（手动模式）。
 *
 * 用户给的可能是：可执行文件本身、包目录、`node_modules/.bin` 目录、或一个
 * `node_modules` 目录。都展开成候选，`locateServer` 按顺序探测 —— 设置页的 path
 * 字段不需要用户猜"该填哪一个"。
 *
 * 解释器形状的路径整体跳过：它属于工具链，不是语言服务（见
 * {@link looksLikePythonInterpreter}）。
 *
 * @param configuredPath - 设置里的路径（空串 = 没有设置）。
 * @param platform - 平台。
 * @returns 候选（`source: 'configured'`）。
 */
export function configuredServerCandidatesOf(configuredPath: string, platform: string): ServerCandidate[] {
  const trimmed = trimTrailingSlash(configuredPath.trim())
  if (trimmed === '' || looksLikePythonInterpreter(trimmed)) return []
  const out: ServerCandidate[] = [{ command: trimmed, source: 'configured' }]
  for (const name of serverBinaryNamesOf(platform)) {
    out.push(
      { command: `${trimmed}/${name}`, source: 'configured' },
      { command: `${trimmed}/.bin/${name}`, source: 'configured' },
      { command: `${trimmed}/node_modules/.bin/${name}`, source: 'configured' },
    )
  }
  out.push(
    { command: `${trimmed}/langserver.index.js`, source: 'configured' },
    { command: `${trimmed}/pyright/langserver.index.js`, source: 'configured' },
    { command: `${trimmed}/node_modules/pyright/langserver.index.js`, source: 'configured' },
  )
  return out
}

/**
 * PATH 里的目录列表（平台分隔符；`locateInterpreter` 扫解释器用）。
 *
 * @param env - 进程环境（`resolveServer` 拿到的合并 env）。
 * @param platform - 平台。
 * @returns 绝对目录（空串/相对项丢弃）。
 */
export function pathDirectoriesOf(
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): string[] {
  const raw = env['PATH'] ?? env['Path'] ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/**
 * 一个路径当前是不是"文件"（可执行文件候选）。
 *
 * fs 有 `stat` 时能排除目录；没有时退化为 `exists`（单测/极简 fs）。
 *
 * @param fs - 探测能力。
 * @param path - 绝对路径。
 * @returns 是文件时 true。
 */
async function isFile(fs: ProbeFs, path: string): Promise<boolean> {
  if (fs.stat !== undefined) {
    const info = await fs.stat(path)
    return info?.type === 'file'
  }
  return fs.exists(path)
}

/**
 * 按优先级找到第一个真实存在的 server 二进制。
 *
 * @param candidates - `configuredServerCandidatesOf()` 等候选表。
 * @param fs - 探测能力。
 * @returns 命中的位置；一个都没有时 undefined（核心据此 not-installed 降级）。
 */
export async function pickServerCandidate(
  candidates: readonly ServerCandidate[],
  fs: ProbeFs,
): Promise<ServerLocation | undefined> {
  for (const candidate of candidates) {
    if (await isFile(fs, candidate.command)) {
      return {
        command: candidate.command,
        source: candidate.source,
        ...(candidate.legacyRoot === true ? { legacyRoot: true } : {}),
      }
    }
  }
  return undefined
}

/** `locateServer` 的输入。 */
export interface LocateServerOptions {
  /** `auto` = 只认托管全局目录；`manual` = 只认配置路径（票 07 / spec §5.1 / §5.2）。 */
  readonly mode: LanguageServiceArtifactMode
  /** 用户主目录（自动模式的全局安装根相对它定位）。 */
  readonly home: string
  /** 平台（决定可执行名候选）。 */
  readonly platform: string
  /** 手动模式的生效路径（`<serviceId>.server.path`；空串 = 未给出）。 */
  readonly configuredPath: string
  /** 探测能力。 */
  readonly fs: ProbeFs
}

/**
 * 定位服务二进制（纯 fs；不起进程）。
 *
 * - `auto`：只认全局安装根（托管新布局 + 只读旧布局）；项目 / PATH 不是候选。
 * - `manual`：只认配置路径。优先取第一个真实存在的候选（目录 / 包目录能展开成
 *   可执行文件），一个都不存在时**仍返回原样的第一候选** —— 手动模式不校验，
 *   坏路径交给服务自己的 stderr / 退出码（spec §5.2「不偷偷换成托管那份」）。
 *   解释器形状的路径没有候选（见 `looksLikePythonInterpreter`）。
 *
 * @param options - 模式 / 主目录 / 平台 / 配置路径 / fs。
 * @returns 位置或 undefined。
 */
export async function locateServer(options: LocateServerOptions): Promise<ServerLocation | undefined> {
  if (options.mode === 'manual') {
    const candidates = configuredServerCandidatesOf(options.configuredPath, options.platform)
    if (candidates.length === 0) return undefined
    return (await pickServerCandidate(candidates, options.fs)) ?? candidates[0]
  }
  return pickServerCandidate(
    await globalServerCandidates({
      home: options.home,
      platform: options.platform,
      readDir: options.fs.readDir,
    }),
    options.fs,
  )
}

/** 把 `a/b/c` 变成 `a/b`（POSIX/Windows 分隔符都归一成 `/`）。 */
function parentDirectoryOf(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? '' : normalized.slice(0, slash)
}

/**
 * 从 server 路径反推"可能的 pyright 包目录"（读 package.json 版本用）。
 *
 * 覆盖三种常见落点：
 * - `.../node_modules/.bin/pyright-langserver` → `.../node_modules/pyright`；
 * - `.../node_modules/pyright/langserver.index.js` → 包目录；
 * - PATH 里的 `/usr/local/bin/pyright-langserver` → 向上找 `node_modules` /
 *   `lib/node_modules`（npm 全局 prefix 布局）。
 *
 * pip 安装的 `<venv>/bin/pyright-langserver` 是 Python 启动器，没有相邻
 * package.json —— 候选会落空，版本省略（见文件头"已知边界"）。
 *
 * @param command - server 二进制路径。
 * @returns 去重后的候选包目录（按可信度排序）。
 */
export function packageRootCandidatesOf(command: string): readonly string[] {
  const normalized = command.replaceAll('\\', '/')
  const out: string[] = []
  const bin = /^(.*)\/\.bin\/[^/]+$/u.exec(normalized)
  if (bin !== null) out.push(`${bin[1]}/pyright`)
  if (normalized.endsWith('/langserver.index.js')) {
    out.push(normalized.slice(0, -'/langserver.index.js'.length))
  }
  let directory = parentDirectoryOf(normalized)
  for (let index = 0; index < 5 && directory !== ''; index += 1) {
    out.push(`${directory}/node_modules/pyright`)
    out.push(`${directory}/lib/node_modules/pyright`)
    directory = parentDirectoryOf(directory)
  }
  return [...new Set(out)]
}

/**
 * 读一个 package.json 的 version（读不到/坏 JSON 返回 undefined）。
 *
 * @param packageRoot - 包目录。
 * @param fs - 探测能力。
 * @returns 版本字符串。
 */
export async function packageVersionOf(packageRoot: string, fs: ProbeFs): Promise<string | undefined> {
  const text = await fs.readText(`${packageRoot}/package.json`)
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const version = (parsed as { readonly version?: unknown }).version
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 读 server 自己的版本（从 package.json；不 spawn `--version`）。
 *
 * 只认 `name === 'pyright'` 的 package.json：向上走的候选可能命中别的包，
 * 名字不匹配就继续（宁可不报版本，不报错版本）。
 *
 * @param command - server 二进制路径。
 * @param fs - 探测能力。
 * @returns 版本字符串或 undefined。
 */
export async function serverVersionOf(command: string, fs: ProbeFs): Promise<string | undefined> {
  for (const packageRoot of packageRootCandidatesOf(command)) {
    const text = await fs.readText(`${packageRoot}/package.json`)
    if (text === undefined) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) continue
      const raw = parsed as { readonly name?: unknown; readonly version?: unknown }
      if (raw.name !== 'pyright') continue
      if (typeof raw.version === 'string' && raw.version.trim() !== '') return raw.version.trim()
    } catch {
      // 坏 JSON：继续试下一个候选。
    }
  }
  return undefined
}

// ─────────────────────────── 解释器 / venv（0.6 同源） ───────────────────────────

/** 解释器来源（`path` = 从合并 env 的 PATH 命中；`virtualenv` = venv 内）。 */
export type PythonInterpreterSource = 'path' | 'virtualenv'

/** 一个解析出的 Python 解释器。 */
export interface PythonInterpreter {
  /** 解释器可执行文件绝对路径。 */
  readonly path: string
  /** venv 根目录（解释器在 `<root>/bin` 或 `<root>/Scripts` 里时）。 */
  readonly venvRoot?: string
  readonly source: PythonInterpreterSource
}

/**
 * 一个"设置了但坏了"的虚拟环境变量事实（可读原因/动作）。
 *
 * 例如用户的 shell 里留着一个已被删除的 `VIRTUAL_ENV=/old/venv`：
 * `toolchain.ts` 的 `resolve` 会因为它短路（返回 undefined），本模块同样不假装
 * 它能用，而是把原因交给 `inspect` 显示。
 */
export interface InvalidVirtualEnvironment {
  /** `VIRTUAL_ENV` / `CONDA_PREFIX`。 */
  readonly variable: string
  /** 变量里的 venv/conda 根目录。 */
  readonly root: string
  /** 期望存在的解释器路径。 */
  readonly interpreterPath: string
  /** 可读原因（不解析，只展示）。 */
  readonly reason: string
}

/** 一次解释器解析的完整事实。 */
export interface InterpreterResolution {
  /** 命中的解释器；没有时 undefined。 */
  readonly interpreter?: PythonInterpreter
  /** 设置了但解释器缺失的 venv/conda 变量（可能同时存在好解释器）。 */
  readonly invalidVenv?: InvalidVirtualEnvironment
}

/** venv/conda 环境变量名（与 `toolchain.ts` 的 `VENV_ENV_NAMES` 逐字一致）。 */
const VENV_ENV_NAMES = ['VIRTUAL_ENV', 'CONDA_PREFIX'] as const

/**
 * 平台上的解释器文件名（与 `toolchain.ts` 的 `interpreterNames()` 逐字一致）。
 *
 * @param platform - 平台。
 * @returns 候选文件名。
 */
export function interpreterBinaryNamesOf(platform: string): readonly string[] {
  return platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
}

/**
 * 一个 venv/conda 根目录 → 解释器路径（与 `toolchain.ts` 的 `pythonExecutableOf()`
 * 对"目录"输入的口径一致：`<root>/bin/python`，Windows 是 `<root>/Scripts/python.exe`）。
 *
 * @param venvRoot - venv/conda 根目录。
 * @param platform - 平台。
 * @returns 解释器路径。
 */
export function venvInterpreterOf(venvRoot: string, platform: string): string {
  const root = trimTrailingSlash(venvRoot.trim())
  if (root === '') return ''
  const relative = platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
  return `${root}/${relative}`
}

/**
 * 从解释器路径反推 venv 根目录（**镜像** `toolchain.ts` `envOf()` 的启发式）。
 *
 * `<venv>/bin/python`（或 Windows 的 `<venv>/Scripts/python.exe`）→ `<venv>`；
 * 系统目录（`/usr/bin`、`/usr/local/bin`）不算 venv。
 *
 * @param interpreterPath - 解释器绝对路径。
 * @returns venv 根目录或 undefined。
 */
export function venvRootOfInterpreter(interpreterPath: string): string | undefined {
  const normalized = interpreterPath.replaceAll('\\', '/')
  const directory = parentDirectoryOf(normalized)
  if (!/(?:^|\/)(?:bin|Scripts)$/u.test(directory)) return undefined
  const venv = parentDirectoryOf(directory)
  if (venv === '' || /(?:^|\/)(?:usr|local)$/u.test(venv)) return undefined
  return venv
}

/**
 * 从**合并后的工具链 env** 解析解释器/venv（见文件头"同源"说明）。
 *
 * 顺序：
 * 1. 扫 `PATH`（按 env 顺序，`envOf` 已把 0.6 解析出的解释器目录前置）里的标准
 *    解释器名；命中即用（并尽量反推 venv）；
 * 2. PATH 没命中时，`VIRTUAL_ENV` / `CONDA_PREFIX` 指向的 venv 解释器存在就用它
 *    （覆盖"自定义文件名、PATH 名对不上"的少见情形，也是 0.6 的次优先级）；
 * 3. 都没有 → 无解释器；若 venv/conda 变量设置了但解释器缺失，附带可读原因。
 *
 * @param options - 合并 env / 平台 / 探测能力。
 * @returns 解析结果（不抛）。
 */
export async function locateInterpreter(options: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
  readonly fs: ProbeFs
}): Promise<InterpreterResolution> {
  /*
   * 先收集 venv/conda 变量的事实（有效解释器 + 坏变量可读原因），再扫 PATH：
   * PATH 命中依然优先（它是 0.6 这一次解析的结果），但坏 venv 的事实要如实
   * 一起交回，不能因为"碰巧 PATH 上有别的 python"就把坏配置藏起来。
   */
  let validVenv: { readonly root: string; readonly path: string } | undefined
  let invalidVenv: InvalidVirtualEnvironment | undefined
  for (const variable of VENV_ENV_NAMES) {
    const root = (options.env[variable] ?? '').trim()
    if (root === '') continue
    const interpreterPath = venvInterpreterOf(root, options.platform)
    if (await isFile(options.fs, interpreterPath)) {
      validVenv ??= { root: trimTrailingSlash(root), path: interpreterPath }
      continue
    }
    invalidVenv ??= {
      variable,
      root: trimTrailingSlash(root),
      interpreterPath,
      reason:
        `${variable} points to "${trimTrailingSlash(root)}", but its interpreter ` +
        `(${interpreterPath}) does not exist or is not a file`,
    }
  }
  const withFacts = (interpreter: PythonInterpreter): InterpreterResolution => ({
    interpreter,
    ...(invalidVenv === undefined ? {} : { invalidVenv }),
  })
  for (const directory of pathDirectoriesOf(options.env, options.platform)) {
    for (const name of interpreterBinaryNamesOf(options.platform)) {
      const candidate = `${trimTrailingSlash(directory)}/${name}`
      if (!(await isFile(options.fs, candidate))) continue
      /*
       * 同一个 venv 的 bin 目录里通常同时有 `python` 与 `python3` 两个名字：
       * 0.6 工具链对"目录"输入归一成 `<venv>/bin/python`（`pythonExecutableOf`），
       * 这里如果在同一目录命中，优先回报工具链会用的那个规范路径 —— 用户看到的
       * "语言服务用的解释器"与运行配置逐字一致，而不是碰巧扫到的 python3 别名。
       */
      if (validVenv !== undefined && parentDirectoryOf(validVenv.path) === trimTrailingSlash(directory)) {
        return withFacts({ path: validVenv.path, venvRoot: validVenv.root, source: 'virtualenv' })
      }
      const venvRoot = venvRootOfInterpreter(candidate)
      return withFacts({
        path: candidate,
        ...(venvRoot === undefined ? {} : { venvRoot }),
        source: venvRoot === undefined ? 'path' : 'virtualenv',
      })
    }
  }
  if (validVenv !== undefined) {
    return withFacts({ path: validVenv.path, venvRoot: validVenv.root, source: 'virtualenv' })
  }
  return invalidVenv === undefined ? {} : { invalidVenv }
}

// ─────────────────────────── 解释器发现（discover；spec §5.3） ───────────────────────────
//
// 全方案唯一读"用户环境"的产物（ADR-0032 的例外）：Python 解释器必须跟项目的版本 /
// venv 走，无法托管。发现顺序：项目 `.venv`（项目内容例外 → `project`）→
// `VIRTUAL_ENV` / `CONDA_PREFIX` → `PATH`（→ `discovered`）→ 没有（`missing`，
// 不判失败：pyright 仍能启动，只是第三方库解析不出来）。

/** 解释器产物的发现来源（与 `LanguageServiceArtifactFact.source` 对齐）。 */
export type InterpreterDiscoverySource = 'project' | 'discovered' | 'missing'

/** 一次「自动模式解释器发现」的结果。 */
export interface InterpreterDiscovery extends InterpreterResolution {
  /** 发现来源：项目 `.venv` / 环境 / 没有。 */
  readonly source: InterpreterDiscoverySource
}

/**
 * 自动模式发现解释器（纯 fs/env 探测；不抛）。
 *
 * 顺序（spec §5.3）：
 * 1. 项目 `<root>/.venv` 的解释器（项目事实，spec §5.4）→ `source: 'project'`；
 * 2. 合并工具链 env 里的 `PATH` / `VIRTUAL_ENV` / `CONDA_PREFIX`（0.6 同源）
 *    → `source: 'discovered'`；
 * 3. 都没有 → `source: 'missing'`（`invalidVenv` 事实仍如实带回）。
 *
 * 注意 `python.venv` 这类工具链设置不在这里直接读：核心的 `spec.envOf()` 已把它
 * 折算成 `VIRTUAL_ENV` 并合进 `context.env`（见文件头「同源」），命中时按"我们
 * 怎么发现的"报告 `discovered`。
 *
 * @param options - 工作区根 / 合并 env / 平台 / fs /（可选的）已探测项目事实。
 * @returns 发现结果（解释器缺失时 `interpreter` 省略）。
 */
export async function discoverInterpreter(options: {
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
  readonly fs: ProbeFs
  /** 已探测的项目配置事实（省略时现读；调用方已读时传进来避免重复探测）。 */
  readonly project?: PyrightProjectFacts | undefined
}): Promise<InterpreterDiscovery> {
  const project =
    options.project ?? (await projectConfigFactsOf(options.root, options.platform, options.fs))
  const projectInterpreter = project.projectVenvInterpreter
  if (projectInterpreter !== undefined) {
    const venvRoot = venvRootOfInterpreter(projectInterpreter)
    return {
      source: 'project',
      interpreter: {
        path: projectInterpreter,
        ...(venvRoot === undefined ? {} : { venvRoot }),
        source: 'virtualenv',
      },
    }
  }
  const resolution = await locateInterpreter({
    env: options.env,
    platform: options.platform,
    fs: options.fs,
  })
  if (resolution.interpreter !== undefined) {
    return { ...resolution, source: 'discovered' }
  }
  return {
    ...(resolution.invalidVenv === undefined ? {} : { invalidVenv: resolution.invalidVenv }),
    source: 'missing',
  }
}

/**
 * 手动模式：用户给出的解释器路径**原样**使用（spec §5.2）。
 *
 * 不校验存在、不读 `--version`、不检查门槛、不回退自动 —— 路径不存在 / 不是解释器
 * 就让 pyright 自己失败，错误原文（stderr / 退出码）交回用户。这里只做一件事：
 * 从路径反推"看起来像 venv"的根（`<venv>/bin/python`），用于 `venvPath` 事实，
 * **不**用它改变 `pythonPath`。
 *
 * @param configuredPath - 生效的手动路径（空串 = 未给出）。
 * @param platform - 平台（当前只影响 path 归一说明；保留参数与其它定位函数同形）。
 * @returns 解释器事实；空路径 undefined。
 */
export function configuredInterpreterOf(
  configuredPath: string,
  platform: string,
): PythonInterpreter | undefined {
  void platform
  const path = configuredPath.trim()
  if (path === '') return undefined
  const venvRoot = venvRootOfInterpreter(path)
  return {
    path,
    ...(venvRoot === undefined ? {} : { venvRoot }),
    source: venvRoot === undefined ? 'path' : 'virtualenv',
  }
}

// ─────────────────────────── 项目配置事实 ───────────────────────────

/** `pyrightconfig.json` / `[tool.pyright]` 里本包关心的字段（子集；pyright 自己读全量）。 */
export interface PyrightAnalysisFacts {
  readonly typeCheckingMode?: string
  /** `include` / `exclude` 的条目数（完整内容是 pyright 的事，这里只做状态展示）。 */
  readonly includeCount?: number
  readonly excludeCount?: number
  readonly venvPath?: string
  readonly venv?: string
  readonly pythonVersion?: string
  readonly stubPath?: string
  readonly extraPathsCount?: number
}

/** 项目配置事实（pyright 自己会读这些文件；适配器只如实报告来源）。 */
export interface PyrightProjectFacts {
  /** `<root>/pyrightconfig.json`（存在时）。 */
  readonly pyrightConfigPath?: string
  /** `<root>/pyrightconfig.json` 的粗读字段。 */
  readonly pyrightConfig?: PyrightAnalysisFacts
  /** `<root>/pyproject.toml`（存在时）。 */
  readonly pyprojectPath?: string
  /** `<root>/pyproject.toml` 的粗读字段（仅当有 `[tool.pyright]` 段时）。 */
  readonly pyproject?: PyrightAnalysisFacts
  /** 实际会被 pyright 采用的那个（pyrightconfig.json 优先）。 */
  readonly activeConfigPath?: string
  /** 生效配置的种类。 */
  readonly activeConfigKind?: 'pyrightconfig' | 'pyproject'
  /** 项目里有 `.venv` 解释器时的事实（只展示，不改解释器解析优先级）。 */
  readonly projectVenvInterpreter?: string
}

/**
 * 字符串数组字段的取值（TOML/JSON 的 `["a","b"]` 粗解析；解析不出 undefined）。
 *
 * @param text - 数组原文（含方括号）或 JSON 值。
 * @returns 条目数组或 undefined。
 */
function stringArrayOf(text: string): readonly string[] | undefined {
  const items: string[] = []
  const pattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/gu
  for (const match of text.matchAll(pattern)) {
    const value = match[1] ?? match[2]
    if (value !== undefined) items.push(value)
  }
  return items.length === 0 ? undefined : items
}

/** 从 JSON 对象里读一个字符串字段（类型不对返回 undefined）。 */
function stringFieldOf(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 从 JSON 对象里读一个数组字段的条目数。 */
function arrayCountOf(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = record[key]
  return Array.isArray(value) ? value.length : undefined
}

/**
 * 把一份 pyright 配置对象（JSON / TOML 粗读结果）压成展示用事实。
 *
 * @param record - 配置对象。
 * @returns 事实（未知/坏字段忽略）。
 */
export function pyrightAnalysisFactsOf(record: Readonly<Record<string, unknown>>): PyrightAnalysisFacts {
  const typeCheckingMode = stringFieldOf(record, 'typeCheckingMode')
  const venvPath = stringFieldOf(record, 'venvPath')
  const venv = stringFieldOf(record, 'venv')
  const pythonVersion = stringFieldOf(record, 'pythonVersion')
  const stubPath = stringFieldOf(record, 'stubPath')
  const includeCount = arrayCountOf(record, 'include')
  const excludeCount = arrayCountOf(record, 'exclude')
  const extraPathsCount = arrayCountOf(record, 'extraPaths')
  return {
    ...(typeCheckingMode === undefined ? {} : { typeCheckingMode }),
    ...(includeCount === undefined ? {} : { includeCount }),
    ...(excludeCount === undefined ? {} : { excludeCount }),
    ...(venvPath === undefined ? {} : { venvPath }),
    ...(venv === undefined ? {} : { venv }),
    ...(pythonVersion === undefined ? {} : { pythonVersion }),
    ...(stubPath === undefined ? {} : { stubPath }),
    ...(extraPathsCount === undefined ? {} : { extraPathsCount }),
  }
}

/** 读 `pyrightconfig.json`（坏 JSON → 只保留路径，字段为空；不抛）。 */
function pyrightConfigFactsOf(text: string): PyrightAnalysisFacts {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return pyrightAnalysisFactsOf(parsed as Readonly<Record<string, unknown>>)
  } catch {
    return {}
  }
}

/**
 * 粗读 `pyproject.toml` 的 `[tool.pyright]` 段（不引 TOML 解析器）。
 *
 * 只认该段下的 `key = "value"` / `key = ["a", "b"]` 行；段结束于下一个 `[` 开头的
 * 表头。pyrightconfig 用的是扁平 schema，所以这套够用；解析不出就当没有该段
 * （pyright 是否接受该文件由 pyright 自己判断，本包不越权）。
 *
 * @param text - pyproject.toml 原文。
 * @returns `[tool.pyright]` 段的粗读事实；没有该段时 undefined。
 */
export function pyprojectPyrightFactsOf(text: string): PyrightAnalysisFacts | undefined {
  const lines = text.split(/\r?\n/u)
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*\[tool\.pyright\]\s*(?:#.*)?$/u.test(lines[index] ?? '')) {
      start = index + 1
      break
    }
  }
  if (start < 0) return undefined
  const record: Record<string, unknown> = {}
  for (let index = start; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim()
    if (line === '') continue
    if (line.startsWith('[')) break
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.+)$/u.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) continue
    const key = match[1]
    const raw = match[2].trim()
    if (raw.startsWith('[')) {
      const items = stringArrayOf(raw)
      if (items !== undefined) record[key] = [...items]
    } else if (raw.startsWith('{')) {
      // 内联表（例如 `executionEnvironments = [{...}]`）不解析；pyright 自己会读。
    } else if (raw.startsWith('"') || raw.startsWith("'")) {
      const items = stringArrayOf(raw)
      if (items?.[0] !== undefined) record[key] = items[0]
    }
  }
  return pyrightAnalysisFactsOf(record)
}

/**
 * 读工作区的 pyright 项目配置事实（`pyrightconfig.json` / `pyproject.toml`）。
 *
 * 只读；坏文件降级成"路径存在但字段为空"。pyright 自己会读这些文件并应用设置，
 * 适配器**不把解析结果再喂回 settingsFor**（那会变成第二套配置解析、并可能覆盖
 * 文件里的真实设置）。
 *
 * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
 * @param platform - 平台（决定 `.venv` 解释器路径）。
 * @param fs - 探测能力。
 * @returns 事实（可能为空对象）。
 */
export async function projectConfigFactsOf(
  root: string,
  platform: string,
  fs: ProbeFs,
): Promise<PyrightProjectFacts> {
  if (root.trim() === '') return {}
  const projectRoot = trimTrailingSlash(root)
  const pyrightConfigPath = `${projectRoot}/pyrightconfig.json`
  const pyprojectPath = `${projectRoot}/pyproject.toml`
  const hasPyrightConfig = await isFile(fs, pyrightConfigPath)
  const hasPyproject = await isFile(fs, pyprojectPath)
  const pyrightConfigText = hasPyrightConfig ? await fs.readText(pyrightConfigPath) : undefined
  const pyprojectText = hasPyproject ? await fs.readText(pyprojectPath) : undefined
  const pyrightConfig = pyrightConfigText === undefined ? undefined : pyrightConfigFactsOf(pyrightConfigText)
  const pyproject = pyprojectText === undefined ? undefined : pyprojectPyrightFactsOf(pyprojectText)
  const venvRelative = platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'
  const projectVenvInterpreter = (await isFile(fs, `${projectRoot}/${venvRelative}`))
    ? `${projectRoot}/${venvRelative}`
    : undefined
  const activeConfigPath =
    hasPyrightConfig ? pyrightConfigPath : pyproject !== undefined ? pyprojectPath : undefined
  return {
    ...(hasPyrightConfig ? { pyrightConfigPath } : {}),
    ...(pyrightConfig === undefined ? {} : { pyrightConfig }),
    ...(hasPyproject ? { pyprojectPath } : {}),
    ...(pyproject === undefined ? {} : { pyproject }),
    ...(activeConfigPath === undefined ? {} : { activeConfigPath }),
    ...(activeConfigPath === undefined
      ? {}
      : { activeConfigKind: hasPyrightConfig ? ('pyrightconfig' as const) : ('pyproject' as const) }),
    ...(projectVenvInterpreter === undefined ? {} : { projectVenvInterpreter }),
  }
}

// ─────────────────────────── 可读文案（来源/缺失/安装） ───────────────────────────

/**
 * 把一条服务来源压成一句给人看的说明（状态/检查 hint 用）。
 *
 * @param source - 来源。
 * @returns 可读词。
 */
export function serverSourceLabel(source: ServerSource): string {
  return source === 'global' ? 'the global language-servers directory' : 'the configured python.server.path setting'
}

/** 缺 server 的安装提示（设置页 / 检查文案；照做即可）。 */
export const MISSING_PYRIGHT_HINT =
  'Install pyright from the language service settings (auto mode runs the pinned install and puts ' +
  'the `pyright-langserver` executable in the global language-servers directory). Auto mode only ' +
  'uses that managed install; switch the server artifact to manual and set python.server.path to ' +
  'use a pyright you installed yourself. The Python interpreter is discovered from the project ' +
  '.venv, VIRTUAL_ENV/CONDA_PREFIX or PATH; a missing interpreter never blocks startup.'

/**
 * 没有解释器时的说明（pyright 仍可启动，但第三方库不会解析；spec §5.3）。
 *
 * @param root - 工作区根（用于文案里指明作用域）。
 * @returns 可读 hint。
 */
export function missingInterpreterHint(root: string): string {
  const scope = root.trim() === '' ? 'this workspace' : root
  return (
    `no Python interpreter was found for ${scope} (checked the project .venv, ` +
    'VIRTUAL_ENV/CONDA_PREFIX and PATH); pyright will start without a project interpreter, so ' +
    'third-party imports may not resolve. This only affects library resolution and does not block ' +
    'startup'
  )
}
