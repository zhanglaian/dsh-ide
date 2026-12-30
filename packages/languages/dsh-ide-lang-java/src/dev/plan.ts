/**
 * **Java dev 计划的组装**（从构建适配器的 classpath 组装里抽出的通用部分）。
 *
 * ## 边界（ADR-0018 第 4 条）
 *
 * - **classpath 由构建端口给**：`JvmBuildPort.classpath(unit)`，Java 侧不再拼任何
 *   构建命令、不再解析构建文件；
 * - **构建单元由构建端口给**：`projectModel()` 的 `BuildUnit` 提供输出目录 / 源根 /
 *   资源目录；文件属于哪个单元由 `unitForFile()` 回答；
 * - 「要不要编译」由**消费方**按输出目录与文件时间判定（`needsBuildUnitCompile`）；
 * - Java 侧自己只决定**怎么起 JVM**（javaPath / JDWP / JRebel / DevTools 策略）。
 *
 * ## 和改前的关系
 *
 * `DevPlan` 的字段一个都没变，`devArgsOf` / `writeArgfile` 的输入也没变 —— 所以
 * 只要端口给回的 classpath 与改前一致，用户可见行为就一致（等价性由
 * `dev-runtime.test.mjs` 里「真构建适配器 + 假子进程」的用例钉住）。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  BuildUnit,
  BuildWarning,
  ProjectModel,
} from '../contracts.js'
import { unitsOf } from '../contracts.js'
import type {
  DevPlan,
  DevPlanModule,
  DevStartRequest,
  DevWarning,
} from '../contracts.js'
import { absDir } from '../build/paths.js'
import { classesDir, resourcesDir } from '../build/compile-files.js'
import type { JvmBuildCall, JvmBuildInvocation } from './build-port.js'
import { javaCommand } from './jvm-commands.js'

/** 默认输出目录（构建单元没有 `outputDirs` 时的通用 JVM 约定）。 */
const DEFAULT_OUTPUT_DIR = 'target/classes'

/** 默认源根（构建单元没有 `sourceRoots` 时的通用 JVM 约定）。 */
const DEFAULT_SOURCE_ROOTS = ['src/main/java', 'src/main/kotlin'] as const

/** 默认资源目录（构建单元没有 `resourceDirs` 时的通用 JVM 约定）。 */
const DEFAULT_RESOURCE_DIRS = ['src/main/resources'] as const

/** 触发「需要重新编译」判断的文件后缀（改前 bootNeedsCompile 的同一张表）。 */
const COMPILE_RELEVANT = /\.(java|kt|xml|yml|yaml|properties)$/u

/**
 * 工作区相对目录归一：`/` 分隔、无首尾斜杠。
 * @param dir - 原目录。
 * @returns 归一后的目录（根模块空串）。
 */
export function normalizeDir(dir: string): string {
  const normalized = dir.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  return normalized === '.' ? '' : normalized
}

/**
 * 把一个构建单元投影成 `DevPlanModule`（计划里只带目录与可选 artifactId）。
 * @param unit - 构建契约的构建单元。
 * @returns 计划模块。
 */
function planModuleOf(unit: BuildUnit): DevPlanModule {
  const artifactId = unit.metadata?.artifactId
  return {
    dir: normalizeDir(unit.dir),
    ...(typeof artifactId === 'string' && artifactId !== '' ? { artifactId } : {}),
  }
}

/**
 * 为「运行配置里的模块目录」找构建单元。
 *
 * 先问 `projectModel()`（构建工具的项目模型是唯一事实来源）；模型里没有这个模块
 * （运行配置过期、模块已离开 reactor）时**合成一个最小单元**：类路径/编译端口只
 * 需要 `dir`，合成后命令与改前「按请求模块目录解析」逐字节一致。
 * @param call - 构建调用面。
 * @param module - 工作区相对模块目录（根模块空串）。
 * @returns 构建单元；端口不可用/模型读取失败时返回合成单元（不抛）。
 */
export async function resolveBuildUnit(call: JvmBuildInvocation, module: string): Promise<BuildUnit> {
  const wanted = normalizeDir(module)
  let model: ProjectModel | undefined
  try {
    model = await call.build.projectModel(call.context)
  } catch {
    // 模型读不出来只影响「输出目录/源根」的精确度；classpath / 编译只需要 dir。
    model = undefined
  }
  const found = model === undefined ? undefined : unitsOf(model).find((unit) => normalizeDir(unit.dir) === wanted)
  if (found !== undefined) return found
  return synthesizedUnit(module)
}

