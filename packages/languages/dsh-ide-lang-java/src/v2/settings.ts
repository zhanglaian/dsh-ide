/**
 * Java 语言服务的 v2 设置适配器（ADR-0038）。
 *
 * 把平台 `settingsOf('java#jdtls', root)` 解析出的声明式设置（schema 默认 → 用户
 * 全局 → 工作区项目）映射到宿主 `JavaLanguageServiceHost` 认识的两种消费形状：
 *
 * - `LanguageServiceSettingsPort`（`artifact(serviceId, root, artifactId)`）：显式
 *   `installPolicy`（auto / manual）同时决定 server 与 jdk 产物模式；缺省或非法时
 *   保持既有行为，由 `binary.path` / `jdkPath` 是否非空推断 manual / auto。
 * - `JavaServiceSettings`（`enabled` / `maxHeapMb` / 下载覆盖）：给 host 的
 *   `resolveServer` / `inspect` / 安装候选读取。
 *
 * 兼容规则：
 * - v2 的 global / project 层显式写过某字段时，该层的生效值优先（未设置
 *   `installPolicy` 时项目清空 `binary.path` 即回到自动，不被旧插件 Config 拉回
 *   manual）；
 * - 没有任何 v2 层显式写过的字段，才回退到插件 Config 兜底（`javaEnabled` /
 *   `jdtlsMaxHeapMb` / `jdtlsPath` / 下载覆盖）与内置默认值。
 *
 * `binary.arguments` / `binary.env` 不进入 host 的参数解析核心：由 v2 provider
 * 包装层在 host 产出的 LaunchSpec 上叠加（见 `providers.ts`）。
 */
