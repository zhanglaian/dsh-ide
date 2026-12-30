/**
 * **TypeScript 项目事实探测**（票 07）：环境检查、运行器失败提示共用的一份只读事实。
 *
 * 回答的问题：
 * - 这个工作区是不是 TypeScript 项目（有 tsconfig/jsconfig，或 package.json 声明
 *   `typescript` 依赖）；
 * - 项目 TypeScript 依赖在不在、版本多少（`node_modules/typescript` 优先，
 *   其次 package.json 里声明的范围）；
 * - tsconfig 解析有没有问题（坏 JSON / extends 找不到 / references 找不到）；
 * - monorepo 有几份项目（根 + references）；
 * - 项目 `tsc` 能不能定位（`bin/tsc`，编译回退用它）。
 *
 * 纯 fs 探测；不 spawn（`tsc` 的进程在运行贡献里起）。
 */
import type { ProbeFs } from './model.js'
import { projectFactsOf, readTsconfigModel, type ProjectConfigFacts, type TsconfigProblem } from './model.js'
import { joinPath, normalizePath, parentOf } from './paths.js'
import { packageVersionOf, type FileProbeFs } from '../language-service/locate.js'

/** 一个 package.json 的粗读事实。 */
interface PackageJsonFacts {
  readonly path: string
  readonly name?: string
  readonly dependency?: string
  readonly devDependency?: string
  readonly peerDependency?: string
}

/** TypeScript 项目事实（环境检查/诊断的输入）。 */
export interface TypeScriptProjectFacts {
  /** 有 package.json。 */
  readonly hasPackageJson: boolean
  /** 有 tsconfig/jsconfig（工作区根）。 */
  readonly hasConfig: boolean
  /** 生效配置绝对路径（没有时省略）。 */
  readonly activeConfigPath?: string
  /** 生效配置的解析问题（坏 JSON / extends / references）。 */
  readonly configProblems: readonly TsconfigProblem[]
  /** 项目里声明/安装了 typescript。 */
  readonly hasTypeScriptDependency: boolean
  /** `node_modules/typescript/package.json` 里读到的真实版本（装了才有）。 */
  readonly installedVersion?: string
  /** package.json 里的声明范围（`^5.9.0`）。 */
  readonly declaredVersion?: string
  /** 项目 TypeScript 包目录绝对路径（装了才有）。 */
  readonly tsPackageRoot?: string
  /** 根项目 + references 的项目数。 */
  readonly projectCount: number
  /** 全部项目的配置文件绝对路径（根在前）。 */
  readonly configPaths: readonly string[]
  /** 是否像 TypeScript/JavaScript 项目（决定环境检查要不要出现）。 */
  readonly isTypeScriptProject: boolean
}

/** 读根 package.json 的依赖事实。 */
async function packageJsonFactsOf(
  fs: ProbeFs,
  path: string,
): Promise<{ readonly facts?: PackageJsonFacts; readonly broken: boolean }> {
  const text = await fs.readText(path)
  if (text === undefined) return { broken: false }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return { broken: true }
    const record = parsed as Record<string, unknown>
    const stringOf = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    const dependencyMap = (value: unknown): Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
    const dependencies = dependencyMap(record['dependencies'])
    const devDependencies = dependencyMap(record['devDependencies'])
    const peerDependencies = dependencyMap(record['peerDependencies'])
    const name = stringOf(record['name'])
    const dependency = stringOf(dependencies['typescript'])
    const devDependency = stringOf(devDependencies['typescript'])
    const peerDependency = stringOf(peerDependencies['typescript'])
    const facts: PackageJsonFacts = {
      path,
      ...(name === undefined ? {} : { name }),
      ...(dependency === undefined ? {} : { dependency }),
      ...(devDependency === undefined ? {} : { devDependency }),
      ...(peerDependency === undefined ? {} : { peerDependency }),
    }
    return { broken: false, facts }
  } catch {
    return { broken: true }
  }
}

/** 读一个 TypeScript 包的版本（`<packageRoot>/package.json`）。 */
async function typescriptPackageVersion(
  fs: ProbeFs,
  packageRoot: string,
): Promise<string | undefined> {
  const text = await fs.readText(joinPath(packageRoot, 'package.json'))
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const version = (parsed as { readonly version?: unknown }).version
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : undefined
  } catch {
    return undefined
  }
}