/**
 * 合成一个「只有目录」的构建单元（模型里没有该模块时的兜底）。
 * @param module - 工作区相对模块目录。
 * @returns 构建单元。
 */
function synthesizedUnit(module: string): BuildUnit {
  const dir = normalizeDir(module)
  return {
    id: `unit:${dir}`,
    dir,
    name: dir === '' ? 'root' : dir,
    kind: dir === '' ? 'project' : 'module',
    sourceRoots: [],
    outputDirs: [],
    resourceDirs: [],
  }
}

/**
 * 构建单元的输出目录（绝对），没有时退回通用 JVM 约定。
 * @param root - 工作区根。
 * @param unit - 构建单元。
 * @returns 绝对目录。
 */
function outputDirOf(root: string, unit: BuildUnit): string {
  const declared = unit.outputDirs[0]
  return declared === undefined || declared === ''
    ? classesDir(root, unit.dir)
    : absDir(root, declared)
}

/**
 * 构建单元的资源目录（绝对），没有时退回通用 JVM 约定。
 * @param root - 工作区根。
 * @param unit - 构建单元。
 * @returns 绝对目录。
 */
function resourcesDirOf(root: string, unit: BuildUnit): string {
  const declared = unit.resourceDirs[0]
  return declared === undefined || declared === ''
    ? resourcesDir(root, unit.dir)
    : absDir(root, declared)
}

/**
 * 构建单元的源根（绝对），没有时退回通用 JVM 约定。
 * @param root - 工作区根。
 * @param unit - 构建单元。
 * @returns 绝对目录列表。
 */
function sourceRootsOf(root: string, unit: BuildUnit): string[] {
  const declared = unit.sourceRoots.length === 0 ? DEFAULT_SOURCE_ROOTS : unit.sourceRoots
  return declared.map((dir) => absDir(root, dir))
}

/**
 * 递归收集目录里的文件 mtime（只在真正需要判断时才扫）。
 * @param dir - 目录（不存在时直接返回空）。
 * @returns mtime 列表。
 */
async function fileTimesOf(dir: string): Promise<number[]> {
  const out: number[] = []
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 32) return
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || !COMPILE_RELEVANT.test(entry.name)) continue
      try {
        out.push((await fs.stat(full)).mtimeMs)
      } catch {
        // 判断「要不要编译」不必追求精确：下一轮会看到最终状态
      }
    }
  }
  try {
    const stat = await fs.stat(dir)
    if (stat.isDirectory()) await walk(dir, 0)
    else out.push(stat.mtimeMs)
  } catch {
    return []
  }
  return out
}

/**
 * 「这次启动要不要先编译」（**纯判断，不 spawn**）。
 *
 * 改前的 `bootNeedsCompile`：主类 `.class` 不存在，或源码 / 构建描述比主类新。
 * 新实现只依赖构建单元给出的目录（ADR-0018 第 4 条：派生量不进端口）：
 *
 * 1. 主类 `.class` 不存在 → 要编译；
 * 2. 源根 / 资源目录里的相关文件比主类新 → 要编译；
 * 3. 模块目录本身比主类新（改了构建描述文件 / 增删了根级文件）→ 要编译。
 *
 * 第 3 条覆盖改前「构建描述比主类新」的场景，但不解析任何构建文件。
 * @param call - 构建调用面。
 * @param facts - 启动事实（root / module / entryPoint）。
 * @returns 需要编译时为 true。
 */
