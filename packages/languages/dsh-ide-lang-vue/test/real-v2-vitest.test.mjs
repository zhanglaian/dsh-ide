/**
 * **真实 Vitest + Vue SFC 测试 provider 验收（env-gated）**。
 *
 * 真实链路：临时 Vue SFC + 组件测试项目（npm 安装 vitest / vue /
 * @vitejs/plugin-vue / @vue/test-utils / happy-dom）→ 真实 `LanguagePlatform`
 * （`createNodePorts` 提供 workspace + execution）→ `registerVueV2` → `RoleGateway`
 * → `vue#test` 的 discover / run：
 *
 * - discover 真实 `vitest list --json --staticParse --includeTaskLocation` 列出 SFC 组件测试（通过/失败
 *   文件各一个），执行 `uri` 收窄；
 * - run all 真实运行并解析 JSON 报告（组件挂载通过、故意失败、it.skip 跳过）；
 * - rerunFailed 语义：把失败项 id 作为 items 只重跑该项，`-t` 过滤生效；
 * - 单项（只跑一个通过用例）/ 文件（跑该文件全部）选择；
 * - 所有子进程都经注入的 ExecutionPort（测试 fixture 的 child_process 实现），
 *   默认 runner `node node_modules/vitest/vitest.mjs` 在本地 Vitest 4.1 上真实可用。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_VITEST=1`（必需）：未设置时整条用例 skip，不假报 PASS；
 * - `DSH_REAL_VITEST_INSTALL_TIMEOUT_MS`（可选）：npm install 超时，默认 300000；
 * - 本机没有 npm / npm install 失败（无网络）时 skip 并打印原因（不静默通过）。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_VITEST=1 node --test packages/languages/dsh-ide-lang-vue/test/real-v2-vitest.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ENABLED = process.env.DSH_REAL_VITEST === '1'
const TIMEOUT_MS = 60_000
const INSTALL_TIMEOUT_MS = Number(process.env.DSH_REAL_VITEST_INSTALL_TIMEOUT_MS ?? 300_000)
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
const { createNodePorts } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
const { createChildProcessExecutionPort } = await import(
  '../../../base/dsh-ide-languages/test/fixtures/execution-port.mjs'
)
const { registerVueV2 } = await import('../lib/v2/register.js')

const VITEST_CONFIG = `import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'happy-dom',
    include: ['tests/**/*.spec.ts'],
  },
})
`

const HELLO_VUE = `<script setup lang="ts">
defineProps<{ name: string }>()
</script>

<template>
  <span class="hello">Hello {{ name }}</span>
</template>
`

const HELLO_SPEC = `import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import Hello from '../src/Hello.vue'

describe('Hello.vue', () => {
  it('renders the name', () => {
    const wrapper = mount(Hello, { props: { name: 'Ada' } })
    expect(wrapper.text()).toContain('Hello Ada')
  })

  it('updates props', async () => {
    const wrapper = mount(Hello, { props: { name: 'Ada' } })
    await wrapper.setProps({ name: 'Grace' })
    expect(wrapper.text()).toContain('Hello Grace')
  })

  it.skip('skipped case', () => {
    expect(true).toBe(true)
  })
})
`

const FAIL_SPEC = `import { expect, it } from 'vitest'

it('intentionally fails', () => {
  expect(1 + 1).toBe(3)
})
`

function install(root) {
  const result = spawnSync(
    'npm',
    [
      'install',
      '--no-save',
      '--no-package-lock',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      'vitest@4',
      'vue@3',
      '@vitejs/plugin-vue',
      '@vue/test-utils',
      'happy-dom',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: INSTALL_TIMEOUT_MS,
      env: { ...process.env, CI: '1' },
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}${result.error === undefined ? '' : `\n${String(result.error)}`}`
  return { ok: result.status === 0, output: output.trim() }
}

