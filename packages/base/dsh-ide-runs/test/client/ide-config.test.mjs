// 「IDE 配置」里的两个 runs 节：`runs.jdtls`（Java 域，order 50）与
// `runs.general`（运行域，order 10）。
//
// 失败方式全静默：节 id 与面板 id 对不上 → 节下面一片空白；域描述与别的包漂移
// → 登记簿在注册时抛（外壳起不来）；order 写错 → 节在域内排错位置；来源给
// loading / unavailable → 页面根本不渲染面板。
//
// 组里没有行：两个节各自带只读配置 / JDTLS 表单，界面由 `ide.config.panel` 面板
// 承载。断言只落在登记面产物上，不碰 React。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`（脚本先编译 client）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

const runsIdeConfig = await import('../../.scratch/client/client/ide-config.js')
const {
  RUNS_IDE_CONFIG_JDTLS_SECTION_ID,
  RUNS_IDE_CONFIG_GENERAL_SECTION_ID,
  RUNS_IDE_CONFIG_JDTLS_ORDER,
  RUNS_IDE_CONFIG_GENERAL_ORDER,
  RUNS_IDE_CONFIG_JAVA_DOMAIN,
  RUNS_IDE_CONFIG_RUN_DOMAIN,
  createRunsJdtlsSection,
  createRunsGeneralSection,
  installRunsIdeConfig,
} = runsIdeConfig
const { IdeConfigRegistry, projectIdeConfig } = await import('@zhangzhian/dsh-ide-shared/ide-config')

test('★ 两个节的 id 是 runs.jdtls / runs.general；旧的 runs 组退场', () => {
  assert.equal(RUNS_IDE_CONFIG_JDTLS_SECTION_ID, 'runs.jdtls', 'JDTLS 节 id（也是面板 id）')
  assert.equal(RUNS_IDE_CONFIG_GENERAL_SECTION_ID, 'runs.general', '通用运行配置节 id（也是面板 id）')
  // 旧 `runs` 组在同一轮删除：留着就是同一项两个可改入口。
  assert.equal('RUNS_IDE_CONFIG_GROUP_ID' in runsIdeConfig, false, '旧的 RUNS_IDE_CONFIG_GROUP_ID 必须删除')
  assert.equal('createRunsIdeConfigGroup' in runsIdeConfig, false, '旧的 createRunsIdeConfigGroup 必须删除')
})

