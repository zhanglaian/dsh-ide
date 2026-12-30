/**
 * **TypeScript 的运行贡献**（票 07）：`typescript` 模板 + `typescript` 执行策略 +
 * `.ts/.tsx/.mts/.cts` 的 gutter 锚点。
 *
 * ## 运行优先级（票面要求，启动时按项目事实逐层让位）
 *
 * | 优先级 | 来源 | argv 形状 | 说明 |
 * |---|---|---|---|
 * | 1 | 项目 `tsx`（`node_modules/.bin/tsx` / 包内 `dist/cli.mjs`） | `[tsx, file, ...programArgs]` | monorepo 从文件目录向上找 |
 * | 2 | 项目 `ts-node`（`node_modules/.bin/ts-node` / 包内 `dist/bin.js`） | `[ts-node, file, ...programArgs]` | — |
 * | 3 | `package.json` 里点名这个文件的脚本（dev/start/serve/watch/preview/build） | `[<pm>, run, <script>, --, ...programArgs]` | 包管理器复用 0.6 判据 |
 * | 4 | 项目 `tsc` 编译到临时目录再 `node` | `[<node>, <tmp>/<相对路径>.js, ...programArgs]` | 用**项目版** TypeScript；编译失败给可读原因 |
 * | — | 都没有 | `ok:false` + 可读原因 | 不静默 spawn、不猜命令 |
 *
 * ## 为什么命令在启动时才算（`argvAtLaunch`）
 *
 * 与 lang-node 的 `node file.js` 同一机制：解释器/编译器路径来自工作区工具链与
 * 项目 `node_modules`，建配置时（`materialize`）没有这些事实。所以配置里
 * `run.argv` 留空，启动前由本模板的 `resolveArgv` 补齐；cwd 默认工作区根
 * （与 `tsc -p` / 包管理器脚本的口径一致）。
 *
 * ## 编译回退的已知边界（诚实记录）
 *
 * - 用 `tsc -p <最近一份 tsconfig> --outDir <tmp> --rootDir <workspace root>`
 *   落到系统临时目录：**不写工作区**、不覆盖项目 `outDir`；
 * - 单文件编译若 tsconfig 没声明 `rootDir`，`--rootDir` 强制成工作区根，输出路径
 *   可预测；`paths` 别名由项目 tsconfig 生效；
 * - 每次启动重新编译（不做 mtime 缓存 v1：缓存失效语义比"多点一次编译"更贵）；
 * - 编译输出只用于本次运行，不做 build pipeline 替代（spec Out of Scope）。
 */
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  LaunchArgvResolution,
  LaunchConfig,
  LaunchViaRegistration,
  RunArgvInput,
  RunDomainRegistration,
  RunTypeRegistration,
} from './contracts.js'
import type { RunAnchorRegistration } from '@zhangzhian/dsh-ide-shared/run-anchor'
import type { ProbeFs, PackageManager } from './project/model.js'
import { projectForFile } from './project/model.js'
import { baseNameOf, joinPath, normalizePath, relativePathOf } from './project/paths.js'
import { detectProjectRunners, packageManagerInstallDevArgv, type ProjectRunners } from './project/runners.js'
import { locateProjectTypeScript, tscScriptOf } from './project/inspect.js'
import type { LanguageServiceSettingsPort } from './language-service/ports.js'
import { globalLanguageServersRoots, homeDir } from './language-service/locate-shared.js'
import type { TypeScriptSubprocess } from './subprocess.js'
import { runTypeScriptCommand } from './subprocess.js'
import { isTypeScriptRunFile, typescriptRunAnchors } from './anchors.js'

export { isTypeScriptSourceFile, TYPESCRIPT_SOURCE_EXTENSIONS } from './anchors.js'

/** contributor id（运行贡献面里的身份）。 */
export const TYPESCRIPT_RUN_CONTRIBUTOR_ID = 'lang-typescript'
/** 执行策略 id。 */
export const TYPESCRIPT_VIA_ID = 'typescript'
/** 运行模板 id（`LaunchConfig.kind`）。 */
export const TYPESCRIPT_RUN_TYPE_ID = 'typescript'
/** gutter 锚点的 `want`。 */
export const TYPESCRIPT_ANCHOR_WANT = 'typescript'

/** 编译回退用的文件系统写面（单测注入假实现，生产用 Node fs）。 */
export interface CompileIo {
  /** 建一个系统临时目录（绝对路径）。 */
  makeTempDir(): Promise<string>
  /** 文件是否存在。 */
  fileExists(path: string): Promise<boolean>
}

