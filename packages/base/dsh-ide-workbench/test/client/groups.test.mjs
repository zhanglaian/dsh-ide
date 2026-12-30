// 项目配置分组注册表（票 06）：同 languageId **合并**，不再是后者覆盖前者。
//
// 背景：Java 分组由三个包分别贡献 —— lang-java 给 JDK + jdtls 字段，build-maven
// 给 Maven，build-gradle 给 Gradle。覆盖语义会把先注册的 jdtls 字段整块洗掉；
// 合并语义才是"同一种语言，多方补充"。
import assert from 'node:assert/strict'
import test from 'node:test'

const { createProjectConfigGroupsRegistry } = await import('../../.scratch/client/client/project-config/groups.js')

/** lang-java 的贡献：只声明 JDK（v1 语言服务字段已随 W7 删除）。 */
const LANG_JAVA = {
  languageId: 'java',
  label: 'Java',
  toolchains: ['jdk'],
  env: true,
  runDefaults: true,
}

/** build-maven 的贡献：JDK + Maven，不带语言服务字段。 */
const MAVEN = { languageId: 'java', label: 'Java', toolchains: ['jdk', 'maven'], env: true, runDefaults: true }

/** build-gradle 的贡献：JDK + Gradle，不带语言服务字段。 */
const GRADLE = { languageId: 'java', label: 'Java', toolchains: ['jdk', 'gradle'], env: true, runDefaults: true }

test('★ 合并：lang-java 的 [jdk] + maven 的 [jdk,maven] + gradle 的 [jdk,gradle] → [jdk,maven,gradle]', () => {
  const registry = createProjectConfigGroupsRegistry()
  registry.register(LANG_JAVA)
  registry.register(MAVEN)
  registry.register(GRADLE)

  const groups = registry.list()
  assert.equal(groups.length, 1, '同 languageId 只应有一个合并后的分组')
  assert.equal(groups[0].languageId, 'java')
  assert.deepEqual(groups[0].toolchains, ['jdk', 'maven', 'gradle'], 'toolchains 是按注册顺序的并集')
  assert.equal(Object.hasOwn(groups[0], 'languageService'), false, 'v1 语言服务字段不再被合并')
})

test('★ Maven 的既有覆盖行为等价：gradle 缺席时仍是 [jdk,maven]', () => {
  const registry = createProjectConfigGroupsRegistry()
  registry.register(LANG_JAVA)
  registry.register(MAVEN)

  assert.deepEqual(registry.list()[0].toolchains, ['jdk', 'maven'])
})

test('★ 注销只移除自己贡献的字段；贡献全没了才丢分组', () => {
  const registry = createProjectConfigGroupsRegistry()
  const unregisterJava = registry.register(LANG_JAVA)
  const unregisterMaven = registry.register(MAVEN)
  const unregisterGradle = registry.register(GRADLE)

  unregisterGradle()
  assert.deepEqual(registry.list()[0].toolchains, ['jdk', 'maven'], 'gradle 的字段被移除，jdk/maven 还在')

  unregisterMaven()
  assert.deepEqual(registry.list()[0].toolchains, ['jdk'])

  registry.list()
  unregisterMaven()
  assert.deepEqual(registry.list()[0].toolchains, ['jdk'], '重复注销幂等')

  // 最后一份贡献注销 → 分组整个消失（空分组没有展示意义）。
  unregisterJava()
  assert.deepEqual(registry.list(), [], '没有贡献的分组整个消失')
})

test('★ 后注册的非空字段覆盖先注册的（label / env / runDefaults）；未知字段不落入合并结果', () => {
  const registry = createProjectConfigGroupsRegistry()
  registry.register({ ...LANG_JAVA, label: 'Old', languageService: 'java', languageServiceFacts: [] })
  registry.register({ languageId: 'java', label: 'New', toolchains: [], env: false, runDefaults: false })
  assert.equal(registry.list()[0].label, 'New')
  assert.equal(registry.list()[0].env, false)
  assert.equal(registry.list()[0].runDefaults, false)
  assert.equal(Object.hasOwn(registry.list()[0], 'languageService'), false)
  assert.deepEqual(registry.list()[0].toolchains, ['jdk'])
})

test('★ list() 引用稳定：没有实际变化时返回同一个数组', () => {
  const registry = createProjectConfigGroupsRegistry()
  registry.register(LANG_JAVA)
  const first = registry.list()
  assert.equal(registry.list(), first, '连续 list() 不应每次造新数组')

  registry.register(MAVEN)
  const merged = registry.list()
  assert.notEqual(merged, first, '内容变了要换引用（弹窗据此刷新）')

  const unregisterMissing = registry.register({ languageId: 'java', label: 'Java', toolchains: [], env: true, runDefaults: true })
  unregisterMissing()
  assert.equal(registry.list(), merged, '注册再注销同一份没有字段的贡献，合并不变 → 保持引用')
})

test('★ 订阅：注册 / 注销会通知；list 内容不变时不通知', () => {
  const registry = createProjectConfigGroupsRegistry()
  let calls = 0
  const off = registry.subscribe(() => {
    calls += 1
  })
  registry.register(LANG_JAVA)
  assert.equal(calls, 1)

  registry.register({ languageId: 'java', label: 'Java', toolchains: [], env: true, runDefaults: true })
  assert.equal(calls, 1, '合并结果没变 → 不惊动弹窗')

  registry.register(MAVEN)
  assert.equal(calls, 2, 'toolchains 变了 → 通知')
  off()
  registry.register(GRADLE)
  assert.equal(calls, 2, '退订后不再通知')
})
