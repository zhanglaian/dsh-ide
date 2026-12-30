/**
 * 真实 DSH `CommandRuntime` + `SkillRegistry` 注册/分发回归：
 * - `/ide` 出现在命令目录、可执行、输出走 UI 文本；
 * - 命令生命周期只写 `command/run` / `command/done`，不调用 Agent 的模型入口，
 *   不产生任何模型消息；
 * - `devtoolsLanguageAgent` 缺失时返回可读错误；
 * - 卸载后命令与 Skill 都被回收；没有宿主命令/技能服务时插件也能加载。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as ideAgent from '../lib/index.js'

/**
 * 挂真实命令/技能服务 + 可选假服务。
 * @param options - 假服务。
 * @returns Cordis 上下文。
 */
async function mountHost({ service, workingDirectory } = {}) {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SkillRegistry)
  if (service !== undefined) ctx.provide('devtoolsLanguageAgent', service)
  if (workingDirectory !== undefined) ctx.provide('workingDirectory', workingDirectory)
  return ctx
}

test('real CommandRuntime registers and executes /ide without creating model messages', async () => {
  const listInputs = []
  const service = {
    listServers(input) {
      listInputs.push(input)
      return {
        ok: true,
        servers: [
          {
            providerId: 'java:jdtls',
            state: 'ready',
            healthy: true,
            languageId: 'java',
            pid: 7,
          },
        ],
      }
    },
    async diagnostics() {
      return { ok: false, failure: { code: 'UNUSED', message: 'not used in this test' } }
    },
    serverLogs() {
      return { ok: true, providerId: 'java:jdtls', lines: [] }
    },
    async serverAction() {
      return { ok: true }
    },
  }
  const ctx = await mountHost({
    service,
    workingDirectory: { ensure: async () => '/workspace/ensured' },
  })
  const fiber = ctx.plugin(ideAgent)
  await fiber

  const events = []
  const modelCalls = []
  const agent = {
    session: {
      header: { id: 'session-real', cwd: '/workspace/fallback' },
      append(type, data) {
        events.push({ type, data })
        return { type, data }
      },
    },
    steer(...args) {
      modelCalls.push(['steer', args])
    },
    submit(...args) {
      modelCalls.push(['submit', args])
    },
    send(...args) {
      modelCalls.push(['send', args])
    },
  }

  const descriptor = ctx.commands.list(agent).find((item) => item.name === 'ide')
  assert.ok(descriptor, '/ide is not discoverable')
  assert.equal(descriptor.description, ideAgent.IDE_COMMAND_DESCRIPTION)
  assert.equal(descriptor.input?.hint, ideAgent.IDE_COMMAND_HINT)

  const execution = await ctx.commands.execute(
    agent,
    '/ide status',
    [],
    new AbortController().signal,
  )
  assert.equal(execution?.result.kind, 'success')
  assert.match(execution.result.text, /Workspace root: \/workspace\/ensured/)
  assert.match(execution.result.text, /java:jdtls/)
  assert.deepEqual(listInputs, [{ root: '/workspace/ensured', sessionId: 'session-real' }])
  assert.deepEqual(events.map((event) => event.type), ['command/run', 'command/done'])
  assert.equal(events[0].data.name, 'ide')
  assert.equal(events[1].data.kind, 'success')
  assert.deepEqual(modelCalls, [])

  await fiber.dispose()
  assert.equal(ctx.commands.find(agent, 'ide'), undefined)
  assert.equal(
    (await ctx.skills.list()).some((skill) => skill.name === ideAgent.IDE_SKILL_NAME),
    false,
  )
})

test('real CommandRuntime returns a readable error when devtoolsLanguageAgent is missing', async () => {
  const ctx = await mountHost()
  const fiber = ctx.plugin(ideAgent)
  await fiber

  const events = []
  const modelCalls = []
  const agent = {
    session: {
      header: { id: 'session-missing', cwd: '/workspace/project' },
      append(type, data) {
        events.push(type)
        return { type, data }
      },
    },
    steer(...args) {
      modelCalls.push(args)
    },
  }
  const execution = await ctx.commands.execute(
    agent,
    '/ide lsp status',
    [],
    new AbortController().signal,
  )
  assert.equal(execution?.result.kind, 'error')
  assert.equal(execution.result.text, ideAgent.IDE_SERVICE_MISSING_MESSAGE)
  assert.deepEqual(events, ['command/run', 'command/done'])
  assert.deepEqual(modelCalls, [])
  await fiber.dispose()
})

test('the plugin loads without commands/skills services and unmounts cleanly', async () => {
  const ctx = new Context()
  const fiber = ctx.plugin(ideAgent)
  await fiber
  await fiber.dispose()
})
