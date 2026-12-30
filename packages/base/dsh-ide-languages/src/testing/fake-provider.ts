/**
 * Language Platform v2 —— Fake Provider Harness（W1）。
 *
 * 为全部 11 个 provider 角色各造一个语言中立的假实现，供宿主内核、客户端注册表与
 * 后续语言包的端到端测试复用。所有 descriptor 都通过 shared 的
 * `providerDescriptorProblem`，manifest 与 `createFakeProviders` 的 descriptor 一一
 * 对应（`reconcileHostManifest` 必须通过）。
 *
 * 这里刻意不出现任何具体语言/工具名：假语言 id 是 `fake`，假服务命令是 `fake-lsp` /
 * `fake-dap`，假工具路径是 `/fake/tool`。中立性守卫会扫描本文件。
 */
import {
  FEATURE_IDS,
  MANIFEST_SCHEMA_VERSION,
  PLATFORM_VERSION,
  ROLE_CAPABILITIES,
  isFeatureProviderDescriptor,
  makeProviderId,
  parseProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  BuildProvider,
  BuildUnit,
  DebugAdapterProvider,
  DebugLocatorProvider,
  DebugScenario,
  DebugTargetKind,
  DshPackManifest,
  EditorLanguageContribution,
  FeatureId,
  FeatureRequest,
  FeatureResponse,
  FormatterProvider,
  KnowledgeEntry,
  KnowledgeProvider,
  LanguageDescriptor,
  LanguageServerProvider,
  LinterProvider,
  ManifestProvider,
  NativeSemanticProvider,
  Permission,
  ProviderCallContext,
  ProviderDescriptor,
  ProviderId,
  ProviderImplementation,
  ProviderDiagnostic,
  Range,
  RoleProviderDescriptor,
  RunProvider,
  TestProvider,
  TextEdit,
  ToolchainProvider,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform } from '../host/kernel.js'

/** 一次假 provider 调用记录。 */
export interface FakeCallRecord {
  readonly provider: ProviderId
  readonly method: string
  readonly [key: string]: unknown
}

/** `createFakeProviders` / `installFakePack` 的可选配置。 */
export interface FakeProviderOptions {
  /** 包 id；默认 `fake-pack`。 */
  readonly packId?: string
  /** 假语言 id；默认 `fake`。 */
  readonly languageId?: string
  /** 共享调用记录数组；省略时新建。 */
  readonly calls?: FakeCallRecord[]
}

/** 一个假 provider 条目（descriptor + 实现 + 可选权限）。 */
export interface FakeProviderEntry {
  readonly descriptor: ProviderDescriptor
  readonly implementation: ProviderImplementation
  readonly permissions?: readonly Permission[]
}

/** 调试适配器 descriptor 额外带 `targetKinds`（shared 的 ProviderDescriptor 基类型不含它）。 */
type FakeDebugAdapterDescriptor = RoleProviderDescriptor & {
  readonly role: 'debug-adapter'
  readonly targetKinds: readonly DebugTargetKind[]
}

const zeroRange: Range = Object.freeze({
  start: Object.freeze({ line: 0, character: 0 }),
  end: Object.freeze({ line: 0, character: 0 }),
})

function fakeTextEdits(): readonly TextEdit[] {
  return [{ range: zeroRange, newText: 'fake formatted' }]
}

function fakeDiagnostic(): ProviderDiagnostic {
  return { uri: 'a.fake', range: zeroRange, severity: 'error', code: 'FAKE', message: 'fake lint' }
}

function fakeBuildUnit(): BuildUnit {
  return {
    id: 'fake-unit',
    dir: '.',
    name: 'Fake unit',
    kind: 'project',
    sourceRoots: ['.'],
    outputDirs: [],
    resourceDirs: [],
  }
}

