/**
 * **TypeScript / JavaScript 运行器与包管理器检测**（票 07）。
 *
 * ## 两个消费方
 *
 * 1. `.ts/.tsx` 的运行 argv：项目里优先 `tsx` → `ts-node` → 点名这个文件的
 *    `package.json` 脚本（`dev`/`start`/`serve`/…）→ `tsc` 编译到临时目录再 `node`；
 * 2. 环境检查/诊断：项目用哪个包管理器、有没有可执行的脚本。
 *
 * ## 与 0.6 的包管理器事实同源
 *
 * 判据逐字沿用 0.6：
 * - `package.json` 的 `packageManager` 字段（corepack 约定）最权威；
 * - 其次锁文件 `pnpm-lock.yaml` / `yarn.lock` / `package-lock.json`（**pnpm 优先**：
 *   pnpm 项目里残留的 `package-lock.json` 不能把布局判成 npm）；
 * - 都没有时 npm（Node 自带，最不会错）。
 *
 * 同一条规则在仓库里本来有三处实现（runs `launch/package-manager.ts`、
 * lang-node `project.ts`、本文件）；语言插件不能 import runs，所以各留一份，
 * 判据表/顺序必须一致（根测试 `lang-js-run-regression.test.mjs` 钉住）。
 *
 * ## 为什么不用 `require.resolve`
 *
 * 与语言服务定位同一理由：插件进程的模块解析树不是工作区树。这里只按候选落地
 * 位置探测（`node_modules/.bin`、包内 cli），失败时交给调用方给可读失败。
 */
import type { ProbeFs } from './model.js'
import { baseNameOf, directoriesUpTo, joinPath, normalizePath, parentOf } from './paths.js'

/** 包管理器（与 0.6 同形）。 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn'

/** 一条 package.json 脚本。 */
export interface ProjectScript {
  readonly name: string
  readonly command: string
  /** 1-based 行号（gutter 菜单/展示用）。 */
  readonly line: number
}

/** 项目运行器事实。 */
export interface ProjectRunners {
  /** 由字段/锁文件/兜底推断出的包管理器。 */
  readonly packageManager: PackageManager
  /** 包管理器判据来源。 */
  readonly packageManagerSource: 'package.json' | 'lockfile' | 'default'
  /** 根 package.json 的绝对路径（存在时）。 */
  readonly packageJsonPath?: string
  /** package.json 脚本（根 + 文件所在项目的 package.json，近的在前）。 */
  readonly scripts: readonly ProjectScript[]
  /** 命令行里点名了这个文件的脚本（优先级 dev/start/serve/watch/preview/build）。 */
  readonly scriptForFile?: ProjectScript
  /** 项目 `node_modules/.bin/tsx` 或包内 cli 的绝对路径（存在时）。 */
  readonly tsx?: string
  /** 项目 `node_modules/.bin/ts-node` 或包内 bin.js 的绝对路径（存在时）。 */
  readonly tsNode?: string
}

/** 值得常驻的脚本名（与 shared `isPrimaryScript` 的 gutter 口径一致）。 */
const PRIMARY_SCRIPT_NAMES: readonly string[] = ['dev', 'start', 'serve', 'watch', 'preview']

/** 运行/构建目标的脚本名顺序（`scriptForFile` 匹配用）。 */
const SCRIPT_PRIORITY: readonly string[] = [...PRIMARY_SCRIPT_NAMES, 'build']

/** 锁文件 → 包管理器（顺序 = pnpm → yarn → npm，见文件头）。 */
const LOCKFILES: readonly { readonly file: string; readonly manager: PackageManager }[] = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'pnpm-workspace.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'npm-shrinkwrap.json', manager: 'npm' },
]

/** 文件名（不含目录；POSIX 归一）。 */
function fileNameOf(path: string): string {
  const normalized = normalizePath(path)
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * 从 `package.json` 文本解析 `packageManager` 字段。
 * @param text - package.json 文本。
 * @returns 包管理器或 undefined。
 */
export function packageManagerFromField(text: string): PackageManager | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const field = (parsed as { readonly packageManager?: unknown }).packageManager
    if (typeof field !== 'string') return undefined
    const head = field.split('@')[0]
    return head === 'npm' || head === 'pnpm' || head === 'yarn' ? head : undefined
  } catch {
    return undefined
  }
}

/**
 * 由 package.json 文本 + 同目录文件清单推断包管理器。
 *
 * @param packageJsonText - package.json 文本（可空）。
 * @param entries - 同一目录下的文件名。
 * @param fallback - 都没有时的兜底（默认 npm）。
 * @returns 包管理器。
 */
export function detectPackageManager(
  packageJsonText: string | undefined,
  entries: readonly string[],
  fallback: PackageManager = 'npm',
): PackageManager {
  if (packageJsonText !== undefined) {
    const declared = packageManagerFromField(packageJsonText)
    if (declared !== undefined) return declared
  }
  const present = new Set(entries)
  for (const manager of ['pnpm', 'yarn', 'npm'] as const) {
    for (const [file, owner] of LOCKFILES.map((entry) => [entry.file, entry.manager] as const)) {
      if (owner === manager && present.has(file)) return manager
    }
  }
  return fallback
}

