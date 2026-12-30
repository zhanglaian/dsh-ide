/**
 * **Python 项目模型 + 包管理器适配**（票 08；ADR-0022）。
 *
 * Python 没有 Maven 那样的单一工具：`pyproject.toml`、`uv.lock`、`poetry.lock`、
 * `Pipfile.lock`、`requirements.txt` 各管一段。本模块只做**只读识别**：
 *
 * - 项目文件 / 版本要求（`requires-python`、`.python-version`）；
 * - 虚拟环境（`.venv`）；
 * - 包管理器（uv / Poetry / PDM / Pipenv / pip）；
 * - 运行命令（`uv run` / `poetry run` / `pdm run` / `pipenv run` / 直接解释器）。
 *
 * **不执行安装**：只生成命令与检查事实；依赖同步是后续独立票。
 */
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { existsAsFile, readFileIfPresent } from '@zhangzhian/dsh-ide-shared/fs-util'

/** Python 包管理器。 */
export type PythonPackageManager = 'uv' | 'poetry' | 'pdm' | 'pipenv' | 'pip'

/** 项目事实（只读）。 */
export interface PythonProjectFacts {
  /** `pyproject.toml` 在不在。 */
  readonly hasPyproject: boolean
  /** `setup.py`（旧项目）在不在。 */
  readonly hasSetupPy: boolean
  /** `requires-python` 原文（`>=3.9` / `^3.11`）；没有时 undefined。 */
  readonly requiresPython?: string
  /** `.python-version` 原文。 */
  readonly pythonVersion?: string
  /** 项目虚拟环境解释器（`.venv/bin/python` 等）；没有时 undefined。 */
  readonly venvInterpreter?: string
  /** 识别到的包管理器；没有任何线索时 undefined。 */
  readonly packageManager?: PythonPackageManager
  /** 多个锁文件/声明互相矛盾时的候选（设置页/检查用）。 */
  readonly packageManagerConflicts?: readonly PythonPackageManager[]
  /** 命中的锁/依赖文件名（诊断用）。 */
  readonly evidence: readonly string[]
}

/** 识别用文件名（按包管理器优先级）。 */
const LOCKFILES: readonly { readonly file: string; readonly manager: PythonPackageManager }[] = [
  { file: 'uv.lock', manager: 'uv' },
  { file: 'poetry.lock', manager: 'poetry' },
  { file: 'pdm.lock', manager: 'pdm' },
  { file: 'Pipfile.lock', manager: 'pipenv' },
  { file: 'Pipfile', manager: 'pipenv' },
  { file: 'requirements.txt', manager: 'pip' },
]

/**
 * 从 `requires-python` / `.python-version` 解析最低 Python 版本（`3.9`）。
 *
 * 只取第一个 `>=` / `>` / `^` / `~=` 的数字段；解析不到时 undefined（不猜）。
 * @param text - 版本要求原文。
 * @returns `3.9` 或 undefined。
 */
export function minimumPythonOf(text: string | undefined): string | undefined {
  const value = (text ?? '').trim()
  if (value === '') return undefined
  const match = /(\d+)(?:\.(\d+))?/u.exec(value)
  if (match?.[1] === undefined) return undefined
  return match[2] === undefined ? match[1] : `${match[1]}.${match[2]}`
}

/** `pyproject.toml` 的粗读（只认 `requires-python` 与几个包管理器段；不引 TOML 解析器）。 */
export interface PyprojectFacts {
  readonly requiresPython?: string
  readonly packageManager: PythonPackageManager | undefined
}

/**
 * 粗读 `pyproject.toml`。
 *
 * 不追求完整 TOML：只需要 `requires-python` 与 `[tool.uv]` / `[tool.poetry]` /
 * `[tool.pdm]` 这类**段标题**。读不到/格式怪时返回空事实，不抛。
 * @param text - 文件文本。
 * @returns 事实。
 */
export function pyprojectFactsOf(text: string): PyprojectFacts {
  const requires = /\brequires-python\s*=\s*["']([^"']+)["']/u.exec(text)?.[1]
  const manager = /\[tool\.uv(?:\]|\.)/u.test(text)
    ? 'uv'
    : /\[tool\.poetry(?:\]|\.)/u.test(text)
      ? 'poetry'
      : /\[tool\.pdm(?:\]|\.)/u.test(text)
        ? 'pdm'
        : undefined
  return {
    ...(requires === undefined ? {} : { requiresPython: requires }),
    packageManager: manager,
  }
}

