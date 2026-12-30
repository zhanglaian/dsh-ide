/**
 * Maven 的 v2 声明式 manifest（与包根 `dsh-pack.json` 一致）。
 *
 * 无语言身份（languages 省略；Maven 是工作区级构建工具）。V1 的
 * `BuildToolContribution` / `ToolchainSpec` / `RunContributor` 原样保留，W5 只在
 * v2 面注册同源的适配 provider。
 */
import type {
  DshPackManifest,
  ManifestProvider,
  ProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'

/** Maven 语言包（构建包）id。 */
export const MAVEN_V2_PACK_ID = 'maven'

/** v2 manifest（与 `dsh-pack.json` 相同；测试断言两者 deepEqual）。 */
export const MAVEN_V2_MANIFEST: DshPackManifest = Object.freeze({
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: MAVEN_V2_PACK_ID,
  name: 'Maven',
  providers: [
    {
      id: 'build',
      role: 'build',
      name: 'Maven build',
      scope: 'workspace',
      capabilities: ['detect', 'projectModel', 'classpath', 'compile'],
    },
    {
      id: 'toolchain',
      role: 'toolchain',
      name: 'Maven toolchain',
      scope: 'workspace',
      capabilities: ['resolve', 'inspect', 'install'],
    },
    {
      id: 'run',
      role: 'run',
      name: 'Maven run',
      scope: 'workspace',
      capabilities: ['templates', 'resolveArgv'],
    },
  ],
  permissions: ['project.read', 'process.exec', 'network'],
} satisfies DshPackManifest)

/**
 * 取 manifest 里一条声明的 canonical 描述符。
 * @param localId - provider 在 manifest 里的本地 key。
 * @returns canonical descriptor（不含实现方法）。
 */
export function mavenProviderDescriptorOf(localId: string): ProviderDescriptor {
  const declared = (MAVEN_V2_MANIFEST.providers ?? []).find((provider) => provider.id === localId)
  if (declared === undefined) {
    throw new Error(`maven v2 manifest has no provider "${localId}"`)
  }
  return mavenDescriptorFor(MAVEN_V2_MANIFEST, declared)
}

/** manifest 声明 → 运行时描述符（纯数据；构建工具当前没有 debug 专属字段）。 */
export function mavenDescriptorFor(
  manifest: DshPackManifest,
  declared: ManifestProvider,
): ProviderDescriptor {
  return manifestProviderDescriptor(manifest, declared)
}
