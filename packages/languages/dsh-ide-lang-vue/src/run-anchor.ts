/**
 * Vue 项目的**运行/调试锚点**（`want: 'vue'`，ADR-0024 第 8 条）。
 *
 * ## 为什么需要一个专门的锚点
 *
 * Vue 的调试目标不是 dev server 进程，而是它打开的**浏览器页面**。内置的
 * `npm-script` 模板只声明「跑一条命令」，它没有 browser 调试目标，所以 gutter
 * 上只有「运行」、没有「调试」（用户实测反馈）。这里从 `.vue` 文件出发，找到
 * 最近的 `package.json`，把它的 dev 脚本材质化成 `vue-dev` 配置 —— 这份配置
 * 带 `debugTarget: 'browser'`，核心据此在调试启动时登记浏览器目标。
 *
 * ## 端口从哪来
 *
 * 依次尝试：脚本里的 `--port <n>` → `vite.config.{ts,mts,js,mjs}` 里的
 * `port: <n>` → Vite 默认 5173。调试时要用这个端口拼页面 URL（宿主只认
 * `config.port.expected`），所以必须在锚点里定下来，不能等日志里出现。
 *
 * ## 包管理器从哪来
 *
 * 同目录的锁文件：`pnpm-lock.yaml` → pnpm、`yarn.lock` → yarn、`bun.lockb` →
 * bun，否则 npm。和 `npmConfig` 的判据一致（不改用户项目的命令拼法）。
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AnchorMaterializeInput, AnchorMaterializeResult, LaunchConfig } from './contracts.js'
import type { RunAnchorRegistration } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { packageScriptAnchors } from '@zhangzhian/dsh-ide-shared/anchors'
import { VUE_RUN_TYPE_ID } from './run.js'

/** 认为「会起 dev server」的脚本名，按优先级。 */
const DEV_SCRIPTS: readonly string[] = ['dev', 'start', 'serve']

/** Vite 的默认端口（脚本和配置里都没写时）。 */
const VITE_DEFAULT_PORT = 5173

/** 一个 Vue 项目的锚点事实。 */
interface VueProject {
  /** 项目目录（工作区相对；根目录为空串）。 */
  readonly cwd: string
  /** 项目目录（绝对）。 */
  readonly dir: string
  /** dev 脚本名。 */
  readonly script: string
  /** 包管理器（`npm` / `pnpm` / `yarn` / `bun`）。 */
  readonly packageManager: string
  /** 页面端口。 */
  readonly port: number
}

/**
 * 造 Vue 的运行锚点 provider。
 *
 * 入口在 `package.json` 的 `dev` / `serve` / `start` 脚本行（Vue 项目的构建入口
 * 在那里，用户的心理模型也是在那里点运行）；`.vue` 文件不再出入口。
 *
 * @returns 可以交给 `ctx.devtoolsRunAnchors.register` 的 provider。
 */
export function createVueRunAnchor(): RunAnchorRegistration {
  return {
    id: 'vue',
    want: 'vue',
    matches: (file) => {
      const lower = file.toLowerCase()
      return lower.endsWith('package.json') || lower.endsWith('.vue')
    },
    materialize: (input) => materializeVueAnchor(input),
  }
}

/**
 * `.vue` 文件 → `vue-dev` 运行配置。
 *
 * @param input - 宿主给的根 / 文件 / 平台事实。
 * @returns 配置或可读失败原因。
 */
export async function materializeVueAnchor(input: AnchorMaterializeInput): Promise<AnchorMaterializeResult> {
  const file = input.file.trim().replaceAll('\\', '/')
  const lower = file.toLowerCase()
  /*
   * 两个入口：
   * - `package.json` 的 dev 脚本行（主入口，gutter 的「运行 / 调试」在这里）；
   * - `.vue` 文件（保留：没有 package.json 的临时 SFC 仍能从文件本身起配置）。
   */
  if (lower.endsWith('package.json')) {
    const dir = path.dirname(path.resolve(input.root, file))
    const project = await projectOfText(dir, input.text, input.root, input.script)
    if (project === undefined) {
      return {
        ok: false,
        reason:
          'this package.json has no dev/start/serve script (or the selected script is missing); ' +
          'Vue debugging needs a dev script that starts the dev server',
      }
    }
    return { ok: true, config: configOf(file, project, input.now, scriptLineOf(input.text, project.script)) }
  }
  if (!lower.endsWith('.vue')) {
    return { ok: false, reason: 'the request does not name a Vue single-file component or package.json' }
  }
  const project = await findVueProject(input.root, file)
  if (project === undefined) {
    return {
      ok: false,
      reason: 'no package.json found for this Vue file; put the SFC inside a project with a dev script (dev/start/serve)',
    }
  }
  return { ok: true, config: configOf(file, project, input.now) }
}

/**
 * 项目事实 → `vue-dev` 配置。
 *
 * @param file - 锚点文件（`package.json` 或 `.vue`）。
 * @param project - 项目事实。
 * @param now - 时间戳（测试可注入）。
 * @returns 运行配置（`id` 为空，由宿主填）。
 */
