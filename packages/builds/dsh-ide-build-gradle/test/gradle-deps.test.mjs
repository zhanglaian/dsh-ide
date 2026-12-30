/**
 * **Gradle 依赖解析**（票 03）：init script 的依赖负载 → `GradleDependencyView`。
 *
 * 负载是 Gradle `resolutionResult` 逐层展开出来的**树**（和 IDEA 的 Dependencies
 * 一样）：第一层是 configuration 的直接依赖，每层带 `children`；同一个模块再次出现
 * 标 `duplicate`（`(*)`）并且不带子树。版本以 `selected` 为准、请求版本留在
 * `requested` —— 面板要能同时回答"我要的是哪个版本、实际拿到哪个版本"。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { dependencyTreeOf, parseGradleDepsPayload, gradleDependencyViewOf } = await import(
  '../lib/build/gradle/deps.js'
)

/** 把一段 JSON 编成 init script 的标记行。 */
function depsMarker(payload) {
  return `DSH_GRADLE_DEPS:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`
}

/** 一段典型负载：spring-boot-starter-web → spring-boot → spring-core（含一个 `(*)`）。 */
function payload() {
  return {
    projectPath: ':',
    configuration: 'compileClasspath',
    graph: [
      {
        group: 'org.springframework.boot',
        name: 'spring-boot-starter-web',
        version: '3.1.5',
        requested: '3.1.5',
        duplicate: false,
        unresolved: false,
        children: [
          {
            group: 'org.springframework',
            name: 'spring-core',
            version: '6.0.13',
            requested: '6.0.13',
            duplicate: false,
            unresolved: false,
            children: [
              {
                group: 'org.springframework',
                name: 'spring-jcl',
                version: '6.0.13',
                requested: '',
                duplicate: false,
                unresolved: false,
                children: [],
              },
            ],
          },
          {
            group: 'org.springframework',
            name: 'spring-core',
            version: '6.0.13',
            requested: '6.0.13',
            duplicate: true,
            unresolved: false,
            children: [],
          },
        ],
      },
      {
        group: 'com.acme',
        name: 'missing',
        version: '',
        requested: '',
        duplicate: false,
        unresolved: true,
        children: [],
      },
    ],
  }
}

test('★ 负载解析：标记行 + 树结构齐全；缺标记 / 坏 JSON 返回 undefined', () => {
  const parsed = parseGradleDepsPayload(`noise\n${depsMarker(payload())}\nBUILD SUCCESSFUL`)
  assert.equal(parsed.configuration, 'compileClasspath')
  assert.equal(parsed.projectPath, ':')
  assert.equal(parsed.graph.length, 2)
  assert.equal(parsed.graph[0].children.length, 2)

  assert.equal(parseGradleDepsPayload('BUILD SUCCESSFUL'), undefined)
  assert.equal(
    parseGradleDepsPayload(`DSH_GRADLE_DEPS:${Buffer.from('{oops', 'utf8').toString('base64')}`),
    undefined,
  )
})

test('★ 树投影：children 逐层保留；duplicate / unresolved 标记透传；空 name 丢掉', () => {
  const tree = dependencyTreeOf({
    ...payload(),
    graph: [
      ...payload().graph,
      { group: 'com.acme', name: '', version: '1' },
    ],
  })
  assert.equal(tree.length, 2, '空 name 的节点不占行')
  const web = tree[0]
  assert.equal(web.name, 'spring-boot-starter-web')
  assert.equal(web.children.length, 2)
  const core = web.children[0]
  assert.equal(core.name, 'spring-core')
  assert.equal(core.children[0].name, 'spring-jcl')
  assert.equal(web.children[1].duplicate, true, "重复出现的模块带 (*)")
  assert.equal(web.children[1].children.length, 0, '(*) 节点不再展开')
  assert.equal(tree[1].unresolved, true)
})

test('★ 树投影：坏形状不抛（children 不是数组按空；缺字段按空串）；超深负载截断', () => {
  const tree = dependencyTreeOf({
    projectPath: ':',
    configuration: 'compileClasspath',
    graph: [
      { group: 'com.acme', name: 'lib', version: '1', children: 'oops' },
      { group: 'com.acme', name: 'no-version', children: [] },
    ],
  })
  assert.deepEqual(tree[0].children, [])
  assert.equal(tree[1].version, undefined)

  // 40 层深的负载：解析不炸，深度上限之后不再往下走。
  let node = { group: 'com.acme', name: 'leaf', version: '1', children: [] }
  for (let index = 0; index < 40; index += 1) {
    node = { group: 'com.acme', name: `level-${String(index)}`, version: '1', children: [node] }
  }
  const deep = dependencyTreeOf({ projectPath: ':', configuration: 'c', graph: [node] })
  let depth = 0
  let cursor = deep[0]
  while (cursor.children.length > 0) {
    cursor = cursor.children[0]
    depth += 1
  }
  assert.ok(depth <= 32, `深度上限必须生效（实际 ${String(depth)}）`)
})

test('★ 视图：warning 标记行 + 环境告警合并且去空；truncated 透传', () => {
  const warn = (code, message) =>
    `DSH_GRADLE_WARN:${Buffer.from(JSON.stringify({ code, message }), 'utf8').toString('base64')}`
  const text = [
    depsMarker({ ...payload(), truncated: true }),
    warn('gradle.dependency-unresolved', 'com.acme:missing:1.0'),
  ].join('\n')
  const view = gradleDependencyViewOf(text, {
    configuration: 'compileClasspath',
    warnings: [{ code: 'gradle.warning', message: 'existing' }],
  })
  assert.equal(view.configuration, 'compileClasspath')
  assert.equal(view.truncated, true)
  assert.equal(view.dependencies[0].name, 'spring-boot-starter-web')
  assert.deepEqual(view.warnings.map((warning) => warning.code), [
    'gradle.warning',
    'gradle.dependency-unresolved',
  ])
})

test('★ 没有依赖负载：返回空视图 + 稳定告警（面板给"看输出/重试"，不是空白）', () => {
  const view = gradleDependencyViewOf('BUILD SUCCESSFUL', {
    configuration: 'runtimeClasspath',
    warnings: [],
  })
  assert.deepEqual(view.dependencies, [])
  assert.equal(view.configuration, 'runtimeClasspath')
  assert.equal(view.warnings[0].code, 'gradle.no-deps-output')
  assert.equal(view.truncated, undefined)
})
