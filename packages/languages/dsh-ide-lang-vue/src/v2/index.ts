/**
 * Vue SFC v2（W5）入口：manifest 常量、provider 工厂与注册函数。
 */
export {
  VUE_HIERARCHY_FEATURES,
  VUE_LANGUAGE_SERVER_FEATURES,
  VUE_PACK_ID,
  VUE_V2_MANIFEST,
  vueProviderDescriptor,
} from './manifest.js'
export {
  VUE_HIERARCHY_MAX_FILES,
  VUE_HIERARCHY_PROVIDER_LOCAL_ID,
  createVueHierarchyProvider,
  paddedScriptTextOf,
  type VueHierarchyPortsSource,
  type VueHierarchyProviderOptions,
} from './hierarchy.js'
export {
  createVueLanguageServerProvider,
  languageServerInspectionOf,
  languageServerLaunchSpecOf,
  lspResolveContextOf,
  type VueLanguageServerProvider,
  type VueLanguageServerProviderOptions,
} from './language-server.js'
export {
  languageServerArtifactsOf,
  mapLanguageServiceArtifact,
  mapLanguageServiceArtifactFact,
  mapLanguageServiceInstallPlan,
} from './artifacts.js'
export {
  LANGUAGE_SERVER_DISABLED_REASON,
  applyLanguageServerSettings,
  createLanguageServiceSettingsPort,
  extraServerArgumentsOf,
  languageServerSettingsOf,
  readProviderSettings,
  serverEnvOverlayOf,
  type ProviderSettingsLayers,
  type ProviderSettingsPlatform,
  type ProviderSettingsSnapshot,
} from './settings-adapter.js'
export {
  DEFAULT_TEST_SETTINGS_SCHEMA,
  VITEST_SUMMARY_RESULT_ID,
  VUE_TEST_DISCOVER_ARGS,
  VUE_TEST_NPX_RUNNER,
  VUE_TEST_OUTPUT_TAIL_CHARS,
  VUE_TEST_PROVIDER_LOCAL_ID,
  VUE_TEST_RUNNER,
  VUE_TEST_RUN_ARGS,
  VUE_TEST_TIMEOUT_MS,
  buildVitestTestItems,
  createVueTestProvider,
  parseVitestCollectedItems,
  parseVitestReport,
  parseVitestTestResults,
  readVitestListEntries,
  resolveVitestSelection,
  vitestDiscoverArgvOf,
  vitestNamePatternOf,
  vitestRunArgvOf,
  vitestRunNameOf,
  vitestTestId,
  type VueTestPortsSource,
  type VueTestProviderOptions,
  type VueTestSettingsSource,
  type VitestJsonReport,
  type VitestListEntry,
  type VitestReportAssertion,
  type VitestReportFile,
  type VitestSelection,
  type VitestTestTarget,
} from './test-provider.js'
export {
  createVueRunProvider,
  devToolchainOf,
  launchConfigOf,
  runTemplateOf,
} from './run.js'
export {
  VUE_DEBUG_PROVIDER_ID,
  createVueDebugAdapterProvider,
  vueDebugResolveContextOf,
} from './debug-adapter.js'
export {
  registerVueV2,
  type LanguagePlatformLike,
  type RegisterVueV2Options,
  type VueV2Registration,
} from './register.js'