/**
 * 识别一个 Python 项目（只读）。
 * @param fs - 插件 fs。
 * @param root - 工作区根。
 * @param platform - 平台（决定 venv 的 `Scripts` 目录）。
 * @param signal - 取消信号。
 * @returns 事实。
 */
export async function inspectPythonProject(
  fs: FsLike<unknown> | undefined,
  root: string,
  platform: string,
  signal?: AbortSignal,
): Promise<PythonProjectFacts> {
  const evidence: string[] = []
  if (fs === undefined) return { hasPyproject: false, hasSetupPy: false, evidence }
  const has = async (file: string): Promise<boolean> => {
    const exists = await existsAsFile(fs, root, file, signal)
    if (exists) evidence.push(file)
    return exists
  }
  const hasPyproject = await has('pyproject.toml')
  const hasSetupPy = await has('setup.py')
  const pyprojectText = hasPyproject ? await readFileIfPresent(fs, root, 'pyproject.toml', signal) : undefined
  const project = pyprojectFactsOf(pyprojectText ?? '')
  const pythonVersion = await readFileIfPresent(fs, root, '.python-version', signal)
  let venvInterpreter: string | undefined
  const venvDir = platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'
  if (await has(venvDir)) {
    venvInterpreter = `${root.replace(/[/\\]+$/u, '')}/${venvDir}`
  }
  const lockManagers: PythonPackageManager[] = []
  for (const entry of LOCKFILES) {
    if (await has(entry.file)) {
      if (!lockManagers.includes(entry.manager)) lockManagers.push(entry.manager)
    }
  }
  const candidates = [...new Set([...(project.packageManager === undefined ? [] : [project.packageManager]), ...lockManagers])]
  const conflicts = candidates.length > 1 ? candidates : undefined
  const packageManager = project.packageManager ?? lockManagers[0]
  return {
    hasPyproject,
    hasSetupPy,
    ...(project.requiresPython === undefined ? {} : { requiresPython: project.requiresPython }),
    ...(pythonVersion === undefined ? {} : { pythonVersion: pythonVersion.trim() }),
    ...(venvInterpreter === undefined ? {} : { venvInterpreter }),
    ...(packageManager === undefined ? {} : { packageManager }),
    ...(conflicts === undefined ? {} : { packageManagerConflicts: conflicts }),
    evidence,
  }
}

/**
 * 包管理器 → 运行命令前缀。
 *
 * `pip` 没有 `run` 子命令：返回空数组（调用方用解释器直接跑）。
 * @param manager - 包管理器。
 * @returns argv 前缀。
 */
export function packageManagerRunPrefix(manager: PythonPackageManager): readonly string[] {
  switch (manager) {
    case 'uv':
      return ['uv', 'run']
    case 'poetry':
      return ['poetry', 'run']
    case 'pdm':
      return ['pdm', 'run']
    case 'pipenv':
      return ['pipenv', 'run']
    case 'pip':
      return []
  }
}

/**
 * 为一个脚本/模块生成运行 argv。
 *
 * @param manager - 项目识别到的包管理器（undefined = 直接解释器）。
 * @param interpreter - 解析出的解释器。
 * @param file - 工作区相对文件（与 `module` 二选一）。
 * @param module - `-m` 模块名。
 * @param args - 追加参数。
 * @returns argv。
 */
export function pythonArgvOf(input: {
  readonly manager?: PythonPackageManager | undefined
  readonly interpreter: string
  readonly file?: string | undefined
  readonly module?: string | undefined
  readonly args?: readonly string[]
}): readonly string[] {
  const prefix = input.manager === undefined ? [] : packageManagerRunPrefix(input.manager)
  const target =
    input.module !== undefined && input.module !== ''
      ? [input.interpreter, '-m', input.module]
      : [input.interpreter, ...(input.file === undefined ? [] : [input.file])]
  return [...prefix, ...target, ...(input.args ?? [])]
}