/**
 * 解析 package.json 的 `scripts`（只收字符串命令）。
 * @param text - package.json 文本。
 * @returns 脚本名 → 命令（坏 JSON 返回空对象）。
 */
export function packageScriptsOf(text: string | undefined): Record<string, string> {
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const scripts = (parsed as { readonly scripts?: unknown }).scripts
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return {}
    const out: Record<string, string> = {}
    for (const [name, command] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof command === 'string' && command.trim() !== '') out[name] = command.trim()
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 第 N 个字符所在的 1-based 行号。
 * @param text - 全文。
 * @param index - 字符下标。
 * @returns 行号。
 */
function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

/**
 * 在 package.json 原文里找脚本名的行号（找不到时 1）。
 * @param text - package.json 文本。
 * @param name - 脚本名。
 * @returns 1-based 行号。
 */
export function scriptLineOf(text: string, name: string): number {
  const match = new RegExp(`"${name.replaceAll(/[$()*+.?[\\\]^{|}]/gu, '\\$&')}"\\s*:`, 'u').exec(text)
  return match === null ? 1 : lineAt(text, match.index)
}

/**
 * 一个脚本命令是否点名了这个文件。
 *
 * 判据：命令里出现**工作区相对路径**（`src/main.ts` / `./src/main.ts`）或
 * 文件名本身，且文件名前后是路径/空白边界（避免 `main.ts` 命中 `domain.tsx`）。
 *
 * @param command - 脚本命令原文。
 * @param file - 工作区相对文件路径。
 * @returns 命中时 true。
 */
export function scriptMentionsFile(command: string, file: string): boolean {
  const relative = normalizePath(file).replace(/^\.\//u, '')
  if (relative === '') return false
  const candidates = [relative, `./${relative}`, fileNameOf(relative)]
  for (const candidate of candidates) {
    if (candidate === '') continue
    const escaped = candidate.replaceAll(/[$()*+.?[\\\]^{|}]/gu, '\\$&')
    if (new RegExp(`(?:^|[\\s"'=/])${escaped}(?:$|[\\s"';,])`, 'u').test(command)) return true
  }
  return false
}

/**
 * 按优先级挑一条点名了这个文件的脚本。
 * @param scripts - 脚本名 → 命令。
 * @param text - package.json 原文（取行号）。
 * @param file - 工作区相对文件路径。
 * @returns 命中的脚本；没有 undefined。
 */
export function scriptForFileOf(
  scripts: Readonly<Record<string, string>>,
  text: string,
  file: string,
): ProjectScript | undefined {
  const names = [...SCRIPT_PRIORITY, ...Object.keys(scripts).filter((name) => !SCRIPT_PRIORITY.includes(name)).sort()]
  for (const name of names) {
    const command = scripts[name]
    if (command === undefined) continue
    if (!scriptMentionsFile(command, file)) continue
    return { name, command, line: scriptLineOf(text, name) }
  }
  return undefined
}

/**
 * 一组目录里第一个存在的候选（近的目录优先）。
 * @param fs - 探测能力。
 * @param candidates - 绝对路径候选（按优先级）。
 * @returns 命中的路径。
 */
async function firstExisting(fs: ProbeFs, candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await fs.exists(candidate)) return candidate
  }
  return undefined
}

/**
 * 可执行文件候选（`.bin` 优先；Windows 依次 `.cmd` / `.exe` / 裸名）。
 * @param directory - 项目目录。
 * @param name - 可执行文件名（`tsx` / `ts-node`）。
 * @param platform - 平台。
 * @returns 候选绝对路径。
 */
function binCandidates(directory: string, name: string, platform: string): string[] {
  const bin = joinPath(directory, 'node_modules', '.bin', name)
  if (platform !== 'win32') return [bin]
  return [`${bin}.cmd`, `${bin}.exe`, bin]
}

/** 文件所在目录到工作区根的搜索目录（近的在前）。 */
function runnerSearchDirectories(root: string, file: string | undefined): readonly string[] {
  const normalizedRoot = normalizePath(root)
  if (file === undefined || file.trim() === '') return [normalizedRoot]
  const absolute = normalizePath(file.startsWith('/') ? file : joinPath(normalizedRoot, file))
  return directoriesUpTo(parentOf(absolute), normalizedRoot)
}

/**
 * 检测项目运行器（tsx / ts-node）与包管理器事实。
 *
 * @param fs - 探测能力。
 * @param root - 工作区根（绝对）。
 * @param file - 工作区相对文件路径（可选：monorepo 里从文件目录向上找运行器）。
 * @param platform - 平台（缺省 `process.platform`）。
 * @returns 事实（缺的字段省略）。
 */
