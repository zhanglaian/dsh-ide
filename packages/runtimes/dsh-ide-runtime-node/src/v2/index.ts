/**
 * runtime-node v2（W5）入口：manifest 常量、provider 工厂与注册函数。
 */
export {
  NODE_PACK_ID,
  NODE_V2_MANIFEST,
  nodeProviderDescriptor,
} from './manifest.js'
export {
  createNodeRunProvider,
  devToolchainOf,
  launchConfigOf,
  runTemplateOf,
} from './run.js'
export {
  createNodeToolchainProvider,
  projectToolchainOf,
  resolveContextOf,
  settingsOf,
} from './toolchain.js'
export {
  registerRuntimeNodeV2,
  type LanguagePlatformLike,
  type RegisterRuntimeNodeV2Options,
  type RuntimeNodeV2Registration,
} from './register.js'
