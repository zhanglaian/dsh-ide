/**
 * Vue 运行锚点（`want: 'vue'`）：`.vue` 文件 → `vue-dev` 配置。
 *
 * 关键断言：kind 必须是 `vue-dev`（浏览器调试目标）、cwd 是**项目目录**、
 * 端口从脚本 / vite 配置 / 默认值推导、包管理器按锁文件。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { materializeVueAnchor } from '../lib/run-anchor.js'
import { vueRunAnchors } from '../lib/anchors.js'
import { packageScriptAnchors } from '../../../base/dsh-ide-shared/lib/anchors.js'
import { RunAnchorDetectorRegistry } from '../../../base/dsh-ide-shared/lib/run-anchor.js'

/** 造一个临时项目。 */
async function project(files) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-vue-anchor-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content)
  }
  return root
}

/** 一次性跑完并在结束时删目录。 */
async function withProject(files, fn) {
  const root = await project(files)
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('`.vue` → vue-dev：命令取 package.json 的 dev 脚本，端口取 --port', async () => {
  await withProject(
    {
      'package.json': JSON.stringify({ scripts: { dev: 'vite --port 5199' } }),
      'src/App.vue': '<template><div /></template>',
    },
    async (root) => {
      const result = await materializeVueAnchor({ root, file: 'src/App.vue', want: 'vue', text: '', platform: 'darwin', now: 0 })
      assert.equal(result.ok, true)
      assert.equal(result.config.kind, 'vue-dev')
      assert.equal(result.config.cwd, '', '项目根就是工作区根')
      assert.deepEqual(result.config.run.argv, ['npm', 'run', 'dev'])
      assert.equal(result.config.port.expected, 5199)
      assert.equal(result.config.anchor.file, 'src/App.vue')
      assert.equal(result.config.origin, 'gutter')
    },
  )
})

test('端口：脚本没写时读 vite.config；都没有时 5173', async () => {
  await withProject(
    {
      'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
      'vite.config.ts': 'export default { server: { port: 5200 } }',
      'src/App.vue': '',
    },
    async (root) => {
      const result = await materializeVueAnchor({ root, file: 'src/App.vue', want: 'vue', text: '', platform: 'darwin', now: 0 })
      assert.equal(result.ok, true)
      assert.equal(result.config.port.expected, 5200)
    },
  )
  await withProject(
    { 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }), 'src/App.vue': '' },
    async (root) => {
      const result = await materializeVueAnchor({ root, file: 'src/App.vue', want: 'vue', text: '', platform: 'darwin', now: 0 })
      assert.equal(result.config.port.expected, 5173)
    },
  )
})

test('包管理器与 cwd：按锁文件与最近的 package.json', async () => {
  await withProject(
    {
      'pnpm-lock.yaml': '',
      'vue/package.json': JSON.stringify({ scripts: { serve: 'vite' } }),
      'vue/src/App.vue': '',
    },
    async (root) => {
      const result = await materializeVueAnchor({ root, file: 'vue/src/App.vue', want: 'vue', text: '', platform: 'linux', now: 0 })
      assert.equal(result.ok, true)
      assert.equal(result.config.cwd, 'vue')
      assert.deepEqual(result.config.run.argv, ['pnpm', 'run', 'serve'])
    },
  )
})

test('没有 package.json / 没有 dev 脚本 / 不是 .vue → 可读失败', async () => {
  await withProject({ 'src/App.vue': '' }, async (root) => {
    const result = await materializeVueAnchor({ root, file: 'src/App.vue', want: 'vue', text: '', platform: 'linux', now: 0 })
    assert.equal(result.ok, false)
    assert.match(result.reason, /no package\.json/u)
  })
  await withProject(
    { 'package.json': JSON.stringify({ scripts: { build: 'vite build' } }), 'src/App.vue': '' },
    async (root) => {
      const result = await materializeVueAnchor({ root, file: 'src/App.vue', want: 'vue', text: '', platform: 'linux', now: 0 })
      assert.equal(result.ok, false)
      assert.match(result.reason, /no package\.json/u, '没有 dev 脚本时同一句可读原因（不做假配置）')
    },
  )
  const notVue = await materializeVueAnchor({ root: '/w', file: 'src/main.ts', want: 'vue', text: '', platform: 'linux', now: 0 })
  assert.equal(notVue.ok, false)
})