function configOf(file: string, project: VueProject, now: number, line = 1): LaunchConfig {
  const argv = [project.packageManager, 'run', project.script]
  const stamp = new Date(now).toISOString()
  const config: LaunchConfig = {
    id: '',
    name: project.script === 'dev' ? 'Vue dev' : `Vue ${project.script}`,
    kind: VUE_RUN_TYPE_ID,
    origin: 'gutter',
    anchor: {
      file,
      script: project.script,
      line,
    },
    cwd: project.cwd,
    run: { via: 'command', argv, display: argv.join(' ') },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto', expected: project.port },
    maxInstances: 1,
    createdAt: stamp,
    updatedAt: stamp,
  }
  return config
}

/**
 * 从 `.vue` 文件向上找最近的 package.json，并解析 dev 脚本 / 包管理器 / 端口。
 *
 * @param root - 工作区根（绝对）。
 * @param file - 工作区相对文件。
 * @returns 项目事实；找不到可用的 dev 脚本时 undefined。
 */
async function findVueProject(root: string, file: string): Promise<VueProject | undefined> {
  const absolute = path.resolve(root, file)
  let dir = path.dirname(absolute)
  while (dir.startsWith(root)) {
    const manifest = path.join(dir, 'package.json')
    if (existsSync(manifest)) {
      const project = await projectOf(dir, manifest, root)
      if (project !== undefined) return project
    }
    if (dir === root) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * 读一个 package.json，找出可用的 dev 脚本。
 *
 * @param dir - 项目目录（绝对）。
 * @param manifest - package.json 路径。
 * @param root - 工作区根。
 * @returns 项目事实；没有 dev/start/serve 脚本时 undefined。
 */
async function projectOf(dir: string, manifest: string, root: string): Promise<VueProject | undefined> {
  try {
    return await projectOfText(dir, await readFile(manifest, 'utf8'), root, undefined)
  } catch {
    return undefined
  }
}

/**
 * 从 package.json 的**文本**解析项目事实（锚点请求里宿主已经读好磁盘文本）。
 *
 * @param dir - 项目目录（绝对）。
 * @param text - package.json 文本。
 * @param root - 工作区根。
 * @param scriptHint - 客户端点的那一行脚本名（缺省 = dev/start/serve 里第一个）。
 * @returns 项目事实；没有可用脚本时 undefined。
 */
async function projectOfText(
  dir: string,
  text: string,
  root: string,
  scriptHint: string | undefined,
): Promise<VueProject | undefined> {
  let scripts: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as { scripts?: Record<string, unknown> }
    scripts = parsed.scripts ?? {}
  } catch {
    return undefined
  }
  const hinted = scriptHint === undefined ? undefined : scriptHint
  const script =
    hinted !== undefined && typeof scripts[hinted] === 'string'
      ? hinted
      : DEV_SCRIPTS.find((name) => typeof scripts[name] === 'string')
  if (script === undefined) return undefined
  const command = String(scripts[script])
  const port = await resolvePort(dir, command)
  const relative = path.relative(root, dir).replaceAll('\\', '/')
  return {
    cwd: relative === '' || relative === '.' ? '' : relative,
    dir,
    script,
    packageManager: packageManagerOf(dir, root),
    port,
  }
}

/**
 * 页面端口：脚本参数 → vite 配置 → 默认 5173。
 *
 * @param dir - 项目目录（绝对）。
 * @param command - dev 脚本的命令行。
 * @returns 端口。
 */
async function resolvePort(dir: string, command: string): Promise<number> {
  const fromScript = /--port[=\s]+(\d{2,5})/u.exec(command)?.[1]
  if (fromScript !== undefined) return Number(fromScript)
  for (const name of ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) {
    const config = path.join(dir, name)
    if (!existsSync(config)) continue
    try {
      const text = await readFile(config, 'utf8')
      const fromConfig = /\bport\s*:\s*(\d{2,5})/u.exec(text)?.[1]
      if (fromConfig !== undefined) return Number(fromConfig)
    } catch {
      // 读不到就退回默认端口：锚点是便捷入口，不该因为一次读盘失败而拒绝。
    }
  }
  return VITE_DEFAULT_PORT
}

/**
 * 包管理器：按锁文件判定（与内置 `npmConfig` 的判据一致）。
 *
 * 锁文件可能在 monorepo 的根（项目目录只是子包），所以从项目目录向上找到
 * 工作区根为止；近的那份优先。
 *
 * @param dir - 项目目录（绝对）。
 * @param root - 工作区根（绝对）。
 * @returns 包管理器命令名。
 */
function packageManagerOf(dir: string, root: string): string {
  let current = dir
  for (;;) {
    const found = lockfileManagerOf(current)
    if (found !== undefined) return found
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current || !parent.startsWith(root)) break
    current = parent
  }
  return 'npm'
}

/** 一个目录里的锁文件 → 包管理器。 */
function lockfileManagerOf(dir: string): string | undefined {
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn'
  if (existsSync(path.join(dir, 'bun.lockb'))) return 'bun'
  if (existsSync(path.join(dir, 'package-lock.json'))) return 'npm'
  return undefined
}


/**
 * `"scripts".<name>` 在 package.json 文本里的行号（1-based；找不到回 1）。
 *
 * 只用于 gutter 的「已配置」图标与跳转，不参与启动。
 *
 * @param text - package.json 文本。
 * @param script - 脚本名。
 * @returns 行号。
 */
function scriptLineOf(text: string, script: string): number {
  return packageScriptAnchors('package.json', text).find((anchor) => anchor.script === script)?.line ?? 1
}
