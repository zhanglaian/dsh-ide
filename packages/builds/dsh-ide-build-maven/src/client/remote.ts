/**
 * **Maven 工具窗的客户端 Remote 契约**（手写，代替生成产物）—— 命名空间
 * `devtoolsMaven` 由本包的 host 半（`src/service.ts` 的 `MavenService`）提供。
 *
 * 票 14 把 Maven 端点从 core（`runs` 命名空间）搬进本包；客户端描述符也跟着搬，
 * 两边由 `test/client/remote-parity.test.mjs` 钉住（参数名/个数/stream/取消
 * 标记）。描述符骨架来自 `@zhangzhian/dsh-ide-shared/client-kit`。
 */
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SCOPE_PARAMETER, jsonParameter, methodDescriptor } from '@zhangzhian/dsh-ide-shared/client-kit'
import type {
  MavenDependencyLocation,
  MavenDependencyNode,
  MavenDownloadKind,
  MavenDownloadResult,
  MavenEffectivePom,
  MavenExecution,
  MavenProbe,
  MavenProfileState,
  MavenProfilesView,
  MavenRunResult,
  MavenTree,
} from '../contract.js'

/**
 * 把本包的 Remote 命名空间并进客户端类型表。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /** Maven 工具窗（票 14 从 core 搬入）。`sessionId` 由网关换成 workspace scope。 */
    readonly devtoolsMaven: {
      /** 有没有 Maven 工程（面板 gate；票 09）。 */
      mavenDetect(sessionId: string): Promise<RemoteResult<MavenProbe>>
      /** 模块 + 生命周期（只读 pom 文本，打开即有）。 */
      mavenTree(sessionId: string): Promise<RemoteResult<MavenTree>>
      /** 依赖树（真的跑一次 `mvn dependency:tree`；可取消）。 */
      mavenDependencies(
        sessionId: string,
        moduleDir: string,
        signal?: AbortSignal,
      ): Promise<RemoteResult<MavenDependencyNode[]>>
      /** 跑一次 Maven（phase / 插件目标 + profile）。 */
      mavenRun(
        sessionId: string,
        moduleDir: string,
        goals: string[],
        profiles: string[],
      ): Promise<RemoteResult<MavenRunResult>>
      /** 工具窗起的执行记录（含 runId，可取消；票 15）。 */
      mavenExecutions(sessionId: string): Promise<RemoteResult<MavenExecution[]>>
      /** 取消一次执行（走 core 通用 stop）。 */
      mavenCancel(sessionId: string, runId: string): Promise<RemoteResult<MavenRunResult>>
      /** Profiles 状态（持久化 + pom 对账）。 */
      mavenProfiles(sessionId: string): Promise<RemoteResult<MavenProfilesView>>
      /** 保存 Profiles 选择（插件自有 host 文件）。 */
      mavenProfilesSave(sessionId: string, state: MavenProfileState): Promise<RemoteResult<MavenProfilesView>>
      /** 依赖声明位置（点击依赖跳 pom；两级）。 */
      mavenDependencyPom(
        sessionId: string,
        moduleDir: string,
        artifactId: string,
      ): Promise<RemoteResult<MavenDependencyLocation | undefined>>
      /** 下载单个依赖的源码/文档（失败可读）。 */
      mavenDownload(
        sessionId: string,
        moduleDir: string,
        groupId: string,
        artifactId: string,
        version: string,
        kind: MavenDownloadKind,
      ): Promise<RemoteResult<MavenDownloadResult>>
      /** Effective POM（`mvn help:effective-pom`；基础可用、可取消）。 */
      mavenEffectivePom(
        sessionId: string,
        moduleDir: string,
        signal?: AbortSignal,
      ): Promise<RemoteResult<MavenEffectivePom>>
    }
  }
}

/** 描述符 id / codec 类型符号的前缀，也是贡献的 `package` 字段。 */
const OWNER = '@zhangzhian/dsh-ide-build-maven'

/** `devtoolsMaven` 命名空间下每个方法的共同外壳。 */
function mavenDescriptor(method: string, extra: Record<string, unknown>): Record<string, unknown> {
  return methodDescriptor(OWNER, 'devtoolsMaven', method, extra)
}

/**
 * 手写的客户端贡献（约束同 runs/git 那两份）。
 */
