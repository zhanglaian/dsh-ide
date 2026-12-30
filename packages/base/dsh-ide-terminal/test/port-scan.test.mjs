// 终端输出端口识别的纯逻辑回归（`node --test`）。
//
// 这些函数在客户端分块里跑，但全是纯字符串运算；放进 host 编译 + 这里测，
// 就能把「URL / 裸主机:端口 / 框架启动行 / ANSI 转义 / 误报」钉死在单测里。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createCommandLineTracker,
  createPortReporter,
  scanCommandLinePorts,
  scanPorts,
  stripAnsi,
} from '../lib/port-scan.js'

test('识别 http(s) URL 里的显式端口', () => {
  assert.deepEqual(
    scanPorts('  ➜  Local:   http://localhost:5173/').map((item) => item.port),
    [5173],
  )
  assert.deepEqual(
    scanPorts('Network: http://192.168.1.10:8080/').map((item) => item.port),
    [8080],
  )
  // 默认端口（没写出来）不认。
  assert.deepEqual(scanPorts('https://example.com/docs').map((item) => item.port), [])
})

test('识别裸主机:端口（localhost / 回环 / 任意地址 / IPv6）', () => {
  assert.deepEqual(scanPorts('server on localhost:3000').map((item) => item.port), [3000])
  assert.deepEqual(scanPorts('127.0.0.1:8080').map((item) => item.port), [8080])
  assert.deepEqual(scanPorts('[::1]:3000').map((item) => item.port), [3000])
  assert.deepEqual(scanPorts('0.0.0.0:8081').map((item) => item.port), [8081])
})

test('识别框架启动行', () => {
  assert.deepEqual(scanPorts('Tomcat started on port 8081 (http)').map((item) => item.port), [8081])
  assert.deepEqual(scanPorts('Netty started on ports: 9000').map((item) => item.port), [9000])
  assert.deepEqual(scanPorts('Jetty started on port 8082').map((item) => item.port), [8082])
  assert.deepEqual(scanPorts('Application is running on port 3000').map((item) => item.port), [3000])
  assert.deepEqual(scanPorts('Server started on port 7000').map((item) => item.port), [7000])
})

test('★ 识别真实 Spring Boot 3.x 的 port(s) 启动行', () => {
  const started =
    "2023-11-21T14:54:26.661+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port(s): 8080 (http) with context path ''"
  assert.deepEqual(scanPorts(started).map((item) => item.port), [8080])

  const initialized =
    '2023-11-21T14:54:26.078+08:00  INFO 32742 --- [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat initialized with port(s): 8080 (http)'
  assert.deepEqual(scanPorts(initialized).map((item) => item.port), [8080])

  // 随机端口占位 0 不能挡住 started 行的真实端口。
  const random =
    'Tomcat initialized with port(s): 0 (http)\nTomcat started on port(s): 53214 (http)'
  assert.deepEqual(scanPorts(random).map((item) => item.port), [53214])
})

test('★ ANSI 转义先剥掉再扫（颜色码会把地址切开）', () => {
  const colored = '\u001b[32mTomcat started on port 8081\u001b[0m'
  assert.equal(stripAnsi(colored), 'Tomcat started on port 8081')
  assert.deepEqual(scanPorts(colored).map((item) => item.port), [8081])
})

test('去重：一行里同一端口出现多次只报一条', () => {
  const candidates = scanPorts('Local: http://localhost:3000/ and localhost:3000')
  assert.deepEqual(candidates.map((item) => item.port), [3000])
  assert.equal(candidates.length, 1)
})

test('★ 单帧最多 5 个候选（防病态输出）', () => {
  const text = Array.from({ length: 20 }, (_, index) => `localhost:${3000 + index}`).join('\n')
  assert.equal(scanPorts(text).length, 5)
})

test('★ 单帧只扫尾部 8KB（启动地址通常在最后）', () => {
  const head = 'x'.repeat(9000)
  assert.deepEqual(scanPorts(`${head}\nLocal: http://localhost:4321/`).map((item) => item.port), [4321])
})

test('误报边界：非端口 / 非法范围一律不认', () => {
  assert.deepEqual(scanPorts('localhost:abc 127.0.0.1 127.0.0.1:0 127.0.0.1:70000').map((item) => item.port), [])
  assert.deepEqual(scanPorts('file:///tmp/a http://a/b').map((item) => item.port), [])
  assert.deepEqual(scanPorts(''), [])
})

