/**
 * **Python 调试适配器（debugpy）**（票 06 / 票 10 / ADR-0033 第 3 条）。
 *
 * Python 是第一个「只写适配器」的调试语言：核心的会话、DAP 传输、断点注册表都
 * 不认识 Python；这里只回答四件事：
 *
 * 1. **怎么连**：`resolveAdapter` 把宿主给的调试端点（`python -m debugpy --listen`
 *    起的回环 TCP）原样交回核心 —— debugpy 自己说 DAP，核心连上去即可；
 * 2. **能不能连**：attach 只看端点（目标可能不在本机，本地探测毫无意义）；只有
 *    launch / `inspect` 才问同一个解释器上有没有 debugpy（探测必须是**同步**的，
 *    见 `debugpy-probe.ts`）；
 * 3. **缺什么**：`inspect` 只读回答「解释器自带 / 托管可用 / 缺失 + 可复制命令」；
 * 4. **怎么起目标**：`debugpyArgv()` 拼 `-m debugpy --listen … --wait-for-client`，
 *    由运行贡献在 `mode: 'debug'` 时接到 argv 前面，并按托管模式注入 `PYTHONPATH`
 *    （见 `run.ts` 与 `debugpy-runtime.ts`）。
 *
 * ## 零安装（票 10）
 *
 * 缺 debugpy 时不再要求用户自己 pip：`ensureDebugpy` 把 debugpy 装进宿主托管目录
 * （`<home>/.dsh/dshIDE/python-debug/<major.minor>`），由运行贡献注入
 * `PYTHONPATH`，项目解释器与用户依赖完全不受影响。策略、目录布局与 pip argv 都在
 * `debugpy-runtime.ts`；这里只负责「用哪个解释器、什么时候问」。
 *
 * ## 用哪个解释器
 *
 * 适配器上下文里没有工具链（标准只给 root / platform / endpoint），所以解释器按
 * 以下顺序取，全部是**已有事实**、不重做一套解析：
 *
 * 1. 运行贡献在 `resolveArgv` 里拿到的宿主工具链 runtime —— 通过
 *    `rememberInterpreter()` 记下来。这是**启动目标用的同一个解释器**，也是
 *    debug 启动路径上唯一正确的答案；
 * 2. 项目 `.venv` 解释器（与语言服务 `projectConfigFactsOf` 认的同一个项目事实）；
 * 3. 裸 `python3` / `python.exe`（PATH 解析交给操作系统，不扫盘）。
 */
import { existsSync } from 'node:fs'
import type {
  DebugAdapterDefinition,
  DebugAdapterInspection,
  DebugAdapterLocation,
  DebugAdapterResolveContext,
} from './contracts.js'
import { probeDebugpy, type DebugpyProbe } from './debugpy-probe.js'
import {
  createDebugpyInstaller,
  type DebugpyInstaller,
  type DebugpyResolution,
} from './debugpy-runtime.js'

export { probeDebugpy } from './debugpy-probe.js'
export type { DebugpyProbe, DebugpyProbeResult } from './debugpy-probe.js'

/** 稳定适配器 id（日志 / 设置键用）。 */
export const PYTHON_DEBUG_ADAPTER_ID = 'python-debugpy'

/** debugpy 只监听回环（ADR-0033 第 11 条：调试端口不绑 0.0.0.0）。 */
export const DEBUGPY_LISTEN_HOST = '127.0.0.1'

/**
 * 九项能力位（票面固定）。
 *
 * `attach` / `launch` 为真：目标既可以是宿主 debug 启动的（launch），也可以是
 * 用户自己起的 debugpy 监听（attach）。debugpy 1.8.21 的 `initialize` 响应声明
 * `supportsConditionalBreakpoints` / `supportsHitConditionalBreakpoints` /
 * `supportsLogPoints` 均为 true，真实目标上条件断点、命中次数、日志点（含
 * `{expr}` 插值）都可用，所以这三项也声明为真。**debugpy 的适配器语义限制**
 * （DAP 把 `hitCondition` / `logMessage` 原样交给适配器，实际行为以 debugpy 为准）：
 * - 裸整数 `N` 表示第 N 次命中（`== N`，不是 `>= N`）；debugpy 不识别
 *   `= N` / `!= N`（也不在 setBreakpoints 时校验，表现为静默永不命中）；
 * - `condition` 与 `hitCondition` 同时设置时，pydevd 1.8.21 先计命中且命中条件
 *   成立就直接跳过 `condition` 求值（条件失败也计数 / 命中），不保证「条件先
 *   通过再计数」；需要组合语义时只设其一，或由核心层规避（见测试实测）；
 * - 日志模板按 Python `%` 格式化实现，含占位符时字面 `%` 需写成 `%%`；
 *   `{{` / `}}` 转义不支持；模板表达式求值失败输出错误文本但仍归 `log`
 *   类别（不暂停）；日志输出末尾由 debugpy 自带一个 `\n`。
 * 异常断点 / 变量改写 / 热替换仍不开口（v2 manifest 只声明实际支持的项）。
 */
