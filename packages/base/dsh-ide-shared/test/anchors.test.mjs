/**
 * 共享的 package.json 脚本锚点（通用、与语言无关）回归。
 *
 * 语言特有的锚点扫描已经迁到各自插件（Java/Python/TypeScript/Node/Vue）：
 * 这里只钉住基础包仍负责的那一份 —— `scripts` 的行号、脚本名、primary 规则。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { isPrimaryScript, lineAt, packageScriptAnchors } = await import('../lib/anchors.js')

/** 带缩进的 package.json（脚本 key 行号可预测）。 */
const PACKAGE_JSON = JSON.stringify(
  {
    name: 'shop',
    scripts: {
      dev: 'vite',
      build: 'vite build',
      'dev:web': 'vite --mode web',
      test: 'node --test',
      serve: 'vite preview',
    },
  },
  null,
  2,
)

test('packageScriptAnchors：每个字符串脚本一条，行号落在 scripts 块里的 key 行', () => {
  const anchors = packageScriptAnchors('package.json', PACKAGE_JSON)
  assert.deepEqual(
    anchors.map((anchor) => anchor.script),
    ['dev', 'build', 'dev:web', 'test', 'serve'],
  )
  for (const anchor of anchors) {
    const line = PACKAGE_JSON.split('\n').findIndex((text) => text.includes(`"${anchor.script}"`)) + 1
    assert.equal(anchor.line, line, `${anchor.script} 的行号应是 key 所在行`)
    assert.equal(anchor.label, `Run '${anchor.script}'`)
  }
})

test('isPrimaryScript / primary：dev、start、serve、watch、preview 及其前缀脚本是主脚本', () => {
  for (const name of ['dev', 'start', 'serve', 'watch', 'preview', 'dev:web', 'serve:api']) {
    assert.equal(isPrimaryScript(name), true, `${name} 应是主脚本`)
  }
  for (const name of ['build', 'test', 'release', 'build:prod']) {
    assert.equal(isPrimaryScript(name), false, `${name} 不是主脚本`)
  }
  const anchors = packageScriptAnchors('package.json', PACKAGE_JSON)
  const byScript = Object.fromEntries(anchors.map((anchor) => [anchor.script, anchor]))
  assert.equal(byScript.dev.primary, true)
  assert.equal(byScript['dev:web'].primary, true)
  assert.equal(byScript.serve.primary, true)
  assert.equal(byScript.build.primary, false)
  assert.equal(byScript.test.primary, false)
  assert.equal(byScript.test.label, "Run 'test'", '非主脚本也有锚点，只是 primary=false')
})

test('packageScriptAnchors：单行 package.json 退回 line 1；无关文件 / 无 scripts / JSON 未闭合都没有锚点', () => {
  assert.deepEqual(packageScriptAnchors('package.json', '{"scripts":{"dev":"vite"}}'), [
    { line: 1, script: 'dev', label: "Run 'dev'", primary: true },
  ])
  assert.deepEqual(packageScriptAnchors('src/main.py', 'print(1)'), [])
  assert.deepEqual(packageScriptAnchors('package.json', '{"name":"x"}'), [])
  assert.deepEqual(packageScriptAnchors('package.json', '{ "scripts": { "dev": "vite" '), [])
  assert.deepEqual(packageScriptAnchors('package.json', '[]'), [])
})

test('packageScriptAnchors：非字符串脚本值跳过；脚本名大小写逐字保留', () => {
  const text = JSON.stringify({ scripts: { Dev: 'vite', broken: null, num: 3, ok: 'node a.js' } }, null, 2)
  const anchors = packageScriptAnchors('package.json', text)
  assert.deepEqual(
    anchors.map((anchor) => anchor.script),
    ['Dev', 'ok'],
  )
  assert.equal(anchors[0].primary, false, 'Dev 与大写名称不同，不算主脚本')
})

test('lineAt：1-based，按 \\n 计数', () => {
  assert.equal(lineAt('abc', 0), 1)
  assert.equal(lineAt('abc\ndef', 4), 2)
  assert.equal(lineAt('abc\ndef\n', 8), 3)
})