function fakeKnowledgeEntry(
  descriptor: RoleProviderDescriptor,
  kind: 'doc' | 'context',
  title: string,
): KnowledgeEntry {
  return {
    providerId: descriptor.id,
    source: { kind: 'workspace', uri: 'docs/fake.md' },
    languageId: descriptor.languages?.[0] ?? 'fake',
    title,
    content: 'Fake knowledge',
    kind,
  }
}

/**
 * 为 native-semantic 的 `handle` 生成任意 feature 的合法响应。
 *
 * 假 descriptor 只声明 definition / hover / codeActions，但这里覆盖全部 20 个
 * feature，保证测试把 handler 接到任意 feature 上时 DTO 都通过 shared 校验。
 */
function fakeFeatureResponse<K extends FeatureId>(feature: K): FeatureResponse<K> {
  let response: FeatureResponse<FeatureId> = []
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'references':
      response = []
      break
    case 'hover':
      response = { contents: { kind: 'plaintext', value: 'fake hover' } }
      break
    case 'completion':
      response = { isIncomplete: false, items: [] }
      break
    case 'documentSymbols':
      response = []
      break
    case 'workspaceSymbols':
      response = []
      break
    case 'signatureHelp':
      response = null
      break
    case 'rename':
      response = null
      break
    case 'formatting':
    case 'rangeFormatting':
      response = [{ range: zeroRange, newText: 'fake formatted' }]
      break
    case 'codeActions':
      response = [{ title: 'Fake native action' }]
      break
    case 'diagnostics':
      response = []
      break
    case 'documentHighlight':
      response = []
      break
    case 'foldingRange':
      response = []
      break
    case 'selectionRange':
      response = []
      break
    case 'semanticTokens':
      response = { data: [] }
      break
    case 'inlayHints':
      response = []
      break
  }
  return response as FeatureResponse<K>
}

/** 构造全部 11 个角色的 descriptor（manifest 与实现共用同一份事实）。 */
function fakeDescriptors(packId: string, languageId: string): readonly ProviderDescriptor[] {
  const languageServer: ProviderDescriptor = {
    id: makeProviderId(packId, 'language-server'),
    role: 'language-server',
    name: 'Fake language-server',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    features: FEATURE_IDS.map((feature) => ({ id: feature, version: 1 })),
  }
  const nativeSemantic: ProviderDescriptor = {
    id: makeProviderId(packId, 'native-semantic'),
    role: 'native-semantic',
    name: 'Fake native-semantic',
    scope: 'language',
    languages: [languageId],
    priority: 20,
    features: [
      { id: 'definition', version: 1 },
      { id: 'hover', version: 1 },
      { id: 'codeActions', version: 1 },
    ],
  }
  const formatter: ProviderDescriptor = {
    id: makeProviderId(packId, 'formatter'),
    role: 'formatter',
    name: 'Fake formatter',
    scope: 'language',
    languages: [languageId],
    priority: 20,
    features: [
      { id: 'formatting', version: 1 },
      { id: 'rangeFormatting', version: 1 },
    ],
  }
  const linter: ProviderDescriptor = {
    id: makeProviderId(packId, 'linter'),
    role: 'linter',
    name: 'Fake linter',
    scope: 'language',
    languages: [languageId],
    priority: 20,
    features: [
      { id: 'diagnostics', version: 1 },
      { id: 'codeActions', version: 1 },
    ],
  }
  const test: ProviderDescriptor = {
    id: makeProviderId(packId, 'test'),
    role: 'test',
    name: 'Fake test',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES.test],
  }
  const debugAdapter: FakeDebugAdapterDescriptor = {
    id: makeProviderId(packId, 'debug-adapter'),
    role: 'debug-adapter',
    name: 'Fake debug-adapter',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES['debug-adapter']],
    targetKinds: ['process', 'browser'],
  }
  const debugLocator: ProviderDescriptor = {
    id: makeProviderId(packId, 'debug-locator'),
    role: 'debug-locator',
    name: 'Fake debug-locator',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES['debug-locator']],
  }
  const knowledge: ProviderDescriptor = {
    id: makeProviderId(packId, 'knowledge'),
    role: 'knowledge',
    name: 'Fake knowledge',
    scope: 'language',
    languages: [languageId],
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES.knowledge],
  }
  const run: ProviderDescriptor = {
    id: makeProviderId(packId, 'run'),
    role: 'run',
    name: 'Fake run',
    scope: 'workspace',
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES.run],
  }
  const build: ProviderDescriptor = {
    id: makeProviderId(packId, 'build'),
    role: 'build',
    name: 'Fake build',
    scope: 'workspace',
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES.build],
  }
  const toolchain: ProviderDescriptor = {
    id: makeProviderId(packId, 'toolchain'),
    role: 'toolchain',
    name: 'Fake toolchain',
    scope: 'workspace',
    priority: 10,
    capabilities: [...ROLE_CAPABILITIES.toolchain],
  }
  return [
    languageServer,
    nativeSemantic,
    formatter,
    linter,
    test,
    debugAdapter,
    debugLocator,
    knowledge,
    run,
    build,
    toolchain,
  ]
}