export const TYPERT_REMOTE = {
  package: OWNER,
  descriptors: [
    mavenDescriptor('mavenDetect', { parameters: [SCOPE_PARAMETER] }),
    mavenDescriptor('mavenTree', { parameters: [SCOPE_PARAMETER] }),
    mavenDescriptor('mavenDependencies', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'moduleDir', 'devtoolsMaven/mavenDependencies')],
      // `dependency:tree` 可能跑十几秒：客户端要能取消
      cancellation: { parameter: 'signal' },
    }),
    mavenDescriptor('mavenRun', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'moduleDir', 'devtoolsMaven/mavenRun'),
        jsonParameter(OWNER, 'goals', 'devtoolsMaven/mavenRun'),
        jsonParameter(OWNER, 'profiles', 'devtoolsMaven/mavenRun'),
      ],
    }),
    mavenDescriptor('mavenExecutions', { parameters: [SCOPE_PARAMETER] }),
    mavenDescriptor('mavenCancel', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'runId', 'devtoolsMaven/mavenCancel')],
    }),
    mavenDescriptor('mavenProfiles', { parameters: [SCOPE_PARAMETER] }),
    mavenDescriptor('mavenProfilesSave', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'state', 'devtoolsMaven/mavenProfilesSave')],
    }),
    mavenDescriptor('mavenDependencyPom', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'moduleDir', 'devtoolsMaven/mavenDependencyPom'),
        jsonParameter(OWNER, 'artifactId', 'devtoolsMaven/mavenDependencyPom'),
      ],
    }),
    mavenDescriptor('mavenDownload', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'moduleDir', 'devtoolsMaven/mavenDownload'),
        jsonParameter(OWNER, 'groupId', 'devtoolsMaven/mavenDownload'),
        jsonParameter(OWNER, 'artifactId', 'devtoolsMaven/mavenDownload'),
        jsonParameter(OWNER, 'version', 'devtoolsMaven/mavenDownload'),
        jsonParameter(OWNER, 'kind', 'devtoolsMaven/mavenDownload'),
      ],
    }),
    mavenDescriptor('mavenEffectivePom', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'moduleDir', 'devtoolsMaven/mavenEffectivePom')],
      cancellation: { parameter: 'signal' },
    }),
  ],
} as unknown as TypertRemoteContribution

/**
 * 本组件用到的调用面（`apply()` 里抓住、UI 从这里取）。
 */
export interface MavenClientFace {
  readonly devtoolsMaven: {
    mavenDetect(sessionId: string): Promise<RemoteResult<MavenProbe>>
    mavenTree(sessionId: string): Promise<RemoteResult<MavenTree>>
    mavenDependencies(
      sessionId: string,
      moduleDir: string,
      signal?: AbortSignal,
    ): Promise<RemoteResult<MavenDependencyNode[]>>
    mavenRun(
      sessionId: string,
      moduleDir: string,
      goals: string[],
      profiles: string[],
    ): Promise<RemoteResult<MavenRunResult>>
    mavenExecutions(sessionId: string): Promise<RemoteResult<MavenExecution[]>>
    mavenCancel(sessionId: string, runId: string): Promise<RemoteResult<MavenRunResult>>
    mavenEffectivePom(
      sessionId: string,
      moduleDir: string,
      signal?: AbortSignal,
    ): Promise<RemoteResult<MavenEffectivePom>>
    mavenProfiles(sessionId: string): Promise<RemoteResult<MavenProfilesView>>
    mavenProfilesSave(sessionId: string, state: MavenProfileState): Promise<RemoteResult<MavenProfilesView>>
    mavenDependencyPom(
      sessionId: string,
      moduleDir: string,
      artifactId: string,
    ): Promise<RemoteResult<MavenDependencyLocation | undefined>>
    mavenDownload(
      sessionId: string,
      moduleDir: string,
      groupId: string,
      artifactId: string,
      version: string,
      kind: MavenDownloadKind,
    ): Promise<RemoteResult<MavenDownloadResult>>
  }
}

/** 当前已挂载的调用面；未挂载时为 undefined。 */
let face: MavenClientFace | undefined

/**
 * 由 apply() 在 Remote 命名空间就绪后调用。
 * @param next - 命名空间对象上本组件用到的方法。
 */
export function installMavenClient(next: MavenClientFace | undefined): void {
  face = next
}

/**
 * 取当前调用面。
 * @returns 调用面，或 undefined（Remote 尚未就绪 / 已卸载）。
 */
export function mavenClient(): MavenClientFace | undefined {
  return face
}