import type { ProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { JavaServiceSettings } from '../language-service/host.js'
import type {
  LanguageServiceArtifactSettings,
  LanguageServiceEffectiveSettings,
  LanguageServiceEffectiveSource,
  LanguageServiceEffectiveValue,
  LanguageServiceSettingsPort,
} from '../language-service/ports.js'

/** canonical provider id（manifest 里的 `jdtls` provider）。 */
export const JAVA_LANGUAGE_SERVER_PROVIDER_ID = 'java#jdtls' as const satisfies ProviderId

/** server 产物 id（与 `JavaLanguageServiceHost` 的 SERVER_ARTIFACT_ID 一致）。 */
export const JAVA_SERVER_ARTIFACT_ID = 'server'

/** JDK 运行时产物 id（与 host 的 TEMURIN_RUNTIME_ID 一致）。 */
export const JAVA_JDK_ARTIFACT_ID = 'jdk'

/** 平台 `settingsOf` 返回的最小结构面（与 shared `ResolvedProviderSettings` 兼容）。 */
export interface JavaResolvedSettings {
  readonly value: Readonly<Record<string, unknown>>
  readonly layers?: {
    readonly defaults?: Readonly<Record<string, unknown>>
    readonly global?: Readonly<Record<string, unknown>>
    readonly project?: Readonly<Record<string, unknown>>
  }
  readonly issues?: readonly unknown[]
}

/** 平台设置查询的最小结构面（第二参 root 可选：兼容只支持单参的旧平台）。 */
export interface JavaSettingsPlatform {
  settingsOf?(providerId: ProviderId, root?: string): JavaResolvedSettings | undefined
}

/** 设置适配器构造选项。 */
export interface JavaSettingsAdapterOptions {
  readonly platform: JavaSettingsPlatform
  /** canonical provider id；缺省 `java#jdtls`。 */
  readonly providerId?: ProviderId
  /**
   * 插件 Config 兜底（仅用于 v2 global / project 没有显式设置的字段）。
   * 键为 `JavaServiceSettings` 的本地设置形状；未给出的字段继续用 schema/内置默认。
   */
  readonly fallback?: Partial<JavaServiceSettings> | undefined
}

/** 适配器：给 `JavaLanguageServiceHost` 与 provider 包装层共用的 v2 设置读取。 */
export interface JavaV2SettingsAdapter {
  /** 解析某工作区根生效的宿主设置（enabled / maxHeapMb / 下载覆盖等）。 */
  settingsOf(root?: string): JavaServiceSettings
  /** 解析某工作区根的原始 v2 设置值（schema 默认 + global + project）。 */
  resolvedValueOf(root?: string): Readonly<Record<string, unknown>>
  /** host 的产物设置端口（`artifact()` 决定 manual / auto 与路径）。 */
  readonly settingsPort: LanguageServiceSettingsPort
  /** host 选项 `artifactSettings` 的 getter 形式。 */
  readonly artifactSettings: () => LanguageServiceSettingsPort
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function hasOwnKey(record: Readonly<Record<string, unknown>> | undefined, key: string): boolean {
  return (
    record !== undefined &&
    Object.prototype.hasOwnProperty.call(record, key) &&
    record[key] !== undefined
  )
}

function positiveFiniteOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 合并 context.settings 与平台按 root 解析出的 v2 值（后者的字段优先）。 */
export function mergeJavaV2Settings(
  base: Readonly<Record<string, unknown>> | undefined,
  override: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const left = recordOf(base) ?? {}
  const right = recordOf(override)
  if (right === undefined) return left
  const merged: Record<string, unknown> = { ...left, ...right }
  const leftBinary = recordOf(left['binary'])
  const rightBinary = recordOf(right['binary'])
  if (rightBinary !== undefined) {
    merged['binary'] = { ...(leftBinary ?? {}), ...rightBinary }
  }
  return merged
}

/**
 * 从平台解析结果里挑出 global / project 层**显式**写过的字段（值取解析后的生效值）。
 *
 * provider 包装层用它叠加在 `context.settings` 之上：核心尚未按 root 解析上下文时，
 * 显式层仍能覆盖默认/旧值；同时不会用默认值把调用方显式传入的 context 设置盖掉。
 * 没有层信息（旧宿主 / 最小替身）时返回完整 value。
 */
export function javaExplicitSettingsPatchOf(
  resolution: JavaResolvedSettings | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (resolution === undefined) return undefined
  const value = recordOf(resolution.value)
  if (value === undefined) return undefined
  const layers = resolution.layers
  if (layers === undefined) return value
  const global = recordOf(layers.global) ?? {}
  const project = recordOf(layers.project) ?? {}
  const patch: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(global), ...Object.keys(project)])) {
    if (key === 'binary') {
      const globalBinary = recordOf(global['binary']) ?? {}
      const projectBinary = recordOf(project['binary']) ?? {}
      const valueBinary = recordOf(value['binary']) ?? {}
      const binaryPatch: Record<string, unknown> = {}
      for (const child of new Set([...Object.keys(globalBinary), ...Object.keys(projectBinary)])) {
        if (Object.prototype.hasOwnProperty.call(valueBinary, child)) {
          binaryPatch[child] = valueBinary[child]
        }
      }
      if (Object.keys(binaryPatch).length > 0) patch['binary'] = binaryPatch
      continue
    }
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      patch[key] = value[key]
    }
  }
  return patch
}

/** `binary.arguments`：字符串数组（丢掉非字符串项；保留合法空串参数）。 */
export function javaBinaryArgumentsOf(
  settings: Readonly<Record<string, unknown>> | undefined,
): readonly string[] {
  const binary = recordOf(recordOf(settings)?.['binary'])
  const raw = binary?.['arguments']
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
}

/**
 * `binary.env`：`KEY=VALUE` 字符串数组 → 环境覆盖字典。
 *
 * value 可以包含 `=`（只按第一个 `=` 切分）；空串 / 没有 `=` / 空 key 的项忽略。
 */
export function javaBinaryEnvironmentOf(
  settings: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  const binary = recordOf(recordOf(settings)?.['binary'])
  const raw = binary?.['env']
  const out: Record<string, string> = {}
  if (!Array.isArray(raw)) return out
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const separator = entry.indexOf('=')
    if (separator <= 0) continue
    const key = entry.slice(0, separator).trim()
    if (key === '') continue
    out[key] = entry.slice(separator + 1)
  }
  return out
}

