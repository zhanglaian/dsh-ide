/** RoleGateway 的结构化窄面（只列 runs 消费的方法；不 import languages 运行时）。 */
import type {
  BuildDetectRequest,
  BuildFileRequest,
  BuildProjectRequest,
  BuildUnit,
  BuildUnitRequest,
  Classpath,
  CompileResult,
  ProjectModel,
  RunArgvRequest,
  RunArgvResolution,
  RunPrepareRequest,
  RunPreparationResult,
  RunTemplate,
  TestItem,
  TestRunResult,
  ToolchainInstallRequest,
  ToolchainInstallResult,
  ToolchainInspection,
  ToolchainResolveRequest,
  ToolchainResolved,
} from '@zhangzhian/dsh-ide-shared/language-v2'

export interface RoleCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface RunRoleGatewayLike {
  runTemplates(request: { readonly root: string; readonly languageId?: string }): Promise<{
    readonly templates: readonly { readonly providerId: string; readonly template: RunTemplate }[]
    readonly issues: readonly unknown[]
  }>
  runPrepare(
    providerId: string,
    request: RunPrepareRequest,
    options?: RoleCallOptions,
  ): Promise<RunPreparationResult>
  runResolveArgv(
    providerId: string,
    request: RunArgvRequest,
    options?: RoleCallOptions,
  ): Promise<RunArgvResolution>
  buildDetect(request: BuildDetectRequest): Promise<{
    readonly providerId?: string
    readonly detected: boolean
    readonly issues: readonly unknown[]
  }>
  buildProjectModel(
    providerId: string,
    request: BuildProjectRequest,
    options?: RoleCallOptions,
  ): Promise<ProjectModel>
  buildUnitForFile(
    providerId: string,
    request: BuildFileRequest,
    options?: RoleCallOptions,
  ): Promise<BuildUnit | undefined>
  buildClasspath(
    providerId: string,
    request: BuildUnitRequest,
    options?: RoleCallOptions,
  ): Promise<Classpath>
  buildCompile(
    providerId: string,
    request: BuildUnitRequest,
    options?: RoleCallOptions,
  ): Promise<CompileResult>
  toolchainResolve(
    providerId: string,
    request: ToolchainResolveRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainResolved | undefined>
  toolchainInspect(
    providerId: string,
    request: ToolchainResolveRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainInspection>
  toolchainInstall(
    providerId: string,
    request: ToolchainInstallRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainInstallResult>
  testDiscover(request: {
    readonly root: string
    readonly languageId?: string
    readonly uri?: string
  }): Promise<{
    readonly items: readonly { readonly providerId: string; readonly items: readonly TestItem[] }[]
    readonly issues: readonly {
      readonly providerId?: string
      readonly code: string
      readonly message: string
    }[]
  }>
  testRun(
    providerId: string,
    request: { readonly root: string; readonly items: readonly string[]; readonly debug?: boolean },
    options?: RoleCallOptions,
  ): Promise<{ readonly providerId: string; readonly result: TestRunResult }>
}
