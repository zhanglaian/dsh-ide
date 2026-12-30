/**
 * **Node 工具链规格**（票 10）：Node 运行时的解析、版本探测与环境注入。
 *
 * 解析只剩显式三层（`toolchain-explicit` 决策 2）：项目配置 `node` > 全局设置
 * `node.path`。不读 NVM_BIN / VOLTA_HOME / FNM_DIR / PATH、不扫 Homebrew 安装位、
 * 不枚举候选。
 *
 * 全局 Node 只影响**项目子进程**，绝不影响宿主（DSH 自己跑在 bundled Node 上）。
 */
import { existsAsFile, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'

/** 工具链设置字段类型（本地结构契约）。 */
export type NodeToolchainSettingType = 'path' | 'string' | 'enum' | 'boolean'

/** 枚举字段选项。 */
export interface NodeToolchainSettingOption {
  readonly value: string
  readonly label: string
}

/** 工具链设置字段声明。 */
export interface NodeToolchainSettingField {
  readonly key: string
  readonly label: string
  readonly type: NodeToolchainSettingType
  readonly default?: string
  readonly options?: readonly NodeToolchainSettingOption[]
  readonly placeholder?: string
  readonly secret?: boolean
}

/** 工具链解析上下文（本地结构契约）。 */
export interface NodeToolchainResolveContext {
  readonly root: string
  readonly platform: string
  readonly projectToolchain: Readonly<Record<string, string>>
  readonly settings?: Readonly<Record<string, string>>
}

/** 工具链解析结果（本地结构契约）。 */
export interface NodeToolchainResolvedPath {
  readonly path: string
  readonly version?: string
  readonly source?: 'project' | 'global'
  readonly wrapper?: boolean
}

/** Node 工具链规格（本地结构契约；v2 toolchain provider 的实现来源）。 */
export interface NodeToolchainSpec {
  readonly kind: string
  readonly label: string
  readonly settings?: readonly NodeToolchainSettingField[]
  readonly domain?: {
    readonly id: string
    readonly order: number
    readonly label: string
    readonly description?: string
  }
  readonly sectionOrder?: number
  readonly owner?: string
  readonly normalizePath: (raw: string, platform: string) => string
  readonly probeVersion: (path: string) => Promise<string | undefined>
  readonly resolve: (ctx: NodeToolchainResolveContext) => Promise<NodeToolchainResolvedPath | undefined>
  readonly envOf: (
    resolved: NodeToolchainResolvedPath,
    base: Readonly<Record<string, string>>,
    platform: string,
  ) => Record<string, string>
}

/** 工具链种类名。 */
export const NODE_TOOLCHAIN_KIND = 'node'

/** 解释器文件名。 */
function nodeName(platform: string): string {
  return platform === 'win32' ? 'node.exe' : 'node'
}

/** 目录分隔符。 */
function separatorOf(platform: string): string {
  return platform === 'win32' ? '\\' : '/'
}

/** 去尾分隔符。 */
function trimTrailing(value: string): string {
  return value.replace(/[/\\]+$/u, '')
}

/**
 * 用户输入 → node 可执行文件。
 * @param raw - 安装目录 / bin / 可执行文件 / 命令名。
 * @param platform - 平台。
 * @returns 可执行文件路径。
 */
export function nodeExecutableOf(raw: string, platform: string): string {
  const value = trimTrailing(raw.trim())
  if (value === '') return ''
  if (!/[/\\]/u.test(value)) return value
  const sep = separatorOf(platform)
  if (/[/\\](?:bin|Scripts)[/\\][^/\\]+$/u.test(value)) return value
  return `${value}${sep}${'bin'}${sep}${nodeName(platform)}`
}

/**
 * 从 `node --version` 输出解析版本（`v24.22.0` → `24.22.0`）。
 * @param text - 输出。
 * @returns 版本或 undefined。
 */
export function nodeVersionOf(text: string): string | undefined {
  const match = /v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/u.exec(text)
  return match?.[1]
}

/** 规格依赖。 */
export interface NodeToolchainDeps {
  readonly fs: () => FsLike<unknown> | undefined
  readonly run?: (
    argv: readonly string[],
    options: { readonly cwd: string; readonly platform: string },
  ) => Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>
}

/** 全局设置里的路径。 */
function globalValue(ctx: NodeToolchainResolveContext): string {
  return (ctx.settings?.path ?? '').trim()
}

/**
 * 造 Node 工具链规格（v2 toolchain provider 的实现来源；v1 ToolchainSpec 注册已删除）。
 * @param deps - fs / 子进程。
 * @returns 规格。
 */
export function createNodeToolchain(deps: NodeToolchainDeps): NodeToolchainSpec {
  return {
    kind: NODE_TOOLCHAIN_KIND,
    label: 'Node.js',
    // IDE 配置（票 03）：Node 运行时归 TypeScript / JavaScript 域；节内 order = 10。
    domain: { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' },
    owner: 'dsh-ide-runtime-node',
    sectionOrder: 10,
    settings: [
      { key: 'path', label: 'toolchain.node.path', type: 'path' },
      {
        key: 'packageManager',
        label: 'toolchain.node.packageManager',
        type: 'enum',
        options: [
          { value: 'auto', label: 'auto' },
          { value: 'npm', label: 'npm' },
          { value: 'pnpm', label: 'pnpm' },
          { value: 'yarn', label: 'yarn' },
        ],
      },
    ],

    normalizePath: (raw, platform) => nodeExecutableOf(raw, platform),

    probeVersion: async (path) => {
      const run = deps.run
      if (run === undefined || path.trim() === '') return undefined
      try {
        const result = await run([path, '--version'], { cwd: '.', platform: process.platform })
        return nodeVersionOf(`${result.out}\n${result.err}`)
      } catch {
        return undefined
      }
    },

    resolve: async (ctx): Promise<NodeToolchainResolvedPath | undefined> => {
      const fs = deps.fs()
      const existing = async (path: string): Promise<boolean> => {
        if (path === '') return false
        if (fs === undefined) return true
        try {
          return await existsAsFile(fs, '', path)
        } catch {
          return false
        }
      }
      // 只剩显式三层：项目配置 > 全局设置。都没有就是没有（不读 NVM_BIN / PATH）。
      const project = (ctx.projectToolchain[NODE_TOOLCHAIN_KIND] ?? '').trim()
      if (project !== '') {
        const path = nodeExecutableOf(project, ctx.platform)
        if (await existing(path)) return { path, source: 'project' }
        return undefined
      }
      const global = globalValue(ctx)
      if (global !== '') {
        const path = nodeExecutableOf(global, ctx.platform)
        if (await existing(path)) return { path, source: 'global' }
        return undefined
      }
      return undefined
    },

    envOf: (resolved, base, platform) => {
      const out: Record<string, string> = { ...base }
      const executable = resolved.path.trim()
      if (executable === '' || !/[/\\]/u.test(executable)) return out
      const dir = executable.replace(/[/\\][^/\\]+$/u, '')
      const current = out.PATH ?? out.Path ?? ''
      out.PATH = current === '' ? dir : `${dir}${platform === 'win32' ? ';' : ':'}${current}`
      return out
    },
  }
}
