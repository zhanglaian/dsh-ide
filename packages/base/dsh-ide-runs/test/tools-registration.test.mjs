/**
 * 运行类 Agent 工具注册守卫。
 *
 * 为什么需要这层：`registerRunTools` / `registerDevTools` / `registerLaunchTools` /
 * `registerToolchainTools` 都在同一个 `ctx.inject(['runs', 'tools'])` 回调里注册。一旦某个 `defineTool`
 * 的 schema 不被 DSH value schema DSL 接受，抛错会让整个 scope 的注册回滚——
 * 模型侧看到的是整组工具消失，而不是一条可读的配置错误。这里直接走真实
 * `@deepseek-ai/dsh-tools` 的 `defineTool`，保证 schema 在注册时就暴露问题。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { registerRunTools } = await import('../lib/tools/runs.js')
const { registerDevTools } = await import('../lib/tools/dev.js')
const { registerLaunchTools } = await import('../lib/tools/launch.js')
const { registerToolchainTools } = await import('../lib/tools/toolchain.js')

function captureTools() {
  const tools = []
  const ctx = {
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
  }
  return { tools, ctx }
}

function assertToolShape(tools) {
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string')
    assert.notEqual(tool.name, '')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
}

test('registerRunTools registers all run_* tools with real DSH defineTool', () => {
  const { tools, ctx } = captureTools()
  registerRunTools(ctx, {})
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['run_list', 'run_logs', 'run_ports', 'run_start', 'run_stop'].sort(),
  )
  assertToolShape(tools)
})

test('registerDevTools registers all dev_* tools with real DSH defineTool', () => {
  const { tools, ctx } = captureTools()
  registerDevTools(ctx, {})
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['dev_attach', 'dev_detach', 'dev_reload', 'dev_start', 'dev_status', 'dev_stop'].sort(),
  )
  assertToolShape(tools)
})

test('registerLaunchTools registers all three run_config_* tools with real DSH defineTool', () => {
  const { tools, ctx } = captureTools()
  registerLaunchTools(ctx, {})
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['run_config_add', 'run_config_list', 'run_config_update'].sort(),
  )
  assertToolShape(tools)
})

test('registerToolchainTools registers the readonly status and R1 configure tools with real DSH defineTool', () => {
  const { tools, ctx } = captureTools()
  registerToolchainTools(ctx, {})
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['ide_toolchain_configure', 'ide_toolchain_status'].sort(),
  )
  assertToolShape(tools)
  const status = tools.find((tool) => tool.name === 'ide_toolchain_status')
  const configure = tools.find((tool) => tool.name === 'ide_toolchain_configure')
  assert.equal(status.isConcurrencySafe({}), true, 'status is read-only and concurrency safe')
  assert.equal(configure.isConcurrencySafe, undefined, 'configure is a mutation and must not claim concurrency safety')
})

test('the four runs registrations produce 16 unique tools', () => {
  const { tools, ctx } = captureTools()
  registerRunTools(ctx, {})
  registerDevTools(ctx, {})
  registerLaunchTools(ctx, {})
  registerToolchainTools(ctx, {})
  assert.equal(tools.length, 16)
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length)
  assertToolShape(tools)
})
