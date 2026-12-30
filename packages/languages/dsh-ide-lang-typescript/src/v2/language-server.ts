/**
 * TypeScript/JavaScript v2 language-server provider（W5）：包装现有
 * `TypeScriptLanguageServiceHost.definition()`（v1 `TypeScriptLanguageServiceAdapter`）。
 *
 * 映射取舍：
 * - `resolveServer`：v1 `LspResolveContext { root, env }` → v2
 *   `LanguageServerResolveContext`；`LspServerSpec` → `LanguageServerLaunchSpec`
 *   （command/args/env/initializationOptions/settings/languageIdMap；v1 只支持 stdio，
 *   v2 `transport` 固定 `'stdio'`）。v1 `options`（插件私有）与 `clientCapabilities`
 *   （server 扩展能力）在 v2 启动规格里没有对应字段：本包两处都未使用，不迁移；
 * - `settingsFor` / `sourceRoots` / `inspect` 按需存在才暴露；`inspect` 的 v1 `hint`
 *   在 v2 `LanguageServerInspection` 没有对应字段，不迁移（reason/version/source 保留）；
 * - `recoverStartupFailure`：本包 v1 定义未实现，不暴露（v2 的失败形状也不同）；
 * - features 由 manifest 声明（`typescript#language-server`），运行时描述符与
 *   manifest 同源构造。
 */
import type {
  LanguageServerArtifact,
  LanguageServerInspection,
  LanguageServerLaunchSpec,
  LanguageServerProvider,
  LanguageServerResolveContext,
  LanguageServerSourceRoot,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  TypeScriptLanguageServiceAdapter,
  LanguageServiceInspection,
  LspResolveContext,
  LspServerSpec,
} from '../language-service/types.js'
import { typescriptProviderDescriptor } from './manifest.js'
import { languageServerArtifactsOf } from './artifacts.js'
import {
  LANGUAGE_SERVER_DISABLED_REASON,
  applyLanguageServerSettings,
  languageServerSettingsOf,
} from './settings-adapter.js'

/** v2 解析上下文 → v1 `LspResolveContext`（v1 只认 root/env）。 */
export function lspResolveContextOf(context: LanguageServerResolveContext): LspResolveContext {
  return { root: context.root, env: context.env }
}

/** v1 `LspServerSpec` → v2 `LanguageServerLaunchSpec`。 */
export function languageServerLaunchSpecOf(spec: LspServerSpec): LanguageServerLaunchSpec {
  return {
    command: spec.command,
    args: spec.args,
    ...(spec.env === undefined ? {} : { env: spec.env }),
    ...(spec.initializationOptions === undefined ? {} : { initializationOptions: spec.initializationOptions }),
    ...(spec.settings === undefined ? {} : { settings: spec.settings }),
    ...(spec.languageIdMap === undefined ? {} : { languageIdMap: spec.languageIdMap }),
    transport: 'stdio',
  }
}

/** v1 `LanguageServiceInspection` → v2 `LanguageServerInspection`。 */
export function languageServerInspectionOf(inspection: LanguageServiceInspection): LanguageServerInspection {
  return {
    available: inspection.available,
    ...(inspection.version === undefined ? {} : { version: inspection.version }),
    ...(inspection.source === undefined ? {} : { source: inspection.source }),
    ...(inspection.reason === undefined ? {} : { reason: inspection.reason }),
  }
}

/** `createTypeScriptLanguageServerProvider` 的可选依赖（注册时接 v2 平台的根感知设置）。 */
export interface TypeScriptLanguageServerProviderOptions {
  /**
   * 根感知的 provider 设置读取 getter（`platform.settingsOf(id, root).value`）。
   * 缺省时只用 `context.settings`；读取异常/缺失由调用方降级为 undefined。
   */
  readonly settings?: ((root: string) => Readonly<Record<string, unknown>> | undefined) | undefined
}

/**
 * TypeScript v2 语言服务 provider：在 shared `LanguageServerProvider` 之上额外暴露
 * 只读产物声明入口（shared 契约暂未把 `artifacts` 放进 provider 角色，用局部交叉
 * 类型扩展，不改 shared）。
 */