export async function needsBuildUnitCompile(
  call: JvmBuildInvocation,
  facts: { readonly root: string; readonly module: string; readonly entryPoint: string | undefined },
): Promise<boolean> {
  const entryPoint = facts.entryPoint?.trim() ?? ''
  if (entryPoint === '') return false
  const unit = await resolveBuildUnit(call, facts.module)
  const mainClass = path.join(outputDirOf(facts.root, unit), `${entryPoint.replaceAll('.', path.sep)}.class`)
  let mainMtime: number
  try {
    mainMtime = (await fs.stat(mainClass)).mtimeMs
  } catch {
    return true
  }
  for (const dir of [...sourceRootsOf(facts.root, unit), resourcesDirOf(facts.root, unit)]) {
    for (const mtime of await fileTimesOf(dir)) {
      if (mtime > mainMtime) return true
    }
  }
  const moduleDir = absDir(facts.root, unit.dir)
  try {
    if ((await fs.stat(moduleDir)).mtimeMs > mainMtime) return true
  } catch {
    // 目录不存在（模块被删）：交给后续的 classpath/编译给真实失败
  }
  return false
}

/**
 * 从端口给的 classpath 里还原「计划参与的模块」列表。
 *
 * 改前的计划模块 = 依赖树里真正相关的 reactor 模块（boot 在前、根聚合根保底），
 * watcher 只监听这些目录。端口契约里 `Classpath` 不带模块列表，但条目本身的
 * **顺序与来源**就是那份列表：相关模块的 `target/classes` 目录（或没编译过时的
 * 已安装 jar）排在最前面，后面才是依赖 jar。据此按条目顺序反推，顺序与改前一致。
 * @param entries - classpath 条目（绝对路径）。
 * @param model - 端口给的项目模型（可能没有）。
 * @param root - 工作区根。
 * @returns 计划模块（去重、保持 classpath 里的出现顺序）。
 */
export function planModulesOf(
  entries: readonly string[],
  model: ProjectModel | undefined,
  root: string,
): DevPlanModule[] {
  if (model === undefined) return []
  const units = unitsOf(model)
  const out: DevPlanModule[] = []
  const seen = new Set<string>()
  const push = (unit: BuildUnit): void => {
    const dir = normalizeDir(unit.dir)
    if (seen.has(dir)) return
    seen.add(dir)
    out.push(planModuleOf(unit))
  }
  for (const entry of entries) {
    const normalized = path.normalize(entry)
    let matched: BuildUnit | undefined
    for (const unit of units) {
      const declared = unit.outputDirs.length === 0 ? [DEFAULT_OUTPUT_DIR] : unit.outputDirs
      if (declared.some((dir) => path.normalize(absDir(root, dir)) === normalized)) {
        matched = unit
        break
      }
    }
    if (matched === undefined) {
      // 输出目录还没编译过时 classpath 里是模块的已安装 jar，按 artifactId 反推。
      const basename = path.basename(entry)
      if (basename.endsWith('.jar')) {
        for (const unit of units) {
          const artifactId = unit.metadata?.artifactId
          if (typeof artifactId !== 'string' || artifactId === '') continue
          if (basename.startsWith(`${artifactId}-`)) {
            matched = unit
            break
          }
        }
      }
    }
    if (matched !== undefined) push(matched)
  }
  return out
}

/** 构建契约的告警 → dev 计划的告警（字段同名同义）。 */
function devWarningsOf(warnings: readonly BuildWarning[]): DevWarning[] {
  return warnings.map((warning) => ({ code: warning.code, message: warning.message }))
}

/**
 * 主类编译产物里有没有**局部变量表**。
 *
 * 不解析 class 文件结构：`LocalVariableTable` 是常量池里的一个 UTF-8 字符串，
 * 出现过就是有。读不到文件（还没编译 / 用的是 jar）就当"不知道"，返回 false
 * —— 不要用一个猜出来的警告打扰用户。
 * @param outputDir - 输出目录（绝对）。
 * @param mainClass - 主类全名。
 * @returns 明确**没有**局部变量表时为 true。
 */
async function mainClassLacksLocalVariables(outputDir: string, mainClass: string): Promise<boolean> {
  if (mainClass.trim() === '') return false
  const file = path.join(outputDir, `${mainClass.replaceAll('.', path.sep)}.class`)
  try {
    const bytes = await fs.readFile(file)
    return !bytes.includes(Buffer.from('LocalVariableTable', 'latin1'))
  } catch {
    return false
  }
}

/**
 * 把「运行配置的 dev 计划」组装出来（不启动进程）。
 *
 * 会问构建端口一次 classpath（首次可能跑构建工具依赖解析，几秒），面板应显示
 * "准备中"。所有构建工具相关的输入都来自端口；Java 侧只做 JVM 策略与
 * 额外 classpath 合并。
 * @param input - root / 请求 / 构建调用面 / 策略覆盖。
 * @returns 计划（含 classpath 与 warning）。
 */
