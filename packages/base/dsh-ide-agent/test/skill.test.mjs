/**
 * 内嵌 Skill 单测：真实 DSH `SkillRegistry` 下的注册、目录发现、加载、卸载回收，
 * 以及与内置 Skill 名称不冲突。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as ideAgent from '../lib/index.js'

/**
 * 挂一个真实 SkillRegistry。
 * @returns Cordis 上下文。
 */
async function mountSkills() {
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  return ctx
}

test('ide-workflow registers through the real SkillRegistry and is listable and loadable', async () => {
  const ctx = await mountSkills()
  const fiber = ctx.plugin(ideAgent)
  await fiber

  const summary = (await ctx.skills.list()).find((skill) => skill.name === ideAgent.IDE_SKILL_NAME)
  assert.ok(summary, 'ide-workflow missing from skill catalog')
  assert.equal(summary.description, ideAgent.IDE_SKILL_DESCRIPTION)
  assert.equal(summary.source, 'runtime')
  assert.equal(summary.provider, 'dsh-ide-agent')
  assert.deepEqual(summary.invocation, { modelInvocable: true, userInvocable: true })

  const loaded = await ctx.skills.get(ideAgent.IDE_SKILL_NAME)
  assert.ok(loaded, 'ide-workflow could not be loaded')
  assert.equal(loaded.description, ideAgent.IDE_SKILL_DESCRIPTION)
  assert.equal(loaded.content, ideAgent.IDE_SKILL_CONTENT)
  assert.equal(loaded.source, 'runtime')
  assert.equal(loaded.provider, 'dsh-ide-agent')

  await fiber.dispose()
})

test('ide-workflow content covers Batch 1–3 capabilities, workflow, service ops, root rules, bounds, errors, and safety', () => {
  const content = ideAgent.IDE_SKILL_CONTENT
  for (const needle of [
    'ide_diagnostics',
    'ide_definition',
    'ide_references',
    'ide_document_symbols',
    'ide_code_actions',
    'ide_language_services',
    'ide_language_service_action',
    'ide_build_modules',
    'ide_build_classpath',
    'ide_build_compile',
    'ide_build_status',
    'ide_build_cancel',
    'ide_tests_list',
    'ide_test_run',
    'ide_test_result',
    'ide_test_cancel',
    'ide_debug_state',
    'ide_ports_list',
    'ide_toolchain_status',
    'ide_toolchain_configure',
    'run_config_list',
    'run_config_add',
    'run_config_update',
    'run_start',
    'run_stop',
    'dev_attach',
    'dev_detach',
    'autoHotReload',
    '热更新',
    'configId',
    '/ide problems [path]',
    '/ide lsp logs <providerId> [lines]',
    '/ide lsp restart <providerId>',
    '/ide lsp stop <providerId>',
    'workingDirectory.ensure',
    'session.header.cwd',
    'truncated',
    '宿主审批',
    'Batch 1–3',
    'editor.inlineAssist',
    'Follow Agent',
    'Inline Assistant',
    '尚未提供',
    '不要调用不存在的工具名',
  ]) {
    assert.ok(content.includes(needle), `ide-workflow content must mention ${needle}`)
  }
  assert.match(content, /## 什么时候用/)
  assert.match(content, /## 推荐流程/)
  assert.match(content, /## 语言服务状态、日志与重启/)
  assert.match(content, /## 路径与工作区根/)
  assert.match(content, /## 输出是有界的/)
  assert.match(content, /## 错误处理与边界/)
  assert.match(content, /## 编辑器里的 AI/)
  assert.match(content, /## 启动项目与工具链/)
})

test('disposing the plugin removes only its own skill and allows a clean remount', async () => {
  const ctx = await mountSkills()
  ctx.skills.register({
    name: 'neighbor-skill',
    description: 'neighbor skill for teardown isolation',
    source: 'runtime',
    content: 'neighbor body',
  })
  const fiber = ctx.plugin(ideAgent)
  await fiber

  let names = (await ctx.skills.list()).map((skill) => skill.name)
  assert.ok(names.includes(ideAgent.IDE_SKILL_NAME))
  assert.ok(names.includes('neighbor-skill'))

  await fiber.dispose()
  names = (await ctx.skills.list()).map((skill) => skill.name)
  assert.equal(names.includes(ideAgent.IDE_SKILL_NAME), false)
  assert.ok(names.includes('neighbor-skill'))
  assert.equal(await ctx.skills.get(ideAgent.IDE_SKILL_NAME), undefined)

  const again = ctx.plugin(ideAgent)
  await again
  assert.ok((await ctx.skills.list()).some((skill) => skill.name === ideAgent.IDE_SKILL_NAME))
  await again.dispose()
})

test('ide-workflow does not collide with any skill bundled in the installed DSH packages', () => {
  const root = fileURLToPath(new URL('../../../../node_modules/@deepseek-ai/', import.meta.url))
  if (!existsSync(root)) return
  const names = new Set()
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    for (const bucket of ['assets', 'skills']) {
      const dir = join(root, entry.name, bucket)
      if (existsSync(dir)) collectSkillNames(dir, names)
    }
  }
  assert.equal(names.has(ideAgent.IDE_SKILL_NAME), false, `bundled DSH skills already use "${ideAgent.IDE_SKILL_NAME}"`)
})

/**
 * 递归收集目录下 SKILL.md 的 name（优先 frontmatter，回退目录名）。
 * @param dir - 目录。
 * @param names - 收集结果。
 * @param depth - 当前深度（限深）。
 */
function collectSkillNames(dir, names, depth = 0) {
  if (depth > 5) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSkillNames(child, names, depth + 1)
      continue
    }
    if (entry.name !== 'SKILL.md') continue
    const text = readFileSync(child, 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)
    const match = frontmatter === null ? null : /^name:\s*(.+)$/mu.exec(frontmatter[1])
    const name = match === null ? basename(dirname(child)) : match[1].trim().replace(/^['"]|['"]$/gu, '')
    names.add(name)
  }
}
