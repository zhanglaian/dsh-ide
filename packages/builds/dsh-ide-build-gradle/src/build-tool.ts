/**
 * **Gradle 构建工具适配器**（票 37）：实现与 Maven 适配器同一份 `BuildToolContribution`。
 *
 * - 项目模型：根 `settings.gradle(.kts)` 的 `include` → 模块（构建单元）；
 * - 一律从**工作区根**执行，任务用 `:path:task`（`-p` 对 include 出来的子模块语义不对）；
 * - classpath：临时 init script 只给目标项目注册 `dshPrintRuntimeClasspath`；
 * - 编译：`:path:classes`；成功 / 失败都给初始日志块（与 Maven 同形，票 03），
 *   失败原因带可复制命令、cwd 与输出尾巴，并给语言插件可复制的命令事实；
 * - 不新增第三方依赖：settings 解析在 `project-paths.ts`，init script 写临时文件；
 * - 子进程可注入（`ctx.subprocess` 的结构子集），测试用假实现不发真命令。
 */
import { promises as nodeFs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compileCommandLabel,
  compileFailureLog,
  compileLogBlock,
} from './contracts.js'
import type {
  BuildToolContext,
  BuildToolAdapter,
  BuildUnit,
  Classpath,
  CompileResult,
  ProjectModel,
} from './contracts.js'
import type { RunFailureCommand } from './contracts.js'
import { existsAsFile, readFileIfPresent, type FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import { javaTargetOfGradleScript } from './java-target.js'
import { discoverLombokJar } from './lombok.js'
import { displayGradleArgv, resolveGradleCommand } from './command.js'
import { dirToProjectPath, projectPathsOfSettings, taskPathOf, type GradleProjectPath } from './project-paths.js'
import { insideWorkspace } from './paths.js'
import { runBuildCommand, type BuildSubprocess } from './subprocess.js'
import { gradleTimeoutsOf, type GradleTimeouts } from './timeouts.js'

/** Gradle 的构建工具 id。 */
export const GRADLE_BUILD_TOOL_ID = 'gradle'
/** Gradle 的显示名。 */
export const GRADLE_BUILD_TOOL_LABEL = 'Gradle'
/** 标志文件。 */
export const GRADLE_BUILD_FILES = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'] as const

/** 适配器依赖：宿主能力（取值函数，调用时再取）。 */
export interface GradleBuildToolDeps {
  readonly fs: () => FsLike<unknown> | undefined
  readonly subprocess: () => BuildSubprocess | undefined
  /** 超时覆盖（默认见表 `timeouts.ts`）；测试 / 宿主可收紧。 */
  readonly timeouts?: Partial<GradleTimeouts> | undefined
}

/** classpath 标记行前缀（init script 里的 println 用）。 */
const CLASSPATH_MARKER = 'DSH_GRADLE_CLASSPATH:'

/** 失败原因里保留的输出尾巴（完整输出进 `CompileResult.output`，reason 要能一眼读完）。 */
const FAILURE_TAIL_CHARS = 2_000

/** 相对路径 → 契约里的模块目录：`''` 表示工作区根。 */
function normalizeDir(dir: string): string {
  const trimmed = dir.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  return trimmed === '.' ? '' : trimmed
}

/** 一个模块目录 → 构建单元。 */
function unitOf(root: string, dir: string): BuildUnit {
  const name = dir === '' ? path.basename(root) : dir.slice(dir.lastIndexOf('/') + 1)
  return {
    id: dir === '' ? '(root)' : dir,
    dir,
    name,
    kind: dir === '' ? 'project' : 'module',
    sourceRoots: [dir === '' ? 'src/main/java' : `${dir}/src/main/java`],
    outputDirs: [dir === '' ? 'build/classes/java/main' : `${dir}/build/classes/java/main`],
    resourceDirs: [dir === '' ? 'src/main/resources' : `${dir}/src/main/resources`],
  }
}

/**
 * 读工作区的项目模型：根 + settings 声明的模块。
 *
 * 只依赖 fs（不拼 `BuildToolContext`）：目标发现（`language.ts`）没有平台 /
 * 工具链事实，不该为了复用这里而伪造一份假上下文。
 * @param root - 工作区根（绝对）。
 * @param fs - 工作区文件系统。
 * @param signal - 取消信号。
 * @returns 构建单元列表。
 */
export async function readProjectModel<T>(
  root: string,
  fs: FsLike<T>,
  signal?: AbortSignal,
): Promise<ProjectModel> {
  let projects: readonly GradleProjectPath[] = []
  for (const file of ['settings.gradle', 'settings.gradle.kts']) {
    const text = await readFileIfPresent(fs, root, file, signal)
    if (text === undefined) continue
    projects = projectPathsOfSettings(text)
    break
  }
  const units: BuildUnit[] = [unitOf(root, '')]
  for (const project of projects) units.push(unitOf(root, project.dir))
  return { units, warnings: [] }
}

/** 项目模型（fs 不可用时给可读告警，不抛）。 */
async function projectModelOf(ctx: BuildToolContext, deps: GradleBuildToolDeps): Promise<ProjectModel> {
  const fs = deps.fs()
  if (fs === undefined) {
    return { units: [], warnings: [{ code: 'gradle.no-fs', message: 'the workspace filesystem is unavailable' }] }
  }
  return readProjectModel(ctx.root, fs, ctx.signal)
}

/** 工作区相对路径。 */
function workspaceRelative(root: string, file: string): string | undefined {
  if (!path.isAbsolute(file)) return normalizeDir(file)
  if (!insideWorkspace(root, file)) return undefined
  return normalizeDir(path.relative(root, file))
}

/** 文件所属构建单元（最长前缀模块，根单元兜底）。 */
function unitOfDir(units: readonly BuildUnit[], dir: string): BuildUnit | undefined {
  let best: BuildUnit | undefined
  for (const unit of units) {
    if (unit.dir === '') continue
    if (dir === unit.dir || dir.startsWith(`${unit.dir}/`)) {
      if (best === undefined || unit.dir.length > best.dir.length) best = unit
    }
  }
  return best ?? units.find((unit) => unit.dir === '')
}

/** 命令从工具链端口 / wrapper / PATH 解析（与运行贡献同源，见 `command.ts`）。 */
function gradleCommandOf(ctx: BuildToolContext, deps: GradleBuildToolDeps): Promise<string> {
  return resolveGradleCommand({
    root: ctx.root,
    platform: ctx.platform,
    fs: deps.fs(),
    toolchain: ctx.toolchain,
  })
}

/** 一条 Gradle 命令的结果（含实际 argv，失败原因要用）。 */
interface GradleRun {
  readonly argv: readonly string[]
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}

/** 输出尾巴：失败原因只取最后一段，避免把整份构建日志塞给用户。 */
function tailOf(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= FAILURE_TAIL_CHARS ? trimmed : `…${trimmed.slice(-FAILURE_TAIL_CHARS)}`
}

/**
 * 失败原因：命令 + cwd + 输出尾巴（与 Maven 的 `describe*` 同级可读）。
 *
 * 命令用 {@link displayGradleArgv} 的可复制形式：wrapper 被工具链解析成绝对路径
 * （或 wrapper 缓存路径）时，用户照着绝对路径复制回家是跑不起来的。
 *
 * `code === null` 说明进程根本没起来（命令不存在 / 不可执行），这时说
 * 「exit code null」只会让人去查构建脚本 —— 真实原因在 spawn 的报错里。
 */
function describeFailure(run: GradleRun, root: string): string {
  const command = displayGradleArgv(run.argv).join(' ')
  const detail = tailOf(run.err.trim() === '' ? run.out : run.err)
  if (run.timedOut) return `${command} timed out (cwd: ${root})${detail === '' ? '' : `\n${detail}`}`
  if (run.code === null) {
    const reason = detail === '' ? 'no output from the process' : detail
    return `could not start ${command} (cwd: ${root})\n${reason}`
  }
  return `${command} failed with exit code ${String(run.code)} (cwd: ${root})${detail === '' ? '' : `\n${detail}`}`
}

/** 跑一条 Gradle 命令并收集输出（cwd 永远是工作区根）。 */
async function runGradle(
  ctx: BuildToolContext,
  deps: GradleBuildToolDeps,
  args: readonly string[],
  timeoutMs: number,
): Promise<GradleRun> {
  const command = await gradleCommandOf(ctx, deps)
  const argv = [command, ...args]
  const subprocess = deps.subprocess()
  if (subprocess === undefined) {
    return { argv, code: null, out: '', err: 'the subprocess service is unavailable', timedOut: false }
  }
  const env = Object.fromEntries(
    Object.entries(ctx.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const result = await runBuildCommand(subprocess, argv, {
    cwd: ctx.root,
    timeoutMs,
    platform: ctx.platform,
    env,
  })
  return { argv, code: result.code, out: result.out, err: result.err, timedOut: result.timedOut }
}

/** 写临时 init script：只给 `-PdshGradleProject` 指向的项目注册 classpath 任务。 */
async function writeInitScript(): Promise<string> {
  const file = path.join(os.tmpdir(), `dsh-gradle-init-${String(Date.now())}.gradle`)
  await nodeFs.writeFile(
    file,
    [
      'gradle.projectsEvaluated {',
      '  def projectPath = gradle.startParameter.projectProperties[\'dshGradleProject\'] ?: \':\'',
      '  def target = gradle.rootProject.findProject(projectPath)',
      '  if (target != null && target.plugins.hasPlugin(\'java\')) {',
      '    target.tasks.register(\'dshPrintRuntimeClasspath\') {',
      `      doLast { println "${CLASSPATH_MARKER}" + target.sourceSets.main.runtimeClasspath.asPath }`,
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  return file
}

/** 造 Gradle 构建工具贡献。 */
export function createGradleBuildTool(deps: GradleBuildToolDeps): BuildToolAdapter {
  return {
    id: GRADLE_BUILD_TOOL_ID,
    label: GRADLE_BUILD_TOOL_LABEL,
    buildFiles: [...GRADLE_BUILD_FILES],
    detect: async (ctx: BuildToolContext): Promise<boolean> => {
      const fs = deps.fs()
      if (fs === undefined) return false
      for (const file of GRADLE_BUILD_FILES) {
        if (await existsAsFile(fs, ctx.root, file, ctx.signal)) return true
      }
      return false
    },
    /*
     * 交给语言服务的构建配置：项目目标 Java 版本（文本 best-effort 解析）与
     * 项目 Lombok jar（放到 jdtls 的 javaagent）。读不到就是 undefined ——
     * 语言服务按没有事实处理，不瞎猜。
     */
    lspSettings: async (ctx: BuildToolContext): Promise<Record<string, unknown> | undefined> => {
      const fs = deps.fs()
      if (fs === undefined) return undefined
      let javaTarget
      for (const file of ['build.gradle.kts', 'build.gradle']) {
        const text = await readFileIfPresent(fs, ctx.root, file, ctx.signal)
        if (text === undefined) continue
        const fact = javaTargetOfGradleScript(text)
        if (fact !== undefined) {
          javaTarget = fact
          break
        }
      }
      let lombokJar: string | undefined
      try {
        const model = await readProjectModel(ctx.root, fs, ctx.signal)
        lombokJar = await discoverLombokJar(fs, ctx.root, model.units, ctx.env, ctx.signal)
      } catch {
        // 缓存目录读不到 / 项目模型坏：没有 lombokJar，语言服务照常启动。
      }
      if (javaTarget === undefined && lombokJar === undefined) return undefined
      return {
        ...(javaTarget === undefined ? {} : { javaTarget }),
        ...(lombokJar === undefined ? {} : { lombokJar }),
      }
    },
    projectModel: (ctx: BuildToolContext): Promise<ProjectModel> => projectModelOf(ctx, deps),
    unitForFile: async (ctx: BuildToolContext, file: string): Promise<BuildUnit | undefined> => {
      const relative = workspaceRelative(ctx.root, file)
      if (relative === undefined) return undefined
      const model = await projectModelOf(ctx, deps)
      return unitOfDir(model.units, relative)
    },
    classpath: async (ctx: BuildToolContext, unit: BuildUnit): Promise<Classpath> => {
      const projectPath = dirToProjectPath(unit.dir)
      const initScript = await writeInitScript()
      try {
        const run = await runGradle(
          ctx,
          deps,
          [
            '--console=plain',
            '--no-configuration-cache',
            '-q',
            '--init-script',
            initScript,
            `-PdshGradleProject=${projectPath === '' ? ':' : projectPath}`,
            taskPathOf(projectPath, 'dshPrintRuntimeClasspath'),
          ],
          gradleTimeoutsOf(deps.timeouts).compileMs,
        )
        if (run.code !== 0) {
          return {
            entries: [],
            warnings: [{ code: 'gradle.classpath-failed', message: describeFailure(run, ctx.root), unit: unit.id }],
          }
        }
        const line = run.out.split('\n').find((item) => item.startsWith(CLASSPATH_MARKER))
        const entries = (line ?? '').slice(CLASSPATH_MARKER.length).split(path.delimiter).filter((entry) => entry !== '')
        return { entries, warnings: [] }
      } finally {
        await nodeFs.rm(initScript, { force: true }).catch(() => undefined)
      }
    },
    compile: async (ctx: BuildToolContext, unit: BuildUnit): Promise<CompileResult> => {
      const startedAt = Date.now()
      const run = await runGradle(
        ctx,
        deps,
        ['--console=plain', taskPathOf(dirToProjectPath(unit.dir), 'classes')],
        gradleTimeoutsOf(deps.timeouts).compileMs,
      )
      const ok = run.code === 0
      /*
       * 票 03：失败原因与初始日志块**同源**（同一份字符串），且与 Maven 同一套
       * 排版 / 截断（`shared/build-tool`）。命令用可复制形式 —— 工具链可能把
       * wrapper 解析成工作区绝对路径或 wrapper 缓存里的可执行文件。
       */
      const displayArgv = displayGradleArgv(run.argv)
      const defaultReason = ok ? undefined : describeFailure(run, ctx.root)
      const command: RunFailureCommand = {
        label: compileCommandLabel(displayArgv),
        argv: [...run.argv],
        cwd: ctx.root,
        exitCode: run.code,
      }
      return {
        ok,
        ms: Date.now() - startedAt,
        output: `${run.out}\n${run.err}`.trim(),
        ...(defaultReason === undefined ? {} : { reason: defaultReason }),
        initialLog:
          defaultReason === undefined
            ? compileLogBlock({
                argv: displayArgv,
                cwd: ctx.root,
                output: [run.out, run.err].filter((part) => part.trim() !== '').join('\n'),
              })
            : compileFailureLog(defaultReason),
        command,
      }
    },
  }
}
