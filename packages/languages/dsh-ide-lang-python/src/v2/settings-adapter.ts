/**
 * Python 的 v2 provider 设置 → 本地语言服务设置端口适配器（W8）。
 *
 * 生产入口不再有 v1 的 `devtoolsLanguageServiceSettings` 服务；`PythonLanguageServiceHost`
 * 仍接受一个本地可选的 `LanguageServiceSettingsPort`（`effective` / `artifact`）。本模块把
 * 平台的 v2 设置（`platform.settingsOf('python#pyright', root).value`）适配成这个端口：
 *
 * - `artifact('python', root, 'server')`：显式 `installPolicy: 'auto'` → 内置 `auto`
 *   空路径（忽略 `binary.path`）；显式 `installPolicy: 'manual'` → `manual` + 配置路径
 *   （即使为空也保持 manual，不回退自动）；未设置 / 非法时按旧行为由
 *   `binary.path.trim()` 是否非空推断（非空 → `manual` + 原始路径，空串 / 读取失败 →
 *   内置 `auto` 空路径）；
 * - `artifact('python', root, 'python')`：始终内置 `{mode:'auto', path:''}` —— 解释器继续走
 *   现有自动发现 / 工具链，**不**从此 Schema 映射（`binary.path` 不是 Python 解释器）；
 * - `effective(...)`：缺省时返回内置默认值；显式 `installPolicy` 时如实反映该字段
 *   （host 的解析只消费 artifact 的 mode/path，`effective` 仅保留兼容形状）。
 *
 * 根感知：`root` 原样传给 `platform.settingsOf(providerId, root)`（忽略 root 的旧核心会忽略
 * 第二个实参，行为退化为当前合并层）。读取抛错 / 返回畸形值都安静回退内置默认值，不让
 * 设置读取失败变成语言服务不可用。
 */
import type { ProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  BUILTIN_LANGUAGE_SERVICE_SETTINGS,
  type LanguageServiceArtifactSettings,
  type LanguageServiceEffectiveSource,
  type LanguageServiceSettingsPort,
} from '../language-service/ports.js'
import { normalizePyrightSettings } from './pyright-settings.js'

/** 平台 `settingsOf(...).layers` 的结构子集（来源推断用）。 */
export interface ProviderSettingsLayersLike {
  readonly defaults?: Readonly<Record<string, unknown>>
  readonly global?: Readonly<Record<string, unknown>>
  readonly project?: Readonly<Record<string, unknown>>
}

/** 平台 `settingsOf(providerId, root?)` 返回值的结构子集。 */
export interface ProviderSettingsSnapshotLike {
  readonly value: Readonly<Record<string, unknown>>
  readonly layers?: ProviderSettingsLayersLike
}

