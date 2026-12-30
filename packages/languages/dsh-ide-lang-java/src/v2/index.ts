/**
 * Java 语言包 v2 入口（W5）：manifest、provider 工厂与注册函数。
 */
export {
  JAVA_DEBUG_CAPABILITIES,
  JAVA_SERVER_FEATURES,
  JAVA_V2_LANGUAGE_ID,
  JAVA_V2_MANIFEST,
  JAVA_V2_PACK_ID,
  descriptorFor,
  javaProviderDescriptorOf,
} from './manifest.js'
export {
  createJavaDebugAdapterProvider,
  createJavaDebugLocatorProvider,
  createJavaLanguageServerProvider,
  createJavaRunProvider,
  JAVA_LANGUAGE_SERVER_DISABLED_REASON,
  javaDebugResolveContextOf,
  javaJdwpEndpointOf,
  type JavaDebugAdapterProviderOptions,
  type JavaDebugBackendFactory,
  type JavaLanguageServerProviderOptions,
  type JavaLanguageServerProvider,
  type JavaRunProviderOptions,
} from './providers.js'
export {
  createJavaTestProvider,
  DEFAULT_TEST_SETTINGS_SCHEMA,
  JAVA_TEST_GRADLE_COMMAND,
  JAVA_TEST_MAVEN_COMMAND,
  JAVA_TEST_MAX_SCAN_DIRS,
  JAVA_TEST_MAX_TEST_FILES,
  JAVA_TEST_OUTPUT_TAIL_CHARS,
  JAVA_TEST_PROVIDER_LOCAL_ID,
  JAVA_TEST_TIMEOUT_MS,
  javaTestPlanOf,
  javaTestSelectionOf,
  type JavaBuildTool,
  type JavaTestPortsSource,
  type JavaTestProvider,
  type JavaTestProviderOptions,
  type JavaTestSettingsSource,
  type JavaTestToolchainResolver,
} from './test-provider.js'
export {
  JUNIT_CASE_OUTPUT_CHARS,
  JUNIT_FAILURE_MESSAGE_CHARS,
  JUNIT_SKIPPED_MESSAGE_CHARS,
  junitCasesOf,
  parseJunitXml,
  type JunitCaseStatus,
  type ParsedJunitCase,
  type ParsedJunitSuite,
} from './test-reports.js'
export {
  buildJavaTestItems,
  javaMethodId,
  javaMethodRangeOf,
  javaSuiteId,
  javaSuiteRangeOf,
  parseJavaTestSource,
  type JavaTestMethodKind,
  type JavaTestMethodSource,
  type JavaTestSourceFile,
  type JavaTestSuiteSource,
} from './test-source.js'
export {
  registerJavaV2,
  type JavaV2Options,
  type JavaV2Platform,
} from './register.js'
export {
  createJavaV2SettingsAdapter,
  JAVA_JDK_ARTIFACT_ID,
  JAVA_LANGUAGE_SERVER_PROVIDER_ID,
  JAVA_SERVER_ARTIFACT_ID,
  javaBinaryArgumentsOf,
  javaBinaryEnvironmentOf,
  javaExplicitSettingsPatchOf,
  mergeJavaV2Settings,
  type JavaResolvedSettings,
  type JavaSettingsAdapterOptions,
  type JavaSettingsPlatform,
  type JavaV2SettingsAdapter,
} from './settings.js'
