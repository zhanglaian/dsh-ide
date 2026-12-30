/**
 * 内置 Java JDI 后端的宿主工厂（v2 `java#jdi` 的 `createBackend` 复用）。
 *
 * 只保留同进程 JDI 连接这一件事：v1 `DebugAdapterDefinition` 已随 W7 删除；
 * 语言包经 `devtoolsJvmDebugBackend` 取到本工厂，传给 `registerJavaV2({ debugBackend })`。
 */
import type { DebugAdapterResolveContext, DebugBackendLike } from '../domain/contracts.js'
import type { DebugBackend } from '@zhangzhian/dsh-ide-shared/debug'

/** 造一个同进程 JDI 后端所需的参数。 */
export interface JavaDebugBackendOptions {
  readonly root: string
  readonly port: number
  readonly java: string
  readonly modules: readonly string[]
  readonly log?: ((message: string) => void) | undefined
}

/** 宿主注入的 JDI 连接依赖（生产 = `JdiBackend.connect`）。 */
export interface JavaDebugBackendDeps {
  readonly connect: (options: JavaDebugBackendOptions) => Promise<DebugBackend>
  readonly runtimeFor: (root: string) => Promise<string>
}

/** v2 `java#jdi` 的 `debugBackend` 工厂形状。 */
export type JavaDebugBackendFactory = (context: DebugAdapterResolveContext) => Promise<DebugBackendLike>

/**
 * 造 JDI 后端工厂：把 v1 `DebugAdapterResolveContext` 映射到 JDI 连接。
 * @param deps - 连接与运行时解析。
 * @returns 工厂函数（缺端点时给可读错误）。
 */
export function createJavaDebugBackendFactory(deps: JavaDebugBackendDeps): JavaDebugBackendFactory {
  return async (context: DebugAdapterResolveContext): Promise<DebugBackendLike> => {
    const endpoint = context.endpoint
    if (endpoint === undefined || endpoint.transport !== 'tcp' || endpoint.port === undefined) {
      throw new Error(
        'Java debugging needs a TCP debug endpoint (the JVM must listen on JDWP); ' +
          'the debug target did not declare one',
      )
    }
    const java = await deps.runtimeFor(context.root)
    return await deps.connect({
      root: context.root,
      port: endpoint.port,
      java,
      modules: context.modules ?? [],
    })
  }
}
