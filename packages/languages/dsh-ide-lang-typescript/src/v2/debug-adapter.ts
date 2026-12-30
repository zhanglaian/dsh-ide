/**
 * TypeScript / JavaScript 的 v2 Node 调试适配器（W5 / ADR-0036）。
 *
 * 实现不重写：复用 v1 `runtime-node` 的 `NodeDebugRuntime.createBackend`
 * （CDP 后端）与 `NODE_DEBUG_CAPABILITIES` 的能力事实。本文件只把 v2
 * `DebugScenario` 映射回 v1 `DebugAdapterResolveContext`：
 *
 * - `root` ← `ProviderCallContext.root`；
 * - `cwd` ← `scenario.target.cwd ?? scenario.request.cwd`；
 * - `mode` ← `scenario.request.kind`（launch / attach）；
 * - `endpoint` ← **只从场景里显式携带的 inspector 事实推导**（`request.args` 的
 *   `--inspect*` / `--inspect-port*`，或 `request.env.NODE_OPTIONS` 里的同类开关）。
 *   v1 的 `NodeDebugRuntime.createBackend` 只连一个已在监听的 TCP inspector
 *   （它不会启动 / 发现目标）；v2 `DebugTarget` 没有独立的端点字段，所以没有
 *   可推导事实时**返回 undefined（不可用）**，不猜端口、不连错目标。
 *   `--inspect` / `--inspect-brk` 不带值时按 Node 文档的默认端口 9229；
 *   显式端口非法 / 为 0（随机端口）时同样不可用。
 * - `log` ← `ctx.log('debug', message)`；
 * - `platform` ← `process.platform`。
 *
 * 能力与 manifest 一致：真实 CDP 后端已支持 `attach` / `conditionalBreakpoints` /
 * `hitCondition` / `logPoints` / `evaluate`；launch / setVariable / 热替换等仍未实现，
 * 不声明。
 */
import type {
  DebugAdapterProvider,
  DebugScenario,
  ProviderCallContext,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  DebugAdapterResolveContext,
  DebugEndpoint,
} from '../contracts.js'
import {
  createNodeDebugRuntime,
  type NodeDebugRuntime,
} from '@zhangzhian/dsh-ide-runtime-node'
import { typescriptProviderDescriptor } from './manifest.js'

/** v2 调试适配器的 canonical provider id（manifest 本地 key：`node-debugger`）。 */
export const TYPESCRIPT_NODE_DEBUG_PROVIDER_ID = 'typescript#node-debugger'

/** 这个适配器诚实支持的语言（v1 注册只登记了 javascript；v2 manifest 按 W5 票面声明两者）。 */
const NODE_DEBUG_LANGUAGES: readonly string[] = Object.freeze(['javascript', 'typescript'])

/** 显式 inspector 端口参数（`--inspect=…` / `--inspect-port=…`）。 */
const INSPECTOR_FLAG =
  /^--(?:inspect|inspect-brk|inspect-wait|debug|debug-brk)(?:=|$)/u
/** 只管端口的参数（值在 `=` 之后或下一个 token）。 */
const INSPECTOR_PORT_FLAG = /^--(?:inspect-port|debug-port)(?:=|$)/u

/** 解析结果（`port` 必填；`host` 省略 = 回环默认）。 */
interface HostPort {
  readonly host?: string
  readonly port: number
}

/** 通配监听地址（连接方走回环）：`0.0.0.0` / `*` / `::`。 */
function isWildcardHost(host: string): boolean {
  const normalized = host.trim().replace(/^\[/u, '').replace(/\]$/u, '')
  return normalized === '0.0.0.0' || normalized === '*' || normalized === '::' || normalized === ''
}

/**
 * 解析 `[host:]port`（支持 `[::1]:9229`）；端口必须是 1..65535 的整数。
 *
 * @param raw - 开关值。
 * @returns host/port；非法或端口为 0（随机端口不可知）时 undefined。
 */
export function parseInspectorHostPort(raw: string): HostPort | undefined {
  const value = raw.trim()
  if (value === '') return undefined
  let host: string | undefined
  let portText: string
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close === -1) return undefined
    host = value.slice(1, close)
    const rest = value.slice(close + 1)
    if (!rest.startsWith(':')) return undefined
    portText = rest.slice(1)
  } else {
    const colon = value.lastIndexOf(':')
    if (colon === -1) portText = value
    else {
      host = value.slice(0, colon)
      portText = value.slice(colon + 1)
    }
  }
  if (!/^\d+$/u.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  const normalizedHost =
    host === undefined || isWildcardHost(host) ? undefined : host.trim().replace(/^\[/u, '').replace(/\]$/u, '')
  return { ...(normalizedHost === undefined ? {} : { host: normalizedHost }), port }
}

/** 把 `NODE_OPTIONS` 值的开关切出来（引号包裹的简单处理；不改写其余参数）。 */
function nodeOptionTokens(value: string): readonly string[] {
  const tokens: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu
  for (const match of value.matchAll(pattern)) {
    const token = match[1] ?? match[2] ?? match[3]
    if (token !== undefined && token !== '') tokens.push(token)
  }
  return tokens
}

