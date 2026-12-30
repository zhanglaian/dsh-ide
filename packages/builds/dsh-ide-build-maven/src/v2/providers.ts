/**
 * Maven 包的 v2 provider 适配层（W5）。
 *
 * 直接暴露包内构建 / 工具链 / 运行业务（类型本地化在 `src/contracts.ts`），不重写
 * 构建业务：项目模型、classpath、编译、工具链解析与安装、mvn 兜底 argv 全部调用
 * 原实现。v2 请求/结果 DTO 的差异在这里映射（编译诊断、命令、工具链环境）。
 */
import { join } from 'node:path'
import type {
  BuildDetectRequest,
  BuildFileRequest,
  BuildProvider,
  BuildUnit,
  BuildUnitRequest,
  Classpath,
  CompileResult,
  ProviderCallContext,
  RunArgvRequest,
  RunArgvResolution,
  RunProvider,
  RunTemplate,
  ToolchainInspection,
  ToolchainInstallRequest,
  ToolchainInstallResult,
  ToolchainProvider,
  ToolchainResolveRequest,
  ToolchainResolved,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
import type {
  BuildToolAdapter,
  BuildToolContext,
  CompileResult as V1CompileResult,
  EditorDiagnostic,
  LaunchViaRegistration,
  ProjectModel as V1ProjectModel,
  BuildUnit as V1BuildUnit,
  RunContributor,
  RunTypeRegistration,
  ToolchainInstallContext,
  ToolchainPort,
  ToolchainResolveContext,
  ToolchainSpec,
} from '../contracts.js'
import { mavenProviderDescriptorOf } from './manifest.js'

/** 错误 → 一行可读原因。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 普通对象守卫。 */
function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

/** 字符串数组（坏值按空数组）。 */
function stringArrayOf(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 字符串字典（丢掉非字符串项）。 */
function stringRecordOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const record = recordOf(value)
  if (record === undefined) return out
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

// ─────────────────────────── build ───────────────────────────

/** v1 编译诊断 → v2 ProviderDiagnostic（路径 → 相对 URI，info → information）。 */
function diagnosticOf(diagnostic: EditorDiagnostic): {
  readonly uri: string
  readonly range: {
    readonly start: { readonly line: number; readonly character: number }
    readonly end: { readonly line: number; readonly character: number }
  }
  readonly severity: 'error' | 'warning' | 'information' | 'hint'
  readonly source?: string
  readonly message: string
} {
  return {
    uri: diagnostic.path.replaceAll('\\', '/').replace(/^\.\//u, ''),
    range: {
      start: { line: diagnostic.line, character: diagnostic.character },
      end: {
        line: diagnostic.endLine ?? diagnostic.line,
        character: diagnostic.endCharacter ?? diagnostic.character,
      },
    },
    severity: diagnostic.severity === 'info' ? 'information' : diagnostic.severity,
    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
    message: diagnostic.message,
  }
}

/** v1 编译结果 → v2 CompileResult（诊断与命令映射；null 退出码省略）。 */
function compileResultOf(result: V1CompileResult): CompileResult {
  return {
    ok: result.ok,
    ms: result.ms,
    ...(result.output === undefined ? {} : { output: result.output }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.initialLog === undefined ? {} : { initialLog: result.initialLog }),
    ...(result.diagnostics === undefined
      ? {}
      : { diagnostics: result.diagnostics.map(diagnosticOf) }),
    ...(result.command === undefined
      ? {}
      : {
          command: {
            label: result.command.label,
            argv: [...result.command.argv],
            ...(typeof result.command.exitCode === 'number'
              ? { exitCode: result.command.exitCode }
              : {}),
          },
        }),
  }
}

/** Maven build provider 选项。 */
export interface MavenBuildProviderOptions {
  /** 工具链解析：经 v1 `ToolchainSpec` 包装的 v2 provider（`ctx.toolchain` 端口）。 */
  readonly toolchain?: ToolchainProvider
  /** 构建只认自己的工具链 kind（默认 `maven`）。 */
  readonly toolchainKind?: string
}

/** 构造 v1 `BuildToolContext`（工具链端口经 v2 toolchain provider 解析）。 */
function buildContextOf(
  request: BuildDetectRequest,
  ctx: ProviderCallContext,
  options: MavenBuildProviderOptions,
): BuildToolContext {
  const kind = options.toolchainKind ?? 'maven'
  const toolchain: ToolchainPort = {
    async resolve(kindName: string) {
      if (options.toolchain === undefined || kindName !== kind) return undefined
      try {
        const resolved = await options.toolchain.resolve(
          { root: request.root, platform: request.platform, env: request.env },
          { ...ctx, providerId: options.toolchain.id },
        )
        if (resolved === undefined) return undefined
        return {
          path: resolved.path,
          ...(resolved.version === undefined ? {} : { version: resolved.version }),
        }
      } catch (cause) {
        ctx.log('warn', `maven: toolchain "${kindName}" resolution failed: ${messageOf(cause)}`)
        return undefined
      }
    },
  }
  return {
    root: request.root,
    platform: request.platform,
    env: request.env,
    toolchain,
    signal: ctx.signal,
    log: (level, message) => ctx.log(level, message),
  }
}

/**
 * 造 Maven 的 v2 build provider（描述符来自 manifest 的 `build`）。
 *
 * `detect` / `projectModel` / `unitForFile` / `classpath` / `compile` / `lspSettings`
 * 逐项委派 v1 `BuildToolContribution`；`unitForFile` 与 `lspSettings` 是 v2 接口的
 * 可选方法（不在 `BUILD_CAPABILITIES` 词表里），仍保留以复用 v1 能力。
 * @param contribution - 包内构建工具适配器（`createMavenBuildTool`）。
 * @param options - 工具链端口与 kind。
 * @returns v2 build provider。
 */
export function createMavenBuildProvider(
  contribution: BuildToolAdapter,
  options: MavenBuildProviderOptions = {},
): BuildProvider {
  const descriptor = mavenProviderDescriptorOf('build') as BuildProvider
  return {
    ...descriptor,
    async detect(request, ctx): Promise<boolean> {
      return await contribution.detect(buildContextOf(request, ctx, options))
    },
    async projectModel(request, ctx): Promise<V1ProjectModel> {
      return await contribution.projectModel(buildContextOf(request, ctx, options))
    },
    async unitForFile(
      request: BuildFileRequest,
      ctx,
    ): Promise<BuildUnit | undefined> {
      if (contribution.unitForFile === undefined) return undefined
      return await contribution.unitForFile(buildContextOf(request, ctx, options), request.file)
    },
    async classpath(request: BuildUnitRequest, ctx): Promise<Classpath> {
      if (contribution.classpath === undefined) {
        return {
          entries: [],
          warnings: [
            {
              code: 'maven.classpath-unavailable',
              message: 'the Maven build tool contribution does not implement classpath()',
            },
          ],
        }
      }
      return await contribution.classpath(
        buildContextOf(request, ctx, options),
        request.unit as V1BuildUnit,
      )
    },
    async compile(request: BuildUnitRequest, ctx): Promise<CompileResult> {
      if (contribution.compile === undefined) {
        return {
          ok: false,
          ms: 0,
          reason: 'the Maven build tool contribution does not implement compile()',
        }
      }
      const result = await contribution.compile(
        buildContextOf(request, ctx, options),
        request.unit as V1BuildUnit,
      )
      return compileResultOf(result)
    },
    async lspSettings(request, ctx) {
      if (contribution.lspSettings === undefined) return undefined
      return await contribution.lspSettings(buildContextOf(request, ctx, options))
    },
  }
}

// ─────────────────────────── toolchain ───────────────────────────

/** v1 工具链 `projectToolchain` 投影：支持 `project.toolchain` 嵌套或扁平字段。 */
function projectToolchainOf(project: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, string>> {
  const record = recordOf(project)
  if (record === undefined) return {}
  const nested = recordOf(record['toolchain'])
  return stringRecordOf(nested ?? record)
}

/** v1 工具链全局设置切片：支持 `<kind>.<settings>` 嵌套、`global.settings` 或扁平字段。 */
function toolchainSettingsOf(
  kind: string,
  global: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  const record = recordOf(global)
  if (record === undefined) return {}
  const nested = recordOf(record[kind]) ?? recordOf(record['settings'])
  return stringRecordOf(nested ?? record)
}

/** 产品工具链根目录（与 runs 的默认口径一致）。 */
function defaultToolchainRoot(): string {
  const configured = process.env.DSH_DEVTOOLS_TOOLCHAINS?.trim() ?? ''
  if (configured !== '') return configured
  const home = (process.env.HOME ?? process.env.USERPROFILE ?? '.').replace(/[/\\]+$/u, '')
  return join(ideHomeDirOf(home), 'toolchains')
}

/** Maven toolchain provider 选项。 */
export interface MavenToolchainProviderOptions {
  /** 安装落地的产品工具链根目录（默认按 `DSH_DEVTOOLS_TOOLCHAINS` / HOME）。 */
  readonly toolchainRoot?: () => string
}

/**
 * 造 Maven 的 v2 toolchain provider（描述符来自 manifest 的 `toolchain`）。
 *
 * `resolve` 映射 `ToolchainSpec.resolve`（项目配置 → wrapper → 全局设置 → 旧配置）
 * 并附上 `envOf` 的环境；`inspect` 解析后经 `probeVersion` 探测版本；`install`
 * 委派 v1 `install`（安装位置由 `toolchainRoot` 决定）。
 * @param spec - v1 工具链规格（`createMavenToolchainSpec`）。
 * @param options - 安装根目录。
 * @returns v2 toolchain provider。
 */
export function createMavenToolchainProvider(
  spec: ToolchainSpec,
  options: MavenToolchainProviderOptions = {},
): ToolchainProvider {
  const descriptor = mavenProviderDescriptorOf('toolchain') as ToolchainProvider
  const contextOf = (request: ToolchainResolveRequest): ToolchainResolveContext => ({
    root: request.root,
    platform: request.platform,
    projectToolchain: projectToolchainOf(request.project),
    settings: toolchainSettingsOf(spec.kind, request.global),
  })
  return {
    ...descriptor,
    async resolve(request, ctx): Promise<ToolchainResolved | undefined> {
      try {
        const resolved = await spec.resolve(contextOf(request))
        if (resolved === undefined) return undefined
        let env: Readonly<Record<string, string>> = {}
        try {
          env = spec.envOf(resolved, {}, request.platform)
        } catch {
          env = {}
        }
        return {
          kind: spec.kind,
          path: resolved.path,
          ...(resolved.version === undefined ? {} : { version: resolved.version }),
          ...(resolved.source === undefined ? {} : { source: resolved.source }),
          ...(Object.keys(env).length === 0 ? {} : { env }),
        }
      } catch (cause) {
        ctx.log('warn', `maven: toolchain resolve failed: ${messageOf(cause)}`)
        return undefined
      }
    },
    async inspect(request): Promise<ToolchainInspection> {
      try {
        const resolved = await spec.resolve(contextOf(request))
        if (resolved === undefined) {
          return {
            available: false,
            reason: 'no Maven toolchain is configured for this workspace',
          }
        }
        let version: string | undefined
        try {
          version = await spec.probeVersion(resolved.path)
        } catch {
          version = undefined
        }
        return {
          available: true,
          path: resolved.path,
          ...(version === undefined ? {} : { version }),
        }
      } catch (cause) {
        return { available: false, reason: messageOf(cause) }
      }
    },
    async install(
      request: ToolchainInstallRequest,
      ctx,
    ): Promise<ToolchainInstallResult> {
      if (spec.install === undefined) {
        return { ok: false, reason: 'the Maven toolchain does not support automatic installation' }
      }
      const installContext: ToolchainInstallContext = {
        root: request.root,
        platform: request.platform,
        projectToolchain: {},
        settings: {},
        env: process.env,
        toolchainRoot: (options.toolchainRoot ?? defaultToolchainRoot)(),
      }
      try {
        const result = await spec.install(
          { ...(request.version === undefined ? {} : { version: request.version }) },
          installContext,
          ctx.signal,
        )
        if (result.ok) {
          return {
            ok: true,
            ...(result.value === undefined ? {} : { path: result.value }),
            ...(result.version === undefined ? {} : { version: result.version }),
          }
        }
        return { ok: false, reason: result.reason }
      } catch (cause) {
        return { ok: false, reason: `Maven installation failed: ${messageOf(cause)}` }
      }
    },
  }
}

// ─────────────────────────── run ───────────────────────────

/** v1 运行模板 → v2 RunTemplate（configEditor 作为 configSchema 透传）。 */
function runTemplateOf(runType: RunTypeRegistration): RunTemplate {
  return {
    id: runType.id,
    label: runType.label,
    via: runType.via,
    ...(runType.toolchainKind === undefined ? {} : { toolchainKind: runType.toolchainKind }),
    ...(runType.debugTarget === undefined ? {} : { debugTarget: runType.debugTarget }),
    ...(runType.debuggable === undefined ? {} : { debuggable: runType.debuggable }),
    ...(runType.argvAtLaunch === undefined ? {} : { argvAtLaunch: runType.argvAtLaunch }),
    ...(runType.configEditor === undefined
      ? {}
      : { configSchema: runType.configEditor as unknown as Readonly<Record<string, unknown>> }),
  }
}

/** 从 v2 `RunArgvRequest.config` 里取模块 / 主类 / 工具链命令等运行事实。 */
function runConfigFactsOf(config: Readonly<Record<string, unknown>>): {
  readonly module: string
  readonly mainClass?: string
  readonly toolchainCommand?: string
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
} {
  const runRaw = recordOf(config['run'])
  const anchorRaw = recordOf(config['anchor'])
  const module =
    typeof runRaw?.['module'] === 'string'
      ? runRaw['module']
      : typeof config['module'] === 'string'
        ? config['module']
        : ''
  const mainClass =
    typeof anchorRaw?.['mainClass'] === 'string'
      ? anchorRaw['mainClass']
      : typeof config['mainClass'] === 'string'
        ? config['mainClass']
        : undefined
  const toolchainCommand =
    typeof config['toolchainCommand'] === 'string'
      ? config['toolchainCommand']
      : typeof runRaw?.['toolchainCommand'] === 'string'
        ? runRaw['toolchainCommand']
        : undefined
  const cwd = typeof config['cwd'] === 'string' ? config['cwd'] : undefined
  const envRaw = recordOf(config['env'])
  return {
    module,
    ...(mainClass === undefined ? {} : { mainClass }),
    ...(toolchainCommand === undefined ? {} : { toolchainCommand }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(envRaw === undefined ? {} : { env: stringRecordOf(envRaw) }),
  }
}

/** v2 `RunArgvRequest.toolchain` → v1 fallback 的工具链命令提示。 */
function toolchainCommandOf(toolchain: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (toolchain === undefined) return undefined
  for (const key of ['buildTool', 'command', 'path']) {
    const value = toolchain[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/**
 * 造 Maven 的 v2 run provider（描述符来自 manifest 的 `run`）。
 *
 * `templates` 映射 v1 `runTypes`（`maven-goal`）。`resolveArgv` 按顺序：
 * 1. 配置自带 `run.argv`（v1 spawn 形态）→ 原样返回；
 * 2. 模板声明了 `fallback` 且 via（或模板）提供 `fallbackArguments` → 调用 v1 的
 *    `mvn [-pl module] spring-boot:run …` 生成器；
 * 3. 其余给可读 `{ok:false, reason, kind:'configuration'}`（不伪造命令）。
 *
 * v1 Maven 运行贡献没有 `preparations`，因此不实现 `prepare`、manifest 也不声明它。
 * @param contributor - v1 运行贡献（`createMavenRunContributions`）。
 * @returns v2 run provider。
 */
export function createMavenRunProvider(contributor: RunContributor): RunProvider {
  const descriptor = mavenProviderDescriptorOf('run') as RunProvider
  return {
    ...descriptor,
    async templates(): Promise<readonly RunTemplate[]> {
      return (contributor.runTypes ?? []).map(runTemplateOf)
    },
    async resolveArgv(
      request: RunArgvRequest,
      ctx: ProviderCallContext,
    ): Promise<RunArgvResolution> {
      const runType = (contributor.runTypes ?? []).find((entry) => entry.id === request.templateId)
      if (runType === undefined) {
        return {
          ok: false,
          kind: 'configuration',
          reason: `the Maven run provider has no template "${request.templateId}"`,
        }
      }
      const facts = runConfigFactsOf(request.config)
      const runRaw = recordOf(request.config['run'])
      const argv = stringArrayOf(runRaw?.['argv'])
      if (argv.length > 0) {
        const display =
          typeof runRaw?.['display'] === 'string' && runRaw['display'] !== ''
            ? runRaw['display']
            : argv.join(' ')
        return {
          ok: true,
          argv,
          display,
          ...(facts.cwd === undefined || facts.cwd === '' ? {} : { cwd: facts.cwd }),
          ...(facts.env === undefined ? {} : { env: facts.env }),
        }
      }
      const fallback = runType.fallback
      if (fallback !== undefined) {
        const via: LaunchViaRegistration | undefined = (contributor.vias ?? []).find(
          (entry) => entry.id === fallback.via,
        )
        const generate = via?.fallbackArguments ?? fallback.arguments
        if (generate === undefined) {
          return {
            ok: false,
            kind: 'configuration',
            reason:
              `the Maven run template "${request.templateId}" uses fallback via "${fallback.via}", ` +
              'but no run contribution provides that argv generator',
          }
        }
        try {
          const toolchainCommand =
            facts.toolchainCommand ?? toolchainCommandOf(request.toolchain)
          const generated = await generate({
            root: request.root,
            module: facts.module,
            ...(facts.mainClass === undefined ? {} : { mainClass: facts.mainClass }),
            platform: request.platform,
            ...(toolchainCommand === undefined ? {} : { toolchainCommand }),
          })
          return { ok: true, argv: [...generated.argv], display: generated.display }
        } catch (cause) {
          ctx.log('warn', `maven: fallback argv generation failed: ${messageOf(cause)}`)
          return {
            ok: false,
            kind: 'configuration',
            reason: `could not generate the fallback argv for "${request.templateId}": ${messageOf(cause)}`,
          }
        }
      }
      return {
        ok: false,
        kind: 'configuration',
        reason:
          `the Maven run template "${request.templateId}" has no argv resolver; ` +
          'supply run.argv (the v1 maven-goal launch normalization is not reimplemented in the v2 adapter)',
      }
    },
  }
}
