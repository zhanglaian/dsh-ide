/**
 * Gradle 构建包 v2 入口（W5）：manifest、provider 工厂与注册函数。
 */
export {
  GRADLE_V2_MANIFEST,
  GRADLE_V2_PACK_ID,
  gradleDescriptorFor,
  gradleProviderDescriptorOf,
} from './manifest.js'
export {
  createGradleBuildProvider,
  createGradleRunProvider,
  createGradleToolchainProvider,
  type GradleBuildProviderOptions,
  type GradleToolchainProviderOptions,
} from './providers.js'
export {
  registerGradleV2,
  type GradleV2Options,
  type GradleV2Platform,
} from './register.js'
