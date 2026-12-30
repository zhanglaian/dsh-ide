/**
 * 平台 argv 适配单测：Windows 上 `mvn` / `mvn.cmd` / `npm` 这类命令**不能**
 * 直接 `CreateProcess`。真机上 Maven 工具窗就是这么坏的：
 * `spawn mvn ENOENT`（见 ruoyi-vue-pro 的 Dependencies 面板）。
 */
import assert from 'node:assert/strict'

const { windowsCommandArgv } = await import('../lib/subprocess.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

check('★ Windows：mvn 这类非 .exe 命令包进 cmd.exe（否则 ENOENT）', () => {
  const argv = windowsCommandArgv(['mvn', '-v'], 'win32')
  const comspec = process.env.ComSpec ?? 'cmd.exe'
  assert.deepEqual(argv, [comspec, '/d', '/s', '/c', 'mvn', '-v'])
})

check('★ Windows：mvnw.cmd 也走 cmd（Node 直接 spawn .cmd 会抛 EINVAL）', () => {
  const argv = windowsCommandArgv(['mvnw.cmd', '-pl', 'yudao-server', 'spring-boot:run'], 'win32')
  assert.deepEqual(argv.slice(4), ['mvnw.cmd', '-pl', 'yudao-server', 'spring-boot:run'])
})

check('Windows：真可执行文件（.exe）保持原样，不包 cmd', () => {
  assert.deepEqual(windowsCommandArgv(['C:\\jdk\\bin\\java.exe', '-version'], 'win32'), [
    'C:\\jdk\\bin\\java.exe',
    '-version',
  ])
})

check('POSIX：原样返回（且是一份拷贝）', () => {
  const source = ['./mvnw', 'clean']
  const argv = windowsCommandArgv(source, 'linux')
  assert.deepEqual(argv, source)
  assert.notEqual(argv, source)
})

check('空 argv 不产生垃圾', () => {
  assert.deepEqual(windowsCommandArgv([], 'win32'), [])
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
