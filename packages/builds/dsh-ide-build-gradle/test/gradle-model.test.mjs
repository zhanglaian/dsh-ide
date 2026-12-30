/**
 * **Gradle 模型解析**（票 03）：init script 的标记行 → `GradleModel`。
 *
 * 这一层是「真 Gradle 输出」与「面板数据」之间唯一的翻译层，全部纯函数：
 * base64 / JSON / group 归一 / IDEA 排序都不需要起进程，单测毫秒级。
 *
 * 判据全部来自 spec 的「契约」与「数据源」：根项目路径是空串、`Build Setup`
 * 保留原文、IDEA 的 7 个分组顺序、未分组进 `other`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  IDEA_GROUP_ORDER,
  decodeGradleText,
  decodeGradleWarnings,
  gradleModelOf,
  normalizeGradleGroup,
  parseGradleModelPayload,
  sortGradleGroups,
} = await import('../lib/build/gradle/model.js')
const { projectPathsOfSettings } = await import('../lib/project-paths.js')

/** 把一段 JSON 编成 init script 打印的 base64。 */
function marker(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

/** 一条模型负载（根 + 一个子模块，含未分组任务）。 */
function payload() {
  return {
    gradleVersion: '8.9',
    projects: [
      {
        path: ':',
        name: 'shop',
        dir: '/ws',
        buildFile: '/ws/build.gradle.kts',
        tasks: [
          { name: 'verification', path: ':verification', projectPath: ':', group: 'verification', description: '' },
          { name: 'assemble', path: ':assemble', projectPath: ':', group: 'build', description: 'Assembles the outputs' },
          { name: 'bootRun', path: ':bootRun', projectPath: ':', group: 'application', description: 'Runs the app' },
          { name: 'doThing', path: ':doThing', projectPath: ':', group: '', description: '' },
        ],
      },
      {
        path: ':app',
        name: 'app',
        dir: '/ws/app',
        buildFile: '/ws/app/build.gradle',
        tasks: [
          { name: 'test', path: ':app:test', projectPath: ':app', group: 'verification', description: '' },
          { name: 'bootRun', path: ':app:bootRun', projectPath: ':app', group: 'application', description: '' },
        ],
      },
    ],
    configurations: [
      { name: 'runtimeClasspath', description: '', resolvable: true },
      { name: 'compileClasspath', description: 'Compile classpath', resolvable: true },
      { name: 'runtimeClasspath', description: '', resolvable: false },
      { name: 'implementation', description: '', resolvable: false },
    ],
  }
}

const META = {
  root: '/ws',
  commandSource: 'wrapper',
  commandLabel: './gradlew',
  fetchedAt: 1234,
  warnings: [],
}

test('★ 标记行解码：base64 JSON 原样还原；没有标记 / 坏 base64 / 坏 JSON 返回 undefined', () => {
  const text = `noise\nDSH_GRADLE_MODEL:${marker({ projects: [] })}\nBUILD SUCCESSFUL\n`
  assert.deepEqual(parseGradleModelPayload(text), { projects: [], configurations: [] })

  assert.equal(parseGradleModelPayload('BUILD SUCCESSFUL'), undefined, '没有标记 → undefined')
  assert.equal(parseGradleModelPayload('DSH_GRADLE_MODEL:!!!not-base64!!!'), undefined, '坏 base64 → undefined')
  assert.equal(
    parseGradleModelPayload(`DSH_GRADLE_MODEL:${Buffer.from('{not json', 'utf8').toString('base64')}`),
    undefined,
    '坏 JSON → undefined',
  )
})

test('★ 标记行解码：CRLF 行尾与前后空白不影响', () => {
  const text = `  DSH_GRADLE_MODEL:${marker({ projects: [] })}\r\n`
  assert.deepEqual(parseGradleModelPayload(text), { projects: [], configurations: [] })
})

test('★ decodeGradleText：任意标记都认，且只取第一段负载', () => {
  const text = `a\nDSH_GRADLE_DEPS:${Buffer.from('{"x":1}', 'utf8').toString('base64')}\nb`
  assert.equal(decodeGradleText(text, 'DSH_GRADLE_DEPS:'), '{"x":1}')
  assert.equal(decodeGradleText(text, 'DSH_GRADLE_MODEL:'), undefined)
})

test('★ group 归一：空 / 缺省 → other；Build Setup 保留原文；自定义分组不动', () => {
  assert.equal(normalizeGradleGroup(''), 'other')
  assert.equal(normalizeGradleGroup(undefined), 'other')
  assert.equal(normalizeGradleGroup('   '), 'other')
  assert.equal(normalizeGradleGroup('Build Setup'), 'Build Setup', 'IDEA 的原文必须保留（大小写不能改）')
  assert.equal(normalizeGradleGroup('build'), 'build')
  assert.equal(normalizeGradleGroup('distribution'), 'distribution')
})

test('★ IDEA 分组顺序：application → build → Build Setup → documentation → help → other → verification，其余按字母', () => {
  assert.deepEqual(IDEA_GROUP_ORDER, [
    'application',
    'build',
    'Build Setup',
    'documentation',
    'help',
    'other',
    'verification',
  ])
  assert.deepEqual(
    sortGradleGroups(['verification', 'distribution', 'help', 'Build Setup', 'application', 'other', 'documentation', 'build', 'android']),
    ['application', 'build', 'Build Setup', 'documentation', 'help', 'other', 'verification', 'android', 'distribution'],
  )
})

test('★ gradleModelOf：根项目 path → 空串、任务路径/分组齐全、项目根优先', () => {
  const model = gradleModelOf(payload(), META)
  assert.deepEqual(
    model.projects.map((project) => [project.path, project.name, project.dir]),
    [
      ['', 'shop', ''],
      [':app', 'app', 'app'],
    ],
    '根项目路径是空串、目录也是空串；子模块目录是工作区相对路径',
  )
  assert.equal(model.commandSource, 'wrapper')
  assert.equal(model.commandLabel, './gradlew')
  assert.equal(model.gradleVersion, '8.9')
  assert.equal(model.fetchedAt, 1234)

  const root = model.projects[0]
  assert.deepEqual(
    root.tasks.map((task) => [task.group, task.name, task.path, task.projectPath]),
    [
      ['application', 'bootRun', ':bootRun', ''],
      ['build', 'assemble', ':assemble', ''],
      ['other', 'doThing', ':doThing', ''],
      ['verification', 'verification', ':verification', ''],
    ],
    '任务按 IDEA 分组顺序、组内按名字排；根项目的 projectPath 是空串',
  )
  assert.equal(root.tasks[1].description, 'Assembles the outputs')
  assert.equal(model.projects[1].tasks[0].path, ':app:bootRun', '子模块任务保留完整路径')
  assert.deepEqual(
    model.projects.map((project) => project.buildFile),
    ['build.gradle.kts', 'app/build.gradle'],
    '实际构建文件（Kotlin DSL / Groovy）按工作区相对路径进模型',
  )
})

test('★ gradleModelOf：没有 / 工作区外的构建文件不硬塞 buildFile（菜单据此禁用）', () => {
  const missing = payload()
  delete missing.projects[0].buildFile
  missing.projects[1].buildFile = '/elsewhere/app/build.gradle'
  const model = gradleModelOf(missing, META)
  assert.equal(model.projects[0].buildFile, undefined)
  assert.equal(model.projects[1].buildFile, undefined)
})

test('★ gradleModelOf：configuration 去重、resolvable 取或、按名字排序', () => {
  const model = gradleModelOf(payload(), META)
  assert.deepEqual(
    model.configurations.map((configuration) => [configuration.name, configuration.resolvable]),
    [
      ['compileClasspath', true],
      ['implementation', false],
      ['runtimeClasspath', true],
    ],
  )
  assert.equal(model.configurations[0].description, 'Compile classpath')
})

test('★ gradleModelOf：init script 给的相对目录原样收下（符号链接场景）', () => {
  const relative = payload()
  relative.projects[0].dir = ''
  relative.projects[1].dir = 'app'
  const model = gradleModelOf(relative, META)
  assert.deepEqual(model.projects.map((project) => project.dir), ['', 'app'])
})

test('★ gradleModelOf：工作区外的 projectDir 不硬造相对路径（保留绝对路径）', () => {
  const outside = payload()
  outside.projects[1].dir = '/elsewhere/app'
  const model = gradleModelOf(outside, META)
  assert.equal(model.projects[1].dir, '/elsewhere/app')
})

test('★ 告警标记行：JSON 对象 / 纯文本 / 坏负载都能收敛成 GradleWarning', () => {
  const text = [
    `DSH_GRADLE_WARN:${Buffer.from(JSON.stringify({ code: 'gradle.dependency-unresolved', message: 'g:n:1.0' }), 'utf8').toString('base64')}`,
    `DSH_GRADLE_WARN:${Buffer.from('plain warning', 'utf8').toString('base64')}`,
    'DSH_GRADLE_WARN:%%%not-base64%%%',
    'unrelated',
  ].join('\n')
  assert.deepEqual(decodeGradleWarnings(text), [
    { code: 'gradle.dependency-unresolved', message: 'g:n:1.0' },
    { code: 'gradle.warning', message: 'plain warning' },
    { code: 'gradle.warning', message: '%%%not-base64%%%' },
  ])
})

test('include 解析仍是同一份实现：:a:b → 目录 a/b（模型与构建链路共用）', () => {
  assert.deepEqual(projectPathsOfSettings("include 'a:b'\n"), [{ path: ':a:b', dir: 'a/b' }])
})

// ───────────────────── 票 09：Reveal in build.gradle 的纯逻辑 ─────────────────────

const { gradleDependencyLine, gradleBuildFileCandidates } = await import(
  '../lib/build/gradle/reveal.js'
)

test('★ 构建文件候选：Kotlin DSL 在前（build.gradle.kts 存在时 Gradle 用它），根项目也带前缀', () => {
  assert.deepEqual(gradleBuildFileCandidates(''), ['build.gradle.kts', 'build.gradle'])
  assert.deepEqual(gradleBuildFileCandidates('app'), ['app/build.gradle.kts', 'app/build.gradle'])
  assert.deepEqual(gradleBuildFileCandidates('app/'), ['app/build.gradle.kts', 'app/build.gradle'])
})

test('★ 依赖声明行：按 group:name[:version] 字面量定位（引号边界，避免 lib 命中 library）', () => {
  const groovy = [
    'dependencies {',
    "  implementation 'com.acme:lib:1.2'",
    "  testImplementation 'com.acme:library:9.9'",
    '}',
  ].join('\n')
  assert.equal(gradleDependencyLine(groovy, 'com.acme:lib:1.2'), 2)
  assert.equal(gradleDependencyLine(groovy, 'com.acme:lib'), 2, '带版本的请求先命中版本行，再退回 group:name')
  assert.equal(gradleDependencyLine(groovy, 'com.acme:library'), 3, 'lib 不能命中 library')

  const kotlin = [
    'dependencies {',
    '    implementation("org.springframework.boot:spring-boot-starter-web:3.1.5")',
    '    implementation(project(":app"))',
    '}',
  ].join('\n')
  assert.equal(gradleDependencyLine(kotlin, 'org.springframework.boot:spring-boot-starter-web:3.1.5'), 2)

  const noVersion = 'implementation("com.acme:lib:${version}")'
  assert.equal(gradleDependencyLine(noVersion, 'com.acme:lib:1.2'), 1, '变量版本也能按 group:name 命中')
  assert.equal(gradleDependencyLine('dependencies { }', 'com.acme:lib'), undefined)
  assert.equal(gradleDependencyLine('implementation com.acme.lib', 'com.acme:lib'), undefined)
})
