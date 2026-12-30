/**
 * 构建工具契约的类型级断言（`tsc --noEmit`，不进运行时）。
 *
 * 守四件事：
 * 1. 一个 `BuildToolContribution` 值可直接当 `JvmBuildPort` 用：结构子集成立，
 *    不需要适配器；
 * 2. 窄端口恰好四个成员——`detect` / `lspSettings` 等不在里面；
 * 3. `ProjectModel` / `Classpath` / `CompileResult` 是纯数据（JSON-ish，不含
 *    函数），可跨进程；
 * 4. `BuildToolContext` 不是纯数据（带 `AbortSignal` 与日志闭包），不能被误当
 *    DTO 传出去。
 */
import type {
  BuildToolContext,
  BuildToolContribution,
  BuildUnit,
  Classpath,
  CompileResult,
  JvmBuildPort,
  ProjectModel,
} from '../../src/build-tool.js'
import type { ToolchainPort } from '../../src/toolchain.js'

type Assert<T extends true> = T
type Equal<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false

/**
 * 递归判定「纯数据」：值只由 JSON 可表达的类型组成，不含函数。
 *
 * `unknown` 视为不透明的数据槽（`BuildUnit.metadata` 由具体构建工具填充），算纯
 * 数据；函数类型本身在第一步就被拒绝。
 *
 * 不能直接拿 `Record<string, Json>` 判——`interface` 不会自动获得 index
 * signature，会误判成 false。
 */
type Jsonish<T> = [T] extends [(...args: never[]) => unknown]
  ? false
  : [T] extends [readonly (infer U)[]]
    ? Jsonish<U>
    : [T] extends [object]
      ? { [K in keyof T]-?: Jsonish<Exclude<T[K], undefined>> }[keyof T] extends true
        ? true
        : false
      : true

// 纯数据：可跨进程。
export type ProjectModelIsJson = Assert<Jsonish<ProjectModel>>
export type ClasspathIsJson = Assert<Jsonish<Classpath>>
export type CompileResultIsJson = Assert<Jsonish<CompileResult>>

// 上下文不是纯数据：带 AbortSignal 与日志闭包。
export type ContextIsNotJson = Assert<Jsonish<BuildToolContext> extends false ? true : false>

/** 窄端口恰好四个成员：`detect` / `lspSettings` 等其它成员不在里面。 */
export type PortHasExactlyFourMembers = Assert<
  Equal<keyof JvmBuildPort, 'projectModel' | 'unitForFile' | 'classpath' | 'compile'>
>

/**
 * 窄端口沿用完整契约的签名（上下文是显式入参）；所以不需要「提前绑定上下文」的
 * 适配器——上下文由核心连同端口一起交给消费方。
 */
export type PortKeepsContext = Assert<
  Equal<Parameters<JvmBuildPort['projectModel']>, [BuildToolContext]>
>

/** 与 test/build-tool.test.mjs 的假模型同构；运行时测试自带一份（`.ts` 不能被 node 直接加载）。 */
const fakeUnit: BuildUnit = {
  id: 'root',
  dir: '',
  name: 'root',
  kind: 'project',
  sourceRoots: ['src'],
  outputDirs: ['out'],
  resourceDirs: ['res'],
  metadata: { flavor: 'example' },
}

const fakeContribution: BuildToolContribution = {
  id: 'fake-build-tool',
  label: 'Fake Build Tool',
  buildFiles: ['fake.build'],
  detect: async () => true,
  projectModel: async () => ({ units: [fakeUnit], warnings: [] }),
  unitForFile: async () => fakeUnit,
  classpath: async () => ({ entries: ['lib/fake.jar'], warnings: [] }),
  compile: async () => ({ ok: true, ms: 12 }),
  lspSettings: async () => ({ property: 'value' }),
}

/** ★ 结构子集成立：同一个值直接当窄端口用，不写适配器、不包一层。 */
const fakePort: JvmBuildPort = fakeContribution

/** 最小贡献：`lspSettings` 整块省略（`exactOptionalPropertyTypes` 下不显式写 undefined）。 */
const minimalContribution: BuildToolContribution = {
  id: 'minimal',
  label: 'Minimal',
  buildFiles: [],
  detect: async () => false,
  projectModel: async () => ({ units: [], warnings: [] }),
  unitForFile: async () => undefined,
  classpath: async () => ({ entries: [], warnings: [] }),
  compile: async () => ({ ok: false, ms: 0, reason: 'not configured' }),
}

/** 可选字段也能整块省略。 */
const minimalClasspath: Classpath = { entries: [], warnings: [] }
const minimalCompile: CompileResult = { ok: true, ms: 0 }
const emptyModel: ProjectModel = { units: [], warnings: [] }

/**
 * 工具链窄面（票 12）：构建工具上下文**必填**它。
 *
 * 适配器解析自己的可执行文件只经这个端口——不读核心配置、不自己扫 PATH——
 * 所以它不能是可选成员，也不能手抄成另一份形状。
 */
const fakeToolchain: ToolchainPort = {
  resolve: async () => undefined,
}

const fakeContext: BuildToolContext = {
  root: '/work/fake-project',
  platform: 'linux',
  env: {},
  toolchain: fakeToolchain,
  signal: new AbortController().signal,
  log: () => undefined,
}

/** ★ 上下文里的工具链就是工具链契约的窄面（不是另一份手抄形状）。 */
export type ContextToolchainIsPort = Assert<Equal<BuildToolContext['toolchain'], ToolchainPort>>

export const typeFixtures = {
  fakeContribution,
  fakePort,
  minimalContribution,
  minimalClasspath,
  minimalCompile,
  emptyModel,
  fakeContext,
}
