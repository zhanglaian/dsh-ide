// 子进程输出编码（ADR-0016）的回归。
//
// 用户症状："maven 输出到工作台的日志有些是乱码的，这种日志输出以后都不要出现"。
// 根因不是客户端显示，而是 JVM 在中文 Windows 上按 GBK 往管道里写，宿主按 UTF-8
// 解码 —— 解错之后字节信息就没了，客户端无法还原。所以必须从源头（环境变量）
// 让每个 JVM 都吐 UTF-8；同时把 JVM 的 "Picked up JAVA_TOOL_OPTIONS" 提示行摘掉。
import assert from 'node:assert/strict'
import test from 'node:test'

const { OutputBannerFilter, UTF8_CONSOLE_ARGS, utf8OutputEnv } = await import('../lib/encoding.js')

// ───────────────────────── 环境变量 ─────────────────────────

test('★ Windows：注入 JAVA_TOOL_OPTIONS（四个控制台编码参数）与 PYTHONIOENCODING', () => {
  const env = utf8OutputEnv({}, 'win32')
  assert.equal(env['PYTHONIOENCODING'], 'utf-8')
  for (const arg of UTF8_CONSOLE_ARGS) {
    assert.ok(env['JAVA_TOOL_OPTIONS'].includes(arg), `缺参数 ${arg}`)
  }
  // 只动控制台流：file.encoding 会改变应用读写文件的默认字符集，不能加。
  assert.ok(!env['JAVA_TOOL_OPTIONS'].includes('file.encoding'), '不能改 file.encoding')
})

test('★ 非 Windows：不注入（POSIX 默认 UTF-8，强行改可能破坏 locale 相关工具）', () => {
  assert.deepEqual(utf8OutputEnv({}, 'linux'), {})
  assert.deepEqual(utf8OutputEnv({}, 'darwin'), {})
})

test('★ 保留用户已有的 JAVA_TOOL_OPTIONS（-Xmx / 代理），只追加缺的参数', () => {
  const env = utf8OutputEnv({ JAVA_TOOL_OPTIONS: '-Xmx1g -Dhttp.proxyHost=127.0.0.1' }, 'win32')
  assert.match(env['JAVA_TOOL_OPTIONS'], /^-Xmx1g -Dhttp\.proxyHost=127\.0\.0\.1 /u)
  assert.ok(env['JAVA_TOOL_OPTIONS'].includes('-Dstdout.encoding=UTF-8'))
})

test('★ 幂等：重复注入不会把同一批参数越拼越长', () => {
  const once = utf8OutputEnv({}, 'win32')
  const twice = utf8OutputEnv(once, 'win32')
  assert.equal(twice['JAVA_TOOL_OPTIONS'], once['JAVA_TOOL_OPTIONS'])
})

// ───────────────────────── banner 过滤 ─────────────────────────

test('★ 摘掉 JVM 的 "Picked up JAVA_TOOL_OPTIONS" 提示行，其余输出原样保留', () => {
  const filter = new OutputBannerFilter()
  const text =
    'Picked up JAVA_TOOL_OPTIONS: -Dstdout.encoding=UTF-8\n' +
    '[INFO] 构建成功\n' +
    'NOTE: Picked up JDK_JAVA_OPTIONS: -Dfile.encoding=UTF-8\n' +
    '[INFO] BUILD SUCCESS\n'
  assert.equal(filter.push(text), '[INFO] 构建成功\n[INFO] BUILD SUCCESS\n')
})

test('★ chunk 边界切在 banner 中间：先攒着，补齐后整行摘掉（不吐半截）', () => {
  const filter = new OutputBannerFilter()
  assert.equal(filter.push('Picked up JAVA_TOOL_'), '')
  assert.equal(filter.push('OPTIONS: -Dstdout.encoding=UTF-8\n[INFO] ok\n'), '[INFO] ok\n')
})

test('★ 普通半行不拖：没有换行也立刻输出（Maven 的进度行不能被 banner 逻辑扣住）', () => {
  const filter = new OutputBannerFilter()
  assert.equal(filter.push('Downloading from central: https://…'), 'Downloading from central: https://…')
})

test('★ 收尾把攒着的半行吐出来（进程退出时不丢内容）', () => {
  const filter = new OutputBannerFilter()
  assert.equal(filter.push('Picked up _JAVA_'), '')
  assert.equal(filter.flush(), 'Picked up _JAVA_')
})
