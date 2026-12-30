/**
 * 配置 / 命令行端口识别的单测（原本在 `ports-proc.test.mjs` 里的配置部分）。
 *
 * 端口发现不再走 `/proc` 后，这条链路变成"静默服务"的主力来源之一：
 * - Java：`application.{yml,yaml,properties}` 的 `server.port`；
 * - Node：`.env` 的 `PORT`、`package.json` scripts 里的 `--port`；
 * - 命令行：`--port/-p/--addr :N`（客户端把命令行上报成 `command-line` 来源）。
 *
 * 全部喂**构造的文本/临时目录**，不依赖真实机器。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lib = '../lib/'
const {
  parseYamlServerPort,
  parsePropertiesServerPort,
  parseDotEnvPort,
  parseCommandLinePorts,
  parsePackageJsonScriptPorts,
  detectCwdPorts,
  tailLabel,
} = await import(`${lib}config-detect.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

process.stdout.write('\n── 配置文件端口 ──\n')

await check('YAML：server: 块 + 缩进 port', () => {
  assert.equal(parseYamlServerPort('server:\n  port: 8080\nspring:\n  x: 1\n'), 8080)
  assert.equal(parseYamlServerPort('spring:\n  server:\n    port: 1\n'), undefined)
  assert.equal(parseYamlServerPort('server:\n  port: 8080 # comment\n'), 8080)
})

await check('YAML：server.port 内联写法', () => {
  assert.equal(parseYamlServerPort('server.port: 9090\n'), 9090)
})

await check('properties / .env', () => {
  assert.equal(parsePropertiesServerPort('server.port=8081\n'), 8081)
  assert.equal(parsePropertiesServerPort('server.port:8082\n'), 8082)
  assert.equal(parseDotEnvPort('PORT=3000\n'), 3000)
  assert.equal(parseDotEnvPort('export PORT="3001"\n'), 3001)
  assert.equal(parseDotEnvPort('NODE_ENV=dev\n'), undefined)
})

process.stdout.write('\n── 命令行 / package.json scripts ──\n')

await check('命令行：--port / --port= / -p / --addr :N', () => {
  assert.deepEqual(parseCommandLinePorts(['node', 'server.js', '--port', '3000']), [3000])
  assert.deepEqual(parseCommandLinePorts(['node', 'server.js', '--port=3001']), [3001])
  assert.deepEqual(parseCommandLinePorts(['node', 'x', '-p', '8080']), [8080])
  assert.deepEqual(parseCommandLinePorts(['app', '--addr', ':9000']), [9000])
  assert.deepEqual(parseCommandLinePorts(['app', '--addr=:9001']), [9001])
  assert.deepEqual(parseCommandLinePorts(['java', '-jar', 'app.jar']), [])
  assert.deepEqual(parseCommandLinePorts(['--port', '0']), [])
})

await check('命令行：--server.port=N / -Dserver.port=N', () => {
  assert.deepEqual(parseCommandLinePorts(['java', '-jar', 'app.jar', '--server.port=8080']), [8080])
  assert.deepEqual(parseCommandLinePorts(['java', '-Dserver.port=8081', '-jar', 'app.jar']), [8081])
})

await check('命令行：多参数按出现顺序去重', () => {
  assert.deepEqual(
    parseCommandLinePorts([
      'java',
      '-Dserver.port=8081',
      '-jar',
      'app.jar',
      '--port',
      '9090',
      '-p',
      '9091',
      '--addr',
      ':9092',
      '--addr=:9093',
    ]),
    [8081, 9090, 9091, 9092, 9093],
  )
  assert.deepEqual(parseCommandLinePorts(['node', 'x', '--port', '3000', '--port=3000']), [3000])
})

await check('命令行：非端口数字 / 越界值 / 无端口命令一律丢弃', () => {
  assert.deepEqual(parseCommandLinePorts(['java', '-Dserver.port=abc', '-jar', 'app.jar']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '--server.port=70000']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '--port', '8080x']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '--port', '1e3']), [])
  assert.deepEqual(parseCommandLinePorts(['node', 'server.js', '8080']), [])
  assert.deepEqual(parseCommandLinePorts(['mvn', 'spring-boot:run']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '--port']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '-Dserver.port=0']), [])
  assert.deepEqual(parseCommandLinePorts(['app', '-Dserver.port=12.5']), [])
})

await check('package.json scripts：--port / --port= 都能认', () => {
  assert.deepEqual(
    parsePackageJsonScriptPorts(
      JSON.stringify({ scripts: { dev: 'vite --port 5173', start: 'next start --port=3000', test: 'vitest' } }),
    ),
    [
      { name: 'dev', port: 5173 },
      { name: 'start', port: 3000 },
    ],
  )
  assert.deepEqual(parsePackageJsonScriptPorts('not json'), [])
  assert.deepEqual(parsePackageJsonScriptPorts('{"scripts":null}'), [])
})

await check('tailLabel / cwd 尾名', () => {
  assert.equal(tailLabel('/work/web-shop'), 'web-shop')
  assert.equal(tailLabel('C:\\work\\web-shop\\'), 'web-shop')
  assert.equal(tailLabel('/'), '')
})

process.stdout.write('\n── detectCwdPorts ──\n')

await check('application.yml + .env 都读', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cwd-'))
  try {
    await mkdir(join(root, 'src', 'main', 'resources'), { recursive: true })
    await writeFile(join(root, 'src', 'main', 'resources', 'application.yml'), 'server:\n  port: 8081\n')
    await writeFile(join(root, '.env'), 'PORT=3000\n')
    const hints = await detectCwdPorts(root)
    assert.deepEqual(
      hints.map((hint) => [hint.port, hint.source]),
      [
        [8081, 'project-config'],
        [3000, 'project-config'],
      ],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ package.json scripts（Node 项目、无 .env）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cwd-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite --port 5173' } }))
    const hints = await detectCwdPorts(root)
    assert.deepEqual(
      hints.map((hint) => [hint.port, hint.evidence]),
      [[5173, 'package.json: scripts.dev']],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('cwd 里什么都没有 → 空数组（不猜框架默认端口）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cwd-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
    assert.deepEqual(await detectCwdPorts(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