export async function detectProjectRunners(
  fs: ProbeFs,
  root: string,
  file?: string,
  platform: string = process.platform,
): Promise<ProjectRunners> {
  const normalizedRoot = normalizePath(root)
  const directories = runnerSearchDirectories(normalizedRoot, file)
  const tsxCandidates: string[] = []
  const tsNodeCandidates: string[] = []
  for (const directory of directories) {
    tsxCandidates.push(
      ...binCandidates(directory, 'tsx', platform),
      joinPath(directory, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    )
    tsNodeCandidates.push(
      ...binCandidates(directory, 'ts-node', platform),
      joinPath(directory, 'node_modules', 'ts-node', 'dist', 'bin.js'),
    )
  }
  const tsx = await firstExisting(fs, tsxCandidates)
  const tsNode = await firstExisting(fs, tsNodeCandidates)

  // package.json：根优先；根没有时用最近的（文件所在目录）。
  const packageJsonDirectories = [...directories].sort((left, right) => {
    if (left === normalizedRoot) return -1
    if (right === normalizedRoot) return 1
    return left.length - right.length
  })
  const packageJsonCandidates: { directory: string; path: string }[] = []
  for (const directory of packageJsonDirectories) {
    packageJsonCandidates.push({ directory, path: joinPath(directory, 'package.json') })
  }
  let packageJsonPath: string | undefined
  let packageText: string | undefined
  let packageDir: string | undefined
  for (const candidate of packageJsonCandidates) {
    const text = await fs.readText(candidate.path)
    if (text === undefined) continue
    packageJsonPath = candidate.path
    packageText = text
    packageDir = candidate.directory
    break
  }

  // 包管理器：字段 > 锁文件（在 package.json 所在目录与工作区根都看一眼） >
  // 全局设置兜底（本层不知道设置，调用方可以覆盖——这里只用 npm）。
  let packageManager: PackageManager = 'npm'
  let packageManagerSource: ProjectRunners['packageManagerSource'] = 'default'
  if (packageText !== undefined) {
    const declared = packageManagerFromField(packageText)
    if (declared !== undefined) {
      packageManager = declared
      packageManagerSource = 'package.json'
    }
  }
  if (packageManagerSource === 'default') {
    const lockDirs = [...new Set([normalizedRoot, packageDir].filter((dir): dir is string => dir !== undefined))]
    for (const manager of ['pnpm', 'yarn'] as const) {
      for (const directory of lockDirs) {
        const hit = LOCKFILES.find((entry) => entry.manager === manager && entry.file !== 'package-lock.json')
        if (hit !== undefined && (await fs.exists(joinPath(directory, hit.file)))) {
          packageManager = manager
          packageManagerSource = 'lockfile'
          break
        }
      }
      if (packageManagerSource !== 'default') break
    }
    if (packageManagerSource === 'default') {
      for (const directory of lockDirs) {
        const hasNpmLock =
          (await fs.exists(joinPath(directory, 'package-lock.json'))) ||
          (await fs.exists(joinPath(directory, 'npm-shrinkwrap.json')))
        if (hasNpmLock) {
          packageManager = 'npm'
          packageManagerSource = 'lockfile'
          break
        }
      }
    }
  }

  /*
   * 脚本：根 + 文件所在项目目录的 package.json（近的在前；根兜底）。
   * `scriptForFile` 必须看**最近的**项目 package.json：monorepo 里脚本通常写在
   * 子包（`packages/app/package.json`），只读根 package.json 会漏。
   */
  const scripts: ProjectScript[] = []
  const seenScripts = new Set<string>()
  let scriptForFile: ProjectScript | undefined
  for (const directory of [...directories].sort((left, right) => left.length - right.length)) {
    const path = joinPath(directory, 'package.json')
    const text = directory === packageDir && packageText !== undefined ? packageText : await fs.readText(path)
    if (text === undefined) continue
    const ownScripts = packageScriptsOf(text)
    for (const [name, command] of Object.entries(ownScripts)) {
      if (seenScripts.has(name)) continue
      seenScripts.add(name)
      scripts.push({ name, command, line: scriptLineOf(text, name) })
    }
    if (scriptForFile === undefined && file !== undefined) {
      scriptForFile = scriptForFileOf(ownScripts, text, file)
    }
  }

  return {
    packageManager,
    packageManagerSource,
    ...(packageJsonPath === undefined ? {} : { packageJsonPath }),
    scripts,
    ...(scriptForFile === undefined ? {} : { scriptForFile }),
    ...(tsx === undefined ? {} : { tsx }),
    ...(tsNode === undefined ? {} : { tsNode }),
  }
}

/** 包管理器 → `run` 前缀（`npm run` / `pnpm run` / `yarn run`）。 */
export function packageManagerRunArgv(manager: PackageManager, script: string): readonly string[] {
  return [manager, 'run', script]
}

/** 包管理器 → 安装 devDependency 的固定 argv（环境检查的 install 动作；不经过 shell）。 */
export function packageManagerInstallDevArgv(manager: PackageManager, spec: string): readonly string[] {
  if (manager === 'pnpm') return ['pnpm', 'add', '--save-dev', '--ignore-scripts', spec]
  if (manager === 'yarn') return ['yarn', 'add', '--dev', '--ignore-scripts', spec]
  return ['npm', 'install', '--save-dev', '--ignore-scripts', spec]
}

export { baseNameOf }
