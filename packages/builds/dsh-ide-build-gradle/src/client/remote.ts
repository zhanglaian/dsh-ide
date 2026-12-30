/**
 * **Gradle 工具窗的客户端 Remote 契约**（手写，代替生成产物）—— 命名空间
 * `devtoolsGradle` 由本包的 host 半（`src/service.ts` 的 `GradleService`）提供。
 *
 * 手写描述符的风险全在**名字**上：网关按 `descriptor.parameters` 的 wire 名装配
 * 实参，名字/个数错了不会有编译期报错，只会在点下去那一刻变成"参数被静默丢掉"。
 * 所以 `test/client/remote-parity.test.mjs` 拿 host 源码逐参数对账（与 Maven 同一套规则）。
 */
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SCOPE_PARAMETER, jsonParameter, methodDescriptor } from '@zhangzhian/dsh-ide-shared/client-kit'
import type {
  GradleDaemonResult,
  GradleDependencyView,
  GradleInstallResult,
  GradleModel,
  GradleOfflineState,
  GradleProbe,
  GradleResolveResult,
  GradleReveal,
  GradleRunRequest,
  GradleRunResult,
} from '../contract.js'

/** `gradleInstall` 的选项（与核心 `ToolchainInstallOptions` 的结构子集同形）。 */
export interface GradleInstallOptions {
  readonly version?: string
  readonly force?: boolean
}

/**
 * 把本包的 Remote 命名空间并进客户端类型表。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /** Gradle 工具窗（票 03）。`sessionId` 由网关换成 workspace scope。 */
    readonly devtoolsGradle: {
      /** 有没有 Gradle / 来自哪一层（面板 gate + 空态）。 */
      gradleDetect(sessionId: string): Promise<RemoteResult<GradleProbe>>
      /** 项目 + 任务 + configuration（真跑 init script；`refresh` 跳过缓存）。 */
      gradleModel(sessionId: string, refresh?: boolean): Promise<RemoteResult<GradleModel>>
      /** 一个 configuration 的依赖（可取消）。 */
      gradleDependencies(
        sessionId: string,
        projectPath: string,
        configuration: string,
        signal?: AbortSignal,
      ): Promise<RemoteResult<GradleDependencyView>>
      /** 起一次任务执行（走 core 的 run 队列）。 */
      gradleRun(sessionId: string, request: GradleRunRequest): Promise<RemoteResult<GradleRunResult>>
      /** 下载并安装 Gradle（可取消）。 */
      gradleInstall(
        sessionId: string,
        options?: GradleInstallOptions,
        signal?: AbortSignal,
      ): Promise<RemoteResult<GradleInstallResult>>
      /** 在项目实际构建文件里定位依赖声明（Kotlin DSL 优先；票 09）。 */
      gradleReveal(
        sessionId: string,
        projectDir: string,
        coordinates: string,
      ): Promise<RemoteResult<GradleReveal | undefined>>
      /** 刷新时解析并下载依赖（四个 classpath 一次跑完）。 */
      gradleResolve(sessionId: string): Promise<RemoteResult<GradleResolveResult>>
      /** 读工作区级离线开关。 */
      gradleOffline(sessionId: string): Promise<RemoteResult<GradleOfflineState>>
      /** 写工作区级离线开关。 */
      gradleOfflineSet(
        sessionId: string,
        offline?: boolean,
      ): Promise<RemoteResult<GradleOfflineState>>
      /** 守护进程状态 / 停止（`gradle --status` / `--stop`）。 */
      gradleDaemon(
        sessionId: string,
        action?: string,
      ): Promise<RemoteResult<GradleDaemonResult>>
    }
  }
}

/** 描述符 id / codec 类型符号的前缀，也是贡献的 `package` 字段。 */
const OWNER = '@zhangzhian/dsh-ide-build-gradle'