export type TypeScriptLanguageServerProvider = LanguageServerProvider & {
  /**
   * 返回 `server` / `typescript` 两件产物声明（含安装规格），不依赖服务器是否已安装
   * 或 `enabled`；没有 definition / 产物声明时返回空数组。
   */
  artifacts?(context: LanguageServerResolveContext): Promise<readonly LanguageServerArtifact[]>
}

/**
 * 造 TypeScript 的 v2 language-server provider。
 *
 * @param definition - v1 语言服务定义（`TypeScriptLanguageServiceHost.definition()`）；
 *   缺省时安静不可用（`resolveServer` 返回 undefined、`artifacts()` 返回 []）。
 * @param options - 可选根感知设置读取（注册时来自 v2 平台）。
 * @returns v2 provider（`typescript#language-server`，服务
 *   `javascript` 与 `typescript` 两个语言）。
 */
export function createTypeScriptLanguageServerProvider(
  definition: TypeScriptLanguageServiceAdapter | undefined,
  options: TypeScriptLanguageServerProviderOptions = {},
): TypeScriptLanguageServerProvider {
  const descriptor = typescriptProviderDescriptor('language-server')
  if (descriptor.role !== 'language-server') {
    throw new Error('typescript manifest provider "language-server" is not role "language-server"')
  }
  const settingsOfContext = (context: LanguageServerResolveContext): Readonly<Record<string, unknown>> => {
    let fallback: Readonly<Record<string, unknown>> | undefined
    if (options.settings !== undefined) {
      try {
        fallback = options.settings(context.root)
      } catch {
        fallback = undefined
      }
    }
    // 核心会把根感知解析值放进 context.settings；旧核心为空时回退到适配器 getter。
    return languageServerSettingsOf(context.settings, fallback)
  }
  const resolveServer = async (
    context: LanguageServerResolveContext,
  ): Promise<LanguageServerLaunchSpec | undefined> => {
    const settings = settingsOfContext(context)
    if (settings['enabled'] === false) return undefined
    if (definition === undefined) return undefined
    const spec = await definition.resolveServer(lspResolveContextOf(context))
    if (spec === undefined) return undefined
    const launch = languageServerLaunchSpecOf(spec)
    const artifacts = languageServerArtifactsOf(definition.artifacts)
    return applyLanguageServerSettings(
      artifacts.length === 0 ? launch : { ...launch, artifacts },
      settings,
    )
  }
  const inspect = async (context: LanguageServerResolveContext): Promise<LanguageServerInspection> => {
    const settings = settingsOfContext(context)
    if (settings['enabled'] === false) {
      return { available: false, reason: LANGUAGE_SERVER_DISABLED_REASON }
    }
    if (definition === undefined) {
      return { available: false, reason: 'no TypeScript language service definition is available' }
    }
    if (definition.inspect !== undefined) {
      return languageServerInspectionOf(await definition.inspect(lspResolveContextOf(context)))
    }
    return { available: (await resolveServer(context)) !== undefined }
  }
  const settingsFor = definition?.settingsFor
  const sourceRoots = definition?.sourceRoots
  return {
    ...descriptor,
    role: 'language-server',
    resolveServer,
    inspect,
    async artifacts(
      _context: LanguageServerResolveContext,
    ): Promise<readonly LanguageServerArtifact[]> {
      // 安装器 / 状态入口即使服务器缺失或 enabled=false 也要拿到产物声明：
      // 直接映射 definition().artifacts，不经过 resolveServer / 设置启用状态。
      return languageServerArtifactsOf(definition?.artifacts)
    },
    ...(settingsFor === undefined
      ? {}
      : {
          settingsFor: async (context: LanguageServerResolveContext) =>
            await settingsFor(context.root, context.env),
        }),
    ...(sourceRoots === undefined
      ? {}
      : {
          sourceRoots: async (context: LanguageServerResolveContext): Promise<readonly LanguageServerSourceRoot[]> =>
            await sourceRoots(lspResolveContextOf(context)),
        }),
  }
}