/** 依赖声明 → 可读版本（`workspace:^5` / `^5.9.0` / `5.9.3`）。 */
function declaredRangeOf(facts: readonly PackageJsonFacts[]): string | undefined {
  for (const fact of facts) {
    const value = fact.devDependency ?? fact.dependency ?? fact.peerDependency
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * 探测一个工作区的 TypeScript 项目事实（纯 fs；不抛）。
 *
 * @param fs - 探测能力。
 * @param root - 工作区根（绝对）。
 * @returns 事实。
 */
export async function inspectTypeScriptProject(fs: ProbeFs, root: string): Promise<TypeScriptProjectFacts> {
  const normalizedRoot = normalizePath(root)
  const projectFacts: ProjectConfigFacts = await projectFactsOf(normalizedRoot, fs)
  const configPaths = (projectFacts.projects ?? []).map((project) => project.configPath)
  // 每份项目的 package.json 也读一遍：monorepo 里 typescript 可能只装在子包里。
  const packageJsonPaths = new Set<string>([joinPath(normalizedRoot, 'package.json')])
  for (const configPath of configPaths) {
    packageJsonPaths.add(joinPath(parentOf(configPath), 'package.json'))
  }
  const packageFacts: PackageJsonFacts[] = []
  let hasPackageJson = false
  let brokenPackageJson = false
  for (const path of packageJsonPaths) {
    const read = await packageJsonFactsOf(fs, path)
    if (read.broken) brokenPackageJson = true
    if (read.facts !== undefined) {
      hasPackageJson = true
      packageFacts.push(read.facts)
    }
  }
  const tsPackageRoot = joinPath(normalizedRoot, 'node_modules', 'typescript')
  const installedVersion = await typescriptPackageVersion(fs, tsPackageRoot)
  const hasTypeScriptPackage = await fs.exists(joinPath(tsPackageRoot, 'lib', 'typescript.js'))

  const configProblems: TsconfigProblem[] = []
  for (const project of projectFacts.projects ?? []) configProblems.push(...project.problems)
  if (brokenPackageJson) {
    configProblems.push({
      code: 'package.invalid-json',
      message: 'a package.json in this workspace is not valid JSON',
      path: joinPath(normalizedRoot, 'package.json'),
    })
  }

  const hasConfig = projectFacts.activeConfigPath !== undefined
  const declaredVersion = declaredRangeOf(packageFacts)
  const hasTypeScriptDependency =
    hasTypeScriptPackage || installedVersion !== undefined || declaredVersion !== undefined

  return {
    hasPackageJson,
    hasConfig,
    ...(projectFacts.activeConfigPath === undefined ? {} : { activeConfigPath: projectFacts.activeConfigPath }),
    configProblems,
    hasTypeScriptDependency,
    ...(installedVersion === undefined ? {} : { installedVersion }),
    ...(declaredVersion === undefined ? {} : { declaredVersion }),
    ...(hasTypeScriptPackage ? { tsPackageRoot } : {}),
    projectCount: configPaths.length,
    configPaths,
    isTypeScriptProject: hasConfig || hasTypeScriptDependency,
  }
}

/** 项目 / `tsc` 用的 TypeScript 编译器位置（运行消费）。 */
export interface ProjectTypeScriptLocation {
  /** `.../typescript`（读 package.json、`bin/tsc` 的目录）。 */
  readonly packageRoot: string
  /** package.json 里的版本；读不到省略。 */
  readonly version?: string
  /** `project` = 项目自带；`configured` = `<serviceId>.path` 设置；`global` = 全局工具目录。 */
  readonly source: 'project' | 'configured' | 'global'
}

/**
 * 一个 TypeScript 编译器根目录候选（`.../typescript`，其下有 `lib/tsserver.js`）。
 *
 * 这是**项目构建事实**链路（运行贡献），不是语言服务的产物解析
 * （票 06 / ADR-0032）：顺序沿用迁移前的实现，不能因为适配器迁移把项目里能跑
 * `tsc` 的布局弄丢：
 *
 * 1. 项目 `<root>/node_modules/typescript`；
 * 2. monorepo / 覆盖率工具常把 SDK 放在 `<root>/node_modules/@typescript/lib`；
 * 3. `<serviceId>.path` 设置能解释出的目录 —— SDK 根、`<sdk>/lib/tsserver.js`
 *    规范化回 SDK 根、`<sdk>/node_modules/typescript`、`<sdk>/typescript`；
 * 4. 全局工具根（新根 + 旧根）的平坦落点 `<toolsRoot>/node_modules/typescript` 与
 *    `<toolsRoot>/typescript`。
 *
 * 同路径去重、先出现者优先（来源 = 更高优先级）。
 *
 * @param options - 工作区根 / 设置路径 / 全局工具根。
 * @returns 候选（带来源，顺序即优先级）。
 */
export function typeScriptCandidateRootsOf(options: {
  readonly root: string
  readonly configuredPath?: string
  readonly toolsRoots?: readonly string[]
}): readonly ProjectTypeScriptLocation[] {
  const out: ProjectTypeScriptLocation[] = []
  const normalizedRoot = normalizePath(options.root ?? '')
  if (normalizedRoot.trim() !== '') {
    out.push(
      { packageRoot: joinPath(normalizedRoot, 'node_modules', 'typescript'), source: 'project' },
      // monorepo 的常见形状：工作区根是上层，包目录里才装 typescript。
      { packageRoot: joinPath(normalizedRoot, 'node_modules', '@typescript', 'lib'), source: 'project' },
    )
  }
  const configured = (options.configuredPath ?? '').trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (configured !== '') {
    if (configured.endsWith('/lib/tsserver.js')) {
      // 用户填的是入口文件：规范化回 SDK 包根。
      out.push({ packageRoot: configured.slice(0, -'/lib/tsserver.js'.length), source: 'configured' })
    }
    out.push(
      { packageRoot: configured, source: 'configured' },
      { packageRoot: joinPath(configured, 'node_modules', 'typescript'), source: 'configured' },
      { packageRoot: joinPath(configured, 'typescript'), source: 'configured' },
    )
  }
  for (const toolsRoot of options.toolsRoots ?? []) {
    const root = normalizePath(toolsRoot)
    if (root.trim() === '') continue
    out.push(
      { packageRoot: joinPath(root, 'node_modules', 'typescript'), source: 'global' },
      { packageRoot: joinPath(root, 'typescript'), source: 'global' },
    )
  }
  const seen = new Set<string>()
  const unique: ProjectTypeScriptLocation[] = []
  for (const candidate of out) {
    if (candidate.packageRoot === '' || seen.has(candidate.packageRoot)) continue
    seen.add(candidate.packageRoot)
    unique.push(candidate)
  }
  return unique
}

/**
 * 定位项目 TypeScript 编译器（`tsc` 用的那个包）。
 *
 * 这条链路**不属于**语言服务的产物解析（票 06 / ADR-0032）：它是「项目构建事实」，
 * 消费方是运行贡献。顺序沿用既有行为：
 * 项目 `node_modules/typescript` → `<serviceId>.path` 设置 → 标准全局工具目录
 * （新根 + 旧根的平坦落点）。**不读** `PATH`（与旧实现一致：全局前缀只来自注入的
 * 工具目录列表）。
 *
 * 判据：`<包根>/lib/tsserver.js` 真实存在（与语言服务同一份「装好了」判据）。
 *
 * @param fs - 探测能力。
 * @param root - 工作区根。
 * @param options - 设置里的路径 / 全局工具目录。
 * @returns 编译器位置（`packageRoot` 下有 `bin/tsc`）。
 */
export async function locateProjectTypeScript(
  fs: FileProbeFs,
  root: string,
  options: { readonly configuredPath?: string; readonly toolsRoots?: readonly string[] } = {},
): Promise<ProjectTypeScriptLocation | undefined> {
  const candidates = typeScriptCandidateRootsOf({
    root,
    ...(options.configuredPath === undefined ? {} : { configuredPath: options.configuredPath }),
    ...(options.toolsRoots === undefined ? {} : { toolsRoots: options.toolsRoots }),
  })
  for (const candidate of candidates) {
    if (!(await fs.exists(joinPath(candidate.packageRoot, 'lib', 'tsserver.js')))) continue
    const version = await packageVersionOf(candidate.packageRoot, fs)
    return { ...candidate, ...(version === undefined ? {} : { version }) }
  }
  return undefined
}

/**
 * 一个 TypeScript 包目录 → `tsc` CLI 脚本路径（`bin/tsc`；无扩展名 JS，需用 node 跑）。
 *
 * @param packageRoot - `.../node_modules/typescript`。
 * @returns `.../bin/tsc`。
 */
export function tscScriptOf(packageRoot: string): string {
  return joinPath(packageRoot, 'bin', 'tsc')
}

/**
 * 读某份配置的模型（诊断/检查给可读事实用；读不到返回 undefined）。
 *
 * @param fs - 探测能力。
 * @param configPath - 配置绝对路径。
 * @returns 模型或 undefined。
 */
export async function readProjectModelFor(
  fs: ProbeFs,
  configPath: string,
): Promise<Awaited<ReturnType<typeof readTsconfigModel>> | undefined> {
  if (!(await fs.exists(configPath))) return undefined
  return readTsconfigModel(fs, configPath)
}
