/**
 * Maven 工具窗的**纯解析**单测。
 *
 * 这一层错了的症状都很隐蔽：
 * - 把 profile 里的 `<modules>` 当项目级模块 → 工具窗里出现**永远不存在的模块**（`xml.ts` 文件头记过）；
 * - 依赖树按"行首有几个空格"算层级 → `|  +-` 这种写法的缩进和层级对不上，树会错行；
 * - `(omitted for conflict …)` 被吃掉 → 用户以为那个依赖真的在 classpath 里。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'

const lib = '../lib/build/maven/'
const { parsePom, parseDependencyTree, LIFECYCLE_PHASES, coordinatesOf, isAggregator, diagnosePom, profilesArgv, reconcileProfiles, annotateDependencyTree, dependencyDeclarationLine } = await import(`${lib}model.js`)
const { parentChainOf, directDependenciesOf, workspacePomFingerprint } = await import(`${lib}deps.js`)
const {
  dependencyCacheDir,
  dependencyCacheFile,
  dependencyCacheFileName,
  dependencyCacheKey,
  readDependencyCache,
  writeDependencyCache,
} = await import(`${lib}dependency-cache.js`)
const { classpathCacheDir } = await import(`${lib}classpath-cache.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/**
 * 跑一条**异步**断言（缓存读写要真落临时目录）。
 * @param name - 断言名。
 * @param fn - 断言体（可 await）。
 */
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/** 一个真实形态的聚合 pom。 */
const AGGREGATOR = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.3.5</version>
  </parent>
  <groupId>com.shop</groupId>
  <artifactId>shop-root</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <packaging>pom</packaging>
  <modules>
    <module>order-service</module>
    <module>common</module>
  </modules>
  <profiles>
    <profile>
      <id>dev</id>
      <activation><activeByDefault>true</activeByDefault></activation>
      <modules><module>ghost-module</module></modules>
    </profile>
    <profile>
      <id>prod</id>
    </profile>
  </profiles>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
      <plugin>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.13.0</version>
      </plugin>
    </plugins>
    <pluginManagement>
      <plugins>
        <plugin>
          <artifactId>maven-surefire-plugin</artifactId>
          <version>3.2.5</version>
        </plugin>
        <plugin>
          <artifactId>maven-compiler-plugin</artifactId>
          <version>9.9.9</version>
        </plugin>
      </plugins>
    </pluginManagement>
  </build>
  <repositories>
    <repository>
      <id>aliyun</id>
      <url>https://maven.aliyun.com/repository/public</url>
    </repository>
  </repositories>
