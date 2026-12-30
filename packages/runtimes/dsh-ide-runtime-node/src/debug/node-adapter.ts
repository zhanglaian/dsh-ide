/**
 * **Node / JavaScript 内置调试适配器**（票 13 / ADR-0033 第 3 条）。
 *
 * 票 12 的 `CdpBackend` 已经会说 CDP；这里只回答标准要的三件事：
 *
 * 1. **怎么连**：目标已经是 `node --inspect-brk=127.0.0.1:<端口>`（运行贡献拼的
 *    argv），`createBackend` 用 `context.root` + `context.endpoint` 接上去；
 * 2. **本机有没有运行时**：`inspect` 只用工具链事实（运行贡献在 `resolveArgv`
 *    时记下的 runtime 路径），**不联网** —— inspector 端口要等目标启动后才存在。
 *
 * ## 为什么这里**不**注册语言
 *
 * `runtime-*` 是运行时，没有语言身份（ADR-0024 第 4 条）。「这门语言能调试」的
 * 注册归 `lang-typescript`（它拥有 `javascript` 语言 id）；本包只交付实现
 * （`createNodeDebugRuntime`）与后端（`CdpBackend`）。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DebugBackend } from '@zhangzhian/dsh-ide-shared/debug'
import type { DebugAdapterInspection, DebugAdapterResolveContext } from '../contracts.js'
import { CdpBackend } from './cdp.js'

/** 稳定适配器 id（日志 / 设置键用）。 */
export const NODE_DEBUG_ADAPTER_ID = 'node-cdp'

/**
 * 九项能力位（票 13 固定）。
 *
 * CDP 面支持求值 + 条件断点 / 命中次数 / 日志点（`cdp.ts` 把三者编译成一条
 * V8 断点条件表达式，日志经 `Runtime.addBinding` 回传；见 `cdp-breakpoints.ts`）。
 * 异常断点 / 变量改写 / 热替换不开口。`launch` 为假：目标由运行贡献以
 * `--inspect-brk` 拉起，适配器从不 spawn 进程（核心打开会话时上下文 `mode`
 * 恒为 attach）。
 */
export const NODE_DEBUG_CAPABILITIES = Object.freeze({
  attach: true,
  launch: false,
  conditionalBreakpoints: true,
  hitCondition: true,
  logPoints: true,
  evaluate: true,
  setVariable: false,
  exceptionBreakpoints: false,
  hotSwap: false,
})

/** 连接一个 Node inspector 所需的参数（`CdpBackend.connect` 的子集）。 */
export interface NodeDebugBackendOptions {
  /** 工作区根（绝对）；断点与栈帧路径相对它翻译。 */
  readonly root: string
  /** inspector 端口（`--inspect-brk=127.0.0.1:<port>`）。 */
  readonly port: number
  /** inspector 主机；只接受回环（缺省 `127.0.0.1`）。 */
  readonly host?: string | undefined
}

/** 适配器依赖（生产默认值；单测注入假后端 / 假文件存在性）。 */
export interface NodeDebugAdapterDeps {
  /** 连接 inspector（缺省 = `CdpBackend.connect`）。 */
  readonly connect?: ((options: NodeDebugBackendOptions) => Promise<DebugBackend>) | undefined
  /** 可执行文件存在性（缺省 = `node:fs` 的 `existsSync`）。 */
  readonly runtimeExists?: ((path: string) => boolean) | undefined
}

/**
 * 运行时事实 + 适配器。
 *
 * 运行贡献与语言注册必须拿到**同一个实例**：`resolveArgv` 记下的工具链 runtime
 * 就是 `inspect` 随后回答的那个，不另起一套解析。
 */
export interface NodeDebugRuntime {
  /** 用目标端点开一个 CDP 后端（语言插件把它包成 `DebugAdapterDefinition.createBackend`）。 */
  readonly createBackend: (context: DebugAdapterResolveContext) => Promise<DebugBackend>
  /** 运行时可用性（`inspect` 钩子）。 */
  readonly inspect: (context: { readonly root: string }) => DebugAdapterInspection
  /** 记下这个工作区这次解析出的 Node runtime（空串忽略）。 */
  readonly rememberRuntime: (root: string, runtime: string) => void
}

/** 归一根作为缓存键（尾部分隔符不影响同一个工作区）。 */
function rootKey(root: string): string {
  return root.replace(/[/\\]+$/u, '') || root
}

/** inspector 端口是否可连（只接受回环 TCP 上的合法端口）。 */
function isTcpPort(port: number | undefined): port is number {
  return port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65_535
}

/**
 * 造 Node 调试运行时。
 * @param deps - 连接与文件存在性（单测注入）。
 * @returns 适配器 + 运行时事实。
 */
export function createNodeDebugRuntime(deps: NodeDebugAdapterDeps = {}): NodeDebugRuntime {
  const connect = deps.connect ?? ((options: NodeDebugBackendOptions) => CdpBackend.connect(options))
  const runtimeExists = deps.runtimeExists ?? existsSync
  const runtimes = new Map<string, string>()

  const inspectionOf = (context: { readonly root: string }): DebugAdapterInspection => {
    const runtime = runtimes.get(rootKey(context.root))?.trim() ?? ''
    /*
     * 还没有工具链事实（这个工作区还没启动过）：Node 的 inspector 随运行时一起
     * 提供，没有额外组件要装；「缺运行时」由 debug 启动的 argv 解析报 toolchain。
     * 裸命令名 / 相对路径交给 PATH / cwd，不做本机存在性猜测。
     */
    if (runtime === '' || !path.isAbsolute(runtime)) return { available: true }
    if (runtimeExists(runtime)) return { available: true }
    return {
      available: false,
      reason: `the Node runtime "${runtime}" resolved for this workspace no longer exists`,
    }
  }

  const createBackend = async (context: DebugAdapterResolveContext): Promise<DebugBackend> => {
    const endpoint = context.endpoint
    /*
     * CDP 只能连一个已经在监听的 inspector：`stdio` 端点说明目标不是 Node（或
     * 运行贡献没声明端点）。给可读原因，不去连一个不存在的端口。
     */
    if (endpoint === undefined || endpoint.transport !== 'tcp' || !isTcpPort(endpoint.port)) {
      throw new Error(
        'Node debugging needs a TCP inspector endpoint (start the target with node --inspect-brk); ' +
          'the debug target did not declare one',
      )
    }
    return await connect({
      root: context.root,
      port: endpoint.port,
      ...(endpoint.host === undefined ? {} : { host: endpoint.host }),
    })
  }

  return {
    createBackend,
    inspect: inspectionOf,
    rememberRuntime: (root, runtime) => {
      const value = runtime.trim()
      if (value === '') return
      runtimes.set(rootKey(root), value)
    },
  }
}
