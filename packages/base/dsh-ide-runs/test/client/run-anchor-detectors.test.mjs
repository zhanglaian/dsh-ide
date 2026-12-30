/**
 * runs 客户端的运行锚点 detector 注册表 + `devtoolsRun.anchors` 汇总。
 *
 * 这是“图标在哪儿由插件决定”的接缝：内置 npm-script detector 只认 package.json；
 * 语言/框架插件客户端注册自己的 detector；后注册同线覆盖（Vue 覆盖 dev 脚本行）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const remote = await import('../../.scratch/client/client/remote.js')
const { runAnchorDetectors } = await import('../../.scratch/client/client/run-anchor-detectors.js')
const { runEditorApi } = await import('../../.scratch/client/client/run-editor-api.js')

const PACKAGE_JSON = JSON.stringify(
  { dependencies: { vue: '^3.5.0' }, scripts: { dev: 'vite', build: 'vite build' } },
  null,
  2,
)

test('内置 npm-script detector：package.json 每个字符串脚本一条；非 package.json 为空', () => {
  const marks = runAnchorDetectors.detect({ file: 'app/package.json', text: PACKAGE_JSON })
  assert.deepEqual(
    marks.map((mark) => [mark.script, mark.kind, mark.primary, mark.line]),
    [
      ['dev', 'npm-script', true, 6],
      ['build', 'npm-script', false, 7],
    ],
  )
  assert.deepEqual(runAnchorDetectors.detect({ file: 'src/main.py', text: PACKAGE_JSON }), [])
})

test('插件 detector 注册后由 devtoolsRun.anchors 汇总；同 line 覆盖内置 npm，注销后恢复', () => {
  const dispose = runAnchorDetectors.register({
    id: 'test-vue-like',
    detect: ({ file }) =>
      file === 'package.json'
        ? [{ line: 6, kind: 'vue', script: 'dev', label: "Vue 'dev'", primary: true }]
        : [],
  })
  const withPlugin = runEditorApi.anchors('s1', 'package.json', PACKAGE_JSON)
  assert.equal(withPlugin.find((mark) => mark.script === 'dev')?.kind, 'vue')
  assert.equal(withPlugin.find((mark) => mark.script === 'build')?.kind, 'npm-script', '其它脚本行保留内置项')

  dispose()
  const withoutPlugin = runEditorApi.anchors('s1', 'package.json', PACKAGE_JSON)
  assert.equal(withoutPlugin.find((mark) => mark.script === 'dev')?.kind, 'npm-script')
  assert.equal(runEditorApi.anchors('s1', 'src/lib.ts', '').length, 0, '没有插件 detector 时基础包不猜语言')
})

test('subscribe：detector 注册 / 注销也会通知（已挂载 gutter 要重画）', async () => {
  remote.installRunsClient({
    runs: {
      live() {
        return {
          async *[Symbol.asyncIterator]() {},
          dispose() {},
        }
      },
    },
  })
  const calls = []
  const offSubscribe = runEditorApi.subscribe('s-anchors', () => calls.push('changed'))
  const dispose = runAnchorDetectors.register({ id: 'notify-test', detect: () => [] })
  dispose()
  assert.deepEqual(calls, ['changed', 'changed'])
  offSubscribe()
  remote.installRunsClient(undefined)
})