/** 把一个 descriptor 映射成 manifest 里的 provider 声明（字段与 descriptor 完全一致）。 */
function manifestProviderOf(descriptor: ProviderDescriptor): ManifestProvider {
  const parsed = parseProviderId(descriptor.id)
  const base = {
    id: parsed?.localId ?? descriptor.id,
    role: descriptor.role,
    name: descriptor.name,
    scope: descriptor.scope,
    ...(descriptor.languages === undefined ? {} : { languages: descriptor.languages }),
    ...(descriptor.priority === undefined ? {} : { priority: descriptor.priority }),
  }
  if (isFeatureProviderDescriptor(descriptor)) {
    return { ...base, features: descriptor.features }
  }
  const targetKinds = (descriptor as { readonly targetKinds?: readonly string[] }).targetKinds
  return {
    ...base,
    capabilities: descriptor.capabilities,
    ...(targetKinds === undefined ? {} : { targetKinds }),
  }
}

/** 为 descriptor 造出对应角色的假实现；每次调用都记录到 `calls`。 */
function createImplementation(descriptor: ProviderDescriptor, calls: FakeCallRecord[]): ProviderImplementation {
  const record = (method: string): void => {
    calls.push({ provider: descriptor.id, method })
  }
  switch (descriptor.role) {
    case 'language-server': {
      const provider: LanguageServerProvider = {
        ...descriptor,
        role: 'language-server',
        resolveServer: async () => {
          record('language-server.resolveServer')
          return { command: 'fake-lsp', args: [] }
        },
        settingsFor: async () => {
          record('language-server.settingsFor')
          return {}
        },
        inspect: async () => {
          record('language-server.inspect')
          return { available: true, command: 'fake-lsp' }
        },
        sourceRoots: async (context) => {
          record('language-server.sourceRoots')
          return [{ path: context.root, kind: 'workspace' }]
        },
      }
      return provider
    }
    case 'native-semantic': {
      const provider: NativeSemanticProvider = {
        ...descriptor,
        role: 'native-semantic',
        handle: async <K extends FeatureId>(feature: K): Promise<FeatureResponse<K>> => {
          record('native-semantic.handle')
          return fakeFeatureResponse(feature)
        },
      }
      return provider
    }
    case 'formatter': {
      const provider: FormatterProvider = {
        ...descriptor,
        role: 'formatter',
        format: async () => {
          record('formatter.format')
          return fakeTextEdits()
        },
        rangeFormat: async () => {
          record('formatter.rangeFormat')
          return fakeTextEdits()
        },
      }
      return provider
    }
    case 'linter': {
      const provider: LinterProvider = {
        ...descriptor,
        role: 'linter',
        lint: async () => {
          record('linter.lint')
          return [fakeDiagnostic()]
        },
        codeActions: async () => {
          record('linter.codeActions')
          return [{ title: 'Fake lint action' }]
        },
      }
      return provider
    }
    case 'test': {
      const provider: TestProvider = {
        ...descriptor,
        role: 'test',
        discover: async () => {
          record('test.discover')
          return [{ id: 'fake-test', label: 'Fake test', kind: 'test', uri: 'a.fake' }]
        },
        run: async (request) => {
          record('test.run')
          const id = request.items[0] ?? 'fake-test'
          return { status: 'passed', results: [{ id, status: 'passed', durationMs: 1 }] }
        },
      }
      return provider
    }
    case 'debug-adapter': {
      const adapter = descriptor as RoleProviderDescriptor & {
        readonly role: 'debug-adapter'
        readonly targetKinds?: readonly DebugTargetKind[]
      }
      const provider: DebugAdapterProvider = {
        ...adapter,
        role: 'debug-adapter',
        targetKinds: adapter.targetKinds ?? ['process', 'browser'],
        resolveAdapter: async () => {
          record('debug-adapter.resolveAdapter')
          return { transport: 'stdio', command: 'fake-dap', args: [] }
        },
      }
      return provider
    }
    case 'debug-locator': {
      const provider: DebugLocatorProvider = {
        ...descriptor,
        role: 'debug-locator',
        locate: async (request) => {
          record('debug-locator.locate')
          const source = request.source
          const scenario: DebugScenario = {
            id: source.id,
            label: `Fake debug ${source.id}`,
            languageId: descriptor.languages?.[0] ?? 'fake',
            targetKind: 'process',
            request: { kind: 'launch' },
            target: { kind: 'process' },
          }
          return [scenario]
        },
      }
      return provider
    }
    case 'knowledge': {
      const provider: KnowledgeProvider = {
        ...descriptor,
        role: 'knowledge',
        docs: async () => {
          record('knowledge.docs')
          return [fakeKnowledgeEntry(descriptor, 'doc', 'Fake docs')]
        },
        context: async () => {
          record('knowledge.context')
          return [fakeKnowledgeEntry(descriptor, 'context', 'Fake context')]
        },
      }
      return provider
    }
    case 'run': {
      const provider: RunProvider = {
        ...descriptor,
        role: 'run',
        templates: async () => {
          record('run.templates')
          return [{ id: 'fake-run', label: 'Fake run' }]
        },
        prepare: async () => {
          record('run.prepare')
          return { ok: true }
        },
        resolveArgv: async () => {
          record('run.resolveArgv')
          return { ok: true, argv: ['fake'], display: 'fake' }
        },
      }
      return provider
    }
    case 'build': {
      const provider: BuildProvider = {
        ...descriptor,
        role: 'build',
        detect: async () => {
          record('build.detect')
          return true
        },
        projectModel: async () => {
          record('build.projectModel')
          return { units: [fakeBuildUnit()], warnings: [] }
        },
        classpath: async () => {
          record('build.classpath')
          return { entries: [], warnings: [] }
        },
        compile: async () => {
          record('build.compile')
          return { ok: true, ms: 1 }
        },
      }
      return provider
    }
    case 'toolchain': {
      const provider: ToolchainProvider = {
        ...descriptor,
        role: 'toolchain',
        resolve: async () => {
          record('toolchain.resolve')
          return { kind: 'fake', path: '/fake/tool' }
        },
        inspect: async () => {
          record('toolchain.inspect')
          return { available: true }
        },
        install: async () => {
          record('toolchain.install')
          return { ok: true, path: '/fake/tool' }
        },
      }
      return provider
    }
  }
}

