/**
 * 发布工具纯逻辑（`scripts/release-lib.mjs`）：选包 / 依赖闭包 / 拓扑序 / 命名 / 台账。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  README_HERO_LOCAL_PATH,
  mergeReleaseLedger,
  parsePackageList,
  publishOrderOf,
  releaseKeyOf,
  rewriteReadmeHeroForPublish,
  selectPublishPlan,
  tagNameOf,
  tarballNameOf,
  transitiveWorkspaceDependenciesOf,
} = await import('../scripts/release-lib.mjs')

/** 造一个最小工作区包。 */
function pkg(name, version, dependencies = {}) {
  return { dir: name, manifest: { name, version, ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}) } }
}

test('命名：per-package tag 与 tarball 文件名', () => {
  assert.equal(tagNameOf('@zhangzhian/dsh-ide-lang-java', '0.9.0'), '@zhangzhian/dsh-ide-lang-java@0.9.0')
  assert.equal(
    tarballNameOf({ name: '@zhangzhian/dsh-ide-lang-java', version: '0.9.0' }),
    'zhangzhian-dsh-ide-lang-java-0.9.0.tgz',
  )
  assert.equal(
    tarballNameOf({ name: '@zhangzhian/dsh-ide', version: '0.9.0-beta.0' }),
    'zhangzhian-dsh-ide-0.9.0-beta.0.tgz',
  )
  assert.equal(releaseKeyOf('@zhangzhian/dsh-ide', '0.9.0'), '@zhangzhian/dsh-ide@0.9.0')
})

test('README 主图：仓库内用相对路径，打包时改写成版本化 jsDelivr 地址', () => {
  const source = `![DSH IDE 主界面](${README_HERO_LOCAL_PATH})`
  assert.equal(
    rewriteReadmeHeroForPublish(source, '0.9.2'),
    '![DSH IDE 主界面](https://cdn.jsdelivr.net/npm/@zhangzhian/dsh-ide@0.9.2/images/dsh-ide-main.png)',
  )
  assert.equal(rewriteReadmeHeroForPublish('no image here', '0.9.2'), 'no image here')
})

test('parsePackageList：逗号分隔、去空白、去空项、去重', () => {
  assert.deepEqual(parsePackageList('@zhangzhian/dsh-ide-lang-java, @zhangzhian/dsh-ide-lang-python,, '), [
    '@zhangzhian/dsh-ide-lang-java',
    '@zhangzhian/dsh-ide-lang-python',
  ])
  assert.deepEqual(parsePackageList('a,a,b'), ['a', 'b'])
  assert.deepEqual(parsePackageList('  '), [])
})

test('publishOrderOf：内部依赖排在依赖它的包前面（与输入顺序无关）', () => {
  const shared = pkg('@z/shared', '0.9.0')
  const runtime = pkg('@z/runtime', '0.9.0', { '@z/shared': 'workspace:^' })
  const plugin = pkg('@z/plugin', '0.9.0', { '@z/shared': 'workspace:^', '@z/runtime': 'workspace:^' })
  const ordered = publishOrderOf([plugin, runtime, shared])
  assert.deepEqual(
    ordered.map((item) => item.manifest.name),
    ['@z/shared', '@z/runtime', '@z/plugin'],
  )
  // 外部包 / devDependencies 不进内部依赖闭包。
  const withExternal = pkg('@z/with-external', '0.9.0', { react: '^18', '@z/shared': 'workspace:^' })
  assert.deepEqual(
    publishOrderOf([withExternal, shared]).map((item) => item.manifest.name),
    ['@z/shared', '@z/with-external'],
  )
})

test('publishOrderOf：内部依赖成环直接抛错', () => {
  const a = pkg('@z/a', '1.0.0', { '@z/b': 'workspace:^' })
  const b = pkg('@z/b', '1.0.0', { '@z/a': 'workspace:^' })
  assert.throws(() => publishOrderOf([a, b]), /dependency cycle/u)
})

test('transitiveWorkspaceDependenciesOf：shared 改动会传到间接依赖它的包', () => {
  const shared = pkg('@z/shared', '0.9.0')
  const runtime = pkg('@z/runtime', '0.9.0', { '@z/shared': 'workspace:^' })
  const plugin = pkg('@z/plugin', '0.9.0', { '@z/runtime': 'workspace:^', '@z/shared': 'workspace:^' })
  const unrelated = pkg('@z/unrelated', '0.9.0', { react: '^18' })
  const packages = [shared, runtime, plugin, unrelated]
  assert.deepEqual(
    transitiveWorkspaceDependenciesOf(plugin, packages).sort(),
    ['@z/runtime', '@z/shared'],
  )
  assert.deepEqual(transitiveWorkspaceDependenciesOf(unrelated, packages), [])
  const withIndirect = pkg('@z/indirect', '0.9.0', { '@z/plugin': 'workspace:^' })
  assert.deepEqual(
    transitiveWorkspaceDependenciesOf(withIndirect, [...packages, withIndirect]).sort(),
    ['@z/plugin', '@z/runtime', '@z/shared'],
    '间接依赖也要沿链带上',
  )
})