/**
 * 从调试场景显式携带的 inspector 事实推导 TCP 端点。
 *
 * 无 inspector 开关 → undefined；开关带非法 / 0 端口 → undefined（不猜）。
 * 只有开关、没有端口时按 Node 默认端口 9229。
 *
 * @param scenario - v2 调试场景。
 * @returns TCP 端点（`host` 省略 = 默认回环）或 undefined。
 */
export function nodeInspectorEndpointOf(scenario: DebugScenario): DebugEndpoint | undefined {
  const tokens: string[] = [...(scenario.request.args ?? [])]
  const nodeOptions = scenario.request.env?.['NODE_OPTIONS']
  if (nodeOptions !== undefined && nodeOptions.trim() !== '') {
    tokens.push(...nodeOptionTokens(nodeOptions))
  }
  let inspector = false
  let invalid = false
  let port: number | undefined
  let host: string | undefined
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    const eq = token.indexOf('=')
    const name = eq === -1 ? token : token.slice(0, eq)
    const inline = eq === -1 ? undefined : token.slice(eq + 1)
    if (INSPECTOR_FLAG.test(token)) {
      inspector = true
      if (inline !== undefined) {
        const parsed = parseInspectorHostPort(inline)
        if (parsed === undefined) invalid = true
        else {
          port = parsed.port
          host = parsed.host
        }
      }
      continue
    }
    if (INSPECTOR_PORT_FLAG.test(name)) {
      inspector = true
      let value = inline
      if (value === undefined) {
        value = tokens[index + 1]
        index += 1
      }
      if (value === undefined || value.startsWith('--')) {
        invalid = true
        continue
      }
      const parsed = parseInspectorHostPort(value)
      if (parsed === undefined) invalid = true
      else {
        port = parsed.port
        host = parsed.host
      }
    }
  }
  if (!inspector || invalid) return undefined
  const resolvedPort = port ?? 9229
  return { transport: 'tcp', port: resolvedPort, ...(host === undefined ? {} : { host }) }
}

/**
 * v2 `DebugScenario` + `ProviderCallContext` → v1 `DebugAdapterResolveContext`。
 *
 * @param scenario - 调试场景。
 * @param ctx - provider 调用上下文（root / log / 取消信号）。
 * @returns 可交给 v1 Node 调试运行时 `createBackend` 的上下文。
 */
export function nodeDebugResolveContextOf(
  scenario: DebugScenario,
  ctx: ProviderCallContext,
): DebugAdapterResolveContext {
  const endpoint = nodeInspectorEndpointOf(scenario)
  const cwd = scenario.target.cwd ?? scenario.request.cwd
  return {
    root: ctx.root,
    ...(cwd === undefined ? {} : { cwd }),
    platform: process.platform,
    mode: scenario.request.kind,
    ...(endpoint === undefined ? {} : { endpoint }),
    log: (message) => ctx.log('debug', message),
  }
}

/**
 * 造 TypeScript / JavaScript 的 v2 Node 调试适配器（`typescript#node-debugger`）。
 *
 * @param runtime - v1 `NodeDebugRuntime`（默认新建；测试可注入假 runtime，避免真实 CDP）。
 * @returns v2 `DebugAdapterProvider`（只实现 `createBackend`，targetKinds `['process']`）。
 * @throws manifest 未声明 / 角色不符时抛（接线错误）。
 */
export function createTypeScriptDebugAdapterProvider(
  runtime?: NodeDebugRuntime,
): DebugAdapterProvider {
  const debugRuntime = runtime ?? createNodeDebugRuntime()
  const descriptor = typescriptProviderDescriptor('node-debugger')
  if (descriptor.role !== 'debug-adapter' || !('targetKinds' in descriptor)) {
    throw new Error('typescript manifest provider "node-debugger" is not a debug-adapter with targetKinds')
  }
  const debugDescriptor = descriptor as DebugAdapterProvider
  return {
    ...debugDescriptor,
    targetKinds: [...debugDescriptor.targetKinds],
    async createBackend(scenario: DebugScenario, ctx: ProviderCallContext) {
      if (!NODE_DEBUG_LANGUAGES.includes(scenario.languageId)) {
        ctx.log(
          'warn',
          `the Node debug adapter does not support language "${scenario.languageId}"`,
        )
        return undefined
      }
      if (scenario.targetKind !== 'process' || scenario.target.kind !== 'process') {
        ctx.log(
          'warn',
          `the Node debug adapter only debugs process targets; scenario "${scenario.id}" targets "${scenario.targetKind}"`,
        )
        return undefined
      }
      const context = nodeDebugResolveContextOf(scenario, ctx)
      if (context.endpoint === undefined) {
        ctx.log(
          'warn',
          `Node debugging needs a TCP inspector endpoint; scenario "${scenario.id}" carried no ` +
            '--inspect / --inspect-brk port in request.args or NODE_OPTIONS',
        )
        return undefined
      }
      return await debugRuntime.createBackend(context)
    },
  }
}
