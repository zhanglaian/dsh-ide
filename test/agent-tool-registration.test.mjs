/**
 * 根级 IDE Agent 工具注册守卫。
 *
 * 用真实 DSH `ToolsService` + native registry 装载所有已交付的 IDE 工具（走真实
 * `defineTool` 与工具注册表），断言：
 *   - 每个注册函数不抛错（value schema 全部合法）；
 *   - 工具经真实注册表后对 Agent 可见，名称跨包唯一、齐全
 *     （39 个：14 runs/dev/config + 2 toolchain + 4 git + 1 knowledge + 7 language + 5 build + 4 tests + 1 debug + 1 ports）。
 *
 * 以后新增工具时，必须同步扩展 EXPECTED_NAMES，并在对应包补注册测试；
 * 这是“工具在会话中可见”的最低保障，不替代真实 DSH Web 会话验收。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'

const { registerRunTools } = await import('../packages/base/dsh-ide-runs/lib/tools/runs.js')
const { registerDevTools } = await import('../packages/base/dsh-ide-runs/lib/tools/dev.js')
const { registerLaunchTools } = await import('../packages/base/dsh-ide-runs/lib/tools/launch.js')
const { registerToolchainTools } = await import('../packages/base/dsh-ide-runs/lib/tools/toolchain.js')
const { registerGitTools } = await import('../packages/base/dsh-ide-git/lib/tools/git.js')
const { registerKnowledgeTools } = await import('../packages/base/dsh-ide-languages/lib/host/knowledge-tool.js')
const { registerLanguageTools } = await import('../packages/base/dsh-ide-languages/lib/host/language-tools.js')
const { registerBuildTools } = await import('../packages/base/dsh-ide-languages/lib/host/build-tools.js')
const { registerTestTools } = await import('../packages/base/dsh-ide-runs/lib/tools/tests.js')
const { registerDebugTools } = await import('../packages/base/dsh-ide-runs/lib/tools/debug.js')
const { registerPortTools } = await import('../packages/base/dsh-ide-ports/lib/agent-tool.js')

const EXPECTED_NAMES = [
  'dev_reload',
  'dev_attach',
  'dev_detach',
  'dev_start',
  'dev_status',
  'dev_stop',
  'git_commit',
  'git_diff',
  'git_stage',
  'git_status',
  'ide_build_cancel',
  'ide_build_classpath',
  'ide_build_compile',
  'ide_build_modules',
  'ide_build_status',
  'ide_code_actions',
  'ide_debug_state',
  'ide_definition',
  'ide_diagnostics',
  'ide_document_symbols',
  'ide_language_service_action',
  'ide_language_services',
  'ide_ports_list',
  'ide_references',
  'ide_test_cancel',
  'ide_test_result',
  'ide_test_run',
  'ide_tests_list',
  'ide_toolchain_configure',
  'ide_toolchain_status',
  'language_knowledge_query',
  'run_config_add',
  'run_config_list',
  'run_config_update',
  'run_list',
  'run_logs',
  'run_ports',
  'run_start',
  'run_stop',
]

test('every built-in IDE Agent tool registers through the real DSH ToolsService', async () => {
  const ctx = new Context()
  try {
    ctx.provide('systemPrompt', {
      tools() {
        return () => {}
      },
      section() {
        return () => {}
      },
      getSectionOrder() {
        return 0
      },
    })
    await ctx.plugin(ToolsService)
    await ctx.plugin(nativeRegistry)
    await ctx.plugin({
      name: 'ide-agent-tools-registration',
      inject: ['tools'],
      apply(scope) {
        registerRunTools(scope, {})
        registerDevTools(scope, {})
        registerLaunchTools(scope, {})
        registerToolchainTools(scope, {})
        registerGitTools(scope, {})
        registerKnowledgeTools(scope, {})
        registerLanguageTools(scope, {
          languageOf: () => undefined,
          requestFeature: async () => ({ ok: false, feature: '', failure: { domain: 'feature', code: 'unsupported', message: 'not called' } }),
          diagnostics: async () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
          listServers: () => ({ ok: false, message: 'not called' }),
          serverLogs: () => ({ ok: false, message: 'not called' }),
          serverAction: async () => ({ ok: false, message: 'not called' }),
        })
        registerBuildTools(scope, {
          modules: async () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
          classpath: async () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
          compile: async () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
          compileStatus: () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
          compileCancel: () => ({ ok: false, failure: { code: 'unsupported', message: 'not called' } }),
        })
        registerTestTools(scope, {})
        registerDebugTools(scope, {})
        registerPortTools(scope, () => undefined)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tools = ctx.tools.getAll()
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [...EXPECTED_NAMES].sort(),
    )
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length)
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
  } finally {
    if (typeof ctx.dispose === 'function') await ctx.dispose()
  }
})