export const PYTHON_DEBUG_CAPABILITIES = Object.freeze({
  attach: true,
  launch: true,
  conditionalBreakpoints: true,
  hitCondition: true,
  logPoints: true,
  evaluate: true,
  setVariable: false,
  exceptionBreakpoints: false,
  hotSwap: false,
})

/** `debugpyArgv` 的输入（入口二选一：文件或 `-m` 模块）。 */
export interface DebugpyArgvInput {
  /** 宿主选好并定死的调试端口（只绑回环）。 */
  readonly port: number
  /** 入口源文件（工作区相对或绝对；与 `module` 二选一）。 */
  readonly file?: string | undefined
  /** `-m` 模块名（与 `file` 二选一）。 */
  readonly module?: string | undefined
  /** 传给目标程序的参数。 */
  readonly programArgs?: readonly string[] | undefined
}

/**
 * 拼 `python` 之后的 debugpy 参数（`-m debugpy --listen … --wait-for-client <entry>`）。
 *
 * 只返回参数、不含解释器本身：包管理器前缀 / 工具链 runtime 由调用方决定。
 * @param input - 端口 + 入口 + 程序参数。
 * @returns 交给解释器的参数数组。
 */
export function debugpyArgv(input: DebugpyArgvInput): readonly string[] {
  const entry =
    input.file !== undefined && input.file !== ''
      ? [input.file]
      : input.module !== undefined && input.module !== ''
        ? ['-m', input.module]
        : []
  return [
    '-m',
    'debugpy',
    '--listen',
    `${DEBUGPY_LISTEN_HOST}:${String(input.port)}`,
    '--wait-for-client',
    ...entry,
    ...(input.programArgs ?? []),
  ]
}

/** 造运行时需要的可选依赖（生产默认值见字段注释；单测注入假实现）。 */
export interface PythonDebugRuntimeOptions {
  /** 同步探测；缺省 = {@link probeDebugpy}（真 spawn 解释器）。 */
  readonly probe?: DebugpyProbe | undefined
  /** 工具链缓存之外的兜底解释器；缺省 = 项目 `.venv` → 裸 `python3`。 */
  readonly fallbackInterpreter?:
    | ((context: { readonly root: string; readonly platform: string }) => string | undefined)
    | undefined
  /** 项目 `.venv` 存在性探测；缺省 = Node `existsSync`。 */
  readonly interpreterExists?: ((path: string) => boolean) | undefined
  /**
   * 托管 debugpy 的定位 / 安装器（票 10）；缺省 = 用同一个 `probe` 造一个
   * 生产安装器（真 fs + 用户主目录 + 真 pip，`DSH_PYTHON_DEBUG_INSTALL` 策略）。
   */
  readonly installer?: DebugpyInstaller | undefined
}

/**
 * Python 调试运行时：适配器本体 + 运行贡献复用的解释器事实。
 *
 * `rememberInterpreter()` 是「同源」的接缝：运行贡献在每次 `resolveArgv` 时把
 * 宿主解析出的工具链 runtime 记下来，随后 `resolveAdapter` / `inspect` 就答同一个
 * 解释器，而不是在下一次探测时猜一个。
 */
export interface PythonDebugRuntime {
  /** 供 v2 `debug-adapter` provider（`createPythonDebugAdapterProvider`）复用的适配器事实。 */
  readonly adapter: DebugAdapterDefinition
  /** 记下这个工作区这次解析出的解释器（空串忽略）。 */
  readonly rememberInterpreter: (root: string, python: string) => void
  /**
   * 保证这个解释器能起 debugpy（票 10）：解释器自带 → 不注入；托管已有 →
   * 注入；允许自动安装 → 装进托管目录 → 注入；否则 `missing`。
   *
   * 只在 debug 启动路径调用（`inspect` 永远只读）。
   */
  readonly ensureDebugpy: (python: string) => Promise<DebugpyResolution>
}