/** 造一个假语言描述符（默认 `fake` / `Fake` / `.fake`）。 */
export function createFakeLanguage(
  options: { readonly id?: string; readonly name?: string; readonly extensions?: readonly string[] } = {},
): LanguageDescriptor {
  return {
    id: options.id ?? 'fake',
    name: options.name ?? 'Fake',
    fileMatch: { extensions: options.extensions ?? ['.fake'] },
  }
}

/** 造全部 11 个角色的假 provider 条目；`calls` 可传入共享数组。 */
export function createFakeProviders(options: FakeProviderOptions = {}): readonly FakeProviderEntry[] {
  const packId = options.packId ?? 'fake-pack'
  const languageId = options.languageId ?? 'fake'
  const calls = options.calls ?? []
  return fakeDescriptors(packId, languageId).map((descriptor) => ({
    descriptor,
    implementation: createImplementation(descriptor, calls),
  }))
}

/**
 * 造与 `createFakeProviders` 一一对应的 manifest。
 *
 * `permissions` 原样透传（不在这里校验），便于测试把非法权限交给
 * `registerManifest` 验证拒绝路径。
 */
export function createFakeManifest(
  options: {
    readonly packId?: string
    readonly languageId?: string
    readonly permissions?: readonly Permission[]
  } = {},
): DshPackManifest {
  const packId = options.packId ?? 'fake-pack'
  const languageId = options.languageId ?? 'fake'
  const descriptors = fakeDescriptors(packId, languageId)
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    minPlatformVersion: PLATFORM_VERSION,
    id: packId,
    name: 'Fake Pack',
    languages: [{ id: languageId, name: 'Fake', extensions: ['.fake'] }],
    editor: [{ id: `${languageId}-editor`, languageId }],
    providers: descriptors.map(manifestProviderOf),
    permissions: options.permissions ?? ['project.read', 'process.exec'],
  }
}

