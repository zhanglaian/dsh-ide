/**
 * Python 语言包的 Language Platform v2 manifest（W5）。
 *
 * 事实来源是包根 `dsh-pack.json`；本文件是它的 TypeScript 等价常量（仓库 tsconfig
 * 未启用 resolveJsonModule，且 manifest 需要被宿主侧编译期类型检查）。两者由
 * `test/v2.test.mjs` 做深度相等断言，改动时同步。
 */
import type { DshPackManifest } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 语言包 id；canonical provider id 的前缀（`python#pyright` 等）。 */
export const PYTHON_PACK_ID = 'python'

/** Python 的 v2 manifest（与 `dsh-pack.json` 逐字段一致）。 */
export const PYTHON_V2_MANIFEST: DshPackManifest = {
  schemaVersion: 1,
  minPlatformVersion: '2.0.0',
  id: PYTHON_PACK_ID,
  name: 'Python',
  languages: [
    {
      id: 'python',
      name: 'Python',
      extensions: ['.py', '.pyi'],
    },
  ],
  editor: [
    {
      id: 'python-editor',
      languageId: 'python',
      syntax: true,
      snippets: ['snippets/python.json'],
    },
  ],
  providers: [
    {
      id: 'pyright',
      role: 'language-server',
      name: 'Python language server',
      scope: 'language',
      languages: ['python'],
      // W8：语言服务设置 Schema（启用 / 自定义安装路径 / argv / env），随包发布；
      // 注册时由 `loadManifestSettingsSchemasSync` 加载，`platform.settingsOf('python#pyright', root)`
      // 得到根感知的生效设置，运行时由 host 设置适配器与 provider 的 resolveServer 消费。
      settingsSchema: 'settings/pyright.schema.json',
      // v1 的 11 项（definition / declaration / typeDefinition / references /
      // implementation / hover / completion / documentSymbols / workspaceSymbols /
      // diagnostics / rename）+ 已用本机 pyright 1.1.414 握手确认的 signatureHelp /
      // codeActions / documentHighlight。没有 formatting / rangeFormatting / inlayHints /
      // semanticTokens / foldingRange / selectionRange（pyright 不提供）。
      // implementation 是 pyright 没有 implementationProvider 的已知项：v2 引擎按
      // initialize 严格收窄，握手后会被剔除（v1 的 definition 回退不在 W5 范围内）。
      features: [
        { id: 'definition', version: 1 },
        { id: 'declaration', version: 1 },
        { id: 'typeDefinition', version: 1 },
        { id: 'implementation', version: 1 },
        { id: 'references', version: 1 },
        { id: 'hover', version: 1 },
        { id: 'completion', version: 1 },
        { id: 'documentSymbols', version: 1 },
        { id: 'workspaceSymbols', version: 1 },
        { id: 'signatureHelp', version: 1 },
        { id: 'rename', version: 1 },
        { id: 'codeActions', version: 1 },
        { id: 'diagnostics', version: 1 },
        { id: 'documentHighlight', version: 1 },
        // pyright 1.1.414 initialize 实测 callHierarchyProvider: true；调用层次的
        // prepare / incomingCalls / outgoingCalls 全部真实提供。typeHierarchy 未声明
        // （pyright 无 typeHierarchyProvider，方法也未实现），由下方 native-semantic
        // provider 提供，不虚报。
        { id: 'callHierarchyPrepare', version: 1 },
        { id: 'callHierarchyIncomingCalls', version: 1 },
        { id: 'callHierarchyOutgoingCalls', version: 1 },
      ],
    },
    // 本包内置的 companion LSP：Pyright 1.1.414 的 codeAction 只返回 quickfix
    // （Create Type Stub，且是未公开的 executeCommand 命令），不提供 refactor。
    // 因此用本包实现的安全本地 Extract Variable（refactor.extract）补齐 Python
    // 「重构…」菜单；独立 provider / 独立会话，仅声明真实提供的 codeActions，
    // 由引擎按需通过 ExecutionPort 启动，不伪造 pyright 未提供的动作。
    {
      id: 'refactor',
      role: 'language-server',
      name: 'Python refactorings',
      scope: 'language',
      languages: ['python'],
      features: [{ id: 'codeActions', version: 1 }],
    },
    // Pyright 1.1.414 只宣布 callHierarchyProvider，没有 typeHierarchyProvider。
    // Python 类型层次由本包 native-semantic provider 用 Lezer Python 解析工作区
    // `.py`/`.pyi` 类与基类关系提供（只声明真实实现的三个 typeHierarchy feature）；
    // 因为 callHierarchy 由 pyright 提供、typeHierarchy 由本 provider 提供，feature
    // 选择互不遮挡，也不会把外部未知基类伪造成层次条目。
    {
      id: 'type-hierarchy',
      role: 'native-semantic',
      name: 'Python type hierarchy',
      scope: 'language',
      languages: ['python'],
      features: [
        { id: 'typeHierarchyPrepare', version: 1 },
        { id: 'typeHierarchySupertypes', version: 1 },
        { id: 'typeHierarchySubtypes', version: 1 },
      ],
    },
    // W4 外部工具：ruff 经 ExecutionPort 运行（formatter 整文件 / linter 诊断）。
    // 只声明实际提供且验证语法的 feature：不声明 rangeFormatting / codeActions。
    // 设置 Schema 由注册时传 `DEFAULT_TOOL_SETTINGS_SCHEMA` 对象（不在此写文件路径），
    // `platform.settingsOf('python#ruff-format')` 即得到默认 enabled/timeoutMs。
    {
      id: 'ruff-format',
      role: 'formatter',
      name: 'Ruff formatter',
      scope: 'language',
      languages: ['python'],
      features: [{ id: 'formatting', version: 1 }],
      availability: 'auto',
    },
    {
      id: 'ruff-lint',
      role: 'linter',
      name: 'Ruff linter',
      scope: 'language',
      languages: ['python'],
      features: [{ id: 'diagnostics', version: 1 }],
      availability: 'auto',
    },
    // W4 测试提供者：pytest 经 ExecutionPort 执行。设置 Schema 声明为 manifest
    // 相对路径（`settings/test.schema.json`，随包发布）；注册时由
    // `loadManifestSettingsSchemasSync` 加载，`platform.settingsOf('python#test')`
    // 得到默认设置（不再内联传入）。
    {
      id: 'test',
      role: 'test',
      name: 'Python tests',
      scope: 'language',
      languages: ['python'],
      capabilities: ['discover', 'run', 'rerunFailed'],
      availability: 'auto',
      settingsSchema: 'settings/test.schema.json',
    },
    {
      id: 'run',
      role: 'run',
      name: 'Python run',
      scope: 'language',
      languages: ['python'],
      capabilities: ['templates', 'prepare', 'resolveArgv'],
    },
    {
      id: 'toolchain',
      role: 'toolchain',
      name: 'Python toolchain',
      scope: 'language',
      languages: ['python'],
      capabilities: ['resolve', 'inspect'],
    },
    {
      id: 'debugpy',
      role: 'debug-adapter',
      name: 'Python debug adapter (debugpy)',
      scope: 'language',
      languages: ['python'],
      // 九项词表里 debugpy 实际为 true 的六项（见 `src/debugpy.ts` 的
      // PYTHON_DEBUG_CAPABILITIES；条件 / 命中次数 / 日志点由 debugpy 1.8.21
      // initialize 声明并在真实目标上验证）；其余三项不虚报。
      capabilities: [
        'attach',
        'launch',
        'conditionalBreakpoints',
        'hitCondition',
        'logPoints',
        'evaluate',
      ],
      targetKinds: ['process'],
    },
    {
      id: 'debug-locator',
      role: 'debug-locator',
      name: 'Python debug locator',
      scope: 'language',
      languages: ['python'],
      capabilities: ['locate'],
    },
    {
      id: 'knowledge',
      role: 'knowledge',
      name: 'Python knowledge',
      scope: 'language',
      languages: ['python'],
      capabilities: ['docs', 'context'],
    },
  ],
  // knowledge 的 docs 只返回官方文档 URL 条目，不抓取；context 走宿主注入的
  // WorkspaceReadPort。sourceRoots 保留 v1 的只读外部源码根语义（external.read），
  // 没有 provider 自己发起的网络请求。
  permissions: ['project.read', 'process.exec', 'external.read'],
}