/** 本适配器依赖的平台最小结构面（真实 `LanguagePlatform` 与测试替身都满足）。 */
export interface PyrightSettingsPlatformLike {
  settingsOf?(
    providerId: ProviderId,
    root?: string,
  ): ProviderSettingsSnapshotLike | undefined
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 安全读取一次设置快照（读取失败 / 缺 `settingsOf` / 畸形返回值 → undefined）。
 *
 * @param platform - 平台（或最小替身）。
 * @param providerId - canonical provider id（`python#pyright`）。
 * @param root - 工作区根（原样传给 `settingsOf` 的第二参）。
 * @returns 规范化后的快照（只保留 value/layers）；读不到时 undefined。
 */
function snapshotOf(
  platform: PyrightSettingsPlatformLike,
  providerId: ProviderId,
  root: string,
): ProviderSettingsSnapshotLike | undefined {
  const settingsOf = platform.settingsOf
  if (typeof settingsOf !== 'function') return undefined
  try {
    const raw: unknown = settingsOf.call(platform, providerId, root)
    if (!isRecord(raw)) return undefined
    const value = raw['value']
    if (!isRecord(value)) return undefined
    const layers = raw['layers']
    return {
      value,
      ...(isRecord(layers) ? { layers: layers as ProviderSettingsLayersLike } : {}),
    }
  } catch {
    // 设置存储 / 平台故障不影响语言服务：由调用方回退内置默认值。
    return undefined
  }
}

/**
 * 读取 provider 当前生效设置值（根感知；读取失败返回 undefined）。
 *
 * 供 provider 的 `resolveServer` / `inspect` 消费 `enabled` / `binary.arguments` /
 * `binary.env`；返回 undefined 时调用方回退 `context.settings` 或内置默认值。
 *
 * @param platform - 平台（或最小替身）。
 * @param providerId - canonical provider id（`python#pyright`）。
 * @param root - 工作区根（原样传给 `settingsOf`）。
 * @returns 生效设置值或 undefined。
 */
export function readProviderSettingsValue(
  platform: PyrightSettingsPlatformLike,
  providerId: ProviderId,
  root: string,
): Readonly<Record<string, unknown>> | undefined {
  return snapshotOf(platform, providerId, root)?.value
}

/** 一个 layer 里显式写的 `binary.path`（没有 / 非字符串 → undefined）。 */
function layerBinaryPathOf(layer: unknown): string | undefined {
  if (!isRecord(layer)) return undefined
  const binary = layer['binary']
  if (!isRecord(binary)) return undefined
  const path = binary['path']
  return typeof path === 'string' ? path : undefined
}

/**
 * 手动 server 路径的来源推断：显式 project → global → 内置。
 *
 * 仅用于设置端口返回的 `source` 事实；host 只用 `mode/path`，所以这是尽力而为的
 * 简单推断（layers 缺失 / 畸形统一给 builtin）。
 */
function manualPathSourceOf(snapshot: ProviderSettingsSnapshotLike): LanguageServiceEffectiveSource {
  const project = layerBinaryPathOf(snapshot.layers?.project)
  if (project !== undefined && project.trim() !== '') return 'project'
  const global = layerBinaryPathOf(snapshot.layers?.global)
  if (global !== undefined && global.trim() !== '') return 'global'
  return 'builtin'
}

/** 一个 layer 里显式写的有效 `installPolicy`（缺省 / 非法 → undefined）。 */
function layerInstallPolicyOf(layer: unknown): 'auto' | 'manual' | undefined {
  if (!isRecord(layer)) return undefined
  const raw = layer['installPolicy']
  return raw === 'auto' || raw === 'manual' ? raw : undefined
}

/** 显式 `installPolicy` 的来源推断：project → global → builtin。 */
function installPolicySourceOf(snapshot: ProviderSettingsSnapshotLike): LanguageServiceEffectiveSource {
  if (layerInstallPolicyOf(snapshot.layers?.project) !== undefined) return 'project'
  if (layerInstallPolicyOf(snapshot.layers?.global) !== undefined) return 'global'
  return 'builtin'
}

/**
 * 把平台 v2 设置适配成本地语言服务设置端口。
 *
 * 每次 `artifact()` 调用都重新读取平台设置（设置保存后无需重建 host）；任何读取失败
 * 都回退内置默认值。
 *
 * @param platform - 平台（或最小替身；没有 `settingsOf` 时全部回退默认）。
 * @param providerId - canonical provider id（`python#pyright`）。
 * @returns `PythonLanguageServiceHost` 可消费的设置端口。
 */
export function createPyrightSettingsPort(
  platform: PyrightSettingsPlatformLike,
  providerId: ProviderId,
): LanguageServiceSettingsPort {
  return {
    async effective(_serviceId, root) {
      const snapshot = snapshotOf(platform, providerId, root)
      if (snapshot === undefined) return BUILTIN_LANGUAGE_SERVICE_SETTINGS
      const policy = normalizePyrightSettings(snapshot.value).installPolicy
      if (policy === undefined) return BUILTIN_LANGUAGE_SERVICE_SETTINGS
      return {
        ...BUILTIN_LANGUAGE_SERVICE_SETTINGS,
        installPolicy: { value: policy, source: installPolicySourceOf(snapshot) },
      }
    },
    async artifact(_serviceId, root, artifactId) {
      // 解释器产物继续走自动发现 / 工具链；其它产物没有 v2 设置映射。
      if (artifactId !== 'server') return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
      const snapshot = snapshotOf(platform, providerId, root)
      if (snapshot === undefined) return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
      const normalized = normalizePyrightSettings(snapshot.value)
      if (normalized.installPolicy === 'auto') return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
      if (normalized.installPolicy === 'manual') {
        return {
          mode: { value: 'manual', source: installPolicySourceOf(snapshot) },
          path: {
            value: normalized.binaryPath,
            source:
              normalized.binaryPath.trim() === '' ? 'builtin' : manualPathSourceOf(snapshot),
          },
        }
      }
      const configuredPath = normalized.binaryPath
      if (configuredPath.trim() === '') return BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
      const source = manualPathSourceOf(snapshot)
      const artifact: LanguageServiceArtifactSettings = {
        mode: { value: 'manual', source },
        path: { value: configuredPath, source },
      }
      return artifact
    },
  }
}
