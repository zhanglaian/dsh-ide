/**
 * **Java 的 v2 运行领域接线（W7）**：运行类型 / 执行策略 / dev loop 登记到
 * `ctx.devtoolsRunDomain`，gutter 锚点仍登记在 `ctx.devtoolsRunAnchors`；
 * `preparations` 不再注册到领域面（由 v2 RunProvider.prepare 承担）。
 *
 * 不再使用已删除的 v1 `LanguageRegistry` / `RunContributionRegistry` /
 * `createJavaLanguageRegistration`。
 */
import assert from 'node:assert/strict'

const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')
const {
  createJavaRunAnchor,
  createJavaRunContributions,
  createJavaRunDomainContribution,
  JVM_DEV_LOOP_ID,
} = await import('../lib/capabilities.js')

let passed = 0
let failed = 0

/** 跑一条断言（支持异步）。 */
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

process.stdout.write('\n── Java v2 运行领域 / 运行锚点 ──\n')

await check('★ 运行领域贡献：spring-boot / java-application + java via + jvm devLoop', () => {
  const contribution = createJavaRunDomainContribution()
  assert.equal(contribution.id, 'java')
  assert.deepEqual(
    contribution.runTypes.map((entry) => entry.id).sort(),
    ['java-application', 'spring-boot'],
  )
  const spring = contribution.runTypes.find((entry) => entry.id === 'spring-boot')
  assert.equal(spring.via, 'java')
  assert.deepEqual(spring.fallback, { via: 'maven' })
  assert.equal(spring.recordKind, 'maven')
  assert.equal(contribution.vias.find((entry) => entry.id === 'java').mode, 'dev')
  assert.deepEqual(
    contribution.vias.map(({ id, label, mode }) => ({ id, label, mode })),
    [{ id: 'java', label: 'java -cp (dev mode)', mode: 'dev' }],
  )
  assert.equal(contribution.devLoops.length, 1)
  const loop = contribution.devLoops[0]
  assert.equal(loop.id, JVM_DEV_LOOP_ID)
  assert.deepEqual(loop.runTypes, ['spring-boot', 'java-application'])
  assert.deepEqual(loop.strategies, ['hotswap', 'restart'])
  assert.equal(typeof loop.create, 'function', 'devLoop 必须能造出可执行的 JvmDevLoop')
})

await check('★ preparations 不进入领域注册形状（由 v2 RunProvider.prepare 消费）', () => {
  const domain = createJavaRunDomainContribution()
  assert.equal('preparations' in domain, false)
  const full = createJavaRunContributions()
  assert.equal(full.preparations.length, 1)
  assert.equal(full.preparations[0].id, 'jvm-build')
  assert.equal('preparations' in createJavaRunDomainContribution(), false)
})

await check('Spring Boot 模板自带参数拼法', () => {
  const spring = createJavaRunContributions().runTypes.find((entry) => entry.id === 'spring-boot')
  const merged = spring.augmentArguments({
    argv: ['mvn', 'spring-boot:run'],
    programArgs: ['--port', '3000'],
    vmArgs: ['-Xmx1g'],
  })
  assert.deepEqual(merged.argv, [
    'mvn',
    'spring-boot:run',
    '-Dspring-boot.run.arguments=--port 3000',
    '-Dspring-boot.run.jvmArguments=-Xmx1g',
  ])
})

await check('★ 运行锚点仍在独立锚点面：只认 .java，materialize 走插件实现', async () => {
  const runAnchors = new RunAnchorRegistry()
  const dispose = runAnchors.register(createJavaRunAnchor())
  try {
    const anchors = runAnchors.listAnchorProviders()
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0].id, 'java')
    assert.equal(anchors[0].want, 'java')
    assert.equal(anchors[0].matches('src/main/java/Main.java'), true)
    assert.equal(anchors[0].matches('src/Main.kt'), false)
    assert.equal(runAnchors.anchorFor('src/Main.java', 'java'), anchors[0])
    assert.equal(runAnchors.anchorFor('src/Main.kt', 'java'), undefined)
    const materialized = await anchors[0].materialize({
      root: '/w',
      file: 'src/main/java/Main.java',
      want: 'java',
      text: 'class Main {}',
      platform: 'linux',
      now: 0,
    })
    assert.equal(typeof materialized.ok, 'boolean', 'materialize 仍走本包实现（返回可读结果）')
  } finally {
    dispose()
  }
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