export async function prepareJvmDevPlan(input: {
  readonly root: string
  readonly request: DevStartRequest
  readonly call: JvmBuildCall
  readonly strategyOverride?: 'jbr' | 'jrebel'
}): Promise<DevPlan> {
  const { root, request, call } = input
  const settings = call.settings
  const toolchain = call.toolchain
  const warnings: DevWarning[] = []

  const unit = await resolveBuildUnit(call, request.module)
  let model: ProjectModel | undefined
  try {
    model = await call.build.projectModel(call.context)
  } catch {
    model = undefined
  }

  let entries: string[] = []
  let systemJars: string[] = []
  let classpathWarnings: readonly BuildWarning[] = []
  try {
    const classpath = await call.build.classpath(call.context, unit)
    entries = [...classpath.entries]
    systemJars = [...(classpath.systemEntries ?? [])]
    classpathWarnings = classpath.warnings
  } catch (cause) {
    // 端口内部错误不应该把面板打成 500：给一条可读告警，照常出计划。
    classpathWarnings = [
      {
        code: 'classpath-failed',
        message: `Could not resolve the runtime classpath: ${cause instanceof Error ? cause.message : String(cause)}`,
      },
    ]
  }
  warnings.push(...devWarningsOf(classpathWarnings))

  /*
   * 额外 classpath 条目（全局 dev 设置）。改前由 classpath 组装直接读配置；端口
   * 不持有 dev 设置，所以由计划组装层追加 —— 位置与改前一致（依赖 / system jar
   * 之后），并沿用同一套「相对路径按工作区根解析 + normalize 去重」规则。
   */
  for (const extra of settings.devExtraClasspath) {
    entries.push(path.isAbsolute(extra) ? extra : path.resolve(root, extra))
  }
  entries = [...new Set(entries.map((entry) => path.normalize(entry)))]

  const javaPath = javaCommand(settings, toolchain)
  const jrebelJar = settings.devJrebelJar.trim()
  // 运行配置里的高级开关（JBR/JRebel 互斥）可以覆盖默认策略。
  const override = input.strategyOverride ?? request.devStrategy
  const useJbr = override === 'jbr' || (override !== 'jrebel' && (settings.devUseJbr || /jbr/i.test(javaPath)))
  if (override === 'jrebel' && jrebelJar === '') {
    warnings.push({
      code: 'jrebel-missing',
      message: 'This run configuration selects JRebel but the JRebel agent jar is not configured (devtools settings).',
    })
  }
  const devtools = entries.some((entry) => /spring-boot-devtools-[^/\\]+\.jar$/u.test(entry))
  const strategy: DevPlan['strategy'] =
    jrebelJar !== '' ? 'jrebel' : useJbr ? 'jbr' : devtools ? 'devtools' : 'jdi'

  if ((override ?? 'auto') !== 'jbr' && jrebelJar !== '') {
    try {
      await fs.access(jrebelJar)
    } catch {
      warnings.push({ code: 'jrebel-missing', message: `JRebel agent jar does not exist: ${jrebelJar}` })
    }
  }

  /*
   * 调试信息检查：**没有局部变量表就看不到变量**。
   *
   * JDI 读变量名/值靠 `LocalVariableTable`；而它由 javac 的 `-g` 决定，最终以
   * 项目构建配置为准。这一条必须提前说出来，否则用户只会觉得"调试器坏了"。
   */
  if (await mainClassLacksLocalVariables(outputDirOf(root, unit), request.entryPoint)) {
    warnings.push({
      code: 'no-debug-info',
      message:
        `Class ${request.entryPoint} has no LocalVariableTable, so the debugger cannot show variables. ` +
        'That is decided by the compiler configuration of the project. Remove the switch that strips ' +
        'debug info (or build once in your IDE), then start again.',
    })
  }

  return {
    label: request.label,
    bootModule: request.module,
    mainClass: request.entryPoint,
    modules: planModulesOf(entries, model, root),
    systemJars,
    classpathEntries: entries,
    debugPort: settings.devJdwpPort,
    javaPath,
    devtools,
    strategy,
    warnings,
  }
}