test('package.json 的 dev/serve 脚本 → vue-dev（主入口；点哪条脚本就用哪条）', async () => {
  const text = JSON.stringify(
    { dependencies: { vue: '^3.5.0' }, scripts: { dev: 'vite', serve: 'vite --port 5200' } },
    null,
    2,
  )
  const result = await materializeVueAnchor({
    root: '/w',
    file: 'vue/package.json',
    want: 'vue',
    text,
    script: 'serve',
    platform: 'linux',
    now: 0,
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.kind, 'vue-dev')
  assert.equal(result.config.cwd, 'vue')
  assert.deepEqual(result.config.run.argv, ['npm', 'run', 'serve'])
  assert.equal(result.config.port.expected, 5200)
  assert.equal(result.config.anchor.file, 'vue/package.json')
  assert.equal(result.config.anchor.script, 'serve')
  assert.equal(result.config.anchor.line, 7, '锚点行 = package.json 里 serve 那一行（gutter 已配置图标用）')
})

test('package.json 没有 dev 脚本 → 可读失败（不造假配置）', async () => {
  const result = await materializeVueAnchor({
    root: '/w',
    file: 'package.json',
    want: 'vue',
    text: JSON.stringify({ scripts: { build: 'vite build' } }),
    platform: 'linux',
    now: 0,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no dev\/start\/serve script/u)
})

test('vueRunAnchors：只有 Vue 项目的 dev/serve/start/dev:* 脚本出 vue 锚点；其它脚本不抢', () => {
  const text = JSON.stringify(
    {
      dependencies: { vue: '^3.5.0' },
      scripts: { dev: 'vite', 'dev:web': 'vite --mode web', serve: 'vite', start: 'vite', build: 'vite build', preview: 'vite preview' },
    },
    null,
    2,
  )
  const marks = vueRunAnchors('vue/package.json', text)
  assert.deepEqual(
    marks.map((mark) => [mark.script, mark.kind, mark.label]),
    [
      ['dev', 'vue', "Vue 'dev'"],
      ['dev:web', 'vue', "Vue 'dev:web'"],
      ['serve', 'vue', "Vue 'serve'"],
      ['start', 'vue', "Vue 'start'"],
    ],
  )
  for (const mark of marks) {
    assert.equal(mark.primary, true)
    assert.equal(mark.line, text.split('\n').findIndex((line) => line.includes(`"${mark.script}"`)) + 1)
  }
  assert.deepEqual(vueRunAnchors('src/App.vue', '<template />'), [], '.vue 文件本身不出锚点')
  assert.deepEqual(
    vueRunAnchors('package.json', JSON.stringify({ dependencies: { vite: '^6' }, scripts: { dev: 'vite' } })),
    [],
    '只有 vite 依赖不是 Vue 项目，继续走 npm-script',
  )
})

test('Vue 锚点行号：gutter 扫描与 materialize 保存的 anchor.line 同源（scripts 块之外的同名 key 不再干扰）', async () => {
  const text = JSON.stringify(
    {
      name: 'dev',
      publishConfig: { dev: true },
      dependencies: { vue: '^3.5.0' },
      scripts: { dev: 'vite', build: 'vite build' },
    },
    null,
    2,
  )
  const expectedLine = text.split('\n').findIndex((line) => line === '    "dev": "vite",') + 1
  assert.equal(vueRunAnchors('package.json', text)[0]?.line, expectedLine)
  const result = await materializeVueAnchor({
    root: '/w',
    file: 'package.json',
    want: 'vue',
    script: 'dev',
    text,
    platform: 'linux',
    now: 0,
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.anchor?.line, expectedLine)
  assert.equal(result.config.anchor?.line, vueRunAnchors('package.json', text)[0]?.line)
})

test('与内置 npm-script detector 的真实组合：npm 先注册、Vue 后注册覆盖 dev 行，build/preview 保留', () => {
  const registry = new RunAnchorDetectorRegistry()
  registry.register({
    id: 'npm-script',
    detect: ({ file, text }) =>
      packageScriptAnchors(file, text).map((anchor) => ({
        line: anchor.line,
        kind: 'npm-script',
        script: anchor.script,
        label: anchor.label,
        primary: anchor.primary,
      })),
  })
  registry.register({ id: 'vue', detect: ({ file, text }) => vueRunAnchors(file, text) })
  const text = JSON.stringify(
    {
      dependencies: { vue: '^3.5.0' },
      scripts: { dev: 'vite', build: 'vite build', preview: 'vite preview' },
    },
    null,
    2,
  )
  const marks = registry.detect({ file: 'package.json', text })
  assert.deepEqual(
    marks.map((mark) => [mark.script, mark.kind]),
    [
      ['dev', 'vue'],
      ['build', 'npm-script'],
      ['preview', 'npm-script'],
    ],
  )
  assert.equal(marks.find((mark) => mark.script === 'dev')?.label, "Vue 'dev'")
})
