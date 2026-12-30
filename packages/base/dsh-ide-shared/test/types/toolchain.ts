/**
 * 工具链契约的类型级断言（`tsc --noEmit`，不进运行时）。
 *
 * 守四件事：
 * 1. 窄端口 `ToolchainPort` 只在工具链契约里定义（不出现第二份），且只有 `resolve`；
 * 2. 安装结果带着 `value` / `version`，失败分支带可读原因；
 * 3. 一个假规格能完整满足 `ToolchainSpec`，平台参数是显式入参；
 * 4. 解析上下文是只读事实（root / platform / projectToolchain），**没有进程环境**
 *    （解析只剩显式三层，`toolchain-explicit` 决策 2）。
 */
import type {
  ToolchainInstallResult,
  ToolchainPort,
  ToolchainResolveContext,
  ToolchainResolvedSource,
  ToolchainSpec,
} from '../../src/toolchain.js'

type Assert<T extends true> = T
type Equal<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false

/** 端口只剩 `resolve` 一个成员（票 06：候选枚举已删）。 */
export type PortHasOnlyResolve = Assert<Equal<keyof ToolchainPort, 'resolve'>>

/** 解析来源收窄到显式两层（项目配置 / 全局设置）。 */
export type ResolvedSourceIsExplicit = Assert<Equal<ToolchainResolvedSource, 'project' | 'global'>>

/** 解析上下文里没有环境变量槽（不再是兜底输入）。 */
export type ContextHasNoEnv = Assert<Equal<'env' extends keyof ToolchainResolveContext ? true : false, false>>

const fakePort: ToolchainPort = {
  resolve: async () => undefined,
}
const fakeRichInstallResult: ToolchainInstallResult = {
  ok: true,
  message: 'installed',
  value: '/opt/toolchain',
  version: '1.2.3',
}
const fakeFailure: ToolchainInstallResult = { ok: false, reason: 'boom' }

export const fakeSpec: ToolchainSpec = {
  kind: 'jdk',
  label: 'JDK',
  normalizePath: (raw, platform) => {
    const forward = platform === 'win32' ? raw.replaceAll('\\', '/') : raw
    return forward.replace(/\/+$/, '') || forward
  },
  probeVersion: async () => '21.0.2',
  resolve: async (ctx) => {
    const configured = ctx.projectToolchain.jdk?.trim() ?? ''
    return configured === '' ? undefined : { path: configured, source: 'project' }
  },
  install: async () => fakeRichInstallResult,
  envOf: (resolved, base, platform) => {
    const env: Record<string, string> = { ...base, JAVA_HOME: resolved.path }
    if (platform === 'win32') env.PATH = `${resolved.path}\\bin;${base.PATH ?? ''}`
    else env.PATH = `${resolved.path}/bin:${base.PATH ?? ''}`
    return env
  },
}

/** 用上这些类型别名，避免 `noUnusedLocals` 之类的告警（本文件只做类型断言）。 */
export type Assertions = [
  PortHasOnlyResolve,
  ResolvedSourceIsExplicit,
  ContextHasNoEnv,
  typeof fakePort,
  typeof fakeRichInstallResult,
  typeof fakeFailure,
]
