/**
 * Python 运行锚点：gutter 行号与 materialize 保存的 `anchor.line` 必须同源。
 *
 * 回归点：`if __name__ == '__main__':` 不在第 1 行时，旧实现 gutter 画在第 N 行、
 * Python 插件却写死 `line: 1`，配置好的绿标永远对不上。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { pythonRunAnchors } = await import('../lib/anchors.js')
const { materializePythonAnchor } = await import('../lib/run.js')

const SCRIPT = `import os

def helper():
    return 1

if __name__ == "__main__":
    print("hi")
`

test('pythonRunAnchors：有 __main__ guard 落在 guard 行，否则落在第 1 行', () => {
  assert.deepEqual(pythonRunAnchors('app/hello.py', SCRIPT), [
    { kind: 'python', line: 6, label: 'Run hello.py', primary: true },
  ])
  assert.deepEqual(pythonRunAnchors('app/lib.py', 'print(1)\n'), [
    { kind: 'python', line: 1, label: 'Run lib.py', primary: true },
  ])
  assert.deepEqual(pythonRunAnchors('app/lib.pyi', SCRIPT), [], '.pyi 类型桩不出运行锚点')
})

test('materializePythonAnchor：保存的 anchor.line 与 gutter 扫描同源（第 6 行）', () => {
  const result = materializePythonAnchor({
    root: '/w',
    file: 'app/hello.py',
    want: 'python',
    text: SCRIPT,
    platform: 'linux',
    now: 0,
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.anchor?.line, 6)
})