</project>
`

check('★ 模块只取**项目级** `<modules>`，profile 里的是幽灵模块不能算', () => {
  const pom = parsePom(AGGREGATOR)
  assert.deepEqual(pom.modules, ['order-service', 'common'])
  assert.ok(!pom.modules.includes('ghost-module'))
})

check('坐标与打包：groupId / artifactId / version / packaging=pom', () => {
  const pom = parsePom(AGGREGATOR)
  assert.equal(pom.groupId, 'com.shop')
  assert.equal(pom.artifactId, 'shop-root')
  assert.equal(pom.version, '1.0.0-SNAPSHOT')
  assert.equal(pom.packaging, 'pom')
  assert.equal(coordinatesOf(pom), 'com.shop:shop-root:1.0.0-SNAPSHOT')
})

check('parent 段能读出来（version 缺省时用它兜底）', () => {
  const pom = parsePom(AGGREGATOR)
  assert.deepEqual(pom.parent, {
    groupId: 'org.springframework.boot',
    artifactId: 'spring-boot-starter-parent',
    version: '3.3.5',
  })
})

check('profiles：id + activeByDefault（没有 activation 的算未激活）', () => {
  const pom = parsePom(AGGREGATOR)
  assert.deepEqual(
    pom.profiles.map((profile) => [profile.id, profile.activeByDefault]),
    [['dev', true], ['prod', false]],
  )
})

check('★ 插件：`<plugins>` 与 `<pluginManagement><plugins>` 都收，同名只留先出现的', () => {
  const pom = parsePom(AGGREGATOR)
  assert.deepEqual(
    pom.plugins.map((plugin) => `${plugin.groupId ?? 'default'}:${plugin.artifactId}@${plugin.version ?? '-'}`),
    [
      'org.springframework.boot:spring-boot-maven-plugin@-',
      'default:maven-compiler-plugin@3.13.0',
      'default:maven-surefire-plugin@3.2.5',
    ],
  )
})

check('repositories：id + url', () => {
  const pom = parsePom(AGGREGATOR)
  assert.deepEqual(pom.repositories, [{ id: 'aliyun', url: 'https://maven.aliyun.com/repository/public' }])
})

check('空 pom / 缺字段不抛：packaging 默认 jar、坐标显示成 ?', () => {
  const pom = parsePom('<project></project>')
  assert.equal(pom.packaging, 'jar')
  assert.deepEqual(pom.modules, [])
  assert.deepEqual(pom.profiles, [])
  assert.equal(coordinatesOf(pom), '?:?:?')
})

check('isAggregator：只有 pom 打包算聚合模块', () => {
  assert.equal(isAggregator('pom'), true)
  assert.equal(isAggregator('jar'), false)
})

check('生命周期是固定的 9 个 phase', () => {
  assert.deepEqual([...LIFECYCLE_PHASES], [
    'clean', 'validate', 'compile', 'test', 'package', 'verify', 'install', 'site', 'deploy',
  ])
})

// ─────────────────────────── 依赖树 ───────────────────────────

const TREE = `[INFO] --- maven-dependency-plugin:3.6.1:tree (default-cli) @ order-service ---
[INFO] com.shop:order-service:jar:1.0.0-SNAPSHOT
[INFO] +- org.springframework.boot:spring-boot-starter-web:jar:3.3.5:compile
[INFO] |  +- org.springframework:spring-web:jar:6.1.14:compile
[INFO] |  |  \\- org.springframework:spring-core:jar:6.1.14:compile
[INFO] |  \\- org.springframework.boot:spring-boot-starter-json:jar:3.3.5:compile
[INFO] +- com.shop:common:jar:1.0.0-SNAPSHOT:compile (version managed from 1.2.0)
[INFO] \\- org.projectlombok:lombok:jar:1.18.34:provided (optional)
[INFO]    \\- org.slf4j:slf4j-api:jar:2.0.16:compile (omitted for conflict with 2.0.16)
`

check('★ 依赖树：层级按 3 字符前缀算，`|  ` 与 `   ` 都算一层', () => {
  const nodes = parseDependencyTree(TREE)
  assert.deepEqual(
    nodes.map((node) => `${'  '.repeat(node.depth)}${node.artifactId}@${node.version}`),
    [
      'order-service@1.0.0-SNAPSHOT',
      '  spring-boot-starter-web@3.3.5',
      '    spring-web@6.1.14',
      '      spring-core@6.1.14',
      '    spring-boot-starter-json@3.3.5',
      '  common@1.0.0-SNAPSHOT',
      '  lombok@1.18.34',
      '    slf4j-api@2.0.16',
    ],
  )
})

check('scope 与 note 都带出来（`provided` / `version managed from`）', () => {
  const nodes = parseDependencyTree(TREE)
  const lombok = nodes.find((node) => node.artifactId === 'lombok')
  assert.equal(lombok.scope, 'provided')
  const common = nodes.find((node) => node.artifactId === 'common')
  assert.equal(common.note, 'version managed from 1.2.0')
  const slf4j = nodes.find((node) => node.artifactId === 'slf4j-api')
  assert.equal(slf4j.note, 'omitted for conflict with 2.0.16')
})

check('没有 `[INFO]` 前缀 / CRLF 也能解析（-Dstyle.color=never 之类）', () => {
  const plain = 'com.shop:a:jar:1.0\r\n+- org.slf4j:slf4j-api:jar:2.0.16:compile\r\n'
  const nodes = parseDependencyTree(plain)
  assert.equal(nodes.length, 2)
  assert.equal(nodes[1].depth, 1)
})

check('认不出的行跳过（插件日志、空行不产生垃圾节点）', () => {
  const messy = '[INFO] --- plugin ---\n\n[INFO] BUILD SUCCESS\n[INFO] not:a:coordinate\n[INFO] com.shop:a:jar:1.0'
  const nodes = parseDependencyTree(messy)
  assert.deepEqual(nodes.map((node) => node.artifactId), ['a'])
})

check('空输入 → 空数组（不是 `[undefined]`）', () => {
  assert.deepEqual(parseDependencyTree(''), [])
})

// ── 票 15：坏 pom 的**带行号**诊断（不再静默丢模块） ──

check('★ 坏 pom 带行号诊断：标签错配指到出错行', () => {
  const broken = [
'<project>',
'  <modelVersion>4.0.0</modelVersion>',
'  <modules>',
'    <module>order-service</module>',
'  </modelVersion>',
'</project>',
  ].join('\n')
  const problems = diagnosePom(broken)
  assert.ok(problems.length > 0, '坏 pom 必须报诊断（不再静默）')
  assert.ok(problems.some((problem) => problem.line === 5), '诊断要带行号（错在第 5 行）')
  assert.ok((problems[0]?.message ?? '').length > 0, '诊断要有可读原因')
})

check('★ 坏 pom 诊断：未闭合标签 / 合法 pom 不误报', () => {
  const unclosed = diagnosePom('<project>\n  <modelVersion>4.0.0</modelVersion>\n')
  assert.ok(unclosed.some((problem) => /not closed/u.test(problem.message)), '未闭合标签要报 not closed')
  assert.deepEqual(diagnosePom('<project><modelVersion>4.0.0</modelVersion></project>'), [], '合法 pom 不能误报')
})

// 真机回归：ruoyi-vue-pro 的根 pom 把 xmlns / schemaLocation 写成 3 行。
// 按行跑正则时 `<project ...>` 永远匹配不上，文件末尾的 `</project>` 被误报成
// "unexpected closing </project> without an opening tag"，41 个模块 41 条假诊断。
check('★ 多行根标签（xmlns 跨行）不能把 </project> 误报成没有开标签', () => {
  const pom = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<project xmlns="http://maven.apache.org/POM/4.0.0"',
    '         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">',
    '  <modelVersion>4.0.0</modelVersion>',
    '  <properties>',
    '    <java.version>17</java.version>',
    '  </properties>',
    '</project>',
  ].join('\n')
  assert.deepEqual(diagnosePom(pom), [], '多行根标签是合法 pom，不能有诊断')
})

check('注释里的标签不参与配对（注释里常粘着没闭合的碎片）', () => {
  const pom = [
    '<project>',
    '<!--        <module>gone (临时注释，故意没有闭合) -->',
    '  <modelVersion>4.0.0</modelVersion>',
    '</project>',
  ].join('\n')
  assert.deepEqual(diagnosePom(pom), [])
})


// ── 票 16：Profiles 三态 / 冲突标注 / 依赖声明行（纯函数） ──

check('★ Profiles 三态：未选/显式启用/显式停用 → -P a,!b', () => {
  assert.deepEqual(profilesArgv([], []), [])
  assert.deepEqual(profilesArgv(['dev'], []), ['-P', 'dev'])
  assert.deepEqual(profilesArgv(['dev'], ['prod']), ['-P', 'dev,!prod'])
  assert.deepEqual(profilesArgv([], ['prod']), ['-P', '!prod'], '停用 activeByDefault 用 !id')
  assert.deepEqual(profilesArgv(['dev', 'dev'], ['prod', 'prod']), ['-P', 'dev,!prod'], '去重')
})

check('★ Profiles 对账：丢弃已不存在的 id；disabled 只来自 defaults', () => {
  const state = reconcileProfiles(
    { selected: ['dev', 'gone'], disabled: ['prod', 'stale', 'dev'] },
    ['dev', 'prod'],
    ['prod'],
  )
  assert.deepEqual(state, { selected: ['dev'], disabled: ['prod'] }, 'stale/gone 被丢弃，dev 不能同时 selected+disabled')
})

check('★ 依赖树冲突/managed 标注：同 GA 多版本 → conflict；omitted/version managed 标记', () => {
  const nodes = parseDependencyTree([
    '[INFO] +- com.a:lib:jar:1.0:compile',
    '[INFO] |  \\- com.a:lib:jar:2.0:runtime (omitted for conflict with com.a:lib:2.0)',
    '[INFO] +- com.b:managed:jar:3.0:compile (version managed from 2.0 by com.b:bom:1)',
  ].join('\n'))
  const annotated = annotateDependencyTree(nodes)
  const libs = annotated.filter((node) => node.artifactId === 'lib')
  assert.ok(libs.every((node) => node.conflict === true), '同 GA 多版本必须都标冲突')
  const omitted = annotated.find((node) => node.omitted === true)
  assert.equal(omitted?.version, '2.0')
  assert.equal(omitted?.omittedFor, 'com.a:lib:2.0', 'omittedFor 解析出顶掉它的坐标')
  assert.equal(annotated.find((node) => node.artifactId === 'managed')?.managed, true)
})

check('★ 依赖声明行定位：pom 里找 <artifactId> 的 1-based 行；找不到 undefined', () => {
  const pom = [
    '<project>',
    '  <dependencies>',
    '    <dependency>',
    '      <groupId>com.a</groupId>',
    '      <artifactId>lib</artifactId>',
    '    </dependency>',
    '  </dependencies>',
    '</project>',
  ].join('\n')
  assert.equal(dependencyDeclarationLine(pom, 'lib'), 5)
  assert.equal(dependencyDeclarationLine(pom, 'missing'), undefined)
})

// ── devtools-ux-pass 票 03：两段式依赖（本地直接依赖 + 父链 + 缓存键） ──

/**
 * 造一份已读进内存的 pom（父链 / 直接依赖的纯函数输入）。
 * @param dir - 模块目录。
 * @param text - pom 原文。
 * @returns `PomSource` 形状的对象。
 */
function pomSource(dir, text) {
  return { dir, text, pom: parsePom(text) }
}

check('★ 票 03：pom 直接依赖 / dependencyManagement / relativePath 解析', () => {
  const pom = [
    '<project>',
    '  <parent>',
    '    <groupId>com.shop</groupId>',
    '    <artifactId>shop-root</artifactId>',
    '    <version>1.0.0</version>',
    '    <relativePath/>',
    '  </parent>',
    '  <artifactId>order-service</artifactId>',
    '  <dependencies>',
    '    <dependency>',
    '      <groupId>org.springframework</groupId>',
    '      <artifactId>spring-web</artifactId>',
    '    </dependency>',
    '    <dependency>',
    '      <groupId>com.h2database</groupId>',
    '      <artifactId>h2</artifactId>',
    '      <version>2.2.224</version>',
    '      <scope>runtime</scope>',
    '    </dependency>',
    '  </dependencies>',
    '  <dependencyManagement>',
    '    <dependencies>',
    '      <dependency>',
    '        <groupId>org.springframework</groupId>',
    '        <artifactId>spring-web</artifactId>',
    '        <version>6.1.14</version>',
    '      </dependency>',
    '    </dependencies>',
    '  </dependencyManagement>',
    '</project>',
  ].join('\n')
  const model = parsePom(pom)
  assert.deepEqual(model.dependencies.map((dependency) => dependency.artifactId), ['spring-web', 'h2'], '只收项目级 <dependencies>')
  assert.equal(model.dependencies[1].scope, 'runtime')
  assert.equal(model.dependencyManagement[0].version, '6.1.14')
  assert.equal(model.parent.relativePath, '', '<relativePath/> 是「显式禁用相对路径」、不是缺席')
  // 没写 relativePath 时保持 undefined（Maven 默认 ../pom.xml）
  assert.equal(parsePom('<project><parent><artifactId>x</artifactId></parent></project>').parent.relativePath, undefined)
})

check('★ 票 03：父链（默认 ../pom.xml）+ 直接依赖继承/覆盖 + dependencyManagement 补版本', () => {
  const root = [
    '<project>',
    '  <groupId>com.shop</groupId>',
    '  <artifactId>shop-root</artifactId>',
    '  <version>1.0.0</version>',
    '  <packaging>pom</packaging>',
    '  <dependencyManagement>',
    '    <dependencies>',
    '      <dependency><groupId>com.x</groupId><artifactId>managed</artifactId><version>9</version></dependency>',
    '    </dependencies>',
    '  </dependencyManagement>',
    '  <dependencies>',
    '    <dependency><groupId>com.x</groupId><artifactId>parent-dep</artifactId><version>2</version></dependency>',
    '    <dependency><groupId>com.x</groupId><artifactId>overridden</artifactId><version>1</version></dependency>',
    '  </dependencies>',
    '</project>',
  ].join('\n')
  const child = [
    '<project>',
    '  <parent>',
    '    <groupId>com.shop</groupId>',
    '    <artifactId>shop-root</artifactId>',
    '    <version>1.0.0</version>',
    '  </parent>',
    '  <artifactId>order-service</artifactId>',
    '  <dependencies>',
    '    <dependency><groupId>com.x</groupId><artifactId>managed</artifactId></dependency>',
    '    <dependency><groupId>com.x</groupId><artifactId>overridden</artifactId><version>3</version></dependency>',
    '  </dependencies>',
    '</project>',
  ].join('\n')
  const poms = new Map([
    ['', pomSource('', root)],
    ['order-service', pomSource('order-service', child)],
  ])
  const chain = parentChainOf('order-service', poms)
  assert.deepEqual(chain.map((source) => source.dir), ['order-service', ''], '模块自己在前、父 pom 其次')
  assert.deepEqual(
    directDependenciesOf(chain).map((dependency) => [dependency.artifactId, dependency.version, dependency.inherited === true]),
    [
      ['managed', '9', false],
      ['overridden', '3', false],
      ['parent-dep', '2', true],
    ],
    '子覆盖父；父 pom 独有的标 inherited；版本从父链 dependencyManagement 补',
  )
  // 模块的 pom 不存在（不在 reactor）→ 空父链，不猜。
  assert.deepEqual(parentChainOf('missing', poms), [])
})

check('★ 票 03：父 pom 在 reactor 外（外部 starter-parent）→ 父链老实截断，不猜远端仓库', () => {
  const app = pomSource(
    '',
    [
      '<project>',
      '  <parent>',
      '    <groupId>org.springframework.boot</groupId>',
      '    <artifactId>spring-boot-starter-parent</artifactId>',
      '    <version>3.3.5</version>',
      '  </parent>',
      '  <artifactId>app</artifactId>',
      '</project>',
    ].join('\n'),
  )
  const chain = parentChainOf('', new Map([['', app]]))
  assert.equal(chain.length, 1, '只到工作区里能读到的那一层')
  assert.deepEqual(directDependenciesOf(chain), [])
})

check('★ 票 03：缓存键稳定性（工作区根 + 模块 + 全工作区 pom 内容指纹）', () => {
  const poms = new Map([
    ['order-service', pomSource('order-service', '<project><artifactId>a</artifactId></project>')],
    ['', pomSource('', '<project><artifactId>r</artifactId></project>')],
  ])
  const fingerprint = workspacePomFingerprint(poms)
  assert.equal(
    workspacePomFingerprint(
      new Map([
        ['', poms.get('')],
        ['order-service', poms.get('order-service')],
      ]),
    ),
    fingerprint,
    '同内容稳定（与 Map 插入顺序无关）',
  )
  assert.notEqual(
    workspacePomFingerprint(
      new Map([
        ['order-service', pomSource('order-service', '<project><artifactId>a</artifactId><packaging>jar</packaging></project>')],
        ['', poms.get('')],
      ]),
    ),
    fingerprint,
    '任何一份 pom 内容变化（含兄弟模块、mtime 不变也算）→ 换指纹',
  )
  assert.notEqual(
    workspacePomFingerprint(
      new Map([
        ['other', pomSource('other', '<project><artifactId>a</artifactId></project>')],
        ['', poms.get('')],
      ]),
    ),
    fingerprint,
    '模块目录变化 → 换指纹',
  )

  const parts = { root: 'D:/ws', module: 'order-service', fingerprint }
  assert.equal(dependencyCacheKey(parts), dependencyCacheKey({ ...parts }), '同输入稳定')
  assert.notEqual(dependencyCacheKey({ ...parts, root: 'D:/ws2' }), dependencyCacheKey(parts))
  assert.notEqual(dependencyCacheKey({ ...parts, module: 'common' }), dependencyCacheKey(parts))
  assert.notEqual(dependencyCacheKey({ ...parts, fingerprint: 'changed' }), dependencyCacheKey(parts))
  assert.match(dependencyCacheFileName(parts), /^v1-[0-9a-f]{40}\.json$/u, '版本前缀 + sha1')
})

await checkAsync('★ 票 03：磁盘缓存读写（命中 / 坏文件当未命中 / env 可指向临时目录）', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-deps-cache-'))
  const previous = process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE
  process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE = directory
  try {
    assert.equal(dependencyCacheDir(), directory, '测试不污染用户缓存')
    const file = dependencyCacheFile({ root: 'ws', module: 'order-service', fingerprint: 'fp' })
    assert.ok(file.startsWith(directory), '缓存文件落在临时目录')
    assert.equal(await readDependencyCache(file), undefined, '没有文件 → 未命中（老老实实跑 mvn）')

    const nodes = annotateDependencyTree(parseDependencyTree('[INFO] +- com.a:lib:jar:1.0:compile'))
    await writeDependencyCache(file, nodes)
    assert.deepEqual(await readDependencyCache(file), nodes, '写进去什么读出来什么')

    await writeFile(file, '{not json', 'utf8')
    assert.equal(await readDependencyCache(file), undefined, '坏文件当未命中（不把 undefined 塞进 UI）')
  } finally {
    if (previous === undefined) delete process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE
    else process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE = previous
    await rm(directory, { recursive: true, force: true })
  }
})

await checkAsync('★ IDE 缓存默认根：<ideHome>/cache/{dependencies,classpath}，随 DSH_IDE_HOME 覆盖', async () => {
  const previousDependency = process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE
  const previousClasspath = process.env.DSH_DEVTOOLS_CLASSPATH_CACHE
  const previousIdeHome = process.env.DSH_IDE_HOME
  delete process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE
  delete process.env.DSH_DEVTOOLS_CLASSPATH_CACHE
  delete process.env.DSH_IDE_HOME
  try {
    assert.equal(
      dependencyCacheDir(),
      path.join(os.homedir(), '.dsh', 'dshIDE', 'cache', 'dependencies'),
      '依赖缓存默认进新 IDE 数据根的 cache/dependencies',
    )
    assert.equal(
      classpathCacheDir(),
      path.join(os.homedir(), '.dsh', 'dshIDE', 'cache', 'classpath'),
      'classpath 缓存默认进新 IDE 数据根的 cache/classpath',
    )
    process.env.DSH_IDE_HOME = '  /data/ide  '
    assert.equal(dependencyCacheDir(), '/data/ide/cache/dependencies', 'DSH_IDE_HOME 覆盖（trim）')
    assert.equal(classpathCacheDir(), '/data/ide/cache/classpath', 'DSH_IDE_HOME 覆盖（trim）')
  } finally {
    if (previousDependency === undefined) delete process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE
    else process.env.DSH_DEVTOOLS_DEPENDENCY_CACHE = previousDependency
    if (previousClasspath === undefined) delete process.env.DSH_DEVTOOLS_CLASSPATH_CACHE
    else process.env.DSH_DEVTOOLS_CLASSPATH_CACHE = previousClasspath
    if (previousIdeHome === undefined) delete process.env.DSH_IDE_HOME
    else process.env.DSH_IDE_HOME = previousIdeHome
  }
})

// ───────────────────── Host I/O（B10 非阻塞遗留补测）─────────────────────
//
// 遗留原文：「16 的 profile 文件/下载 host I/O 缺 fake fs 单测」。分两块补：
//   1. profile 状态文件（`~/.dsh/dshIDE/maven-profiles.json`）：本机文件 I/O
//      抽到 `maven/profile-store.ts`，**可注入假 fs**，覆盖空文件 / 坏 JSON /
//      缺字段 / 其他工作区不串味 / 原子写失败（写失败、rename 失败）；
//   2. `MavenService` 的 host 端点：真 cordis `Context` + 假 `fs`/`subprocess`/
//      `runs`，覆盖下载的 wrapper 探测、`dependency:get` argv、env、失败原因，
//      以及 `mavenProfiles(Save)`/`mavenRun` 的 pom 对账与落盘接线。
//
// 生产形状不变：`createProfileStore({ fs, file })` 是**可选注入**（默认
// node:fs + 用户 home）；profile 路径多一个 `DSH_DEVTOOLS_MAVEN_PROFILES` 环境
// 变量 seam（生产不设 = 原行为），与 `dependency-cache.ts` 的 env seam 同一手法。

const { Context } = await import('@deepseek-ai/cordis')
const { MavenService } = await import('../lib/service.js')
const { createProfileStore, defaultProfileFilePath, PROFILE_FILE_ENV } = await import(
  `${lib}profile-store.js`
)
const { mavenWrapperCommand } = await import('@zhangzhian/dsh-ide-shared/maven')
const { fakeFs } = await import('./fake-fs.mjs')

/** profile 状态文件在假 fs 里的绝对路径。 */
const PROFILE_FILE = '/home/u/.dsh/dshIDE/maven-profiles.json'

/**
 * 造一个只给 `profile-store` 用的小内存 fs（读 / 写 / mkdir / rename）。
 * @param tree - 初始文件表（绝对路径 → 内容）。
 * @param options - 失败注入（`failRead` / `failWrite` / `failRename`）。
 * @returns 假 fs；`files` / `calls` 可直接断言。
 */
function fakeProfileFs(tree = {}, options = {}) {
  const files = new Map(Object.entries(tree))
  const calls = { readFile: [], writeFile: [], mkdir: [], rename: [] }
  return {
    files,
    calls,
    async readFile(file) {
      calls.readFile.push(file)
      if (options.failRead === true) {
        const error = new Error('EIO: i/o error, read')
        error.code = 'EIO'
        throw error
      }
      if (!files.has(file)) {
        const error = new Error(`ENOENT: no such file or directory, open '${file}'`)
        error.code = 'ENOENT'
        throw error
      }
      return files.get(file)
    },
    async writeFile(file, data) {
      calls.writeFile.push({ file, data })
      if (options.failWrite === true) {
        const error = new Error('ENOSPC: no space left on device, write')
        error.code = 'ENOSPC'
        throw error
      }
      files.set(file, data)
    },
    async mkdir(directory, settings) {
      calls.mkdir.push({ directory, settings })
    },
    async rename(from, to) {
      calls.rename.push({ from, to })
      if (options.failRename === true) {
        const error = new Error('EPERM: operation not permitted, rename')
        error.code = 'EPERM'
        throw error
      }
      if (!files.has(from)) throw new Error(`ENOENT: rename source missing: ${from}`)
      files.set(to, files.get(from))
      files.delete(from)
    },
  }
}

await checkAsync('★ profile I/O：读不到 / 空文件 / 坏 JSON / 非对象 JSON 都当空（不炸面板）', async () => {
  const missing = createProfileStore({ file: PROFILE_FILE, fs: fakeProfileFs() })
  assert.deepEqual(await missing.readAll(), {}, '文件不存在 → 空状态文件')
  assert.deepEqual(
    await missing.read('/ws'),
    { selected: [], disabled: [], skipTests: false },
    '没有文件时读一个工作区 = 空选择、跳过测试关闭',
  )

  for (const content of ['', '{oops', 'null', '[]', '"just a string"', '42']) {
    const store = createProfileStore({ file: PROFILE_FILE, fs: fakeProfileFs({ [PROFILE_FILE]: content }) })
    assert.deepEqual(await store.readAll(), {}, `坏内容 ${JSON.stringify(content)} 必须被当成空状态`)
  }
})

await checkAsync('★ profile I/O：缺字段 / 非字符串项被丢弃；其他工作区不串味', async () => {
  const store = createProfileStore({
    file: PROFILE_FILE,
    fs: fakeProfileFs({
      [PROFILE_FILE]: JSON.stringify({
        '/ws': { selected: ['dev', 3, null, 'prod'], disabled: ['x', {}, true] },
        '/broken': { selected: 'not-an-array' },
        '/empty': {},
        '/other': { selected: ['from-other'], disabled: [] },
        '/skip': { selected: [], disabled: [], skipTests: true },
        '/broken-skip': { selected: [], disabled: [], skipTests: 'yes' },
      }),
    }),
  })
  assert.deepEqual(
    await store.read('/ws'),
    { selected: ['dev', 'prod'], disabled: ['x'], skipTests: false },
    '非字符串项丢掉、字符串保留；缺 skipTests 按关闭',
  )
  assert.deepEqual(
    await store.read('/broken'),
    { selected: [], disabled: [], skipTests: false },
    '字段类型不对 → 空选择（手改坏文件不崩）',
  )
  assert.deepEqual(await store.read('/empty'), { selected: [], disabled: [], skipTests: false }, '缺字段 → 空选择')
  assert.deepEqual(
    await store.read('/missing'),
    { selected: [], disabled: [], skipTests: false },
    '没有这个工作区的条目 → 空选择',
  )
  assert.deepEqual(
    await store.read('/other'),
    { selected: ['from-other'], disabled: [], skipTests: false },
    '别的工作区条目不影响本工作区',
  )
  assert.deepEqual(await store.read('/skip'), { selected: [], disabled: [], skipTests: true }, 'skipTests=true 读回 true')
  assert.deepEqual(
    await store.read('/broken-skip'),
    { selected: [], disabled: [], skipTests: false },
    'skipTests 非布尔值 → 按关闭（手改坏文件不崩）',
  )
  assert.deepEqual(
    Object.keys(await store.readAll()).sort(),
    ['/broken', '/broken-skip', '/empty', '/other', '/skip', '/ws'],
    'readAll 保留全量',
  )
})

await checkAsync('★ profile I/O：原子写 = mkdir -p → .tmp → rename，且能原样读回', async () => {
  const payload = {
    '/ws': { selected: ['dev'], disabled: [] },
    '/other': { selected: [], disabled: ['prod'] },
  }
  const fs = fakeProfileFs()
  const store = createProfileStore({ file: PROFILE_FILE, fs })
  await store.write(payload)

  assert.deepEqual(fs.calls.mkdir, [{ directory: '/home/u/.dsh/dshIDE', settings: { recursive: true } }], '先建目录（用户 home 下可能还没 .dsh/dshIDE）')
  assert.equal(fs.calls.writeFile.length, 1)
  assert.equal(fs.calls.writeFile[0].file, `${PROFILE_FILE}.tmp`, '先写同目录 .tmp（写一半崩掉不会留半个 JSON）')
  assert.deepEqual(JSON.parse(fs.calls.writeFile[0].data), payload, '落盘内容与入参一致')
  assert.deepEqual(fs.calls.rename, [{ from: `${PROFILE_FILE}.tmp`, to: PROFILE_FILE }], '再 rename 成正式文件（原子替换）')
  assert.equal(fs.files.has(`${PROFILE_FILE}.tmp`), false, '临时文件不会留下')
  assert.deepEqual(await store.readAll(), payload, '写进去什么读出来什么')
})

await checkAsync('★ profile I/O：写失败 / rename 失败 → 向上抛且旧文件原样保留（没有半截 JSON）', async () => {
  const old = JSON.stringify({ '/ws': { selected: ['old'], disabled: [] } })
  const writeFail = fakeProfileFs({ [PROFILE_FILE]: old }, { failWrite: true })
  await assert.rejects(
    createProfileStore({ file: PROFILE_FILE, fs: writeFail }).write({
      '/ws': { selected: ['new'], disabled: [] },
    }),
    /ENOSPC/,
    '写 .tmp 失败要抛（Remote 层给「保存失败」）',
  )
  assert.equal(writeFail.files.get(PROFILE_FILE), old, '旧文件必须原样保留（原子写的第一道保证）')

  const renameFail = fakeProfileFs({ [PROFILE_FILE]: old }, { failRename: true })
  await assert.rejects(
    createProfileStore({ file: PROFILE_FILE, fs: renameFail }).write({
      '/ws': { selected: ['new'], disabled: [] },
    }),
    /EPERM/,
    'rename 失败要抛',
  )
  assert.equal(renameFail.files.get(PROFILE_FILE), old, 'rename 失败时正式文件不变（第二道保证）')
})

check('profile I/O：默认路径在 ~/.dsh/dshIDE/，环境变量可覆盖（生产不设 = 原行为）', () => {
  const previous = process.env[PROFILE_FILE_ENV]
  try {
    delete process.env[PROFILE_FILE_ENV]
    const fallback = defaultProfileFilePath()
    assert.ok(fallback.endsWith(path.join('.dsh', 'dshIDE', 'maven-profiles.json')), `默认路径不对：${fallback}`)
    assert.ok(fallback.startsWith(os.homedir()), '默认路径来自用户 home')
    process.env[PROFILE_FILE_ENV] = '/tmp/dsh-test/maven-profiles.json'
    assert.equal(defaultProfileFilePath(), '/tmp/dsh-test/maven-profiles.json', 'env seam 覆盖（测试不碰真实 home）')
    process.env[PROFILE_FILE_ENV] = ''
    assert.equal(defaultProfileFilePath(), fallback, '空串视为未设置')
  } finally {
    if (previous === undefined) delete process.env[PROFILE_FILE_ENV]
    else process.env[PROFILE_FILE_ENV] = previous
  }
})

/**
 * 造一个记录请求的假子进程面（下载端点用：包一层真 mvn 是不可能的，也不需要）。
 * @param options - `exitCode` / `stderr` / `stdout` / `throws`。
 * @returns 假 subprocess。
 */
function fakeSubprocess(options = {}) {
  const calls = []
  return {
    calls,
    spawn(request) {
      calls.push(request)
      if (options.throws !== undefined) throw options.throws
      return {
        done: Promise.resolve({ exitCode: options.exitCode ?? 0 }),
        collected: {
          stdout: { readFrom: () => ({ text: options.stdout ?? '' }) },
          stderr: { readFrom: () => ({ text: options.stderr ?? '' }) },
        },
        terminate() {},
      }
    },
  }
}

/**
 * 造一个记录调用的假 core Runs 能力面。
 * @param options - `env` / `startResult`。
 * @returns 假 runs。
 */
function fakeRuns(options = {}) {
  const calls = { env: [], start: [], stop: [] }
  return {
    calls,
    async workspaceEnvironment(_scope, overrides) {
      calls.env.push(overrides)
      return options.env ?? { JAVA_HOME: '/jdk' }
    },
    async start(_scope, request) {
      calls.start.push(request)
      return options.startResult ?? { ok: true, run: { id: 'run_1' } }
    },
    async stop(_scope, runId) {
      calls.stop.push(runId)
      return { ok: false, reason: 'test' }
    },
  }
}

/**
 * 造一个能跑 host 端点的 `MavenService`（真 cordis Context + 假 fs/subprocess/runs）。
 * @param options - 工作区文件树 / 子进程行为 / runs 行为 / 根。
 * @returns 服务与三个假依赖。
 */
async function makeMavenHost(options = {}) {
  const root = options.root ?? '/ws'
  const fs = fakeFs(options.tree ?? {}, root)
  const subprocess = fakeSubprocess(options.subprocess)
  const runs = fakeRuns(options.runs)
  const ctx = new Context()
  ctx.provide('fs', fs)
  ctx.provide('subprocess', subprocess)
  ctx.provide('runs', runs)
  return { service: new MavenService(ctx), fs, subprocess, runs, root }
}

/** 一个带 dev / prod（prod activeByDefault）profile 的根 pom。 */
const PROFILES_POM = [
  '<project>',
  '  <groupId>com.shop</groupId>',
  '  <artifactId>shop-root</artifactId>',
  '  <packaging>pom</packaging>',
  '  <profiles>',
  '    <profile><id>dev</id></profile>',
  '    <profile><id>prod</id><activation><activeByDefault>true</activeByDefault></activation></profile>',
  '  </profiles>',
  '</project>',
].join('\n')

/**
 * 在临时文件上跑一段 profile 端点测试（env seam 指向临时文件，跑完恢复/删目录）。
 * @param fn - 测试体（收到 profile 文件路径）。
 */
async function withProfileFile(fn) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-maven-profiles-'))
  const file = path.join(directory, 'maven-profiles.json')
  const previous = process.env[PROFILE_FILE_ENV]
  process.env[PROFILE_FILE_ENV] = file
  try {
    await fn(file)
  } finally {
    if (previous === undefined) delete process.env[PROFILE_FILE_ENV]
    else process.env[PROFILE_FILE_ENV] = previous
    await rm(directory, { recursive: true, force: true })
  }
}

const WS = { workspaceRoot: '/ws' }

await checkAsync('★ mavenDetect：只看根 pom.xml（面板 gate 判据；不跑 Maven）', async () => {
  const withPom = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
  assert.deepEqual(await withPom.service.mavenDetect(WS), { maven: true })
  assert.equal(withPom.subprocess.calls.length, 0, '检测只 stat 文件，不起 Maven')
  const plain = await makeMavenHost({ tree: { 'build.gradle': '' } })
  assert.deepEqual(await plain.service.mavenDetect(WS), { maven: false })
})

await checkAsync('★ DSH 0.4：仅含 roots 的作用域下 mavenDetect / mavenDownload 仍使用正确根', async () => {
  const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
  const scope = {
    sessionId: 'sess-roots',
    roots: [{ host: { kind: 'local' }, rootDir: '/ws' }],
  }
  assert.deepEqual(await host.service.mavenDetect(scope), { maven: true })
  assert.deepEqual(await host.service.mavenDownload(scope, '', 'com.acme', 'lib-a', '1.0', 'sources'), {
    ok: true,
  })
  assert.equal(host.subprocess.calls[0].cwd, '/ws')
})

await checkAsync('★ 下载 I/O：wrapper 探测走 ctx.fs；dependency:get argv / cwd / env 全部来自注入面', async () => {
  const wrapper = mavenWrapperCommand(process.platform)
  const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM, [wrapper.file]: 'wrapper' } })
  const result = await host.service.mavenDownload(WS, '', 'com.acme', 'lib-a', '1.0', 'sources')
  assert.deepEqual(result, { ok: true }, '成功下载返回 {ok:true}')

  assert.equal(host.subprocess.calls.length, 1, '只跑一次 mvn')
  const request = host.subprocess.calls[0]
  assert.equal(request.cwd, '/ws', 'cwd = 工作区根')
  assert.equal(request.graceMs, 5000, '和其它 mvn 子进程同一个退出宽限')
  // Windows 上要经 cmd.exe 解析（argv 前缀 comspec /d /s /c），maven 可执行名在固定位置。
  const mavenCommand = process.platform === 'win32' ? request.argv[4] : request.argv[0]
  assert.equal(mavenCommand, wrapper.argv0, '仓库里有 wrapper → 用 wrapper（不是裸 mvn）')
  assert.ok(request.argv.includes('dependency:get'), '要跑 dependency:get')
  assert.ok(request.argv.includes('-Dartifact=com.acme:lib-a:1.0:jar:sources'), 'sources classifier')
  assert.ok(request.argv.includes('-Dtransitive=false'), '只下一个构件，不递归传递依赖')
  assert.deepEqual(request.env, { JAVA_HOME: '/jdk' }, 'env 来自 core runs 的工具链环境')
  assert.equal(host.runs.calls.env.length, 1, '取了一次工作区环境')
})

await checkAsync('★ 下载 I/O：没有 wrapper 用裸 mvn；javadoc 走 :jar:javadoc', async () => {
  const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
  const result = await host.service.mavenDownload(WS, 'common', 'com.acme', 'lib-b', '2.1', 'javadoc')
  assert.deepEqual(result, { ok: true })
  const request = host.subprocess.calls[0]
  const mavenCommand = process.platform === 'win32' ? request.argv[4] : request.argv[0]
  assert.equal(mavenCommand, 'mvn', '没有 wrapper → 裸 mvn')
  assert.ok(request.argv.includes('-Dartifact=com.acme:lib-b:2.1:jar:javadoc'), 'javadoc classifier')
})

await checkAsync('★ 下载 I/O：mvn 非 0 退出 → 可读原因（含 exit code + stderr 尾部）；spawn 抛错 → reason', async () => {
  const failed = await makeMavenHost({
    tree: { 'pom.xml': PROFILES_POM },
    subprocess: { exitCode: 1, stderr: 'line1\nCould not resolve com.acme:lib-a:1.0\nBUILD FAILURE' },
  })
  const failure = await failed.service.mavenDownload(WS, '', 'com.acme', 'lib-a', '1.0', 'sources')
  assert.equal(failure.ok, false)
  assert.match(failure.reason, /mvn dependency:get sources failed \(exit 1\)/u, '原因要带命令与退出码')
  assert.match(failure.reason, /Could not resolve com\.acme:lib-a:1\.0/u, '原因要带 stderr 尾部（用户可执行的信息）')

  const threw = await makeMavenHost({
    tree: { 'pom.xml': PROFILES_POM },
    subprocess: { throws: new Error('spawn exploded') },
  })
  const thrown = await threw.service.mavenDownload(WS, '', 'com.acme', 'lib-a', '1.0', 'javadoc')
  assert.deepEqual(thrown, { ok: false, reason: 'spawn exploded' }, 'spawn 失败也要变成可读原因、不抛穿 Remote')
})

await checkAsync('下载 I/O：不安全的模块目录在 spawn 之前就拒绝（不白起一个 mvn）', async () => {
  const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
  const result = await host.service.mavenDownload(WS, '../escape', 'com.acme', 'lib-a', '1.0', 'sources')
  assert.equal(result.ok, false)
  assert.match(result.reason, /workspace-relative|climb/u, '给可读的拒绝原因')
  assert.equal(host.subprocess.calls.length, 0, '没有起子进程')
})

await checkAsync('★ mavenProfiles：假 fs 的 pom 对账 + 空/坏 profile 文件不炸', async () => {
  await withProfileFile(async (file) => {
    const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
    assert.deepEqual(await host.service.mavenProfiles(WS), {
      selected: [],
      disabled: [],
      defaults: ['prod'],
      known: ['dev', 'prod'],
      skipTests: false,
    }, '没有持久化文件：known/defaults 来自 pom，选择为空，跳过测试默认关闭')

    await writeFile(file, '{not json', 'utf8')
    assert.deepEqual(await host.service.mavenProfiles(WS), {
      selected: [],
      disabled: [],
      defaults: ['prod'],
      known: ['dev', 'prod'],
      skipTests: false,
    }, '坏 JSON 当空状态，面板照样打开')

    // 其他工作区 / 缺字段 / stale id：读出来先过滤，再按当前 pom 对账（stale 丢弃）。
    await writeFile(
      file,
      JSON.stringify({
        '/other': { selected: ['from-other'] },
        '/ws': { selected: ['prod', 'gone', 7], disabled: ['prod'] },
      }),
      'utf8',
    )
    assert.deepEqual(await host.service.mavenProfiles(WS), {
      selected: ['prod'],
      disabled: ['prod'],
      defaults: ['prod'],
      known: ['dev', 'prod'],
      skipTests: false,
    }, '只认本工作区；pom 里不存在的 gone 丢弃；非字符串项丢弃')
  })
})

await checkAsync('★ mavenProfilesSave：对账后落盘（保留其他工作区条目）；写失败向上抛', async () => {
  await withProfileFile(async (file) => {
    await writeFile(file, JSON.stringify({ '/other': { selected: ['keep'], disabled: [] } }), 'utf8')
    const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
    const saved = await host.service.mavenProfilesSave(WS, {
      selected: ['dev', 'gone'],
      disabled: ['prod', 'stale'],
    })
    assert.deepEqual(
      saved,
      { selected: ['dev'], disabled: ['prod'], defaults: ['prod'], known: ['dev', 'prod'], skipTests: false },
      'stale 全部丢弃，prod 是默认项所以 disabled 保留',
    )

    const onDisk = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(onDisk, {
      '/other': { selected: ['keep'], disabled: [] },
      '/ws': { selected: ['dev'], disabled: ['prod'], skipTests: false },
    }, '本工作区被更新，其他工作区条目原样保留（同一台机器多个工程各自记一份）')

    // 写失败：把 env 指向一个**目录**（writeFile 会 EISDIR）→ 端点 reject，不静默失败。
    const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-maven-profiles-dir-'))
    process.env[PROFILE_FILE_ENV] = directory
    try {
      const broken = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
      await assert.rejects(
        broken.service.mavenProfilesSave(WS, { selected: ['dev'], disabled: [] }),
        (error) => error instanceof Error,
        'profile 文件写失败必须向上抛（Remote 层给保存失败）',
      )
    } finally {
      process.env[PROFILE_FILE_ENV] = file
      await rm(directory, { recursive: true, force: true })
    }
  })
})

await checkAsync('★ 跳过测试开关：随 profiles 同一行落盘，省略时沿用已存值', async () => {
  await withProfileFile(async (file) => {
    const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
    const on = await host.service.mavenProfilesSave(WS, {
      selected: [],
      disabled: [],
      skipTests: true,
    })
    assert.equal(on.skipTests, true, '保存后立即回读为 true')
    assert.equal((await host.service.mavenProfiles(WS)).skipTests, true, '重新打开面板时能读回 true')

    // 只改 profile 的调用（不带 skipTests）不能把开关冲掉。
    const profilesOnly = await host.service.mavenProfilesSave(WS, { selected: ['dev'], disabled: [] })
    assert.equal(profilesOnly.skipTests, true, '省略 skipTests 时沿用已存值')
    assert.equal((await host.service.mavenProfiles(WS)).skipTests, true)

    // 关掉也立即生效，并且落在同一行（没有第二个持久化文件）。
    await host.service.mavenProfilesSave(WS, { selected: ['dev'], disabled: [], skipTests: false })
    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(raw['/ws'], { selected: ['dev'], disabled: [], skipTests: false })
  })
})

await checkAsync('★ mavenRun：持久化的「停用默认 profile」进 argv（-P dev,!prod）', async () => {
  await withProfileFile(async (file) => {
    await writeFile(file, JSON.stringify({ '/ws': { selected: [], disabled: ['prod'] } }), 'utf8')
    const host = await makeMavenHost({ tree: { 'pom.xml': PROFILES_POM } })
    const result = await host.service.mavenRun(WS, '', ['package'], ['dev'])
    assert.equal(result.ok, true, '起 run 成功（走注入的 core Runs 面）')
    assert.equal(host.runs.calls.start.length, 1)
    const argv = host.runs.calls.start[0].argv
    assert.ok(argv.includes('-P'), '带 -P')
    assert.ok(argv.includes('dev,!prod'), '显式启用的 dev + 停用 activeByDefault 的 prod（D-B6-1 三态）')
    assert.deepEqual(host.runs.calls.start[0].origin, { source: 'maven', label: 'root package' })
  })
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
