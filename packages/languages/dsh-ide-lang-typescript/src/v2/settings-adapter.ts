/**
 * W8：TypeScript language-server 的 v2 设置适配器。
 *
 * 把 `platform.settingsOf('typescript#language-server', root).value` 映射回语言服务宿主
 * 现有的 `LanguageServiceSettingsPort` 形状（`artifact()` 只区分 auto/manual），并给
 * provider 的 `resolveServer()` / `inspect()` 提供 `enabled` / `binary.arguments` /
 * `binary.env` 的运行时读取。显式 `installPolicy`（auto / manual）同时决定 server 与
 * typescript 产物模式；缺省或非法时保持由 `binary.path` / `typescriptPath` 是否非空
 * 推断的旧行为。
 *
 * 结构类型而不是 import 内核的 `LanguagePlatform`：语言包不依赖内核运行时；旧宿主 /
 * 最小测试替身可以没有 `settingsOf`（此时适配器返回 undefined / 空值，宿主按内置默认
 * 工作，不抛）。
 */
import type { LanguageServerLaunchSpec, ProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import { SERVER_ARTIFACT_ID } from '../language-service/definition.js'
import { TYPESCRIPT_RUNTIME_ID } from '../language-service/locate.js'
import type {
  LanguageServiceArtifactSettings,
  LanguageServiceEffectiveSettings,
  LanguageServiceEffectiveSource,
  LanguageServiceEffectiveValue,
  LanguageServiceSettingsPort,
} from '../language-service/ports.js'
import {
  BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  BUILTIN_LANGUAGE_SERVICE_SETTINGS,
} from '../language-service/ports.js'

/** `settingsOf` 的层快照（只用来推断生效来源；缺省按 builtin）。 */
export interface ProviderSettingsLayers {
  readonly defaults?: Readonly<Record<string, unknown>>
  readonly global?: Readonly<Record<string, unknown>>
  readonly project?: Readonly<Record<string, unknown>>
}

/** `platform.settingsOf(...)` 的最小返回形状（真实内核的 `ResolvedProviderSettings` 满足）。 */
export interface ProviderSettingsSnapshot {
  readonly value: Readonly<Record<string, unknown>>
  readonly layers?: ProviderSettingsLayers
}

/** v2 平台的设置查询最小面（`settingsOf` 可缺省；第二参 root 由内核按工作区解析）。 */
export interface ProviderSettingsPlatform {
  settingsOf?(
    providerId: ProviderId,
    root?: string,
  ): ProviderSettingsSnapshot | undefined
}

/** 语言服务器被 `enabled: false` 禁用时 `inspect()` 给出的可读原因。 */
export const LANGUAGE_SERVER_DISABLED_REASON =
  'language server is disabled by the "enabled" setting'

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function binaryOf(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  const binary = value['binary']
  return isRecord(binary) ? binary : undefined
}

function layerRecordOf(
  layers: ProviderSettingsLayers | undefined,
  layer: 'global' | 'project',
): Readonly<Record<string, unknown>> | undefined {
  if (layers === undefined) return undefined
  const raw = layers[layer]
  return isRecord(raw) ? raw : undefined
}

function layerHasPath(
  layer: Readonly<Record<string, unknown>> | undefined,
  kind: 'binary' | 'typescriptPath',
): boolean {
  if (layer === undefined) return false
  if (kind === 'binary') {
    const binary = binaryOf(layer)
    return binary !== undefined && typeof binary['path'] === 'string' && binary['path'].trim() !== ''
  }
  const raw = layer['typescriptPath']
  return typeof raw === 'string' && raw.trim() !== ''
}

/** 手动路径来自项目层 / 全局层 / 内置默认（不猜测其它来源）。 */
function sourceOfSetting(
  layers: ProviderSettingsLayers | undefined,
  kind: 'binary' | 'typescriptPath',
): LanguageServiceEffectiveSource {
  if (layerHasPath(layerRecordOf(layers, 'project'), kind)) return 'project'
  if (layerHasPath(layerRecordOf(layers, 'global'), kind)) return 'global'
  return 'builtin'
}

type InstallPolicy = 'auto' | 'manual'

function installPolicyOf(value: Readonly<Record<string, unknown>>): InstallPolicy | undefined {
  const raw = value['installPolicy']
  return raw === 'auto' || raw === 'manual' ? raw : undefined
}

function layerInstallPolicyOf(
  layer: Readonly<Record<string, unknown>> | undefined,
): InstallPolicy | undefined {
  if (layer === undefined) return undefined
  const raw = layer['installPolicy']
  return raw === 'auto' || raw === 'manual' ? raw : undefined
}

/** 显式 `installPolicy` 来自项目层 / 全局层 / 内置默认（不猜测其它来源）。 */
function installPolicySourceOf(
  layers: ProviderSettingsLayers | undefined,
): LanguageServiceEffectiveSource {
  if (layerInstallPolicyOf(layerRecordOf(layers, 'project')) !== undefined) return 'project'
  if (layerInstallPolicyOf(layerRecordOf(layers, 'global')) !== undefined) return 'global'
  return 'builtin'
}

function effectiveSettingsOf(
  snapshot: ProviderSettingsSnapshot | undefined,
): LanguageServiceEffectiveSettings {
  const value = snapshot !== undefined && isRecord(snapshot.value) ? snapshot.value : {}
  const binary = binaryOf(value)
  const rawPath = binary !== undefined && typeof binary['path'] === 'string' ? binary['path'] : ''
  const policy = installPolicyOf(value)
  const path: LanguageServiceEffectiveValue =
    policy === 'auto' || (policy !== 'manual' && rawPath.trim() === '')
      ? BUILTIN_LANGUAGE_SERVICE_SETTINGS.path
      : { value: rawPath, source: sourceOfSetting(snapshot?.layers, 'binary') }
  // 旧四字段仍保持完整形状：trace 固定 builtin 'off'（tls 用默认日志级别），
  // version 保留内置默认值以兼容旧宿主；显式 installPolicy 如实反映，缺省保持内置值。
  const installPolicy: LanguageServiceEffectiveValue =
    policy === undefined
      ? BUILTIN_LANGUAGE_SERVICE_SETTINGS.installPolicy
      : { value: policy, source: installPolicySourceOf(snapshot?.layers) }
  return { ...BUILTIN_LANGUAGE_SERVICE_SETTINGS, path, installPolicy }
}

function artifactSettingsOf(
  rawPath: unknown,
  layers: ProviderSettingsLayers | undefined,
  kind: 'binary' | 'typescriptPath',
  policy: InstallPolicy | undefined,
): LanguageServiceArtifactSettings {
  const path = typeof rawPath === 'string' ? rawPath : ''
  if (policy === 'auto') return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
  if (policy === 'manual') {
    return {
      mode: { value: 'manual', source: installPolicySourceOf(layers) },
      path: {
        value: path,
        source: path.trim() === '' ? 'builtin' : sourceOfSetting(layers, kind),
      },
    }
  }
  if (path.trim() === '') return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
  const source = sourceOfSetting(layers, kind)
  return {
    mode: { value: 'manual', source },
    path: { value: path, source },
  }
}

/**
 * 造一个根感知的 `LanguageServiceSettingsPort`：每次 `artifact(serviceId, root, id)` /
 * `effective(serviceId, root)` 都按请求 root 读 `platform.settingsOf(providerId, root)`。
 *
 * @param platform - v2 平台最小结构面（可没有 `settingsOf`）。
 * @param providerId - canonical provider id（`typescript#language-server`）。
 * @returns 设置端口；平台没有 `settingsOf` 时 undefined（宿主回退内置默认）。
 */
export function createLanguageServiceSettingsPort(
  platform: ProviderSettingsPlatform,
  providerId: ProviderId,
): LanguageServiceSettingsPort | undefined {
  if (typeof platform.settingsOf !== 'function') return undefined
  const snapshotOf = (root: string): ProviderSettingsSnapshot | undefined => {
    try {
      if (typeof platform.settingsOf !== 'function') return undefined
      const snapshot = platform.settingsOf(providerId, root)
      return snapshot !== undefined && isRecord(snapshot) ? snapshot : undefined
    } catch {
      // 设置读取失败按内置默认降级；不能把语言服务判成手动/不可用。
      return undefined
    }
  }
  return {
    async effective(_serviceId: string, root: string): Promise<LanguageServiceEffectiveSettings> {
      return effectiveSettingsOf(snapshotOf(root))
    },
    async artifact(
      _serviceId: string,
      root: string,
      artifactId: string,
    ): Promise<LanguageServiceArtifactSettings> {
      const snapshot = snapshotOf(root)
      const value = snapshot !== undefined && isRecord(snapshot.value) ? snapshot.value : {}
      const policy = installPolicyOf(value)
      if (artifactId === SERVER_ARTIFACT_ID) {
        const binary = binaryOf(value)
        return artifactSettingsOf(binary?.['path'], snapshot?.layers, 'binary', policy)
      }
      if (artifactId === TYPESCRIPT_RUNTIME_ID) {
        return artifactSettingsOf(
          value['typescriptPath'],
          snapshot?.layers,
          'typescriptPath',
          policy,
        )
      }
      return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
    },
  }
}

/**
 * 按请求 root 读 provider 的根感知设置值（provider 的 `resolveServer`/`inspect` 用）。
 *
 * @returns settings 值；平台没有 `settingsOf` / 读取异常 / 快照缺值 → undefined。
 */
export function readProviderSettings(
  platform: ProviderSettingsPlatform,
  providerId: ProviderId,
  root: string,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof platform.settingsOf !== 'function') return undefined
  try {
    const snapshot = platform.settingsOf(providerId, root)
    return snapshot !== undefined && isRecord(snapshot) && isRecord(snapshot.value)
      ? snapshot.value
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 合并 `context.settings`（核心给的根感知解析值）与适配器 getter（可选回退）。
 * `binary` 对象按字段合并，避免只有部分覆盖时丢掉另一来源的 arguments/env。
 */
export function languageServerSettingsOf(
  contextSettings: unknown,
  fallbackSettings?: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const provided = isRecord(contextSettings) ? contextSettings : {}
  const fallback = isRecord(fallbackSettings) ? fallbackSettings : undefined
  if (fallback === undefined || Object.keys(fallback).length === 0) return provided
  if (Object.keys(provided).length === 0) return fallback
  const fallbackBinary = binaryOf(fallback)
  const providedBinary = binaryOf(provided)
  return {
    ...fallback,
    ...provided,
    ...(fallbackBinary === undefined && providedBinary === undefined
      ? {}
      : { binary: { ...(fallbackBinary ?? {}), ...(providedBinary ?? {}) } }),
  }
}

/** `binary.arguments` 的合法字符串项（空/非字符串项忽略；保留原始字符串）。 */
export function extraServerArgumentsOf(settings: Readonly<Record<string, unknown>>): readonly string[] {
  const raw = binaryOf(settings)?.['arguments']
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() !== '') out.push(item)
  }
  return out
}

