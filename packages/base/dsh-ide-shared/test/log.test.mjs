/**
 * 日志面单测：**这里错了，出问题时用户什么都看不到**。
 *
 * 真机上踩过一次：端口快照因为磁盘上是旧格式而整个打不开（客户端一个端口都转不了），
 * 而那条"不可用"的消息走的是 warn —— 一行都没打出来。原因是 cordis 的
 * `LoggerLevel` 编号是 ERROR=0 / INFO=1 / WARN=2 / DEBUG=3，而 exporter 的判定是
 * `if (threshold < level) continue`：阈值 1（info）判 `1 < 2`，**连 warn 一起丢掉**。
 * 一个数字表达不了"error + warn + info、但不要 debug"，所以阈值设成全收、自己筛。
 *
 * ⚠️ exporter 是**模块级只装一次**的（真机上它挂在根 fiber，不随插件卸载回收），
 * 而且它内部的级别筛选在安装那一刻就定死了。所以每个级别场景都用一个**全新的模块
 * 实例**（`import('…?tag')`），否则测的是"第一个装 exporter 的那个人"的级别。
 */
import assert from 'node:assert/strict'

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体（可以是 async）。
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

/** 把 console 的输出接过来看（exporter 就是这么落地的）。 */
const lines = []
const originalLog = console.log
const originalError = console.error
console.log = (line) => lines.push(String(line))
console.error = (line) => lines.push(String(line))

/**
 * 模拟 cordis 的投递：先过 exporter 的阈值，再交给它的 export。
 * @param exporter - 已注册的 exporter。
 * @param name - logger 名。
 * @param type - 级别名。
 * @param message - 正文。
 */
function deliver(exporter, name, type, message) {
  if (exporter === undefined) return
  const level = { error: 0, info: 1, warn: 2, debug: 3 }[type]
  const threshold = exporter.levels?.[name] ?? exporter.levels?.default ?? 1
  if (threshold < level) return
  exporter.export({ sn: 1, ts: Date.now(), name, type, level, args: [message] })
}

/**
 * 起一个隔离的日志面：全新模块实例 + 自己的 exporter。
 * @param tag - 模块缓存区分用的标签（每个场景一个）。
 * @param level - 生效的 logLevel。
 * @returns 日志面与一个"外部投递"口（模拟别的插件送消息进来）。
 */
async function surface(tag, level) {
  const mod = await import(`../lib/log.js?${tag}`)
  let exporter
  const factory = Object.assign(
    (name) => ({
      info: (message) => deliver(exporter, name, 'info', message),
      warn: (message) => deliver(exporter, name, 'warn', message),
      debug: (message) => deliver(exporter, name, 'debug', message),
    }),
    {
      exporter(registered) {
        exporter = registered
      },
    },
  )
  const log = mod.createDevtoolsLog({ logger: factory }, level)
  return { log, push: (name, type, message) => deliver(exporter, name, type, message) }
}

await check('info 级别：info 打得出来', async () => {
  const { log } = await surface('info', 'info')
  lines.length = 0
  log.info('装配事实')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /装配事实/)
})

await check('★ info 级别：warn 也必须打得出来（exporter 阈值曾经把它一起丢掉）', async () => {
  const { log } = await surface('warn', 'info')
  lines.length = 0
  log.warn('端口快照不可用')
  assert.equal(lines.length, 1, `warn 被丢了：${JSON.stringify(lines)}`)
  assert.match(lines[0], /端口快照不可用/)
})

await check('info 级别：debug 不输出（否则每秒一次的诊断会刷屏）', async () => {
  const { log } = await surface('quiet', 'info')
  lines.length = 0
  log.debug('逐调用诊断')
  assert.equal(lines.length, 0)
})

await check('debug 级别：debug 输出', async () => {
  const { log } = await surface('verbose', 'debug')
  lines.length = 0
  log.debug('逐调用诊断')
  assert.equal(lines.length, 1)
})

await check('silent 级别：什么都不输出，也不注册 exporter', async () => {
  const { log, push } = await surface('silent', 'silent')
  lines.length = 0
  log.info('装配事实')
  log.warn('降级')
  push('dsh-ide', 'warn', '外部投递')
  assert.equal(lines.length, 0)
})

await check('别的插件的消息不许混进来（exporter 是全局的）', async () => {
  const { push } = await surface('foreign', 'info')
  lines.length = 0
  push('shutup', 'warn', '别人的消息')
  assert.equal(lines.length, 0)
})

await check('logger 名固定，不随 fiber 变', async () => {
  const mod = await import('../lib/log.js?name')
  assert.equal(mod.LOGGER_NAME, 'dsh-ide')
})

console.log = originalLog
console.error = originalError
process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
