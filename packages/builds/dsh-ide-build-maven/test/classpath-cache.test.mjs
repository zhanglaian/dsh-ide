/**
 * classpath 缓存 stamp（方案 B）单测。
 *
 * 背景：`mvn -pl <boot> dependency:build-classpath` 解析时，兄弟模块的依赖读的是
 * **本地仓库里 install 出来的 POM**；`mvn install` 会改写这些 POM/JAR，而工作区
 * pom 一个字都不变。只按 pom 内容做缓存 key 会让旧清单一直命中 —— 真实事故是
 * 钉钉模块修好后重新 install，devtools 仍用缺 `com.aliyun:tea` 的旧 classpath，
 * 启动 `NoClassDefFoundError: com/aliyun/tea/TeaException`。
 *
 * 这里覆盖缓存层的行为：stamp 写入、install 改写 jar/pom 后失效、旧版本/损坏文件
 * 视为未命中、空清单不写缓存。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  cachedClasspath,
  classpathCacheFileName,
  classpathCacheKey,
  classpathCacheStats,
  readClasspathCache,
  readFileStamp,
  writeClasspathCache,
} from '../lib/build/maven/classpath-cache.js'

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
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

const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-cp-cache-'))
const repo = path.join(root, 'repo', 'com', 'shop')
const jar = path.join(repo, 'order-service', '1', 'order-service-1.jar')
const pom = path.join(repo, 'order-service', '1', 'order-service-1.pom')
const cacheFile = path.join(root, 'cache', 'v3-test.json')

await rm(repo, { recursive: true, force: true })
await mkdir(path.dirname(jar), { recursive: true })
await writeFile(jar, 'jar-bytes', 'utf8')
await writeFile(pom, '<project/>', 'utf8')

/**
 * 把文件的 mtime 往后拨，模拟 `mvn install` 重写（内容长度可以不变）。
 * @param {string} target - 文件路径。
 * @param {number} seconds - 往后拨的秒数。
 */
async function touch(target, seconds = 5) {
  const next = new Date(Date.now() + seconds * 1000)
  await utimes(target, next, next)
}

/** 缓存里应记录 jar + 同名 pom 两份 stamp。 */
const stampSources = [jar, pom]
/** 生成与产品侧同构的 stamp 列表。 */
async function stamps() {
  const list = []
  for (const source of stampSources) {
    const stamp = await readFileStamp(source)
    assert.ok(stamp !== undefined, `${source} 应该有 stamp`)
    list.push(stamp)
  }
  return list
}

await check('classpathCacheKey / 文件名：同输入稳定、模块不同则换 key', () => {
  const parts = { root: 'D:/w', module: 'a', fingerprint: 'f1', toolchainKey: 'maven' }
  assert.equal(classpathCacheKey(parts), classpathCacheKey({ ...parts }))
  assert.equal(classpathCacheFileName(parts), `v3-${classpathCacheKey(parts)}.json`)
  assert.notEqual(classpathCacheKey(parts), classpathCacheKey({ ...parts, module: 'b' }))
  assert.notEqual(classpathCacheKey(parts), classpathCacheKey({ ...parts, fingerprint: 'f2' }))
})

await check('readFileStamp：存在的文件带 mtime+size，不存在的返回 undefined', async () => {
  const stamp = await readFileStamp(jar)
  assert.ok(stamp !== undefined)
  assert.equal(stamp.path, jar)
  assert.equal(stamp.size, 'jar-bytes'.length)
  assert.equal(await readFileStamp(path.join(root, 'nope.jar')), undefined)
})

await check('roundtrip：stamp 未变化时命中，entries 原样返回', async () => {
  await writeClasspathCache(cacheFile, ['a.jar', 'b.jar'], await stamps())
  assert.deepEqual(await readClasspathCache(cacheFile), ['a.jar', 'b.jar'])
})

await check('★ install 重写 reactor jar（mtime 变）→ 缓存失效', async () => {
  await writeClasspathCache(cacheFile, ['a.jar'], await stamps())
  assert.deepEqual(await readClasspathCache(cacheFile), ['a.jar'], '写入后应立即命中')
  await touch(jar)
  assert.equal(await readClasspathCache(cacheFile), undefined, 'jar 变了必须当作未命中')
})

