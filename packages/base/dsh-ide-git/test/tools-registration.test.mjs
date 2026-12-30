/**
 * Git Agent 工具注册守卫。
 *
 * 和 runs 的同类测试一样：直接使用真实 `@deepseek-ai/dsh-tools` 的
 * `defineTool`，避免 schema 变化让工具在运行时静默消失。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { registerGitTools } = await import('../lib/tools/git.js')

test('registerGitTools registers all four git_* tools with real DSH defineTool', () => {
  const tools = []
  const ctx = {
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
  }
  registerGitTools(ctx, {})
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['git_commit', 'git_diff', 'git_stage', 'git_status'].sort(),
  )
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length)
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
})