/** `devtoolsGradle` 命名空间下每个方法的共同外壳。 */
function gradleDescriptor(method: string, extra: Record<string, unknown>): Record<string, unknown> {
  return methodDescriptor(OWNER, 'devtoolsGradle', method, extra)
}

/**
 * 手写的客户端贡献（约束同 runs / maven 两份）。
 */
export const TYPERT_REMOTE = {
  package: OWNER,
  descriptors: [
    gradleDescriptor('gradleDetect', { parameters: [SCOPE_PARAMETER] }),
    gradleDescriptor('gradleModel', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'refresh', 'devtoolsGradle/gradleModel')],
    }),
    gradleDescriptor('gradleDependencies', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'projectPath', 'devtoolsGradle/gradleDependencies'),
        jsonParameter(OWNER, 'configuration', 'devtoolsGradle/gradleDependencies'),
      ],
      // 依赖解析可能跑几十秒（冷 daemon + 下载）：Reload / 关面板要能取消。
      cancellation: { parameter: 'signal' },
    }),
    gradleDescriptor('gradleRun', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'devtoolsGradle/gradleRun')],
    }),
    gradleDescriptor('gradleInstall', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'options', 'devtoolsGradle/gradleInstall')],
      // 下载几百 MB：必须能取消。
      cancellation: { parameter: 'signal' },
    }),
    gradleDescriptor('gradleReveal', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'projectDir', 'devtoolsGradle/gradleReveal'),
        jsonParameter(OWNER, 'coordinates', 'devtoolsGradle/gradleReveal'),
      ],
    }),
    gradleDescriptor('gradleResolve', { parameters: [SCOPE_PARAMETER] }),
    gradleDescriptor('gradleOffline', { parameters: [SCOPE_PARAMETER] }),
    gradleDescriptor('gradleOfflineSet', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'offline', 'devtoolsGradle/gradleOfflineSet')],
    }),
    gradleDescriptor('gradleDaemon', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'action', 'devtoolsGradle/gradleDaemon')],
    }),
  ],
} as unknown as TypertRemoteContribution

/**
 * 本组件用到的调用面（`apply()` 里抓住、UI 从这里取）。
 */
export interface GradleClientFace {
  readonly devtoolsGradle: {
    gradleDetect(sessionId: string): Promise<RemoteResult<GradleProbe>>
    gradleModel(sessionId: string, refresh?: boolean): Promise<RemoteResult<GradleModel>>
    gradleDependencies(
      sessionId: string,
      projectPath: string,
      configuration: string,
      signal?: AbortSignal,
    ): Promise<RemoteResult<GradleDependencyView>>
    gradleRun(sessionId: string, request: GradleRunRequest): Promise<RemoteResult<GradleRunResult>>
    gradleInstall(
      sessionId: string,
      options?: GradleInstallOptions,
      signal?: AbortSignal,
    ): Promise<RemoteResult<GradleInstallResult>>
    gradleReveal(
      sessionId: string,
      projectDir: string,
      coordinates: string,
    ): Promise<RemoteResult<GradleReveal | undefined>>
    gradleResolve(sessionId: string): Promise<RemoteResult<GradleResolveResult>>
    gradleOffline(sessionId: string): Promise<RemoteResult<GradleOfflineState>>
    gradleOfflineSet(sessionId: string, offline?: boolean): Promise<RemoteResult<GradleOfflineState>>
    gradleDaemon(sessionId: string, action?: string): Promise<RemoteResult<GradleDaemonResult>>
  }
}

/** 当前已挂载的调用面；未挂载时为 undefined。 */
let face: GradleClientFace | undefined

/**
 * 由 apply() 在 Remote 命名空间就绪后调用。
 * @param next - 命名空间对象上本组件用到的方法。
 */
export function installGradleClient(next: GradleClientFace | undefined): void {
  face = next
}

/**
 * 取当前调用面。
 * @returns 调用面，或 undefined（Remote 尚未就绪 / 已卸载）。
 */
export function gradleClient(): GradleClientFace | undefined {
  return face
}
