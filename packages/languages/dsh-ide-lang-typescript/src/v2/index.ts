/**
 * TypeScript / JavaScript v2（W5）入口：manifest 常量、provider 工厂与注册函数。
 */
export {
  TYPESCRIPT_HIERARCHY_FEATURES,
  TYPESCRIPT_LANGUAGE_SERVER_FEATURES,
  TYPESCRIPT_PACK_ID,
  TYPESCRIPT_V2_MANIFEST,
  typescriptProviderDescriptor,
} from './manifest.js'
export {
  createTypeScriptLanguageServerProvider,
  languageServerInspectionOf,
  languageServerLaunchSpecOf,
  lspResolveContextOf,
  type TypeScriptLanguageServerProvider,
  type TypeScriptLanguageServerProviderOptions,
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
  createTypeScriptRunProvider,
  defaultTypeScriptRunDeps,
  devToolchainOf,
  launchConfigOf,
  runTemplateOf,
} from './run.js'
export {
  TYPESCRIPT_NODE_DEBUG_PROVIDER_ID,
  createTypeScriptDebugAdapterProvider,
  nodeDebugResolveContextOf,
  nodeInspectorEndpointOf,
  parseInspectorHostPort,
} from './debug-adapter.js'
export {
  DEFAULT_TEST_SETTINGS_SCHEMA,
  TYPESCRIPT_TEST_DEFAULT_TIMEOUT_MS,
  TYPESCRIPT_TEST_MAX_SCAN_DIRS,
  TYPESCRIPT_TEST_MAX_SCAN_DEPTH,
  TYPESCRIPT_TEST_MAX_TEST_FILES,
  TYPESCRIPT_TEST_OUTPUT_TAIL_CHARS,
  TYPESCRIPT_TEST_PROVIDER_LOCAL_ID,
  createTypeScriptTestProvider,
  parseTypeScriptTestItemId,
  parseVitestListOutput,
  typescriptSuiteIdOf,
  typescriptTestIdOf,
  type ParsedTestItemId,
  type TypeScriptTestPortsSource,
  type TypeScriptTestProvider,
  type TypeScriptTestProviderOptions,
  type TypeScriptTestRunner,
  type TypeScriptTestRunnerSetting,
  type TypeScriptTestSettingsSource,
  type VitestListEntry,
} from './test-provider.js'
export {
  TS_TEST_FAILURE_MESSAGE_CHARS,
  parseNodeJunit,
  parseVitestTap,
  type RawTestResult,
  type RawTestStatus,
} from './test-reports.js'
export {
  MAX_TEST_SOURCE_CHARS,
  flattenParsedTestFile,
  parseNodeTestSource,
  type ParsedTestCase,
  type ParsedTestFile,
  type ParsedTestSuite,
} from './test-source.js'
export {
  TYPESCRIPT_HIERARCHY_MAX_SCAN_DIRS,
  TYPESCRIPT_HIERARCHY_MAX_SCAN_DEPTH,
  TYPESCRIPT_HIERARCHY_MAX_SOURCE_CHARS,
  TYPESCRIPT_HIERARCHY_MAX_SOURCE_FILES,
  TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID,
  createTypeScriptHierarchyProvider,
  defaultTypeScriptApiLoader,
  hierarchyFeaturesInclude,
  type TypeScriptApi,
  type TypeScriptApiLoader,
  type TypeScriptHierarchyPortsSource,
  type TypeScriptHierarchyProvider,
  type TypeScriptHierarchyProviderOptions,
} from './hierarchy.js'
export {
  registerTypeScriptV2,
  type LanguagePlatformLike,
  type RegisterTypeScriptV2Options,
  type TypeScriptV2Registration,
} from './register.js'
