/**
 * 这个项目该用哪个包管理器（npm / pnpm / yarn）。
 *
 * ## 为什么要单独一层
 *
 * gutter 上点 package.json 的 `dev` 脚本时，要生成 `pnpm run dev` 还是
 * `npm run dev` —— 猜错就是"依赖装不出来 / 脚本跑不起来"，而用户看不出
 * 为什么（两个命令长得几乎一样）。
 *
 * 判据来自**仓库里真实存在的锁文件**，不是用户设置：
 * 1. `package.json` 的 `packageManager` 字段（corepack 的约定，最权威）；
 * 2. `pnpm-lock.yaml` / `yarn.lock` / `package-lock.json`；
 * 3. 都没有时 npm（Node 自带，最不会错）。
 */

/** 支持的包管理器。 */
export type PackageManager = 'npm' | 'pnpm' | 'yarn'

/** 锁文件 → 包管理器。 */
const LOCKFILE_PM: Readonly<Record<string, PackageManager>> = {
  'pnpm-lock.yaml': 'pnpm',
  'pnpm-workspace.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
}

/**
 * 从 `package.json` 的 `packageManager` 字段解析。
 *
 * 形如 `"pnpm@9.1.0"`（corepack 写法）。认不出来返回 undefined。
 * @param text - package.json 文本。
 * @returns 包管理器或 undefined。
 */
export function packageManagerFromField(text: string): PackageManager | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const field = (parsed as { packageManager?: unknown }).packageManager
    if (typeof field !== 'string') return undefined
    const head = field.split('@')[0]
    return head === 'npm' || head === 'pnpm' || head === 'yarn' ? head : undefined
  } catch {
    return undefined
  }
}

/**
 * 由"目录里有哪些文件"推断包管理器。
 *
 * ⚠️ 顺序有讲究：`packageManager` 字段优先，其次锁文件。**pnpm 优先于 npm**：
 * pnpm 项目里偶尔会有残留的 `package-lock.json`（`npm i` 误跑过），
 * 那时用 npm 会把 pnpm 的符号链接布局搞坏。
 * @param packageJsonText - package.json 文本（可空）。
 * @param entries - 同一目录下的文件名。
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
  // pnpm → yarn → npm：见上面那段"为什么 pnpm 优先"
  for (const manager of ['pnpm', 'yarn', 'npm'] as const) {
    for (const [file, owner] of Object.entries(LOCKFILE_PM)) {
      if (owner === manager && present.has(file)) return manager
    }
  }
  return fallback
}

/**
 * 包管理器对应的可执行文件（argv[0]）。
 *
 * Windows 上 `pnpm` 是 `pnpm.cmd`，但**不要**在这里写 `.cmd`：
 * `wrapArgv()` 会把非 `.exe` 的命令包进 `cmd.exe`，由 cmd 按 PATHEXT 解析，
 * 写死 `.cmd` 反而在别的平台上错（`instance.ts` 里那层已经处理过这个坑）。
 * @param manager - 包管理器。
 * @returns 命令名。
 */
export function packageManagerCommand(manager: PackageManager): string {
  return manager
}
