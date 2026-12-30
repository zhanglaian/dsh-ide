/**
 * **Python 工具链规格**（票 07）：解释器解析、版本探测与环境注入。
 *
 * 解析只剩显式三层（`toolchain-explicit` 决策 2 / ADR-0021）：
 *
 * ```
 * 项目配置 python > 全局设置 python.path（或 python.venv）
 * ```
 *
 * 不读 `VIRTUAL_ENV` / `CONDA_PREFIX` / PATH、不扫 Homebrew / pyenv 安装位、不枚举
 * 候选。规格只做纯逻辑 + 注入的 fs/子进程：不读 `process.env`、不自己写配置。
 * 包管理器（uv / Poetry / PDM / Pipenv / pip）不在本文件：见 `package-manager.ts`。
 * W7 起返回包内本地模型（`contracts.ts` 的 `PythonToolchainSpec`），只由 v2
 * `toolchain` provider 复用；不再注册 v1 `devtoolsToolchains`。
 */
import type {
  PythonToolchainSpec,
  ToolchainResolvedPath,
  ToolchainResolveContext,
} from './contracts.js'
import { existsAsFile, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'

/** 工具链种类名。 */
export const PYTHON_TOOLCHAIN_KIND = 'python'

/** 平台上的解释器文件名。 */
function interpreterNames(platform: string): readonly string[] {
  return platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
}

/** 路径分隔符。 */
function separatorOf(platform: string): string {
  return platform === 'win32' ? '\\' : '/'
}

/** 去掉尾部分隔符。 */
function trimTrailing(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/**
 * 归一化解释器路径：目录 → `<dir>/bin/python`；文件 → 原样；裸命令 → 原样。
 * @param raw - 用户输入。
 * @param platform - 平台。
 * @returns 解释器路径。
 */
export function pythonExecutableOf(raw: string, platform: string): string {
  const value = trimTrailing(raw.trim())
  if (value === '') return ''
  if (!/[/\\]/u.test(value)) return value
  const sep = separatorOf(platform)
  if (/[/\\](?:bin|Scripts)[/\\][^/\\]+$/u.test(value)) return value
  return `${value}${sep}${platform === 'win32' ? 'Scripts' : 'bin'}${sep}${platform === 'win32' ? 'python.exe' : 'python'}`
}

/**
 * 从 `python --version` 输出解析版本（stdout/stderr 都认）。
 * @param text - 输出。
 * @returns `3.9.6` 这类版本；解析不到 undefined。
 */
export function pythonVersionOf(text: string): string | undefined {
  const match = /Python\s+(\d+\.\d+(?:\.\d+)?)/iu.exec(text)
  return match?.[1]
}

/** 规格依赖（插件入口注入；单测给假实现）。 */
export interface PythonToolchainDeps {
  /** 插件自己的 fs（判断解释器文件是否存在）。 */
  readonly fs: () => FsLike<unknown> | undefined
  /** 跑命令（版本探测）；省略时版本未知。 */
  readonly run?: (
    argv: readonly string[],
    options: { readonly cwd: string; readonly platform: string },
  ) => Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>
}

/** 解析上下文里的项目工具链选择 / 全局设置切片。 */
function projectValue(ctx: ToolchainResolveContext): string {
  return (ctx.projectToolchain[PYTHON_TOOLCHAIN_KIND] ?? '').trim()
}

/** 全局设置里的解释器。 */
function globalValue(ctx: ToolchainResolveContext): string {
  return (ctx.settings?.path ?? '').trim()
}

/**
 * 造 Python 工具链模型。
 *
 * W7：不再返回 / 注册 v1 `ToolchainSpec`；改为包内本地模型（v2 `toolchain`
 * provider 复用 `resolve` / `probeVersion` / `envOf`）。域 / 设置字段是保留给
 * IDE 元数据的声明，不参与任何 v1 注册。
 *
 * @param deps - fs / 子进程。
 * @returns 包内工具链模型。
 */
export function createPythonToolchainSpec(deps: PythonToolchainDeps): PythonToolchainSpec {
  const spec: PythonToolchainSpec = {
    kind: PYTHON_TOOLCHAIN_KIND,
    label: 'Python',
    // IDE 配置（票 08）：Python 解释器归 Python 域，节内 order = 10（语言服务是 20）。
    domain: { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' },
    owner: 'dsh-ide-lang-python',
    sectionOrder: 10,
    settings: [
      { key: 'path', label: 'toolchain.python.path', type: 'path' },
      { key: 'venv', label: 'toolchain.python.venv', type: 'path' },
      {
        key: 'packageManager',
        label: 'toolchain.python.packageManager',
        type: 'enum',
        options: [
          { value: 'auto', label: 'auto' },
          { value: 'uv', label: 'uv' },
          { value: 'poetry', label: 'Poetry' },
          { value: 'pdm', label: 'PDM' },
          { value: 'pipenv', label: 'Pipenv' },
          { value: 'pip', label: 'pip' },
        ],
      },
    ],

    normalizePath: (raw, platform) => pythonExecutableOf(raw, platform),

    probeVersion: async (path) => {
      const run = deps.run
      if (run === undefined || path.trim() === '') return undefined
      try {
        const result = await run([path, '--version'], { cwd: '.', platform: process.platform })
        return pythonVersionOf(`${result.out}\n${result.err}`)
      } catch {
        return undefined
      }
    },

    resolve: async (ctx): Promise<ToolchainResolvedPath | undefined> => {
      /*
       * 显式路径（项目 / 全局 / 设置 venv）先校验解释器文件真实存在；存在性未知
       * （没有 fs）时保留路径交给运行时报错，不假装"解析不到"。都找不到时返回
       * undefined —— 运行期才能如实报 missing（不读环境变量、不扫盘）。
       */
      const fs = deps.fs()
      const existingInterpreter = async (path: string): Promise<boolean> => {
        if (path === '') return false
        if (fs === undefined) return true
        try {
          return await existsAsFile(fs, '', path)
        } catch {
          return false
        }
      }
      const fromProject = projectValue(ctx)
      if (fromProject !== '') {
        const path = pythonExecutableOf(fromProject, ctx.platform)
        if (await existingInterpreter(path)) return { path, source: 'project' }
        return undefined
      }
      const fromGlobal = globalValue(ctx)
      if (fromGlobal !== '') {
        const path = pythonExecutableOf(fromGlobal, ctx.platform)
        if (await existingInterpreter(path)) return { path, source: 'global' }
        return undefined
      }
      const configuredVenv = (ctx.settings?.venv ?? '').trim()
      if (configuredVenv !== '') {
        const path = pythonExecutableOf(configuredVenv, ctx.platform)
        if (await existingInterpreter(path)) return { path, source: 'global' }
        return undefined
      }
      return undefined
    },

    envOf: (resolved, base, platform) => {
      const out: Record<string, string> = { ...base }
      const executable = resolved.path.trim()
      if (executable === '') return out
      if (/[/\\]/u.test(executable)) {
        const dir = executable.replace(/[/\\][^/\\]+$/u, '')
        const current = out.PATH ?? out.Path ?? ''
        out.PATH = current === '' ? dir : `${dir}${platform === 'win32' ? ';' : ':'}${current}`
        // 解释器在 `<venv>/bin`（或 Windows 的 `<venv>/Scripts`）里 → 识别为虚拟环境。
        if (/[/\\](?:bin|Scripts)$/u.test(dir)) {
          const venv = dir.replace(/[/\\](?:bin|Scripts)$/u, '')
          if (!/[/\\](?:usr|local)$/u.test(venv)) out.VIRTUAL_ENV = venv
        }
      }
      return out
    },
  }
  return spec
}
