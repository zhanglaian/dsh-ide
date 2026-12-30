/**
 * **reactor 图**（IDEA 化的单一事实源）单测。
 *
 * 这张图决定「哪些模块用 `target/classes`」和「哪些仓库 jar 该剔」，两张名单来自
 * 同一个可达性分析 —— 所以这里要钉住 Maven 的运行时语义：scope / optional / BOM /
 * 父 pom 继承 / 环。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reactorClosure } from '../lib/build/maven/reactor-graph.js'

/**
 * 造一个模块摘要。
 * @param {string} dir - 工作区相对目录。
 * @param {object} [options] - artifactId / parent / dependencies。
 * @returns {object} ReactorModule。
 */
function moduleOf(dir, options = {}) {
  return {
    dir,
    artifactId: options.artifactId ?? dir,
    ...(options.parentArtifactId === undefined ? {} : { parentArtifactId: options.parentArtifactId }),
    dependencies: options.dependencies ?? [],
  }
}

/**
 * 造一条依赖声明。
 * @param {string} artifactId - 目标 artifactId。
 * @param {object} [extra] - scope / optional / type。
 * @returns {object} DeclaredDependency。
 */
function depOf(artifactId, extra = {}) {
  return { artifactId, groupId: 'com.shop', ...extra }
}

test('★★ 闭包沿 compile/runtime/缺省 scope 传递，boot 在最前', () => {
  const closure = reactorClosure('ruoyi-admin', [
    moduleOf('ruoyi-admin', { dependencies: [depOf('ruoyi-job')] }),
    moduleOf('ruoyi-job', { dependencies: [depOf('ruoyi-mes', { scope: 'runtime' })] }),
    moduleOf('ruoyi-mes', { dependencies: [depOf('ruoyi-common-sync', { scope: 'compile' })] }),
    moduleOf('ruoyi-common-sync', { dependencies: [depOf('ruoyi-common-core')] }),
    moduleOf('ruoyi-common-core'),
  ])

  assert.deepEqual(closure.dirs, [
    'ruoyi-admin',
    'ruoyi-job',
    'ruoyi-mes',
    'ruoyi-common-sync',
    'ruoyi-common-core',
  ])
})

test('★★ test / provided / system / import scope 不传递（运行时 classpath 上没有）', () => {
  const closure = reactorClosure('app', [
    moduleOf('app', {
      dependencies: [
        depOf('a-test', { scope: 'test' }),
        depOf('a-provided', { scope: 'provided' }),
        depOf('a-system', { scope: 'system' }),
        depOf('a-bom', { type: 'pom', scope: 'import' }),
        depOf('a-runtime'),
      ],
    }),
    moduleOf('a-test'),
    moduleOf('a-provided'),
    moduleOf('a-system'),
    moduleOf('a-bom'),
    moduleOf('a-runtime'),
  ])

  assert.deepEqual(closure.dirs, ['app', 'a-runtime'])
  assert.deepEqual(
    closure.skipped.map((edge) => edge.reason),
    ['scope:test', 'scope:provided', 'scope:system', 'pom'],
  )
})

test('★★ optional：boot 自己的算（它就在 boot 的 classpath 上），中间模块的不传递', () => {
  const closure = reactorClosure('app', [
    moduleOf('app', { dependencies: [depOf('optional-direct', { optional: true }), depOf('lib')] }),
    moduleOf('optional-direct'),
    moduleOf('lib', { dependencies: [depOf('optional-deep', { optional: true })] }),
    moduleOf('optional-deep'),
  ])

  assert.deepEqual(closure.dirs, ['app', 'optional-direct', 'lib'])
  assert.deepEqual(closure.skipped, [{ from: 'lib', to: 'optional-deep', reason: 'optional' }])
})

test('★ 父 pom 的 `<dependencies>` 会被继承（子模块声明边时不能只看自己的 pom）', () => {
  // root 自身声明了 common-lib；service 的 pom 里一个依赖都没写，但它继承 root 的。
  const modules = [
    moduleOf('', { artifactId: 'root', dependencies: [depOf('common-lib')] }),
    moduleOf('service', { artifactId: 'service', parentArtifactId: 'root', dependencies: [] }),
    moduleOf('common-lib'),
    moduleOf('app', { artifactId: 'app', dependencies: [depOf('service')] }),
  ]

  const closure = reactorClosure('app', modules)
  assert.deepEqual(closure.dirs, ['app', 'service', 'common-lib'], 'service 继承 root 的依赖，common-lib 必须进闭包')
})

test('★ 父 pom 的依赖不会把父自己拉进闭包', () => {
  const closure = reactorClosure('service', [
    moduleOf('', { artifactId: 'root', dependencies: [depOf('common-lib')] }),
    moduleOf('service', { artifactId: 'service', parentArtifactId: 'root', dependencies: [] }),
    moduleOf('common-lib'),
  ])
  assert.deepEqual(closure.dirs, ['service', 'common-lib'], '继承的是依赖边，不是"父模块本身"')
})

test('★ 父链有环时不无限递归', () => {
  const closure = reactorClosure('app', [
    moduleOf('app', { artifactId: 'app', parentArtifactId: 'leaf', dependencies: [depOf('leaf')] }),
    moduleOf('leaf', { artifactId: 'leaf', parentArtifactId: 'app', dependencies: [] }),
  ])
  assert.deepEqual(closure.dirs, ['app', 'leaf'])
})

test('★ 不是工作区模块的依赖不进图（第三方交给 Maven 清单）', () => {
  const closure = reactorClosure('app', [
    moduleOf('app', { dependencies: [depOf('spring-boot-starter-web'), depOf('hutool-core')] }),
  ])
  assert.deepEqual(closure.dirs, ['app'])
  assert.deepEqual(closure.skipped, [])
})

test('★ 重复 artifactId：保留第一个（不猜哪个才对）', () => {
  const closure = reactorClosure('app', [
    moduleOf('app', { dependencies: [depOf('dup')] }),
    moduleOf('dup-a', { artifactId: 'dup' }),
    moduleOf('dup-b', { artifactId: 'dup' }),
  ])
  assert.deepEqual(closure.dirs, ['app', 'dup-a'])
})

test('★ boot 模块没有 pom：闭包里只有它自己', () => {
  const closure = reactorClosure('ghost', [moduleOf('app')])
  assert.deepEqual(closure.dirs, ['ghost'])
})

test('★ 环依赖不死循环', () => {
  const closure = reactorClosure('a', [
    moduleOf('a', { dependencies: [depOf('b')] }),
    moduleOf('b', { dependencies: [depOf('c')] }),
    moduleOf('c', { dependencies: [depOf('a')] }),
  ])
  assert.deepEqual(closure.dirs, ['a', 'b', 'c'])
})
