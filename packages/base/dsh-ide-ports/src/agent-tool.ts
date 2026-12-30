/**
 * 端口注册表的只读 Agent 工具（Batch 2）。
 *
 * 只暴露全局已验证端口快照；不负责某个 run 的端口子集（那由 `run_ports` 负责）。
 * 数据来源是同一个 `PortsRegistry`：人看到的端口表与 AI 看到的是同一份事实。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import type { PortsRegistry } from './registry.js'
import type { RegistryPort } from './types.js'

/** 单次最多返回的端口条数（输出有界）。 */
export const PORTS_TOOL_MAX_PORTS = 100

interface ToolRegistrar {
  register(tool: ToolDefinition): unknown
}

function isToolRegistrar(value: unknown): value is ToolRegistrar {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { register?: unknown }).register === 'function'
  )
}

function resolveTools(ctx: Context): ToolRegistrar | undefined {
  const reader = ctx as unknown as { get?: (name: string) => unknown; tools?: unknown }
  if (typeof reader.get === 'function') {
    let viaGet: unknown
    try {
      viaGet = reader.get('tools')
    } catch {
      viaGet = undefined
    }
    if (isToolRegistrar(viaGet)) return viaGet
  }
  let direct: unknown
  try {
    direct = reader.tools
  } catch {
    direct = undefined
  }
  return isToolRegistrar(direct) ? direct : undefined
}

/** 工具返回值的形状。 */
export interface PortsToolValue {
  readonly ok: boolean
  readonly state?: string
  readonly reason?: string
  readonly total?: number
  readonly truncated?: boolean
  readonly ports?: JsonValue
  readonly message?: string
}

function renderPorts(value: PortsToolValue): string {
  if (!value.ok) return value.message ?? 'Port registry is unavailable.'
  const ports = Array.isArray(value.ports) ? (value.ports as unknown as readonly RegistryPort[]) : []
  const lines = [
    `Port registry (${value.state ?? 'unknown'}): ${String(value.total ?? ports.length)} verified port(s).`,
  ]
  if (typeof value.reason === 'string' && value.reason !== '') lines.push(`Reason: ${value.reason}`)
  for (const port of ports.slice(0, 20)) {
    const extras = [
      port.label === '' ? undefined : port.label,
      port.runId === undefined ? undefined : `run=${port.runId}`,
      port.terminalId === undefined ? undefined : `terminal=${port.terminalId}`,
    ].filter((item): item is string => item !== undefined)
    lines.push(
      `- :${String(port.port)} ${port.host} (${port.owner}, ${port.state}, ${port.source})` +
        (extras.length === 0 ? '' : ` — ${extras.join(', ')}`),
    )
  }
  if (ports.length > 20) lines.push(`... ${String(ports.length - 20)} more port(s) not shown.`)
  if (value.truncated === true) lines.push(`... truncated; only the first ${String(PORTS_TOOL_MAX_PORTS)} ports are included in this tool result.`)
  return lines.join('\n')
}

/**
 * 注册 `ide_ports_list` 只读工具。读取时再取 registry，天然跟随插件重载/禁用。
 * @param ctx - 当前插件作用域（需能拿到 tools）。
 * @param registryOf - 实时取得端口注册表；缺失时工具返回可读错误。
 */
export function registerPortTools(ctx: Context, registryOf: () => PortsRegistry | undefined): void {
  const tools = resolveTools(ctx)
  if (tools === undefined) return
  tools.register(
    defineTool({
      name: 'ide_ports_list',
      description:
        'List the ports currently verified by the DSH IDE port registry for this DSH host.' +
        'Read-only and bounded. This is the global registry (runs, terminals and project config), not tied to one workspace;' +
        ' use run_ports when you only need the ports of one managed run.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            state: { type: 'string' },
            reason: { type: 'string' },
            total: { type: 'integer' },
            truncated: { type: 'boolean' },
            ports: { type: 'json' },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: renderPorts(value) }],
      },
      isConcurrencySafe: () => true,
      async execute() {
        const registry = registryOf()
        if (registry === undefined) {
          return {
            ok: false,
            message: 'The IDE port registry is disabled or not loaded, so no verified ports are available.',
          }
        }
        const snapshot = registry.snapshot()
        const all = snapshot.ports
        const visible = all.slice(0, PORTS_TOOL_MAX_PORTS)
        return {
          ok: true,
          state: snapshot.state,
          ...(snapshot.reason === null ? {} : { reason: snapshot.reason }),
          total: all.length,
          truncated: all.length > visible.length,
          ports: visible as unknown as JsonValue,
        }
      },
    }),
  )
}