interface FieldLocator {
  readonly explicit: boolean
  readonly source: LanguageServiceEffectiveSource
}

function explicitFieldOf(
  layers: JavaResolvedSettings['layers'] | undefined,
  section: 'top' | 'binary',
  key: string,
): FieldLocator {
  // 平台没给层信息（旧宿主 / 最小替身）：无法区分默认与显式，按 value 优先。
  if (layers === undefined) return { explicit: true, source: 'builtin' }
  const global = recordOf(layers.global)
  const project = recordOf(layers.project)
  const globalField = section === 'binary' ? recordOf(global?.['binary']) : global
  const projectField = section === 'binary' ? recordOf(project?.['binary']) : project
  if (hasOwnKey(projectField, key)) return { explicit: true, source: 'project' }
  if (hasOwnKey(globalField, key)) return { explicit: true, source: 'global' }
  return { explicit: false, source: 'builtin' }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

function effectiveValue(value: string, source: LanguageServiceEffectiveSource): LanguageServiceEffectiveValue {
  return { value, source }
}

/**
 * 造 Java 语言服务的 v2 设置适配器。
 *
 * @param options - 平台设置查询面、canonical provider id 与插件 Config 兜底。
 * @returns 根感知的适配器（每次调用动态读取平台设置）。
 */
export function createJavaV2SettingsAdapter(options: JavaSettingsAdapterOptions): JavaV2SettingsAdapter {
  const providerId = options.providerId ?? JAVA_LANGUAGE_SERVER_PROVIDER_ID
  const fallback = options.fallback ?? {}
  const platform = options.platform

  const resolutionOf = (root?: string): JavaResolvedSettings | undefined => {
    const settingsOf = platform.settingsOf
    if (typeof settingsOf !== 'function') return undefined
    try {
      return settingsOf.call(platform, providerId, root)
    } catch {
      // 设置读取失败按无设置降级：默认 enabled / 自动定位 / 配置兜底。
      return undefined
    }
  }

  const derivedOf = (root?: string) => {
    const resolution = resolutionOf(root)
    const value = recordOf(resolution?.value) ?? {}
    const layers = recordOf(resolution?.layers) as JavaResolvedSettings['layers'] | undefined
    const binary = recordOf(value['binary'])

    const enabledField = explicitFieldOf(layers, 'top', 'enabled')
    const v2Enabled = typeof value['enabled'] === 'boolean' ? value['enabled'] : undefined
    const fallbackEnabled = typeof fallback.enabled === 'boolean' ? fallback.enabled : undefined
    const enabled = enabledField.explicit
      ? (v2Enabled ?? fallbackEnabled ?? true)
      : (fallbackEnabled ?? v2Enabled ?? true)

    const heapField = explicitFieldOf(layers, 'top', 'maxHeapMb')
    const v2Heap = positiveFiniteOf(value['maxHeapMb'])
    const fallbackHeap = positiveFiniteOf(fallback.maxHeapMb)
    const maxHeapMb = heapField.explicit
      ? (v2Heap ?? fallbackHeap ?? 1024)
      : (fallbackHeap ?? v2Heap ?? 1024)

    const pathField = explicitFieldOf(layers, 'binary', 'path')
    const v2Path = stringOf(binary?.['path'])
    const fallbackPath = nonEmpty(stringOf(fallback.path))
    let configuredServerPath: string
    let configuredServerSource: LanguageServiceEffectiveSource
    if (pathField.explicit) {
      configuredServerPath = v2Path ?? fallbackPath ?? ''
      configuredServerSource =
        v2Path !== undefined ? pathField.source : fallbackPath === undefined ? 'builtin' : 'global'
    } else {
      configuredServerPath = fallbackPath ?? ''
      configuredServerSource = fallbackPath === undefined ? 'builtin' : 'global'
    }

    const jdkField = explicitFieldOf(layers, 'top', 'jdkPath')
    const configuredJdkPath = stringOf(value['jdkPath']) ?? ''
    const configuredJdkSource: LanguageServiceEffectiveSource =
      configuredJdkPath === '' ? 'builtin' : jdkField.source

    const rawInstallPolicy = value['installPolicy']
    const installPolicy: 'auto' | 'manual' | undefined =
      rawInstallPolicy === 'auto' || rawInstallPolicy === 'manual'
        ? rawInstallPolicy
        : undefined
    const installPolicyField = explicitFieldOf(layers, 'top', 'installPolicy')
    const installPolicySource: LanguageServiceEffectiveSource =
      installPolicy === undefined ? 'builtin' : installPolicyField.source
    // 显式 auto 忽略配置路径；显式 manual 原样使用配置路径（空串也保留 manual）。
    const serverPath = installPolicy === 'auto' ? '' : configuredServerPath
    const serverSource: LanguageServiceEffectiveSource =
      installPolicy === 'auto' ? 'builtin' : configuredServerSource
    const jdkPath = installPolicy === 'auto' ? '' : configuredJdkPath
    const jdkSource: LanguageServiceEffectiveSource =
      installPolicy === 'auto' ? 'builtin' : configuredJdkSource

    return {
      resolution,
      value,
      enabled,
      maxHeapMb,
      installPolicy,
      installPolicySource,
      serverPath,
      serverSource,
      jdkPath,
      jdkSource,
      downloadUrl: typeof fallback.downloadUrl === 'string' ? fallback.downloadUrl : '',
      sha256: typeof fallback.sha256 === 'string' ? fallback.sha256 : '',
    }
  }

  const settingsPort: LanguageServiceSettingsPort = {
    async effective(_serviceId, root): Promise<LanguageServiceEffectiveSettings> {
      const derived = derivedOf(root)
      return {
        path: effectiveValue('', 'builtin'),
        version: effectiveValue('', 'builtin'),
        installPolicy: effectiveValue(
          derived.installPolicy ?? 'auto',
          derived.installPolicy === undefined ? 'builtin' : derived.installPolicySource,
        ),
        trace: effectiveValue('off', 'builtin'),
      }
    },
    async artifact(_serviceId, root, artifactId): Promise<LanguageServiceArtifactSettings> {
      const derived = derivedOf(root)
      if (artifactId === JAVA_SERVER_ARTIFACT_ID) {
        const serverPath = derived.serverPath
        if (derived.installPolicy !== undefined) {
          return {
            mode: effectiveValue(derived.installPolicy, derived.installPolicySource),
            path: effectiveValue(serverPath, derived.serverSource),
          }
        }
        return {
          mode: effectiveValue(
            serverPath === '' ? 'auto' : 'manual',
            serverPath === '' ? 'builtin' : derived.serverSource,
          ),
          path: effectiveValue(serverPath, derived.serverSource),
        }
      }
      if (artifactId === JAVA_JDK_ARTIFACT_ID) {
        const jdkPath = derived.jdkPath
        const source = derived.jdkSource
        if (derived.installPolicy !== undefined) {
          return {
            mode: effectiveValue(derived.installPolicy, derived.installPolicySource),
            path: effectiveValue(jdkPath, source),
          }
        }
        return {
          mode: effectiveValue(jdkPath === '' ? 'auto' : 'manual', jdkPath === '' ? 'builtin' : source),
          path: effectiveValue(jdkPath, source),
        }
      }
      return {
        mode: effectiveValue('auto', 'builtin'),
        path: effectiveValue('', 'builtin'),
      }
    },
  }

  return {
    settingsOf(root?: string): JavaServiceSettings {
      const derived = derivedOf(root)
      return {
        enabled: derived.enabled,
        path: derived.serverPath,
        maxHeapMb: derived.maxHeapMb,
        downloadUrl: derived.downloadUrl,
        sha256: derived.sha256,
      }
    },
    resolvedValueOf(root?: string): Readonly<Record<string, unknown>> {
      return derivedOf(root).value
    },
    settingsPort,
    artifactSettings: () => settingsPort,
  }
}
