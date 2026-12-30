/**
 * runs → Language Platform v2 的窄适配层（结构类型；不 import languages 运行时）。
 *
 * 把 v2 `BuildProvider` / `ToolchainProvider`（经 `devtoolsRoleGateway`）投影成
 * runs 既有领域代码消费的 `BuildToolContribution` / `ToolchainSpec` 形状。业务语义
 * 不复制：解析、探测、安装、编译全部委托 provider。
 */
import type {
  BuildDetectRequest,
  BuildFileRequest,
  BuildProjectRequest,
  BuildUnitRequest,
  CompileResult as V2CompileResult,
  ProviderDiagnostic,
  ToolchainInstallRequest,
  ToolchainInstallResult as V2ToolchainInstallResult,
  ToolchainResolved,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { EditorDiagnostic } from './contracts.js'
import type {
  BuildToolContribution,
  CompileResult as V1CompileResult,
  ProjectModel,
  BuildUnit,
  Classpath,
} from '@zhangzhian/dsh-ide-shared/build-tool'
import type {
  ToolchainInstallContext,
  ToolchainInstallOptions,
  ToolchainInstallResult,
  ToolchainResolveContext,
  ToolchainResolvedPath,
  ToolchainSpec,
  ToolchainSettingField,
} from '@zhangzhian/dsh-ide-shared/toolchain'
import type { IdeConfigDomainDeclaration } from '@zhangzhian/dsh-ide-shared/ide-config-domain'
import type { RunRoleGatewayLike } from './v2-gateway.js'

/** v2 工具链 provider 的最小视图。 */
export interface ToolchainProviderView {
  readonly providerId: string
  readonly kind: string
  readonly label: string
  readonly packId?: string
}

/** v2 构建 provider 的最小视图。 */
export interface BuildProviderView {
  readonly providerId: string
  readonly kind: string
  readonly label: string
  readonly packId?: string
}

interface ToolchainMeta {
  readonly label: string
  readonly domain: IdeConfigDomainDeclaration
  readonly sectionOrder: number
  readonly owner: string
  readonly settings: readonly ToolchainSettingField[]
}

/** 工具链设置页的领域元数据（v2 manifest 不携带 UI 设置字段；保留内建元数据）。 */
const TOOLCHAIN_META: Readonly<Record<string, ToolchainMeta>> = {
  maven: {
    label: 'Maven',
    domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
    sectionOrder: 20,
    owner: 'dsh-ide-build-maven',
    settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
  },
  gradle: {
    label: 'Gradle',
    domain: { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
    sectionOrder: 30,
    owner: 'dsh-ide-build-gradle',
    settings: [{ key: 'command', label: 'toolchain.gradle.command', type: 'path' }],
  },
  node: {
    label: 'Node.js',
    domain: { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' },
    sectionOrder: 10,
    owner: 'dsh-ide-runtime-node',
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
  },
  python: {
    label: 'Python',
    domain: { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' },
    sectionOrder: 10,
    owner: 'dsh-ide-lang-python',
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
  },
}

/** 路径归一化（不猜工具，只统一分隔符）。 */
export function normalizeToolchainPath(raw: string, platform: string): string {
  const trimmed = raw.trim().replace(/[/\\]+$/u, '')
  if (trimmed === '') return ''
  return platform === 'win32' ? trimmed.replaceAll('/', '\\') : trimmed.replaceAll('\\', '/')
}

function stringRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

/** v1 解析上下文 → v2 resolve 请求。 */
export function toolchainResolveRequestOf(
  kind: string,
  ctx: ToolchainResolveContext,
): {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly project: Readonly<Record<string, unknown>>
  readonly global: Readonly<Record<string, unknown>>
} {
  return {
    root: ctx.root,
    platform: ctx.platform,
    env: process.env,
    project: { toolchain: stringRecord(ctx.projectToolchain) },
    global: { [kind]: stringRecord(ctx.settings) },
  }
}

/** v2 工具链解析结果 → v1 `ToolchainResolvedPath`。 */
function resolvedPathOf(resolved: ToolchainResolved): ToolchainResolvedPath {
  return {
    path: resolved.path,
    ...(resolved.version === undefined ? {} : { version: resolved.version }),
    ...(resolved.source === undefined
      ? {}
      : { source: resolved.source as NonNullable<ToolchainResolvedPath['source']> }),
  }
}

function executionRequestOf(ctx: {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
}): BuildDetectRequest {
  return { root: ctx.root, platform: ctx.platform, env: ctx.env }
}

/** v2 编译诊断 → v1 EditorDiagnostic。 */
function editorDiagnosticOf(diagnostic: ProviderDiagnostic): EditorDiagnostic {
  return {
    path: diagnostic.uri,
    line: diagnostic.range.start.line,
    character: diagnostic.range.start.character,
    endLine: diagnostic.range.end.line,
    endCharacter: diagnostic.range.end.character,
    severity: diagnostic.severity === 'information' ? 'info' : diagnostic.severity,
    message: diagnostic.message,
    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
  }
}

function compileResultOf(result: V2CompileResult): V1CompileResult {
  return {
    ok: result.ok,
    ms: result.ms,
    ...(result.output === undefined ? {} : { output: result.output }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.initialLog === undefined ? {} : { initialLog: result.initialLog }),
    ...(result.diagnostics === undefined
      ? {}
      : { diagnostics: result.diagnostics.map(editorDiagnosticOf) }),
    ...(result.command === undefined
      ? {}
      : {
          command: {
            label: result.command.label,
            argv: [...result.command.argv],
            cwd: '',
            ...(result.command.exitCode === undefined ? {} : { exitCode: result.command.exitCode }),
          },
        }),
  }
}

/**
 * 造 v2 `BuildProvider` 的 `BuildToolContribution` 适配器。
 *
 * `buildDetect` 已经选出 provider；这里的方法把 `BuildToolContext` 转成 v2 请求 DTO
 * 并委托 RoleGateway（失败抛 `ProviderError`，由调用方按既有路径归一）。
 */
export function buildContributionOf(
  view: BuildProviderView,
  gateway: RunRoleGatewayLike,
): BuildToolContribution {
  const contextOf = (ctx: {
    readonly root: string
    readonly platform: string
    readonly env: Readonly<Record<string, string | undefined>>
  }) => executionRequestOf(ctx)
  return {
    id: view.kind,
    label: view.label,
    buildFiles: [],
    detect: async () => true,
    projectModel: async (ctx): Promise<ProjectModel> =>
      await gateway.buildProjectModel(view.providerId, contextOf(ctx)),
    unitForFile: async (ctx, file): Promise<BuildUnit | undefined> => {
      const request: BuildFileRequest = { ...contextOf(ctx), file }
      return await gateway.buildUnitForFile(view.providerId, request)
    },
    classpath: async (ctx, unit): Promise<Classpath> => {
      const request: BuildUnitRequest = { ...contextOf(ctx), unit }
      return await gateway.buildClasspath(view.providerId, request)
    },
    compile: async (ctx, unit): Promise<V1CompileResult> => {
      const request: BuildUnitRequest = { ...contextOf(ctx), unit }
      return compileResultOf(await gateway.buildCompile(view.providerId, request))
    },
  }
}

/** v2 `ToolchainProvider` → `ToolchainSpec` 适配器（元数据来自内建表 / 描述符名）。 */
export function toolchainSpecOf(
  view: ToolchainProviderView,
  gateway: RunRoleGatewayLike,
): ToolchainSpec {
  const meta = TOOLCHAIN_META[view.kind]
  const providerId = view.providerId
  const kind = view.kind
  return {
    kind,
    label: meta?.label ?? view.label,
    ...(meta === undefined ? {} : { domain: meta.domain, sectionOrder: meta.sectionOrder, owner: meta.owner, settings: meta.settings }),
    normalizePath: (raw, platform) => normalizeToolchainPath(raw, platform),
    probeVersion: async (path) => {
      try {
        const inspection = await gateway.toolchainInspect(providerId, {
          root: process.cwd(),
          platform: process.platform,
          env: process.env,
          project: { toolchain: { [kind]: path } },
          global: { [kind]: {} },
        })
        return inspection.available ? inspection.version : undefined
      } catch {
        return undefined
      }
    },
    resolve: async (ctx) => {
      try {
        const resolved = await gateway.toolchainResolve(providerId, toolchainResolveRequestOf(kind, ctx))
        return resolved === undefined ? undefined : resolvedPathOf(resolved)
      } catch {
        return undefined
      }
    },
    install: async (
      options: ToolchainInstallOptions,
      ctx: ToolchainInstallContext,
      signal?: AbortSignal,
    ): Promise<ToolchainInstallResult> => {
      const request: ToolchainInstallRequest = {
        root: ctx.root,
        platform: ctx.platform,
        ...(options.version === undefined ? {} : { version: options.version }),
      }
      try {
        const result: V2ToolchainInstallResult =
          signal === undefined
            ? await gateway.toolchainInstall(providerId, request)
            : await gateway.toolchainInstall(providerId, request, { signal })
        if (result.ok) {
          return {
            ok: true,
            ...(result.path === undefined ? {} : { value: result.path }),
            ...(result.version === undefined ? {} : { version: result.version }),
            details: { plan: 'download' },
          }
        }
        return {
          ok: false,
          reason: result.reason ?? 'toolchain installation failed',
          hint: 'Check the toolchain settings and retry.',
          ...(result.logTail === undefined ? {} : { details: { logTail: result.logTail } }),
        }
      } catch (cause) {
        return {
          ok: false,
          reason: cause instanceof Error ? cause.message : String(cause),
          hint: 'Check the toolchain settings and retry.',
        }
      }
    },
    envOf: () => ({}),
  }
}
