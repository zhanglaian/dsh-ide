/**
 * 编辑器测试 gutter 的客户端测试：标记构建、状态文案、跨 bundle 桥与接线。
 *
 * 不造 EditorView（仓库测试无 jsdom 布局）；真实点击 / 运行由 DSH 真机 GUI 验收。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const { testMarksOf, testMarkTitle } = await import('../../.scratch/client/client/editor/test-gutter.js')
const testApi = await import('../../.scratch/client/client/editor/test-api.js')

const readSource = (relative) =>
  readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n')

function mark(overrides = {}) {
  return {
    id: 'typescript#test\u0000src/a.test.ts#test:a',
    line: 2,
    label: 'adds',
    providerId: 'typescript#test',
    itemIds: ['src/a.test.ts#test:a'],
    itemCount: 1,
    status: 'idle',
    ...overrides,
  }
}

test('testMarksOf：按行画标记、越界与重复行跳过；空文件 / 空标记安全', () => {
  const doc = 'line1\nline2\nline3\n'
  const rangeSet = testMarksOf(doc, [mark(), mark({ line: 3, id: 'other' }), mark({ line: 99, id: 'out' })])
  assert.equal(rangeSet.size, 2, '越界行不画')
  assert.equal(testMarksOf(doc, []).size, 0)
  assert.equal(testMarksOf('', [mark()]).size, 0)
  const sameLine = testMarksOf(doc, [mark({ id: 'a' }), mark({ id: 'b' })])
  assert.equal(sameLine.size, 1, '同一行只保留一个标记')
})

test('testMarkTitle：按状态给出可读 tooltip；失败带原因；运行中提供取消提示', () => {
  assert.match(testMarkTitle(mark()), /运行测试 adds/u)
  assert.match(testMarkTitle(mark({ status: 'running' })), /正在运行测试 adds/u)
  assert.match(testMarkTitle(mark({ status: 'running' })), /取消运行/u)
  assert.doesNotMatch(testMarkTitle(mark({ status: 'running', cancelling: true })), /取消运行/u)
  assert.match(testMarkTitle(mark({ status: 'passed', durationMs: 12 })), /测试通过 adds/u)
  assert.match(testMarkTitle(mark({ status: 'failed', message: 'expected 1', durationMs: 9 })), /测试失败 adds/u)
  assert.match(testMarkTitle(mark({ status: 'failed', message: 'expected 1' })), /expected 1/u)
  assert.match(
    testMarkTitle(mark({ status: 'failed', outputTail: 'AssertionError: expected 1' })),
    /AssertionError: expected 1/u,
  )
  assert.match(testMarkTitle(mark({ status: 'skipped' })), /测试已跳过 adds/u)
  assert.match(testMarkTitle(mark({ status: 'cancelled' })), /测试已取消 adds/u)
})

test('test-api 桥：安装 / 读取 / 订阅 / 卸载', () => {
  const fake = {
    marks: () => [],
    refresh: () => undefined,
    run: async () => ({ status: 'passed' }),
    cancel: () => undefined,
    subscribe: () => () => undefined,
  }
  const seen = []
  const unsubscribe = testApi.subscribeEditorTestApi(() => seen.push(testApi.getEditorTestApi()))
  testApi.setEditorTestApi(fake)
  assert.equal(testApi.getEditorTestApi(), fake)
  testApi.setEditorTestApi(undefined)
  assert.equal(testApi.getEditorTestApi(), undefined)
  assert.deepEqual(seen, [fake, undefined])
  unsubscribe()
})

test('接线：FileViewer 传递 test 服务，CodeEditor 安装并热切换 test 舱位', () => {
  const fileViewer = readSource('../../src/client/view/FileViewer.tsx')
  assert.match(fileViewer, /import \{ useEditorTestApi \}/u)
  assert.match(fileViewer, /testApi = useEditorTestApi\(\)/u)
  assert.match(fileViewer, /testApi\.refresh\(target\.sessionId, target\.path, true\)/u)
  assert.match(fileViewer, /test=\{\s*testApi === undefined/u)
  assert.match(fileViewer, /save: actions\.save/u)

  const editor = readSource('../../src/client/editor/CodeEditor.tsx')
  assert.match(editor, /import \{ testGutterExtensions \} from '\.\/test-gutter\.js'/u)
  assert.match(editor, /test: new Compartment\(\)/u)
  assert.match(editor, /compartments\.current\.test\.of\(testFor\(props\)\)/u)
  assert.match(editor, /compartments\.current\.test\.reconfigure\(testFor\(props\)\)/u)
  assert.match(editor, /function testFor\(props: CodeEditorProps\): Extension/u)
  assert.match(editor, /testGutterExtensions\(/u)

  const index = readSource('../../src/client/index.tsx')
  assert.match(index, /scoped\.inject\(\['devtoolsTest'\]/u)
  assert.match(index, /setEditorTestApi\(api\)/u)
})

test('gutter 样式：测试列可收起、状态色只用主题令牌', () => {
  const styles = readSource('../../src/client/styles.ts')
  assert.match(styles, /\.dsh-files-test-gutter:not\(:has\(\.dsh-files-test-mark\)\) \{\s*width: 0;/u)
  for (const status of ['idle', 'running', 'passed', 'failed', 'skipped', 'cancelled']) {
    assert.match(styles, new RegExp(`data-test-status='${status}'`, 'u'), `缺 ${status} 状态样式`)
  }
  assert.match(styles, /\.dsh-files-test-mark\[data-test-status='passed'\] \{\s*color: var\(--dsw-alias-state-success-primary\);/u)
  assert.match(styles, /\.dsh-files-test-mark\[data-test-status='failed'\] \{\s*color: var\(--dsw-alias-state-error-primary\);/u)
  assert.match(styles, /\.dsh-files-test-gutter \{\s*width: 14px;/u)
  // 不硬编码颜色（与仓库皮肤契约一致）。
  const start = styles.indexOf('.dsh-files-test-gutter')
  const end = styles.indexOf('/*\n * 运行 gutter 菜单', start)
  assert.ok(start >= 0 && end > start)
  assert.doesNotMatch(styles.slice(start, end), /#[0-9a-fA-F]{3,8}\b/u)
})
