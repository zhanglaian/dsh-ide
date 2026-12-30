/**
 * `dsh-ide-ports` — 端口注册表组件包（**纯宿主包**，没有客户端半）。
 *
 * 独立成包（不再并进 `dsh-ide-runs`）的理由是职责干净：
 * 注册表只回答"远端有哪些端口、怎么验证、什么时候变化"，与"启动管理"无关；
 * 它自己挂三条裸路由、自己维护内存状态，runs 只需要在 run 变化时叫一声。
 *
 * ## 装配的四件事
 *
 * 1. **注册表本体** + 2s 存活复验（TCP 实测才入表）；
 * 2. **三条路由**（`GET /__dsh_remote/ports`、SSE `/events`、`POST /report`）——
 *    拿不到 `ctx.webServer` 时能力标 `web-server-unavailable`，其余功能照常；
 * 3. **P2 终端上下文侦测**（官方 pid 列表优先，其次包 `spawnTerminal` ——
 *    只用来拿 `{pid, cwd}` + 侦测"起了新命令"，**不反查进程端口**）；
 * 4. **run 面板桥接**：runs 包通过 {@link reportRunRecords} 把活着的 run 记录送进来。
 *
 * ## 跨包单例桥
 *
 * runs 不能反向依赖本包的服务实例（两边都是 loader 行，加载顺序没有保证），
 * 所以用一个模块级单例：`apply()` 时把装配句柄挂上，`reportRunRecords()` 直接调；
 * **插件没加载时就是 no-op**（返回 undefined / 丢弃）。这也是契约里"服务不存在
 * 时 no-op"的落点。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { Config, type PortsConfig } from './config.js'
import { registerPortsRoutes } from './routes.js'
import { PortsRegistry, type RunLike } from './registry.js'
import type { WebServerLike } from './fence.js'
import { startTerminalPidDetection } from './terminal-pid.js'
import { registerPortTools } from './agent-tool.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-ports'

/**
 * 静态依赖：`webServer` 与 `subprocess` 都**不**写成硬 inject ——
 * 旧 dsh / 精简安装可能没有，缺了只降级能力位，不该让整个插件不加载。
 * 这个包不依赖 typert（没有 Remote 服务，只有裸 HTTP 路由）。
 */
export const inject: string[] = []

export { Config }
export type { PortsConfig }

/** 装配后的句柄。 */
export interface PortsModuleHandle {
  readonly registry: PortsRegistry
  /** 同步一轮 run 候选（`reportRunRecords` 也会调）。 */
  syncRuns(records: readonly RunLike[]): void
  /** 卸载（还原 P2 包裹、停掉轮询）。 */
  stop(): void
}

/** 当前活跃实例（跨包单例桥；未加载时为 undefined）。 */
let active: PortsModuleHandle | undefined

/**
 * run 面板桥接入口（给 `@zhangzhian/dsh-ide-runs` 用）。
 *
 * runs 在 `RunRegistry.onChange` 时调用它；本包没加载时是 **no-op**。
 * 传进来的是"活着的 run 记录"，同步逻辑见 {@link PortsRegistry.syncRuns}。
 *
 * @param records - 当前活着的 run 记录。
 */
export function reportRunRecords(records: readonly RunLike[]): void {
  active?.syncRuns(records)
}

/**
 * 启动端口注册表模块（`apply()` 内部调用；单测也可直接装配）。
 *
 * @param ctx - 宿主上下文（需要 `webServer` / `subprocess`，缺席时自动降级）。
 * @param options - 日志。
 * @returns 句柄。
 */