/** 造一个假编辑器语言贡献；`syntax.load` 懒加载并记录 `state.loads`。 */
export function createFakeEditorContribution(
  options: {
    readonly id?: string
    readonly languageId?: string
    readonly failSyntax?: boolean
    readonly extension?: unknown
  } = {},
): EditorLanguageContribution & { readonly state: { loads: number } } {
  const languageId = options.languageId ?? 'fake'
  const state = { loads: 0 }
  const extension = options.extension ?? []
  const contribution: EditorLanguageContribution & { readonly state: { loads: number } } = {
    id: options.id ?? `${languageId}-editor`,
    languageId,
    editing: {
      lineComments: ['//'],
      brackets: [
        { open: '(', close: ')' },
        { open: '{', close: '}' },
      ],
      tabSize: 2,
    },
    syntax: {
      load: async () => {
        state.loads += 1
        if (options.failSyntax === true) throw new Error('fake syntax load failed')
        return { extension }
      },
    },
    snippets: ['snippets/fake.json'],
    structure: {
      outline: () => [{ name: 'fake', kind: 'symbol', range: zeroRange }],
      fold: () => [{ startLine: 0, endLine: 1 }],
    },
    embedded: { languageIds: [languageId] },
    state,
  }
  return contribution
}

/**
 * 把假语言包完整装进一个 `LanguagePlatform`：manifest → 语言 → 全部 provider。
 *
 * 返回的 `dispose` 逆序调用各注销闭包且幂等。
 */
export function installFakePack(
  platform: LanguagePlatform,
  options: FakeProviderOptions = {},
): {
  readonly manifest: DshPackManifest
  readonly language: LanguageDescriptor
  readonly providers: readonly FakeProviderEntry[]
  readonly calls: readonly FakeCallRecord[]
  readonly dispose: () => void
} {
  const packId = options.packId ?? 'fake-pack'
  const languageId = options.languageId ?? 'fake'
  const calls = options.calls ?? []
  const manifest = createFakeManifest({ packId, languageId })
  const language = createFakeLanguage({ id: languageId })
  const providers = createFakeProviders({ packId, languageId, calls })
  const disposers: (() => void)[] = []
  disposers.push(platform.registerManifest(manifest))
  disposers.push(platform.registerLanguage(language, { packId }))
  for (const entry of providers) {
    disposers.push(
      platform.registerProvider({
        descriptor: entry.descriptor,
        implementation: entry.implementation,
        packId,
        permissions: manifest.permissions ?? [],
      }),
    )
  }
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const disposer of [...disposers].reverse()) disposer()
  }
  return { manifest, language, providers, calls, dispose }
}
