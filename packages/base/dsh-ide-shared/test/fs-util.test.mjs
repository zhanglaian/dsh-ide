/**
 * `readTextResult` / `classifyReadFailure` 的测试（扫描 v2 的"读结果"）。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-shared test`
 *
 * 这里只测"读"这一层：把失败分类出来、不抛异常、超预算时不读内容。
 * 要不要记诊断、退避多久由 `dsh-ide-runs` 的 diagnostics.ts 决定
 * （那边的测试会把这些分类接过去验证）。
 */
import { classifyReadFailure, readTextResult } from '../lib/fs-util.js'

let failed = 0
let passed = 0

/** 断言相等。 */
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}\n      实际: ${a}\n      期望: ${b}`)
  }
}

/** 断言为真。 */
function ok(value, label) {
  if (value) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}`)
  }
}

/** 一个可选地"读会抛错"的假 fs。 */
function fakeFs(files, options = {}) {
  const dirs = options.dirs ?? new Set()
  return {
    reads: 0,
    resolves: 0,
    async resolve(path) {
      this.resolves += 1
      // 模拟"路径层面就失败"的后端
      if (options.resolveError !== undefined) throw options.resolveError
      return path
    },
    async stat(target) {
      if (options.statError !== undefined) throw options.statError
      if (files.has(target)) return { type: 'file', size: Buffer.byteLength(files.get(target)), version: 'v1' }
      if (dirs.has(target)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      this.reads += 1
      const error = options.readError?.(target)
      if (error !== undefined) throw error
      return files.get(target)
    },
    async listDir() {
      return []
    },
  }
}

/** 带错误码的 Error。 */
function codedError(code, message = code) {
  return Object.assign(new Error(message), { code })
}

console.log('\n[1] 成功读')

{
  const fs = fakeFs(new Map([['a.txt', 'hello']]))
  const result = await readTextResult(fs, '/root', 'a.txt', { maxBytes: 100 })
  eq(result.ok, true, 'ok = true')
  eq(result.text, 'hello', '带回文本')
  eq(result.bytes, 5, 'bytes = stat.size')
  eq(result.version, 'v1', '带回后端 freshness token')
  eq(result.failure, undefined, '没有 failure')
}

console.log('\n[2] 不存在 / 目录 / 取消')

{
  const fs = fakeFs(new Map())
  const result = await readTextResult(fs, '/root', 'missing.xml')
  eq(result.ok, false, 'missing → ok = false')
  eq(result.failure.code, 'not-found', 'classify 成 not-found')
  eq(fs.reads, 0, '没读内容')
}

{
  const fs = fakeFs(new Map(), { dirs: new Set(['src']) })
  const result = await readTextResult(fs, '/root', 'src')
  eq(result.ok, false, '目录 → ok = false')
  eq(result.failure.code, 'not-text', 'classify 成 not-text')
}

{
  const fs = fakeFs(new Map([['a.txt', 'x']]))
  const controller = new AbortController()
  controller.abort()
  const result = await readTextResult(fs, '/root', 'a.txt', { signal: controller.signal })
  eq(result.failure.code, 'aborted', '已取消 → aborted')
  eq(fs.resolves, 0, '取消后连 resolve 都不做')
}

{
  const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const fs = fakeFs(new Map([['a.txt', 'x']]), { readError: () => abortError })
  const result = await readTextResult(fs, '/root', 'a.txt')
  eq(result.failure.code, 'aborted', '读时抛 AbortError → aborted')
}

console.log('\n[3] 超预算：读之前就挡掉')

{
  const fs = fakeFs(new Map([['big.xml', 'x'.repeat(100)]]))
  const result = await readTextResult(fs, '/root', 'big.xml', { maxBytes: 10 })
  eq(result.ok, false, 'ok = false')
  eq(result.failure.code, 'too-large', 'classify 成 too-large')
  eq(result.bytes, 100, '带回真实大小（诊断要写清楚多少字节）')
  eq(fs.reads, 0, '★ 没有读内容（大文件不该进内存）')
}

console.log('\n[4] 权限 / IO 错误')

{
  const fs = fakeFs(new Map([['secret/pom.xml', 'x']]), {
    readError: (target) => (target.includes('secret') ? codedError('EACCES', 'permission denied') : undefined),
  })
  const result = await readTextResult(fs, '/root', 'secret/pom.xml')
  eq(result.failure.code, 'permission-denied', 'EACCES → permission-denied')
  eq(result.failure.detail, 'EACCES', '保留原始错误码')
}

{
  const fs = fakeFs(new Map([['a.xml', 'x']]), {
    statError: codedError('FS_IO_ERROR', 'backend exploded'),
  })
  const result = await readTextResult(fs, '/root', 'a.xml')
  eq(result.failure.code, 'io-error', 'FS_IO_ERROR → io-error')
}

{
  const fs = fakeFs(new Map(), { resolveError: new Error('FS_NOT_FOUND: /root/nope.xml') })
  const result = await readTextResult(fs, '/root', 'nope.xml')
  eq(result.failure.code, 'not-found', 'message 前缀 FS_NOT_FOUND 也认（内存假 fs）')
}

console.log('\n[5] classifyReadFailure 错误码映射')

eq(classifyReadFailure(codedError('FS_NOT_FOUND')), { code: 'not-found', message: 'FS_NOT_FOUND', detail: 'FS_NOT_FOUND' }, 'FS_NOT_FOUND')
eq(classifyReadFailure(codedError('EPERM')), { code: 'permission-denied', message: 'EPERM', detail: 'EPERM' }, 'EPERM')
eq(classifyReadFailure(codedError('FS_TOO_LARGE')), { code: 'too-large', message: 'FS_TOO_LARGE', detail: 'FS_TOO_LARGE' }, 'FS_TOO_LARGE')
eq(classifyReadFailure(codedError('FS_NOT_TEXT')), { code: 'not-text', message: 'FS_NOT_TEXT', detail: 'FS_NOT_TEXT' }, 'FS_NOT_TEXT')
eq(classifyReadFailure(codedError('EMFILE')), { code: 'io-error', message: 'EMFILE', detail: 'EMFILE' }, '未知码 → io-error（不静默）')
eq(classifyReadFailure('boom'), { code: 'io-error', message: 'boom' }, '非 Error 抛出物也能分类')

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
