/**
 * Gradle 的 v2 声明式 manifest（与包根 `dsh-pack.json` 一致）。
 *
 * 无语言身份（languages 省略；Gradle 是工作区级构建工具）。V1 的
 * `BuildToolContribution` / `ToolchainSpec` / `RunContributor` 原样保留，W5 只在
 * v2 面注册同源的适配 provider。
 */
import type {
  DshPackManifest,
  ManifestProvider,
  ProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'

/** Gradle 语言包（构建包）id。 */
export const GRADLE_V2_PACK_ID = 'gradle'

/** v2 manifest（与 `dsh-pack.json` 相同；测试断言两者 deepEqual）。 */
export const GRADLE_V2_MANIFEST: DshPackManifest = Object.freeze({
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: GRADLE_V2_PACK_ID,
  name: 'Gradle',
  providers: [
    {
      id: 'build',
      role: 'build',
      name: 'Gradle build',
      scope: 'workspace',
      capabilities: ['detect', 'projectModel', 'classpath', 'compile'],
    },
    {
      id: 'toolchain',
      role: 'toolchain',
      name: 'Gradle toolchain',
      scope: 'workspace',
      capabilities: ['resolve', 'inspect', 'install'],
    },
    {
      id: 'run',
      role: 'run',
      name: 'Gradle run',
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
export function gradleProviderDescriptorOf(localId: string): ProviderDescriptor {
  const declared = (GRADLE_V2_MANIFEST.providers ?? []).find((provider) => provider.id === localId)
  if (declared === undefined) {
    throw new Error(`gradle v2 manifest has no provider "${localId}"`)
  }
  return gradleDescriptorFor(GRADLE_V2_MANIFEST, declared)
}

/** manifest 声明 → 运行时描述符（纯数据）。 */
export function gradleDescriptorFor(
  manifest: DshPackManifest,
  declared: ManifestProvider,
): ProviderDescriptor {
  return manifestProviderDescriptor(manifest, declared)
}