/**
 * `binary.env` 的合法 `KEY=VALUE` 项 → overlay 对象。
 *
 * 按第一个 `=` 分割（value 可再含 `=`、可为空串）；空项 / 无 `=` / 空 key / 非字符串
 * 忽略。同 key 后项覆盖前项。
 */
export function serverEnvOverlayOf(
  settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const raw = binaryOf(settings)?.['env']
  if (!Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const separator = item.indexOf('=')
    if (separator <= 0) continue
    const key = item.slice(0, separator).trim()
    if (key === '') continue
    out[key] = item.slice(separator + 1)
  }
  return out
}

/**
 * 把 `binary.arguments` / `binary.env` 叠加到最终启动规格：参数追加到末尾、env 同 key
 * 覆盖；不改动 `initializationOptions` / `settings` / 其它字段。
 */
export function applyLanguageServerSettings(
  launch: LanguageServerLaunchSpec,
  settings: Readonly<Record<string, unknown>>,
): LanguageServerLaunchSpec {
  const extraArgs = extraServerArgumentsOf(settings)
  const envOverlay = serverEnvOverlayOf(settings)
  const hasEnv = Object.keys(envOverlay).length > 0
  if (extraArgs.length === 0 && !hasEnv) return launch
  return {
    ...launch,
    ...(extraArgs.length === 0 ? {} : { args: [...(launch.args ?? []), ...extraArgs] }),
    ...(hasEnv ? { env: { ...(launch.env ?? {}), ...envOverlay } } : {}),
  }
}
