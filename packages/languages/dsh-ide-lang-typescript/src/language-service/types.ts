/**
 * 语言服务适配器的本地结构契约（W7：v2-only）。
 *
 * 形状原来是 shared 的 v1 language / language-service 模块 的 v1 类型；
 * 包的 v2 language-server provider 需要这些事实（启动规格 / 检查 / 产物 / 设置），
 * 但不再 import v1 shared 模块，因此在包内保留结构等价的一份。
 */
import type { LanguageId } from '../contracts.js'

/** 解析语言服务启动命令时的上下文。 */
export interface LspResolveContext {
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** 一条可用的语言服务启动命令 + 初始化事实。 */
export interface LspServerSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly options?: Readonly<Record<string, unknown>>
  readonly initializationOptions?: Readonly<Record<string, unknown>>
  readonly settings?: Readonly<Record<string, unknown>>
  readonly clientCapabilities?: Readonly<Record<string, unknown>>
  readonly languageIdMap?: Readonly<Record<LanguageId, string>>
}

/** 语言服务可用性检测。 */
export interface LspInspection {
  readonly available: boolean
  readonly reason?: string
  readonly hint?: string
}

/** 服务的安装/探测能力声明（核心按 `kind` 执行）。 */
export interface LanguageServicePackageInstallSpec {
  readonly kind: 'package'
  readonly manager: string
  readonly package: string
  readonly version: string
  readonly bin: string
  readonly verification?: string
  readonly integrity?: { readonly url: string; readonly sha256: string }
  readonly sizeBytes?: number
  readonly license?: string
  readonly overrides?: Readonly<Record<string, unknown>>
  readonly reason?: string
}

/** 归档安装声明（形状与核心契约兼容）。 */
export interface LanguageServiceArtifactInstallSpec {
  readonly kind: 'artifact'
  readonly verification: 'sha256'
  readonly candidates: (probe: unknown) => Promise<readonly unknown[]>
}

/** 一条声明式安装计划。 */
export type LanguageServiceInstallPlan =
  | LanguageServicePackageInstallSpec
  | LanguageServiceArtifactInstallSpec

/** 环境变量映射（允许 undefined）。 */
export type LanguageServiceEnv = Readonly<Record<string, string | undefined>>

/** `workspace/configuration` 的应答形状。 */
export type LanguageServiceSettings = Readonly<Record<string, unknown>>

/** 可用性 / 版本 / 安装提示。 */
export interface LanguageServiceInspection extends LspInspection {
  readonly version?: string
  readonly source?: string
}

/** 一件产物的状态事实（纯探测）。 */
export interface LanguageServiceArtifactFact {
  readonly available: boolean
  readonly path?: string
  readonly version?: string
  readonly source: 'managed' | 'project' | 'discovered' | 'configured' | 'missing'
  readonly reason?: string
}

/** IDE 配置域声明（结构子集）。 */
export interface IdeConfigDomainDeclaration {
  readonly id: string
  readonly order: number
  readonly label: string
  readonly description?: string
}

/** 一件产物的声明。 */
export interface LanguageServiceArtifact {
  readonly id: string
  readonly role: 'server' | 'runtime'
  readonly label: string
  readonly labelKey: string
  readonly auto:
    | { readonly kind: 'managed'; readonly install: LanguageServiceInstallPlan }
    | { readonly kind: 'discover'; readonly reason: string }
  readonly requiredForStartup?: boolean
  readonly minVersion?: string
  readonly shared?: {
    readonly domain: IdeConfigDomainDeclaration
    readonly serviceId: string
  }
  readonly inspect: (context: LspResolveContext) => Promise<LanguageServiceArtifactFact>
}

/** 支持的能力位。 */
export type LanguageServiceCapability =
  | 'definition'
  | 'declaration'
  | 'typeDefinition'
  | 'references'
  | 'implementation'
  | 'hover'
  | 'completion'
  | 'documentSymbols'
  | 'workspaceSymbols'
  | 'diagnostics'
  | 'rename'

/** 一个可信源码根。 */
export interface LanguageServiceSourceRoot {
  readonly path: string
  readonly kind: 'workspace' | 'server' | 'toolchain' | 'dependency'
  readonly label?: string
}

/** 一种语言服务的适配器定义（本包宿主 `definition()` 的返回形状）。 */
export interface TypeScriptLanguageServiceAdapter {
  readonly id: string
  readonly label: string
  readonly statusLabelKey?: string
  readonly logLabel?: string
  readonly domain?: IdeConfigDomainDeclaration
  readonly sectionOrder?: number
  readonly owner?: string
  readonly languageIds: readonly LanguageId[]
  readonly resolveServer: (context: LspResolveContext) => Promise<LspServerSpec | undefined>
  readonly inspect?: (context: LspResolveContext) => Promise<LanguageServiceInspection>
  readonly settingsFor?: (root: string, env: LanguageServiceEnv) => Promise<LanguageServiceSettings>
  readonly installPlan?: LanguageServiceInstallPlan
  readonly artifacts?: readonly LanguageServiceArtifact[]
  readonly capabilities?: readonly LanguageServiceCapability[]
  readonly sourceRoots?: (context: LspResolveContext) => Promise<readonly LanguageServiceSourceRoot[]>
}

/** 可信源码根收集器（去重 + 归一斜杠/尾部分隔符）。 */
export function createSourceRootCollector(): {
  add(path: string, kind: LanguageServiceSourceRoot['kind'], label?: string): void
  roots(): readonly LanguageServiceSourceRoot[]
} {
  const out: LanguageServiceSourceRoot[] = []
  const seen = new Set<string>()
  return {
    add(path: string, kind: LanguageServiceSourceRoot['kind'], label?: string): void {
      const trimmed = path.replaceAll('\\', '/').replace(/\/+$/u, '')
      if (trimmed === '' || seen.has(trimmed)) return
      seen.add(trimmed)
      out.push({ path: trimmed, kind, ...(label === undefined ? {} : { label }) })
    },
    roots(): readonly LanguageServiceSourceRoot[] {
      return out
    },
  }
}

/**
 * 从候选包目录里找第一份存在 `package.json` 的根。
 *
 * @param candidates - 候选目录。
 * @param exists - 文件存在性探测。
 * @returns 命中的包根；都没有时 undefined。
 */
export async function serverPackageRootOf(
  candidates: readonly string[],
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await exists(`${candidate}/package.json`)) return candidate
  }
  return undefined
}