test('★ JDTLS 节：域 java、域内 order 50、label 走 JDTLS 文案、没有行', () => {
  const section = createRunsJdtlsSection()
  assert.equal(section.id, RUNS_IDE_CONFIG_JDTLS_SECTION_ID)
  assert.equal(section.order, 50, 'Java 域内排在语言服务之后、高级之前：JDK 10 / Maven 20 / Gradle 30 / 语言服务 40 / JDTLS 50 / 高级 90')
  assert.equal(section.label, 'settings.jdtls.title', '节标题用 JDTLS 文案（页面渲染可见标题）')
  assert.deepEqual(section.fields, [], 'JDTLS 表单由节面板承载，不拆成行')
  assert.deepEqual(
    section.domain,
    { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' },
    'Java 域描述必须与 spec / 票 03 逐字一致（id / order / label / description）',
  )
})

test('★ 通用运行配置节：域 run、域内 order 10、label 走通用文案、没有行', () => {
  const section = createRunsGeneralSection()
  assert.equal(section.id, RUNS_IDE_CONFIG_GENERAL_SECTION_ID)
  assert.equal(section.order, 10, '「运行」域里只有这一节，order 10')
  assert.equal(section.surface, 'diagnostics', '通用运行配置整节只读，收进只读诊断抽屉')
  assert.equal(section.label, 'settings.general.title', '节标题用「通用运行配置」文案')
  assert.deepEqual(section.fields, [], '只读表由节面板承载，不拆成行')
  assert.deepEqual(
    section.domain,
    { id: 'run', order: 60, label: 'domain.run', description: 'domain.run.description', group: 'base' },
    '「运行」域的 id / order 按 spec：运行（60）、节内 order 10',
  )
})

test('★ 两个节的域描述就是导出的常量（同域多包声明必须逐字一致）', () => {
  assert.deepEqual(createRunsJdtlsSection().domain, RUNS_IDE_CONFIG_JAVA_DOMAIN)
  assert.deepEqual(createRunsGeneralSection().domain, RUNS_IDE_CONFIG_RUN_DOMAIN)
  assert.notEqual(RUNS_IDE_CONFIG_JAVA_DOMAIN.id, RUNS_IDE_CONFIG_RUN_DOMAIN.id)
})

test('★ 文案走本包字典（translate 绑 runs 的 t）：节标题与域标题都能翻', () => {
  const jdtls = createRunsJdtlsSection()
  const general = createRunsGeneralSection()
  assert.equal(typeof jdtls.translate, 'function', '节必须带 translate —— 否则页面用 ideConfig 命名空间查到键名')
  assert.equal(typeof general.translate, 'function')
  assert.equal(jdtls.translate('settings.jdtls.title'), 'JDTLS（Java 语言服务）')
  assert.equal(general.translate('settings.general.title'), '通用运行配置')
  // 域标题/说明也由节的 translate 解析（01 的投影规则）。
  assert.equal(jdtls.translate('domain.java'), 'Java')
  assert.equal(general.translate('domain.run'), '运行')
  for (const key of ['domain.java.description', 'domain.run.description']) {
    assert.notEqual(jdtls.translate(key), key, `域说明 ${key} 必须翻译，不能把键名渲染给用户`)
    assert.notEqual(general.translate(key), key)
  }
})

test('★ 两个节的来源都是 ready 空快照：loading/unavailable 时页面不会渲染面板', async () => {
  for (const section of [createRunsJdtlsSection(), createRunsGeneralSection()]) {
    const snapshot = await section.source.read()
    assert.equal(snapshot.status, 'ready', `${section.id} 就绪，页面才会把 ide.config.panel 挂出来`)
    assert.deepEqual(snapshot.values, {})
    assert.deepEqual([...snapshot.overrides], [])
    assert.equal((await section.source.write({})).status, 'ready')
    assert.equal((await section.source.reset([])).status, 'ready')
  }
})

test('登记面：installRunsIdeConfig 只登记 runs.general；旧 JDTLS 节不占第二个入口', () => {
  const registry = new IdeConfigRegistry()
  const foreign = { ...createRunsGeneralSection(), id: 'foreign', order: 1, label: 'foreign' }
  registry.register(foreign)

  const dispose = installRunsIdeConfig(registry)
  assert.deepEqual(
    registry.groups().map((section) => [section.id, section.domain.id, section.order]),
    [
      ['foreign', 'run', 1],
      ['runs.general', 'run', 10],
    ],
    '只登记通用运行配置：Java 语言服务交给 workbench 的 language-service.java',
  )
  dispose()
  assert.deepEqual(
    registry.groups().map((section) => section.id),
    ['foreign'],
    '注销后本包的节必须消失，也不能误删别人的节',
  )
})

test('登记面：只投影成运行域，JDTLS 不再形成第二个 Java 语言服务菜单', () => {
  const registry = new IdeConfigRegistry()
  const dispose = installRunsIdeConfig(registry)
  const snapshots = new Map()
  const view = projectIdeConfig(registry.groups(), snapshots, (key) => `page:${key}`)
  assert.deepEqual(
    view.domains.map((domain) => ({
      id: domain.id,
      order: domain.order,
      label: domain.label,
      sections: domain.sections.map((section) => section.id),
    })),
    [
      { id: 'run', order: 60, label: '运行', sections: ['runs.general'] },
    ],
    '页面只剩运行域；旧 JDTLS 节不再投影到任何域',
  )
  dispose()
})

test('登记面：重复安装会因 id 冲突而抛（接线错误要响亮），注销幂等', () => {
  const registry = new IdeConfigRegistry()
  const dispose = installRunsIdeConfig(registry)
  assert.throws(() => installRunsIdeConfig(registry), /already registered/, '两个节 id 固定，重复安装必须抛')
  dispose()
  dispose()
  assert.deepEqual(registry.groups(), [])
})