test('证据行被截断（host 侧字段上限 200）', () => {
  const line = `${'a'.repeat(300)} localhost:3000`
  const candidate = scanPorts(line)[0]
  assert.ok(candidate.evidence.length <= 200)
})

test('跨行输出：每行独立扫，仍然按出现顺序', () => {
  const text = 'first line\nLocal: http://localhost:5173/\nTomcat started on port 8081\n'
  assert.deepEqual(scanPorts(text).map((item) => item.port), [5173, 8081])
})

test('输出候选带 terminal-output 来源；命令行候选带 command-line 来源', () => {
  assert.equal(scanPorts('localhost:3000')[0].source, 'terminal-output')
  assert.equal(scanCommandLinePorts('node server.js --port 3000')[0].source, 'command-line')
})

test('命令行：七种显式写法都认', () => {
  const lines = [
    'java -jar app.jar --port 8080',
    'java -jar app.jar --port=8081',
    'node server.js -p 8082',
    'app --addr :8083',
    'app --addr=:8084',
    'java -jar app.jar --server.port=8085',
    'java -Dserver.port=8086 -jar app.jar',
  ]
  assert.deepEqual(
    lines.map((line) => scanCommandLinePorts(line).map((item) => item.port)),
    [[8080], [8081], [8082], [8083], [8084], [8085], [8086]],
  )
})

test('命令行：多参数按出现顺序、同一端口只留一条', () => {
  assert.deepEqual(
    scanCommandLinePorts('java -Dserver.port=8081 -jar app.jar --port 9090 -p 9091').map((item) => item.port),
    [8081, 9090, 9091],
  )
  assert.deepEqual(scanCommandLinePorts('app --port 3000 --port=3000').map((item) => item.port), [3000])
})

test('命令行：无端口命令不猜默认值；非法值 / 越界值 / 普通数字丢弃', () => {
  assert.deepEqual(scanCommandLinePorts('mvn spring-boot:run'), [])
  assert.deepEqual(scanCommandLinePorts('vite'), [])
  assert.deepEqual(scanCommandLinePorts('java -jar app.jar 8080'), [])
  assert.deepEqual(scanCommandLinePorts('node server.js --port 8080x'), [])
  assert.deepEqual(scanCommandLinePorts('node server.js --port 1e3'), [])
  assert.deepEqual(scanCommandLinePorts('app --server.port=70000'), [])
  assert.deepEqual(scanCommandLinePorts('app -Dserver.port=0'), [])
  assert.deepEqual(scanCommandLinePorts(''), [])
})

test('★ 输入行：逐字符输入不提交，Enter 时只提交一次', () => {
  const submitted = []
  const tracker = createCommandLineTracker((line) => submitted.push(line))
  for (const char of 'java -Dserver.port=8080 -jar app.jar') tracker.push(char)
  assert.deepEqual(submitted, [], '敲字符时不能上报')
  tracker.push('\r')
  assert.deepEqual(submitted, ['java -Dserver.port=8080 -jar app.jar'])
})

test('输入行：退格 / Ctrl-C / 粘贴含多行', () => {
  const submitted = []
  const tracker = createCommandLineTracker((line) => submitted.push(line))
  tracker.push('node server.js --port 8081')
  tracker.push('\u007f')
  tracker.push('0')
  tracker.push('\r')
  tracker.push('oops')
  tracker.push('\u0003')
  tracker.push('\r')
  tracker.push('vite --port 5173\rnext --port 4173\r')
  assert.deepEqual(submitted, ['node server.js --port 8080', 'vite --port 5173', 'next --port 4173'])
})

test('★ 上报器：命令行候选走同一条防抖通道，来源 command-line', async () => {
  const posted = []
  const reporter = createPortReporter({
    debounceMs: 1,
    post: (candidate, target) => posted.push([candidate.port, candidate.source, target.terminalId]),
  })
  reporter.feedCommandLine('node server.js --port 5173', { terminalId: 'term-1' })
  assert.deepEqual(posted, [], '防抖窗口内不能立刻发')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(posted, [[5173, 'command-line', 'term-1']])
  reporter.dispose()
})

test('★ 上报器：命令行候选共用每秒 ≤5 的限速', async () => {
  const posted = []
  const reporter = createPortReporter({
    debounceMs: 1,
    post: (candidate) => posted.push(candidate.port),
  })
  for (let index = 0; index < 8; index += 1) {
    reporter.feedCommandLine(`app --port ${String(3001 + index)}`, { terminalId: 'term-1' })
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(posted, [3001, 3002, 3003, 3004, 3005])
  reporter.dispose()
})