/** 运行贡献依赖（宿主注入；语言插件不 import cordis 运行时常量）。 */
export interface TypeScriptRunDeps {
  /** 项目事实探测（注入；默认由插件入口用 Node fs 建）。 */
  readonly fs: () => ProbeFs
  /** 平台（缺省 `process.platform`；单测注入）。 */
  readonly platform?: (() => string) | undefined
  /** 子进程面（编译回退用；缺失 = 编译回退给可读失败）。 */
  readonly subprocess?: (() => TypeScriptSubprocess | undefined) | undefined
  /** 票 05 的标准设置端口（`typescript.path` 定位覆盖；缺失 = 内置默认）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 用户主目录（全局安装根相对它定位；单测注入）。 */
  readonly home?: (() => string) | undefined
  /** 编译回退的临时目录/文件探测（单测注入假实现）。 */
  readonly io?: CompileIo | undefined
}

/** Node fs 实现（生产路径）。 */
function nodeCompileIo(): CompileIo {
  return {
    makeTempDir: async () => {
      const { mkdtemp } = await import('node:fs/promises')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      return mkdtemp(join(tmpdir(), 'dsh-ts-run-'))
    },
    fileExists: async (path) => {
      const { access } = await import('node:fs/promises')
      try {
        await access(path)
        return true
      } catch {
        return false
      }
    },
  }
}

/**
 * 按优先级算一条运行的 argv（纯函数 + 注入的 fs；单测直接断言语义）。
 *
 * @param input - 启动事实（root / config / toolchain / platform）。
 * @param deps - fs / 子进程 / 设置端口。
 * @returns argv 结果（失败给用户能执行的原因）。
 */
export async function resolveTypeScriptArgv(
  input: RunArgvInput,
  deps: TypeScriptRunDeps,
): Promise<LaunchArgvResolution> {
  const file = normalizePath(input.config.anchor?.file ?? '')
  if (file === '') {
    return {
      ok: false,
      reason: 'this TypeScript run configuration has no source file; create it from a .ts file in the gutter',
    }
  }
  if (!isTypeScriptRunFile(file)) {
    return { ok: false, reason: `"${file}" is not a TypeScript source file (.ts/.tsx/.mts/.cts)` }
  }
  const platform = deps.platform?.() ?? input.platform
  const fs = deps.fs()
  const runners = await detectProjectRunners(fs, input.root, file, platform)
  const programArgs = input.config.programArgs ?? []
  const nodeRuntime = input.toolchain.runtime?.trim() || (platform === 'win32' ? 'node.exe' : 'node')

  // ① 项目 tsx
  if (runners.tsx !== undefined) {
    const argv = [runners.tsx, file, ...programArgs]
    return { ok: true, argv, cwd: input.config.cwd.trim(), display: displayOf(argv) }
  }
  // ② 项目 ts-node
  if (runners.tsNode !== undefined) {
    const argv = [runners.tsNode, file, ...programArgs]
    return { ok: true, argv, cwd: input.config.cwd.trim(), display: displayOf(argv) }
  }
  // ③ package.json 里点名这个文件的脚本
  if (runners.scriptForFile !== undefined) {
    const argv = [
      runners.packageManager,
      'run',
      runners.scriptForFile.name,
      ...(programArgs.length === 0 ? [] : ['--', ...programArgs]),
    ]
    return { ok: true, argv, cwd: input.config.cwd.trim(), display: displayOf(argv) }
  }
  // ④ 项目 tsc 编译到临时目录，再用 node 跑编译产物
  return compileAndRun(file, input, deps, runners, nodeRuntime)
}

