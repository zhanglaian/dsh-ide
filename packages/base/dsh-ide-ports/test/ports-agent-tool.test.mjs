/**
 * `ide_ports_list` 只读 Agent 工具注册与行为测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { registerPortTools, PORTS_TOOL_MAX_PORTS } = await import('../lib/agent-tool.js')

function capture(ctxExtra = {}) {
  const tools = []
  const ctx = {
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    ...ctxExtra,
  }
  return { tools, ctx }
}

test('registerPortTools registers one read-only, concurrency-safe tool', () => {
  const { tools, ctx } = capture()
  registerPortTools(ctx, () => undefined)
  assert.equal(tools.length, 1)
  const tool = tools[0]
  assert.equal(tool.name, 'ide_ports_list')
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.isConcurrencySafe({}), true)
  assert.equal(typeof tool.output.render, 'function')
  assert.match(tool.description, /read-only/i)
  assert.match(tool.description, /run_ports/i)
})

test('ide_ports_list returns a bounded verified-port snapshot', async () => {
  const ports = Array.from({ length: PORTS_TOOL_MAX_PORTS + 3 }, (_, index) => ({
    port: 3000 + index,
    host: '127.0.0.1',
    owner: 'run',
    label: `app-${String(index)}`,
    state: 'listening',
    source: 'command-line',
    verifiedAt: 1_700_000_000_000,
  }))
  const registry = {
    snapshot: () => ({
      schemaVersion: 1,
      instanceId: 'test',
      pid: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
      pluginVersion: '0.9.2',
      revision: 1,
      updatedAt: 1_700_000_000_000,
      state: 'ready',
      reason: null,
      capabilities: {
        terminalPid: 'official',
        terminalPidReason: null,
        outputScan: true,
        projectConfig: true,
        processAttribution: 'ready',
        processAttributionReason: null,
      },
      ports,
    }),
  }
  const { tools, ctx } = capture()
  registerPortTools(ctx, () => registry)
  const tool = tools[0]
  const value = await tool.execute({}, {})
  assert.equal(value.ok, true)
  assert.equal(value.state, 'ready')
  assert.equal(value.total, ports.length)
  assert.equal(value.truncated, true)
  assert.equal(value.ports.length, PORTS_TOOL_MAX_PORTS)
  assert.equal(value.ports[0].port, 3000)
  const rendered = tool.output.render({}, value).map((block) => block.text).join('\n')
  assert.match(rendered, /Port registry \(ready\)/)
  assert.match(rendered, /truncated/)
})

test('ide_ports_list returns a readable failure when the registry is unavailable', async () => {
  const { tools, ctx } = capture()
  registerPortTools(ctx, () => undefined)
  const value = await tools[0].execute({}, {})
  assert.equal(value.ok, false)
  assert.match(value.message, /disabled or not loaded/)
  const rendered = tools[0].output.render({}, value).map((block) => block.text).join('\n')
  assert.match(rendered, /disabled or not loaded/)
})

test('registerPortTools degrades quietly without a tools registrar', () => {
  assert.doesNotThrow(() => registerPortTools({}, () => undefined))
  assert.doesNotThrow(() => registerPortTools({ get: () => undefined }, () => undefined))
})