await check('★ install 只重写仓库 POM（jar 不变）→ 缓存也失效', async () => {
  await writeClasspathCache(cacheFile, ['a.jar'], await stamps())
  await touch(pom)
  assert.equal(await readClasspathCache(cacheFile), undefined, 'pom 变了同样是解析输入变化')
})

await check('stamp 指向的文件被删掉（仓库被清理）→ 缓存失效', async () => {
  const extra = path.join(repo, 'gone', 'gone-1.jar')
  await mkdir(path.dirname(extra), { recursive: true })
  await writeFile(extra, 'x', 'utf8')
  const stamp = await readFileStamp(extra)
  assert.ok(stamp !== undefined)
  await writeClasspathCache(cacheFile, ['a.jar'], [stamp])
  await rm(extra, { force: true })
  assert.equal(await readClasspathCache(cacheFile), undefined)
})

await check('旧版本（v1/v2 结构）缓存视为未命中', async () => {
  await writeFile(cacheFile, JSON.stringify({ version: 1, entries: ['a.jar'] }), 'utf8')
  assert.equal(await readClasspathCache(cacheFile), undefined)
  await writeFile(cacheFile, JSON.stringify({ version: 2, entries: ['a.jar'], stamps: [] }), 'utf8')
  assert.equal(await readClasspathCache(cacheFile), undefined, 'v2 的旧清单一律重算')
})

await check('损坏的 JSON / 非法 stamps 视为未命中', async () => {
  await writeFile(cacheFile, '{not json', 'utf8')
  assert.equal(await readClasspathCache(cacheFile), undefined)
  await writeFile(cacheFile, JSON.stringify({ version: 3, entries: ['a.jar'], stamps: [{ path: 1 }] }), 'utf8')
  assert.equal(await readClasspathCache(cacheFile), undefined)
})

await check('★ 没有 stamps 的记录视为未命中（不可校验 = 不可复用）', async () => {
  await writeClasspathCache(cacheFile, ['a.jar'])
  assert.equal(
    await readClasspathCache(cacheFile),
    undefined,
    '一个永远不失效的清单比重新解析贵得多：模块整块消失的故障会反复出现',
  )
})

await check('cachedClasspath：命中不重算，stamp 变了才重算', async () => {
  const file = path.join(root, 'cache', 'cached.json')
  await rm(file, { force: true })
  let computed = 0
  const compute = async () => {
    computed += 1
    return ['x.jar']
  }
  classpathCacheStats.hits = 0
  classpathCacheStats.misses = 0

  const first = await cachedClasspath(file, compute, async () => stamps())
  assert.deepEqual(first, ['x.jar'])
  assert.equal(computed, 1)
  assert.equal(classpathCacheStats.misses, 1)

  const second = await cachedClasspath(file, compute, async () => stamps())
  assert.deepEqual(second, ['x.jar'])
  assert.equal(computed, 1, '缓存命中的第二次不应该重新解析')
  assert.equal(classpathCacheStats.hits, 1)

  await touch(jar)
  const third = await cachedClasspath(file, compute, async () => stamps())
  assert.deepEqual(third, ['x.jar'])
  assert.equal(computed, 2, 'stamp 失效后必须重新解析')
})

await check('解析失败（空清单）不写缓存，避免把空清单钉死', async () => {
  const file = path.join(root, 'cache', 'empty.json')
  await rm(file, { force: true })
  await cachedClasspath(file, async () => [], undefined)
  assert.equal(await readClasspathCache(file), undefined)
  await cachedClasspath(file, async () => undefined, undefined)
  assert.equal(await readClasspathCache(file), undefined)
})

await check('stamp 生成抛异常：本次照常返回，但不留下可复用缓存', async () => {
  const file = path.join(root, 'cache', 'stamp-throw.json')
  await rm(file, { force: true })
  const entries = await cachedClasspath(
    file,
    async () => ['y.jar'],
    async () => {
      throw new Error('stat exploded')
    },
  )
  assert.deepEqual(entries, ['y.jar'], '拿不到 stamp 不能挡住这一次启动')
  assert.equal(await readClasspathCache(file), undefined, '不可校验的记录下次必须重算')
})

await rm(root, { recursive: true, force: true })

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