/** 归一根作为缓存键（尾部分隔符不影响同一个工作区）。 */
function rootKey(root: string): string {
  return root.replace(/[/\\]+$/u, '') || root
}

/** 项目 `.venv` 解释器（与语言服务认的是同一个项目事实）。 */
function projectVenvInterpreterOf(
  root: string,
  platform: string,
  exists: (path: string) => boolean,
): string | undefined {
  const base = rootKey(root)
  if (base === '') return undefined
  const candidate =
    platform === 'win32' ? `${base}/.venv/Scripts/python.exe` : `${base}/.venv/bin/python`
  return exists(candidate) ? candidate : undefined
}

/** 平台的裸解释器名（PATH 解析由操作系统负责）。 */
function defaultInterpreterOf(platform: string): string {
  return platform === 'win32' ? 'python.exe' : 'python3'
}

/** 端口是否是可连接的 TCP 端口。 */
function isTcpPort(port: number | undefined): port is number {
  return port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65_535
}

/**
 * 造 Python 调试运行时。
 * @param options - 探测 / 兜底解释器 / 文件存在性 / 托管安装器（单测注入）。
 * @returns 适配器 + 解释器事实 + 零安装入口。
 */
export function createPythonDebugRuntime(options: PythonDebugRuntimeOptions = {}): PythonDebugRuntime {
  const probe = options.probe ?? probeDebugpy
  const exists = options.interpreterExists ?? existsSync
  const installer = options.installer ?? createDebugpyInstaller({ probe })
  const interpreters = new Map<string, string>()

  const interpreterFor = (context: { readonly root: string; readonly platform: string }): string => {
    const remembered = interpreters.get(rootKey(context.root))
    if (remembered !== undefined) return remembered
    const fallback = options.fallbackInterpreter?.(context)?.trim()
    if (fallback !== undefined && fallback !== '') return fallback
    return (
      projectVenvInterpreterOf(context.root, context.platform, exists) ??
      defaultInterpreterOf(context.platform)
    )
  }

  /** 探测并归一成 `DebugAdapterInspection`（缺失时一定带可复制的命令）。 */
  const inspectionOf = (context: { readonly root: string; readonly platform: string }): DebugAdapterInspection => {
    const python = interpreterFor(context)
    const status = installer.inspect(python)
    if (status.kind === 'interpreter') {
      return status.version === undefined ? { available: true } : { available: true, version: status.version }
    }
    if (status.kind === 'managed') return { available: true }
    return { available: false, reason: status.reason, command: status.command }
  }

  const adapter: DebugAdapterDefinition = {
    id: PYTHON_DEBUG_ADAPTER_ID,
    languageIds: ['python'],
    capabilities: { ...PYTHON_DEBUG_CAPABILITIES },
    resolveAdapter: (context: DebugAdapterResolveContext) => {
      const endpoint = context.endpoint
      if (endpoint === undefined || endpoint.transport !== 'tcp' || !isTcpPort(endpoint.port)) {
        /*
         * 目标不是在回环 TCP 上等 DAP，就没有可连的适配器。`stdio` 端点意味着
         * 由核心 spawn 适配器进程 —— debugpy 这里不提供那种形态（目标自己监听）。
         */
        return undefined
      }
      const location: DebugAdapterLocation = {
        transport: 'tcp',
        host: endpoint.host ?? DEBUGPY_LISTEN_HOST,
        port: endpoint.port,
      }
      /*
       * attach：端点已经是一个跑着的 debugpy（用户自己开的 `--listen`，或容器 /
       * 远端里的目标）。本机装没装 debugpy 与这个端点能不能连**无关**；把本地
       * 探测当闸门会直接挡掉可用的端点（票 08 第 2 条）。
       *
       * launch 才是"我们要在本机起 debugpy"，那时本机探测才有意义。
       */
      if (context.mode === 'attach') return location
      if (!inspectionOf(context).available) return undefined
      return location
    },
    inspect: (context: DebugAdapterResolveContext) => inspectionOf(context),
  }

  return {
    adapter,
    rememberInterpreter: (root, python) => {
      const value = python.trim()
      if (value === '') return
      interpreters.set(rootKey(root), value)
    },
    ensureDebugpy: (python) => installer.ensure(python),
  }
}
