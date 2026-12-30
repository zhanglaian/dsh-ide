/**
 * Maven 构建包 v2 入口（W5）：manifest、provider 工厂与注册函数。
 */
export {
  MAVEN_V2_MANIFEST,
  MAVEN_V2_PACK_ID,
  mavenDescriptorFor,
  mavenProviderDescriptorOf,
} from './manifest.js'
export {
  createMavenBuildProvider,
  createMavenRunProvider,
  createMavenToolchainProvider,
  type MavenBuildProviderOptions,
  type MavenToolchainProviderOptions,
} from './providers.js'
export {
  registerMavenV2,
  type MavenV2Options,
  type MavenV2Platform,
} from './register.js'
