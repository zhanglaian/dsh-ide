/**
 * **Node 项目模型**（票 10/11）：`package.json` 的 engines、包管理器、锁文件与脚本。
 *
 * 只读识别；不执行 npm/pnpm/yarn，也不安装依赖。包管理器选择用于：
 * - `node.packageManager` 环境检查；
 * - `npm-script` 的运行 argv（全局设置 `node.packageManager` 作为无锁文件时的兜底）。
 */
import { existsAsFile, readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'

/** Node 包管理器。 */
export type NodePackageManager = 'npm' | 'pnpm' | 'yarn'

/** 项目事实。 */
export interface NodeProjectFacts {
  readonly hasPackageJson: boolean
  /** `engines.node` 原文。 */
  readonly enginesNode?: string
  /** `.nvmrc` 原文。 */
  readonly nvmrc?: string
  /** `packageManager` 字段（`pnpm@9.1.0` → `pnpm`）。 */
  readonly declaredPackageManager?: NodePackageManager
  /** 由锁文件推断的包管理器。 */
  readonly lockfilePackageManager?: NodePackageManager
  /** 最终建议的包管理器（字段 > 锁文件 > undefined）。 */
  readonly packageManager?: NodePackageManager
  /** 声明与锁文件/多个锁文件互相矛盾时的候选。 */
  readonly packageManagerConflicts?: readonly NodePackageManager[]
  /** 命中的证据文件名。 */
  readonly evidence: readonly string[]
}

/** 锁文件 → 包管理器。 */
const LOCKFILES: readonly { readonly file: string; readonly manager: NodePackageManager }[] = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'pnpm-workspace.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'npm-shrinkwrap.json', manager: 'npm' },
]

/**
 * 从 `engines.node` / `.nvmrc` 解析最低版本（`20` / `20.11`）。
 * @param text - 版本要求。
 * @returns 版本或 undefined。
 */
export function minimumNodeOf(text: string | undefined): string | undefined {
  const value = (text ?? '').trim()
  if (value === '') return undefined
  const match = /(\d+)(?:\.(\d+))?/u.exec(value)
  if (match?.[1] === undefined) return undefined
  return match[2] === undefined ? match[1] : `${match[1]}.${match[2]}`
}

/**
 * 比较两个 Node 版本（只比数字段，后缀忽略）。
 * @param current - 当前版本（`24.22.0`）。
 * @param minimum - 最低版本（`20` / `20.11`）。
 * @returns current < minimum。
 */
export function nodeVersionBelow(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return false
  const parse = (value: string): readonly number[] =>
    value
      .replace(/^v/u, '')
      .split('.')
      .map((part) => Number.parseInt(part.replace(/\D/gu, ''), 10))
      .filter((value) => Number.isFinite(value))
  const a = parse(current)
  const b = parse(minimum)
  if (a.length === 0 || b.length === 0) return false
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    if (left !== right) return left < right
  }
  return false
}

/**
 * `package.json` 的粗读（只认 `engines.node` / `packageManager`）。
 * @param text - package.json 文本。
 * @returns 事实。
 */
export function packageJsonFactsOf(text: string | undefined): {
  readonly enginesNode?: string
  readonly packageManager?: NodePackageManager
} {
  if (text === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const engines = (parsed as { readonly engines?: unknown }).engines
    const engineNode =
      typeof engines === 'object' && engines !== null && typeof (engines as { node?: unknown }).node === 'string'
        ? ((engines as { node: string }).node)
        : undefined
    const field = (parsed as { readonly packageManager?: unknown }).packageManager
    const head = typeof field === 'string' ? field.split('@')[0] : undefined
    const manager = head === 'npm' || head === 'pnpm' || head === 'yarn' ? head : undefined
    return {
      ...(engineNode === undefined ? {} : { enginesNode: engineNode }),
      ...(manager === undefined ? {} : { packageManager: manager }),
    }
  } catch {
    return {}
  }
}

/**
 * 识别一个 Node 项目（只读）。
 * @param fs - 插件 fs。
 * @param root - 工作区根。
 * @param signal - 取消信号。
 * @returns 事实。
 */
export async function inspectNodeProject(
  fs: FsLike<unknown> | undefined,
  root: string,
  signal?: AbortSignal,
): Promise<NodeProjectFacts> {
  const evidence: string[] = []
  if (fs === undefined) return { hasPackageJson: false, evidence }
  const has = async (file: string): Promise<boolean> => {
    const exists = await existsAsFile(fs, root, file, signal)
    if (exists) evidence.push(file)
    return exists
  }
  const hasPackageJson = await has('package.json')
  const packageText = hasPackageJson ? await readFileIfPresent(fs, root, 'package.json', signal) : undefined
  const facts = packageJsonFactsOf(packageText)
  const nvmrc = await readFileIfPresent(fs, root, '.nvmrc', signal)
  const lockManagers: NodePackageManager[] = []
  for (const entry of LOCKFILES) {
    if (await has(entry.file)) {
      if (!lockManagers.includes(entry.manager)) lockManagers.push(entry.manager)
    }
  }
  const candidates = [...new Set([...(facts.packageManager === undefined ? [] : [facts.packageManager]), ...lockManagers])]
  const conflicts = candidates.length > 1 ? candidates : undefined
  const packageManager = facts.packageManager ?? lockManagers[0]
  return {
    hasPackageJson,
    ...(facts.enginesNode === undefined ? {} : { enginesNode: facts.enginesNode }),
    ...(nvmrc === undefined ? {} : { nvmrc: nvmrc.trim() }),
    ...(facts.packageManager === undefined ? {} : { declaredPackageManager: facts.packageManager }),
    ...(lockManagers.length === 0 ? {} : { lockfilePackageManager: lockManagers[0] }),
    ...(packageManager === undefined ? {} : { packageManager }),
    ...(conflicts === undefined ? {} : { packageManagerConflicts: conflicts }),
    evidence,
  }
}

/** 包管理器 → 运行命令（`npm run` / `pnpm run` / `yarn run`）。 */
export function packageManagerRunCommand(manager: NodePackageManager): readonly string[] {
  return [manager, 'run']
}