export function startPortsModule(
  ctx: Context,
  options: { readonly log: { debug(message: string): void } },
): PortsModuleHandle {
  const registry = new PortsRegistry({ log: options.log })

  ctx.effect(
    () => {
      registry.start()
      return () => {
        registry.stop()
      }
    },
    'dsh-devtools-ports: liveness',
  )

  // 路由：`webServer` 是**可选**依赖（旧 dsh / 精简安装可能没有）。用动态 inject，
  // 所以插件本身照常加载，只是能力位标成 degraded。
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.get('webServer') as WebServerLike | undefined
    if (webServer === undefined) {
      registry.setWebServerAvailable(false)
      return () => undefined
    }
    registry.setWebServerAvailable(true)
    return registerPortsRoutes(webServer, { registry, log: options.log })
  })

  // 终端上下文（P2）：内部自己决定走官方源还是 wrapped；失败只影响能力位。
  ctx.effect(
    () => {
      const detection = startTerminalPidDetection(ctx, { registry, log: options.log })
      return () => {
        detection.stop()
      }
    },
    'dsh-devtools-ports: terminal context detection',
  )

  return {
    registry,
    syncRuns: (records) => {
      void registry.syncRuns(records)
    },
    stop: () => {
      registry.stop()
    },
  }
}

/**
 * 挂载 host 半（cordis 插件入口）。
 *
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export function apply(ctx: Context, config: PortsConfig): void {
  const log = createDevtoolsLog(ctx, config.logLevel)
  if (!config.enabled) {
    log.info('loaded (enabled=false) —— 注册表路由与终端侦测都不挂')
    return
  }
  let moduleHandle: PortsModuleHandle | undefined
  ctx.effect(() => {
    const handle = startPortsModule(ctx, { log })
    moduleHandle = handle
    active = handle
    return () => {
      if (active === handle) active = undefined
      if (moduleHandle === handle) moduleHandle = undefined
      handle.stop()
    }
  }, 'dsh-devtools-ports: registry module')
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      registerPortTools(scope, () => moduleHandle?.registry)
    })
  }
  log.info(`loaded (logLevel=${config.logLevel}): registry + routes(/__dsh_remote/ports) + terminal context`)
}

export { PortsRegistry, verifyListeningPort, readPluginVersion } from './registry.js'
export type { PortVerifier, PortsRegistryOptions, RunLike } from './registry.js'
export { registerPortsRoutes, parseReport, frame, PORTS_PATH, PORTS_EVENTS_PATH, PORTS_REPORT_PATH } from './routes.js'
export type { PortsRouteOptions } from './routes.js'
export { isTrustedRequest, gate, hostnameOf } from './fence.js'
export type { WebServerLike, WebRouteLike } from './fence.js'
export { startTerminalPidDetection, wrapTerminalSpawn, probeOfficialLister, terminalLabel } from './terminal-pid.js'
export type {
  TerminalDetectionHandle,
  TerminalDetectionOptions,
  TerminalHandleLike,
  TerminalRuntimeLike,
  WrapTerminalResult,
} from './terminal-pid.js'
export {
  detectCwdPorts,
  parseCommandLinePorts,
  parseDotEnvPort,
  parsePackageJsonScriptPorts,
  parsePropertiesServerPort,
  parseYamlServerPort,
  tailLabel,
} from './config-detect.js'
export type { ConfigPortHint } from './config-detect.js'
export { attributeListeningPorts, parseLsofListeners, parseProcessTable } from './attribution.js'
export type {
  AttributionInput,
  CollectedPort,
  KnownRoot,
  ListenerRow,
  ParsedLsof,
  ParsedProcessTable,
  ProcessRow,
} from './attribution.js'
export {
  COLLECT_TIMEOUT_MS,
  POSIX_COLLECT_INTERVAL_MS,
  collectListeningPorts,
  createPosixPortCollector,
} from './collector.js'
export { createPortCollector } from './platform.js'
export {
  WINDOWS_COLLECT_INTERVAL_MS,
  WINDOWS_COLLECT_TIMEOUT_MS,
  collectWindowsListeningPorts,
  createWindowsPortCollector,
  parseCimProcessTable,
  parseNetstatListeners,
  parseWmicProcessTable,
} from './windows.js'
export type { ParsedNetstat } from './windows.js'
export type {
  CollectedOutputLike,
  CollectionSpawnHandle,
  CollectionSpawnSpec,
  CollectionSubprocess,
  PortCollectionResult,
  PortCollector,
  PortCollectorOptions,
  RunCollectionOptions,
} from './collector.js'
export type * from './types.js'