test(
  '★ 真实 Vitest：Vue SFC 组件测试项目中 vue#test 真实发现 / 运行 / 失败重跑 / 单项 / 文件选择',
  { skip: ENABLED ? false : 'set DSH_REAL_VITEST=1 to run the real Vitest acceptance' },
  async (t) => {
    const npmVersion = spawnSync('npm', ['--version'], { encoding: 'utf8' })
    if (npmVersion.status !== 0) {
      t.skip('npm is not available in this environment')
      return
    }
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-real-vue-vitest-')))
    t.after(async () => {
      await rm(root, { recursive: true, force: true })
    })

    for (const [relative, text] of Object.entries({
      'package.json': JSON.stringify(
        { name: 'dsh-real-vue-vitest-fixture', private: true, type: 'module' },
        null,
        2,
      ),
      'vitest.config.ts': VITEST_CONFIG,
      'src/Hello.vue': HELLO_VUE,
      'tests/hello.spec.ts': HELLO_SPEC,
      'tests/fail.spec.ts': FAIL_SPEC,
    })) {
      const absolute = join(root, relative)
      await mkdir(dirname(absolute), { recursive: true })
      await writeFile(absolute, text)
    }

    const installed = install(root)
    if (!installed.ok) {
      t.skip(
        `could not install Vitest fixture dependencies with npm (environment has no usable registry access): ${installed.output.slice(-1_500)}`,
      )
      return
    }

    const execution = createChildProcessExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerVueV2(platform, { manifestRoot: PACKAGE_ROOT })
    t.after(() => {
      registration.dispose()
      platform.dispose()
    })
    const gateway = new RoleGateway(platform)
    const providerId = 'vue#test'
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'vue', capability: 'rerunFailed' }),
      [providerId],
    )

    // 1) 真实发现（真实 vitest list --json --staticParse --includeTaskLocation）。
    const discovered = await gateway.testDiscover({ root, languageId: 'vue' })
    assert.deepEqual(discovered.issues, [])
    const group = discovered.items.find((entry) => entry.providerId === providerId)
    assert.notEqual(group, undefined)
    const suites = new Map(group.items.map((item) => [item.id, item]))
    assert.deepEqual([...suites.keys()].sort(), ['tests/fail.spec.ts', 'tests/hello.spec.ts'])
    const helloSuite = suites.get('tests/hello.spec.ts')
    const failSuite = suites.get('tests/fail.spec.ts')
    assert.equal(helloSuite.kind, 'suite')
    assert.equal(helloSuite.uri, 'tests/hello.spec.ts')
    const helloChildren = helloSuite.children ?? []
    assert.deepEqual(
      helloChildren.map((child) => child.label).sort(),
      ['Hello.vue > renders the name', 'Hello.vue > updates props'],
    )
    assert.deepEqual(failSuite.children.map((child) => child.label), ['intentionally fails'])
    const rendersId = 'tests/hello.spec.ts::Hello.vue > renders the name'
    const failedId = 'tests/fail.spec.ts::intentionally fails'
    assert.ok(helloChildren.some((child) => child.id === rendersId))
    assert.equal(failSuite.children[0].id, failedId)
    for (const child of helloChildren) {
      assert.equal(child.uri, 'tests/hello.spec.ts')
      assert.equal(child.kind, 'test')
      assert.ok(child.range !== undefined, 'staticParse location should become a zero-width range')
      assert.ok(child.range.start.line >= 0)
    }
    const renders = helloChildren.find((child) => child.id === rendersId)
    assert.equal(renders.range.start.line, 5, 'Vitest location line is 1-based; LSP range is 0-based')
    assert.equal(renders.range.start.character, 2)
    const updates = helloChildren.find((child) => child.id === 'tests/hello.spec.ts::Hello.vue > updates props')
    assert.equal(updates.range.start.line, 10)
    t.diagnostic(
      `discovered suites: ${[...suites.keys()].join(', ')}; hello tests: ${helloChildren.map((child) => child.label).join(' | ')}`,
    )
    assert.equal(
      helloChildren.some((child) => child.label.includes('skipped')),
      false,
      'vitest list omits it.skip items (upstream behavior)',
    )

    // 2) 发现按 uri 收窄（位置过滤参数传到真实 Vitest）。
    const narrowed = await gateway.testDiscover({ root, languageId: 'vue', uri: 'tests/hello.spec.ts' })
    assert.deepEqual(narrowed.issues, [])
    assert.deepEqual(
      narrowed.items[0].items.map((item) => item.id),
      ['tests/hello.spec.ts'],
    )

    // 3) 真实运行全部：通过 / 故意失败 / 跳过 都要解析出来。
    const runAll = await gateway.testRun(providerId, { root, items: [] })
    assert.equal(runAll.providerId, providerId)
    assert.equal(runAll.result.status, 'failed')
    assert.equal(Object.hasOwn(runAll.result, 'failure'), false)
    const byId = new Map(runAll.result.results.map((result) => [result.id, result]))
    assert.equal(byId.get(rendersId)?.status, 'passed')
    assert.equal(byId.get('tests/hello.spec.ts::Hello.vue > updates props')?.status, 'passed')
    assert.equal(byId.get('tests/hello.spec.ts::Hello.vue > skipped case')?.status, 'skipped')
    const failedResult = byId.get(failedId)
    assert.equal(failedResult?.status, 'failed')
    assert.match(failedResult.message, /expected 2 to be 3/u)
    assert.equal(byId.get('tests/fail.spec.ts')?.status, undefined)
    t.diagnostic(
      `run all: ${runAll.result.results.map((result) => `${result.id}=${result.status}`).join('; ')}`,
    )

    // 4) rerunFailed 语义：失败 id 作为 items → 只跑该项。
    const rerun = await gateway.testRun(providerId, { root, items: [failedId] })
    assert.equal(rerun.result.status, 'failed')
    assert.deepEqual(
      rerun.result.results.map((result) => [result.id, result.status]),
      [[failedId, 'failed']],
    )
    assert.match(rerun.result.results[0].message, /expected 2 to be 3/u)

    // 5) 单项通过用例：只返回这一项（其余 -t 未选中的 skipped 项被过滤掉）。
    const single = await gateway.testRun(providerId, { root, items: [rendersId] })
    assert.equal(single.result.status, 'passed')
    assert.deepEqual(
      single.result.results.map((result) => [result.id, result.status]),
      [[rendersId, 'passed']],
    )
    assert.equal(single.result.results[0].durationMs !== undefined, true)

    // 6) 文件选择：跑该文件的全部用例（含真实报告里的 skipped 项）。
    const fileRun = await gateway.testRun(providerId, {
      root,
      items: ['tests/hello.spec.ts'],
    })
    assert.equal(fileRun.result.status, 'passed')
    assert.deepEqual(
      fileRun.result.results.map((result) => [result.id, result.status]).sort(),
      [
        ['tests/hello.spec.ts::Hello.vue > renders the name', 'passed'],
        ['tests/hello.spec.ts::Hello.vue > skipped case', 'skipped'],
        ['tests/hello.spec.ts::Hello.vue > updates props', 'passed'],
      ],
    )

    // 7) 真实子进程都由 ExecutionPort 的 exec 启动（默认本地 runner，未回退 npx）。
    assert.ok(execution.execs.length >= 6)
    for (const request of execution.execs) {
      assert.equal(request.providerId, providerId)
      assert.equal(request.cwd, root)
      assert.equal(request.command, 'node')
      assert.equal(request.args[0], 'node_modules/vitest/vitest.mjs')
    }
    t.diagnostic(`execution calls: ${execution.execs.length} (node node_modules/vitest/vitest.mjs)`)
  },
)