test('默认选包：只选当前版本还没上 npm 的包；已发布的不进目标', () => {
  const packages = [
    pkg('@z/base', '0.9.0'),
    pkg('@z/plugin', '0.9.0'),
    pkg('@z/old-plugin', '0.8.1'),
  ]
  const published = new Set(['@z/base@0.9.0', '@z/old-plugin@0.8.1'])
  const plan = selectPublishPlan(packages, { isPublished: (name, version) => published.has(`${name}@${version}`) })
  assert.equal(plan.explicit, false)
  assert.deepEqual(plan.targets.map((item) => item.manifest.name), ['@z/plugin'])
  assert.deepEqual(plan.skippedPublished, [])
})

test('依赖闭包：宿主的 shared 还没发时自动带上并排前面；依赖已发布则不需要重发', () => {
  const shared = pkg('@z/shared', '0.9.0')
  const plugin = pkg('@z/plugin', '0.9.0', { '@z/shared': 'workspace:^' })
  const published = new Set()
  const withClosure = selectPublishPlan([plugin, shared], {
    filter: ['@z/plugin'],
    isPublished: (name, version) => published.has(`${name}@${version}`),
  })
  assert.deepEqual(
    withClosure.targets.map((item) => item.manifest.name),
    ['@z/shared', '@z/plugin'],
    'shared 未发布 → 自动成为目标并排前面',
  )

  published.add('@z/shared@0.9.0')
  const noClosure = selectPublishPlan([plugin, shared], {
    filter: ['@z/plugin'],
    isPublished: (name, version) => published.has(`${name}@${version}`),
  })
  assert.deepEqual(
    noClosure.targets.map((item) => item.manifest.name),
    ['@z/plugin'],
    'shared 已发布 → 不需要重发',
  )
})

test('显式 --filter：已发布的版本默认报错（防止忘了升版本）；--resume 可跳过重试', () => {
  const plugin = pkg('@z/plugin', '0.8.1')
  const published = (name, version) => name === '@z/plugin' && version === '0.8.1'
  assert.throws(
    () => selectPublishPlan([plugin], { filter: ['@z/plugin'], isPublished: published }),
    /已经在 npm 上，不能重发/u,
  )
  const resumed = selectPublishPlan([plugin], { filter: ['@z/plugin'], isPublished: published, resume: true })
  assert.deepEqual(resumed.targets, [])
  assert.deepEqual(resumed.skippedPublished.map((item) => item.manifest.name), ['@z/plugin'])
})

test('显式选择校验：未知包 / 空 filter / filter 与 all 同用都报错', () => {
  const plugin = pkg('@z/plugin', '0.9.0')
  const no = () => false
  assert.throws(() => selectPublishPlan([plugin], { filter: ['@z/missing'], isPublished: no }), /unknown workspace package/u)
  assert.throws(() => selectPublishPlan([plugin], { filter: [], isPublished: no }), /--filter 不能为空/u)
  assert.throws(() => selectPublishPlan([plugin], { filter: ['@z/plugin'], all: true, isPublished: no }), /不能同时使用/u)
})

test('--all：全部未发布的包；已有已发布版本时需 --resume', () => {
  const a = pkg('@z/a', '0.9.0')
  const b = pkg('@z/b', '0.8.1')
  const published = (name, version) => name === '@z/b' && version === '0.8.1'
  assert.throws(() => selectPublishPlan([a, b], { all: true, isPublished: published }), /不能重发/u)
  const resumed = selectPublishPlan([a, b], { all: true, isPublished: published, resume: true })
  assert.deepEqual(resumed.targets.map((item) => item.manifest.name), ['@z/a'])
  assert.deepEqual(resumed.skippedPublished.map((item) => item.manifest.name), ['@z/b'])
})

test('mergeReleaseLedger：按 name@version 幂等合并，新记录覆盖同键旧记录、坏记录跳过', () => {
  const existing = [
    { name: '@z/a', version: '0.8.1', publishedAt: 'old' },
    { name: '@z/b', version: '0.8.1', publishedAt: 'keep' },
  ]
  const merged = mergeReleaseLedger(existing, [
    { name: '@z/a', version: '0.9.0', publishedAt: 'new' },
    { name: '@z/a', version: '0.8.1', publishedAt: 'updated' },
    { name: 'bad' },
  ])
  assert.deepEqual(merged, [
    { name: '@z/a', version: '0.8.1', publishedAt: 'updated' },
    { name: '@z/b', version: '0.8.1', publishedAt: 'keep' },
    { name: '@z/a', version: '0.9.0', publishedAt: 'new' },
  ])
  assert.equal(mergeReleaseLedger(merged, merged).length, 3, '重复合并不膨胀')
})