/** 人看的一行命令（与 argv 一致；空格/引号转义）。 */
function displayOf(argv: readonly string[]): string {
  return argv.map((part) => (/[\s'"]/u.test(part) ? `"${part}"` : part)).join(' ')
}

/** 读 `<serviceId>.path` 设置（缺失/失败 = 空串）。 */
async function configuredTypeScriptPath(deps: TypeScriptRunDeps, root: string): Promise<string> {
  const port = deps.settings?.()
  if (port === undefined) return ''
  try {
    const effective = await port.effective('typescript', root)
    return effective.path.value.trim()
  } catch {
    return ''
  }
}

/**
 * 编译回退：`tsc -p <最近配置> --outDir <tmp> --rootDir <root>` → node 产物。
 *
 * @param file - 工作区相对文件路径。
 * @param input - 启动事实。
 * @param deps - fs / 子进程 / 设置。
 * @param runners - 项目运行器事实（未用，保留签名一致性）。
 * @param nodeRuntime - node 可执行文件（来自工作区工具链）。
 * @returns argv 结果。
 */
async function compileAndRun(
  file: string,
  input: RunArgvInput,
  deps: TypeScriptRunDeps,
  runners: ProjectRunners,
  nodeRuntime: string,
): Promise<LaunchArgvResolution> {
  void runners
  const platform = deps.platform?.() ?? input.platform
  const fs = deps.fs()
  const root = normalizePath(input.root)
  const configuredPath = await configuredTypeScriptPath(deps, root)
  const compiler = await locateProjectTypeScript(fs, root, {
    ...(configuredPath === '' ? {} : { configuredPath }),
    toolsRoots: globalLanguageServersRoots(deps.home?.() ?? homeDir()),
  })
  if (compiler === undefined) {
    return {
      ok: false,
      reason:
        `no TypeScript runner was found for ${file}: install "tsx" or "ts-node" as a project devDependency, ` +
        'or add "typescript" to the project devDependencies so the file can be compiled before it runs',
    }
  }
  const subprocess = deps.subprocess?.()
  const io = deps.io ?? nodeCompileIo()
  if (subprocess === undefined) {
    return {
      ok: false,
      reason: 'the subprocess service is not available in this host, so the TypeScript compile step cannot run',
    }
  }
  const project = await projectForFile(fs, root, file)
  const configPath = project.activeConfigPath
  const tsc = tscScriptOf(compiler.packageRoot)
  let tmpDir: string
  try {
    tmpDir = await io.makeTempDir()
  } catch (cause) {
    return {
      ok: false,
      reason: `could not create a temporary directory for the compiled TypeScript output: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    }
  }
  /*
   * `-p` 用最近一份 tsconfig（paths/jsx/moduleResolution 全部生效）；显式覆盖
   * `--outDir` 到临时目录、`--rootDir` 到工作区根（输出路径可预测）、关掉
   * declaration/sourceMap/incremental/composite（不污染项目配置语义）。
   */
  const compileArgv = [
    nodeRuntime,
    tsc,
    ...(configPath === undefined ? [file] : ['-p', configPath]),
    ...(configPath === undefined
      ? [
          '--target',
          'es2022',
          '--module',
          'nodenext',
          '--moduleResolution',
          'nodenext',
          '--esModuleInterop',
          '--skipLibCheck',
          '--jsx',
          'react-jsx',
        ]
      : []),
    '--noEmit',
    'false',
    '--outDir',
    tmpDir,
    '--rootDir',
    root,
    '--declaration',
    'false',
    '--sourceMap',
    'false',
    '--incremental',
    'false',
    '--composite',
    'false',
    '--pretty',
    'false',
  ]
  const env = { ...(input.toolchain.env ?? {}) }
  const compiled = await runTypeScriptCommand(subprocess, compileArgv, {
    cwd: root,
    env,
    platform,
    timeoutMs: 120_000,
  })
  if (compiled.timedOut) {
    return { ok: false, reason: `compiling ${file} with the project TypeScript timed out after 120s` }
  }
  if (compiled.code !== 0) {
    const detail = `${compiled.out}\n${compiled.err}`.trim().split('\n').slice(0, 12).join('\n')
    return {
      ok: false,
      reason: `compiling ${file} with the project TypeScript failed (exit ${String(compiled.code)}):\n${detail}`,
    }
  }
  const relative = relativePathOf(root, file).replace(/\.(?:tsx?|mts|cts)$/u, '')
  const candidates = [
    joinPath(tmpDir, `${relative}.js`),
    joinPath(tmpDir, `${relative}.jsx`),
    joinPath(tmpDir, `${baseNameOf(file).replace(/\.[^.]+$/u, '')}.js`),
    joinPath(tmpDir, 'src', `${baseNameOf(file).replace(/\.[^.]+$/u, '')}.js`),
  ].filter((candidate, index, all) => all.indexOf(candidate) === index)
  for (const candidate of candidates) {
    if (!(await io.fileExists(candidate))) continue
    const argv = [nodeRuntime, candidate, ...(input.config.programArgs ?? [])]
    return {
      ok: true,
      argv,
      cwd: input.config.cwd.trim(),
      // 展示成"node <编译产物>"，用户能看出这是编译后运行。
      display: displayOf([nodeRuntime, candidate, ...(input.config.programArgs ?? [])]),
    }
  }
  return {
    ok: false,
    reason:
      `the project TypeScript compiled ${file} without errors, but the emitted JavaScript was not found ` +
      `under ${tmpDir} (the project's rootDir/outDir may point outside the workspace)`,
  }
}

/**
 * 锚点 → 一条 `typescript` 运行配置（`argv` 留空，启动时算）。
 *
 * @param input - 宿主事实（文件 / 文本 / 时间戳）。
 * @param deps - fs（用于展示实际选中的运行器）。
 * @returns 配置或可读失败。
 */
export async function materializeTypeScriptAnchor(
  input: AnchorMaterializeInput,
  deps: TypeScriptRunDeps,
): Promise<AnchorMaterializeResult> {
  const file = normalizePath(input.file)
  if (!isTypeScriptRunFile(file)) {
    return { ok: false, reason: 'the request does not name a TypeScript source file' }
  }
  const platform = deps.platform?.() ?? input.platform
  const runners = await detectProjectRunners(deps.fs(), input.root, file, platform).catch(
    () => ({ packageManager: 'npm' as PackageManager }) as ProjectRunners,
  )
  const display = describeRunner(file, runners)
  const stamp = new Date(input.now).toISOString()
  const config: LaunchConfig = {
    id: '',
    name: baseNameOf(file),
    kind: TYPESCRIPT_RUN_TYPE_ID,
    origin: 'gutter',
    anchor: { file, line: typescriptRunAnchors(file, input.text)[0]?.line ?? 1 },
    cwd: '',
    run: { via: TYPESCRIPT_VIA_ID, argv: [], display },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    maxInstances: 1,
    createdAt: stamp,
    updatedAt: stamp,
  }
  return { ok: true, config }
}

/**
 * 配置展示行：说明启动时会用哪条路（与 `resolveTypeScriptArgv` 的优先级一致）。
 * @param file - 工作区相对文件。
 * @param runners - 项目运行器事实。
 * @returns 一行说明。
 */
function describeRunner(file: string, runners: ProjectRunners): string {
  if (runners.tsx !== undefined) return `tsx ${file}`
  if (runners.tsNode !== undefined) return `ts-node ${file}`
  if (runners.scriptForFile !== undefined) {
    return `${runners.packageManager} run ${runners.scriptForFile.name} (${file})`
  }
  return `tsc → node ${file}`
}

/**
 * 造本包的 gutter 锚点 provider（`want: 'typescript'`；`.ts/.tsx/.mts/.cts`）。
 *
 * ★ 0.8 / ADR-0024 第 8 条：登记在独立注册面 `ctx.devtoolsRunAnchors`
 * （`RunAnchorRegistration`），不再挂在 `LanguageRegistration.anchors`。
 *
 * @param deps - fs（展示实际选中的运行器）。
 * @returns 锚点 provider（注册到 `ctx.devtoolsRunAnchors`）。
 */
export function createTypeScriptRunAnchor(deps: TypeScriptRunDeps): RunAnchorRegistration {
  return {
    id: TYPESCRIPT_ANCHOR_WANT,
    want: TYPESCRIPT_ANCHOR_WANT,
    matches: (file) => isTypeScriptRunFile(file),
    materialize: async (input) => materializeTypeScriptAnchor(input, deps),
  }
}

/**
 * 造 TypeScript 的领域注册项（模板 + 执行策略；交给 `ctx.devtoolsRunDomain.register`）。
 *
 * @param deps - fs / 子进程 / 设置端口。
 * @returns `devtoolsRunDomain` 形状的注册数据。
 */
export function createTypeScriptRunDomain(deps: TypeScriptRunDeps): RunDomainRegistration {
  const via: LaunchViaRegistration = {
    id: TYPESCRIPT_VIA_ID,
    label: 'TypeScript',
    mode: 'spawn',
    argvAtLaunch: true,
  }
  const runType: RunTypeRegistration = {
    id: TYPESCRIPT_RUN_TYPE_ID,
    label: 'TypeScript',
    via: TYPESCRIPT_VIA_ID,
    // 运行在 Node 上：工具链解析复用 0.6 的 node 事实（语言 id 与工具链 id 解耦）。
    toolchainKind: 'node',
    recordKind: 'node',
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'programArgs',
          label: { zh: '脚本参数', en: 'Script arguments' },
          placeholder: { zh: '例如 --watch', en: 'For example: --watch' },
        },
      ],
    },
    resolveArgv: async (input) => resolveTypeScriptArgv(input, deps),
  }
  return { id: TYPESCRIPT_RUN_CONTRIBUTOR_ID, runTypes: [runType], vias: [via] }
}

/**
 * 依赖安装动作的 argv（环境检查的 install 动作；approval 由用户点击承担）。
 *
 * @param manager - 包管理器。
 * @param spec - 包名 + 版本范围（固定白名单：只给 `typescript`）。
 * @returns argv。
 */
export function typeScriptInstallArgv(manager: PackageManager, spec = 'typescript@^5'): readonly string[] {
  return packageManagerInstallDevArgv(manager, spec)
}
