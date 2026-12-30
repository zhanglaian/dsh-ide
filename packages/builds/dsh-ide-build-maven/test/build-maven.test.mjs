/**
 * **Maven 构建工具适配器**（票 12）的单测。
 *
 * 验收判据：
 * - 有根 pom 的工作区 `detect` 为 true，项目模型里含根单元（`dir: ''`）与各模块；
 * - `unitForFile` 与既有的 `moduleOf` 语义一致：模块内文件归该模块（取**最长**前缀）、
 *   根目录文件归根单元、工作区外 / 越界的路径不误判；
 * - `classpath` / `compile` 不真跑 mvn：假 subprocess 记录命令形状并按 `-D…outputFile=`
 *   写出结果，断言结果透传（classpath 条目 / 编译输出）与工具链 env 注入；
 * - `lspSettings` 现在明确返回 undefined（票 14 才迁 settings.xml 提供逻辑）。
 *
 * 文件系统用 `fake-fs.mjs` 的内存实现；子进程用假 spawn 面（结构等同
 * `ctx.subprocess` 的子集），classpath 输出文件落在真实临时目录（与生产同一条读回路径）。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fakeFs } from './fake-fs.mjs'

/** 假工作区根（与 fake-fs 的命名空间一致）。 */
const ROOT = '/fake'
/** 假工具链解析出的 Maven 命令。 */
const MVN = '/opt/fake-maven/bin/mvn'

// classpath 缓存按「工作区根 + 模块 + pom 指纹」落盘：假工作区根固定为 /fake，
// 不隔离就会命中上一次运行留在用户缓存里的结果（命令根本不会 spawn）。指向临时目录。
const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-maven-adapter-cache-'))
process.env.DSH_DEVTOOLS_CLASSPATH_CACHE = cacheDir

const { createMavenBuildTool, MAVEN_BUILD_TOOL_ID } = await import('../lib/build/maven/contribution.js')

/** 假 Maven 输出文件（classpath / tree 的 `-D…outputFile=`）跑完要删的临时文件。 */
const tempFiles = new Set()

after(async () => {
  for (const file of tempFiles) await rm(file, { force: true })
  for (const dir of realWorkdirs) await rm(dir, { recursive: true, force: true })
  await rm(cacheDir, { recursive: true, force: true })
})

/** 根聚合 pom：两个模块。 */
const ROOT_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.shop</groupId>
  <artifactId>shop</artifactId>
  <version>1.0.0</version>
  <packaging>pom</packaging>
  <modules>
    <module>order-service</module>
    <module>common</module>
  </modules>
</project>`

/** 业务模块 pom：自身又聚合一个 nested 子模块（验证最长前缀）。 */
const ORDER_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.shop</groupId>
    <artifactId>shop</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>order-service</artifactId>
  <modules>
    <module>nested</module>
  </modules>
</project>`

/** nested 子模块 pom。 */
const NESTED_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.shop</groupId>
    <artifactId>order-service</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>order-nested</artifactId>
</project>`

/** common 模块 pom。 */
const COMMON_POM = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.shop</groupId>
    <artifactId>shop</artifactId>
    <version>1.0.0</version>
  </parent>
  <artifactId>common</artifactId>
</project>`

const MAIN_JAVA = `package com.shop.order;

public class OrderServiceApplication {
    public static void main(String[] args) {
        System.out.println("hi");
    }
}
`

/** 一棵最小多模块 Maven 工作区文件树。 */
function projectTree() {
  return {
    'pom.xml': ROOT_POM,
    'README.md': '# shop',
    'order-service/pom.xml': ORDER_POM,
    'order-service/src/main/java/com/shop/order/OrderServiceApplication.java': MAIN_JAVA,
    'order-service/nested/pom.xml': NESTED_POM,
    'order-service/nested/src/main/java/com/shop/nested/Nested.java': 'package com.shop.nested; public class Nested {}',
    'common/pom.xml': COMMON_POM,
    'common/src/main/java/com/shop/common/Json.java': 'package com.shop.common; public class Json {}',
  }
}

/** 假工具链窄面：记录被问了什么 kind。 */
function fakeToolchain() {
  const calls = []
  return {
    calls,
    async resolve(kind) {
      calls.push(kind)
      return kind === 'maven' ? { path: MVN, version: '3.9.9' } : undefined
    },
  }
}

/** 一个 `BuildToolContext` 形状的假上下文。 */
function fakeContext(overrides = {}) {
  const logs = []
  return {
    root: ROOT,
    platform: 'linux',
    env: { JAVA_HOME: '/opt/fake-jdk/21', PATH: '/opt/fake-jdk/21/bin:/usr/bin', SHOP_ENV: '1' },
    toolchain: fakeToolchain(),
    signal: new AbortController().signal,
    log(level, message) {
      logs.push({ level, message })
    },
    ...overrides,
  }
}

/** 造一个假 spawn 句柄（结构等同 `SubprocessHandle` 的收集输出子集）。 */
function handleOf({ exitCode, out = '', err = '' }) {
  return {
    done: Promise.resolve({ exitCode }),
    collected: {
      stdout: { readFrom: () => ({ text: out }) },
      stderr: { readFrom: () => ({ text: err }) },
    },
    terminate() {},
    waitForExit: async () => true,
  }
}

/**
 * 假子进程面：记录每次 spawn 的 spec，按命令把结果写到 `-D…outputFile=`。
 *
 * @param {object} [options] - 覆盖项。
 * @param {string[]} [options.classpathEntries] - `dependency:build-classpath` 写出的条目。
 * @param {string} [options.treeOutput] - `dependency:tree` 写出的内容。
 * @param {(joined: string) => number} [options.exitCodeFor] - 按命令行决定退出码。
 * @param {string} [options.out] - stdout。
 * @param {string} [options.err] - stderr。
 * @returns {{ spawns: object[], spawn: (spec: object) => object }} 假子进程面 + 记录。
 */
function fakeSubprocess(options = {}) {
  const { classpathEntries = [], treeOutput, exitCodeFor = () => 0, out = '', err = '' } = options
  const spawns = []
  return {
    spawns,
    spawn(spec) {
      const argv = [...spec.argv]
      const joined = argv.join(' ')
      spawns.push({ argv, spec })
      /** 把一段输出写到 argv 里的 `-D<flag>=<path>`。 */
      const writeOutput = (prefix, text) => {
        const token = argv.find((part) => part.startsWith(prefix))
        if (token === undefined) return
        const file = token.slice(prefix.length)
        writeFileSync(file, text)
        tempFiles.add(file)
      }
      if (joined.includes('dependency:build-classpath')) {
        writeOutput('-Dmdep.outputFile=', classpathEntries.join(path.delimiter))
      } else if (joined.includes('dependency:tree')) {
        writeOutput('-DoutputFile=', treeOutput ?? '')
      }
      return handleOf({ exitCode: exitCodeFor(joined), out, err })
    },
  }
}

/** 造工具 + 上下文（默认：内存文件系统、不可 spawn）。 */
function makeTool(options = {}) {
  const fs = options.fs ?? fakeFs(projectTree())
  const subprocess = options.subprocess ?? undefined
  const tool = createMavenBuildTool({
    fs: () => fs,
    subprocess: () => subprocess,
    ...(options.mavenCommand === undefined ? {} : { mavenCommand: options.mavenCommand }),
  })
  return { tool, fs, subprocess }
}

/** 项目模型里按目录找构建单元。 */
async function unitOf(tool, dir, ctx = fakeContext()) {
  const model = await tool.projectModel(ctx)
  const unit = model.units.find((candidate) => candidate.dir === dir)
  assert.ok(unit !== undefined, `项目模型里应该有 dir=${JSON.stringify(dir)} 的构建单元（实际 ${model.units.map((item) => item.dir).join(', ')}）`)
  return unit
}

/** 假 Maven 仓库里的两个依赖 jar（平台形态，与产品 `path.normalize` 后一致）。 */
const DEP_A = path.resolve(os.tmpdir(), 'dsh-fake-m2', 'dep-a.jar')
const DEP_B = path.resolve(os.tmpdir(), 'dsh-fake-m2', 'dep-b.jar')

// ───────────────────────────── 检测 / 项目模型 ─────────────────────────────

test('★ 根 pom 存在：detect 为 true，并只问工具链要环境（不读 mvn）', async () => {
  const { tool, subprocess } = makeTool()
  const ctx = fakeContext()
  assert.equal(await tool.detect(ctx), true)
  assert.equal(subprocess, undefined, 'detect 不需要子进程')
})

test('★ 没有根 pom：detect 为 false（不会被误注册成 Maven 项目）', async () => {
  const tree = projectTree()
  delete tree['pom.xml']
  const { tool } = makeTool({ fs: fakeFs(tree) })
  assert.equal(await tool.detect(fakeContext()), false)
})

test('★ 项目模型：根单元 dir 为空串、模块单元按 <modules> 递归（父子都列出）', async () => {
  const { tool } = makeTool()
  const model = await tool.projectModel(fakeContext())
  assert.deepEqual(
    model.units.map((unit) => unit.dir),
    ['', 'order-service', 'order-service/nested', 'common'],
    '根在前、子模块在后（readMavenModules 的顺序）',
  )
  assert.deepEqual(model.warnings, [])

  const root = model.units[0]
  assert.equal(root.id, 'maven:')
  assert.equal(root.name, 'shop')
  assert.equal(root.kind, 'project')
  assert.deepEqual(root.sourceRoots, ['src/main/java'])
  assert.deepEqual(root.outputDirs, ['target/classes'])
  assert.deepEqual(root.resourceDirs, ['src/main/resources'])

  const order = model.units.find((unit) => unit.dir === 'order-service')
  assert.equal(order.id, 'maven:order-service')
  assert.equal(order.name, 'order-service')
  assert.equal(order.kind, 'module')
  assert.deepEqual(order.sourceRoots, ['order-service/src/main/java'])
  assert.deepEqual(order.outputDirs, ['order-service/target/classes'])
  assert.deepEqual(order.resourceDirs, ['order-service/src/main/resources'])
  assert.equal(order.metadata?.artifactId, 'order-service')
  assert.equal(order.metadata?.declared, true, '<modules> 里声明出来的模块')
})

test('★ 契约形状：id / label / buildFiles 是 Maven 适配器该有的值', () => {
  const { tool } = makeTool()
  assert.equal(tool.id, MAVEN_BUILD_TOOL_ID)
  assert.equal(tool.id, 'maven')
  assert.equal(tool.label, 'Maven')
  assert.deepEqual(tool.buildFiles, ['pom.xml'])
  assert.equal(typeof tool.lspSettings, 'function')
})

// ───────────────────────────── unitForFile ─────────────────────────────

test('★ unitForFile：模块内文件归该模块（取最长前缀，nested 压过 order-service）', async () => {
  const { tool } = makeTool()
  const ctx = fakeContext()
  assert.equal((await tool.unitForFile(ctx, 'order-service/src/main/java/com/shop/order/A.java'))?.dir, 'order-service')
  assert.equal((await tool.unitForFile(ctx, 'order-service/nested/src/main/java/com/shop/nested/N.java'))?.dir, 'order-service/nested')
  assert.equal((await tool.unitForFile(ctx, 'common/src/main/java/com/shop/common/J.java'))?.dir, 'common')
})

test('★ unitForFile：根目录文件归根单元；前缀同名但不是子目录不误判', async () => {
  const { tool } = makeTool()
  const ctx = fakeContext()
  assert.equal((await tool.unitForFile(ctx, 'pom.xml'))?.dir, '', '根 pom 归根单元')
  assert.equal((await tool.unitForFile(ctx, 'README.md'))?.dir, '', '根目录文件归根单元')
  assert.equal((await tool.unitForFile(ctx, 'docs/guide.md'))?.dir, '', '没有一个模块覆盖时根单元兜底')
  assert.equal(
    (await tool.unitForFile(ctx, 'order-service-notes/readme.md'))?.dir,
    '',
    'order-service-notes 不是 order-service 的子目录：前缀匹配必须以 / 为边界',
  )
})

test('★ unitForFile：工作区外 / 越界 / Windows 路径写法', async () => {
  const { tool } = makeTool()
  const ctx = fakeContext()
  assert.equal(await tool.unitForFile(ctx, '../outside/App.java'), undefined, '.. 逃出工作区')
  assert.equal(await tool.unitForFile(ctx, '/etc/passwd.java'), undefined, '工作区外的绝对路径')
  assert.equal(await tool.unitForFile(ctx, 'order-service/../../outside/App.java'), undefined, '相对路径越界')
  assert.equal(
    (await tool.unitForFile(ctx, 'order-service\\src\\main\\java\\com\\shop\\order\\A.java'))?.dir,
    'order-service',
    'Windows 分隔符按同一语义归一',
  )
  assert.equal(
    (await tool.unitForFile(ctx, `${ROOT}/order-service/src/main/java/com/shop/order/A.java`))?.dir,
    'order-service',
    '工作区根开头的绝对路径也认',
  )
})

test('★ unitForFile：文件系统不可用时返回 undefined（不猜根单元）', async () => {
  const tool = createMavenBuildTool({ fs: () => undefined, subprocess: () => undefined })
  assert.equal(await tool.unitForFile(fakeContext(), 'order-service/A.java'), undefined)
})

// ───────────────────────────── classpath / compile ─────────────────────────────

test('★★ classpath：命令形状 = 工具链 mvn + -pl <模块> + dependency:build-classpath，条目透传', async () => {
  const subprocess = fakeSubprocess({ classpathEntries: [DEP_A, DEP_B] })
  const { tool } = makeTool({ subprocess })
  const ctx = fakeContext()
  const unit = await unitOf(tool, 'order-service')
  const classpath = await tool.classpath(ctx, unit)

  const spawn = subprocess.spawns.find((item) => item.argv.includes('dependency:build-classpath'))
  assert.ok(spawn !== undefined, '应该跑过一次 dependency:build-classpath')
  assert.equal(spawn.argv[0], MVN, 'argv[0] 必须是工具链解析出的 mvn（不是写死的 mvn）')
  assert.deepEqual(
    spawn.argv.slice(1, 6),
    ['-q', '-o', '-pl', 'order-service', 'dependency:build-classpath'],
    '先离线、按模块 -pl（与 dev loop 的命令拼法一致）',
  )
  assert.ok(spawn.argv.includes('-Dmdep.includeScope=runtime'), '只取 runtime scope')
  assert.equal(spawn.spec.cwd, ROOT, '-pl 的 cwd 是工作区根')
  assert.equal(spawn.spec.env.JAVA_HOME, '/opt/fake-jdk/21', '工具链 env 注入子进程（ctx.env）')
  assert.equal(spawn.spec.env.SHOP_ENV, '1', 'ctx.env 的其它项也带上')
  assert.match(spawn.spec.env.MAVEN_OPTS, /-Dfile\.encoding=UTF-8/u, 'MAVEN_OPTS 带 UTF-8 参数（与既有 mavenEnv 一致）')
  assert.ok(
    ctx.toolchain.calls.includes('maven'),
    '解析构建工具命令必须经 ToolchainPort，而不是自己猜安装位置',
  )

  assert.ok(classpath.entries.includes(DEP_A), '假 mvn 写出的依赖 jar 必须原样进 classpath')
  assert.ok(classpath.entries.includes(DEP_B))
  assert.ok(
    classpath.entries.includes(path.resolve(ROOT, 'order-service', 'target', 'classes')),
    '模块自己的 target/classes 在 classpath 里（dev loop 的同一套组装）',
  )
  assert.deepEqual(classpath.systemEntries, [], '这个工程没有 system scope 依赖')
  assert.ok(Array.isArray(classpath.warnings))
})

test('★ classpath：没有子进程能力时给可读告警、不抛', async () => {
  const { tool } = makeTool({ subprocess: undefined })
  const classpath = await tool.classpath(fakeContext(), await unitOf(tool, 'order-service'))
  assert.deepEqual(classpath.entries, [])
  assert.equal(classpath.warnings[0]?.code, 'subprocess-unavailable')
})

// ─────────────── reactor jar ↔ target/classes：一个模块只能出现一次 ───────────────
//
// 这几条用例必须铺**真实**目录：`composeClasspath` 的 pom 扫描与 `hasClassFile` 走的是
// 真实 fs（只有项目模型走 `ctx.fs`）。两边看到同一棵树，`related` / `covered` 才不是空的。

/** 铺在真实临时目录里的假工作区根（每条用例一个，顺便隔离 classpath 缓存）。 */
const realWorkdirs = []

/**
 * 把一棵 `{相对路径: 内容}` 的树写到真实临时目录，并给出与之匹配的假 fs。
 * @param {Record<string, string>} tree - 相对根的树。
 * @returns {Promise<{ root: string, fs: ReturnType<typeof fakeFs> }>} 工作区根 + 假 fs。
 */
async function realWorkspace(tree = projectTree()) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-maven-ws-'))
  realWorkdirs.push(root)
  for (const [relative, content] of Object.entries(tree)) {
    const file = path.join(root, relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content, 'utf8')
  }
  return { root, fs: fakeFs(tree, root) }
}

/** 在 pom 的 `</project>` 前插一段内容。 */
function withInjected(pom, fragment) {
  return pom.replace('</project>', `${fragment}\n</project>`)
}

/** `order-service` 声明依赖 `common`：reactor 图里的一条边。 */
const ORDER_POM_WITH_COMMON = withInjected(
  ORDER_POM,
  '  <dependencies><dependency><groupId>com.shop</groupId><artifactId>common</artifactId></dependency></dependencies>',
)

/** `order-service` 声明一个工作区里不存在的第三方依赖。 */
const ORDER_POM_WITH_MISSING_LIB = withInjected(
  ORDER_POM,
  '  <dependencies><dependency><groupId>com.shop</groupId><artifactId>missing-lib</artifactId></dependency></dependencies>',
)

/** 假本地仓库里的 reactor jar（`<artifactId>-<version>.jar`，与 install 产物同形）。 */
const COMMON_JAR = path.resolve(os.tmpdir(), 'dsh-fake-repo', 'com', 'shop', 'common', '1.0.0', 'common-1.0.0.jar')
/** 另一个 artifact 的 jar：artifactId 以 `common-` 开头，但不是 reactor 模块 `common` 的产物。 */
const COMMON_EXTRAS_JAR = path.resolve(
  os.tmpdir(),
  'dsh-fake-repo',
  'com',
  'shop',
  'common-extras',
  '1.0.0',
  'common-extras-1.0.0.jar',
)

/**
 * 条目里有没有这个文件名（避开 `/fake` 与 `D:\fake` 的路径形态差异）。
 * @param {string[]} entries - classpath 条目。
 * @param {string} name - 文件名。
 * @returns 命中时为 true。
 */
function hasEntryNamed(entries, name) {
  return entries.some((entry) => path.basename(entry) === name)
}

/**
 * 造一个「order-service 依赖 common」的工作区，并按需给 common 铺编译产物。
 * @param {object} [options] - withClasses：给 common 放一个 `.class`。
 * @returns {Promise<object>} realWorkspace 的返回值。
 */
async function workspaceWithCommon(options = {}) {
  const tree = projectTree()
  tree['order-service/pom.xml'] = ORDER_POM_WITH_COMMON
  if (options.withClasses === true) tree['common/target/classes/com/shop/common/Json.class'] = ''
  return realWorkspace(tree)
}

test('★★ classpath：没有声明的模块，它的仓库 jar 必须留在 classpath 上（不能被当成"自己的 jar"剔掉）', async () => {
  // common 不在 order-service 的 reactor 闭包里：既不该用目录替代，也不该被剔。
  // 旧实现按「工作区所有 artifactId」剔 jar，于是 common 的 jar 被剔、目录又没加 ——
  // 模块从 classpath 上凭空消失，启动时才在某个父类上报 `FileNotFoundException`。
  const ws = await realWorkspace()
  const subprocess = fakeSubprocess({ classpathEntries: [DEP_A, COMMON_JAR] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  assert.ok(
    hasEntryNamed(classpath.entries, 'common-1.0.0.jar'),
    '认不出归属的 reactor jar 必须保留：宁可多一个旧 jar，也不要让模块消失',
  )
  assert.ok(hasEntryNamed(classpath.entries, 'dep-a.jar'), '第三方 jar 照常保留')
  assert.ok(
    subprocess.spawns.every((spawn) => !spawn.argv.includes('dependency:tree')),
    'reactor 图来自工作区 pom，不再需要 dependency:tree',
  )
})

test('★★ classpath：声明了却既没编译产物也没 install → 当场告警 module-not-built', async () => {
  const ws = await workspaceWithCommon()
  const subprocess = fakeSubprocess({ classpathEntries: [DEP_A] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  const missing = classpath.warnings.filter((item) => item.code === 'module-not-built')
  assert.ok(missing.length > 0, '模块缺席必须当场说清楚，而不是等 Spring 在父类上报错')
  const commonWarning = missing.find((item) => item.message.includes('Module common'))
  assert.ok(commonWarning !== undefined, '缺席的兄弟模块要点名（这里是 common）')
  assert.match(commonWarning.message, /mvn install/u, '告警要给出下一步该做什么')
})

test('★★ classpath：声明了 + classes 存在 + 仓库没有它的 jar → 仍然在 classpath 上（不需要 install）', async () => {
  // 这正是 IDEA 的行为：模块的输出目录是项目模型的一部分，和"装没装进仓库"无关。
  const ws = await workspaceWithCommon({ withClasses: true })
  const subprocess = fakeSubprocess({ classpathEntries: [DEP_A] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  assert.ok(
    classpath.entries.includes(path.resolve(ws.root, 'common', 'target', 'classes')),
    '模块自己的 pom 声明了它，就该用它的编译产物 —— 不依赖本地仓库里有没有 jar',
  )
  assert.equal(
    classpath.warnings.filter((item) => item.code === 'module-not-built' && item.message.includes('Module common')).length,
    0,
    '有编译产物就不该报缺席',
  )
})

test('★★ classpath：classes 存在时目录替代 jar —— 两者不能同时出现', async () => {
  const ws = await workspaceWithCommon({ withClasses: true })
  const subprocess = fakeSubprocess({ classpathEntries: [COMMON_JAR] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  assert.ok(
    classpath.entries.includes(path.resolve(ws.root, 'common', 'target', 'classes')),
    '编译过的模块用目录进 restart classloader（热更靠它）',
  )
  assert.ok(
    !hasEntryNamed(classpath.entries, 'common-1.0.0.jar'),
    '目录已经替代了 jar：旧 jar 留在 classpath 上会赢得类加载，热更就永远看不到源码',
  )
})

test('★★ classpath：没有编译产物时用仓库 jar 兜底，且只出现一次；前缀相同的第三方 jar 不被误剔', async () => {
  const ws = await workspaceWithCommon()
  const subprocess = fakeSubprocess({ classpathEntries: [COMMON_JAR, COMMON_EXTRAS_JAR] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  assert.equal(
    classpath.entries.filter((entry) => path.basename(entry) === 'common-1.0.0.jar').length,
    1,
    '同一个模块在 classpath 上恰好一次（jar 兜底，不会被目录和 jar 同时带上）',
  )
  assert.ok(
    hasEntryNamed(classpath.entries, 'common-extras-1.0.0.jar'),
    '`common-extras` 不是 `common` 的 jar：坐标匹配必须落在 artifactId 与版本号的边界上',
  )
  assert.ok(
    classpath.warnings.some((warning) => warning.code === 'classes-missing'),
    '用仓库 jar 兜底要说明「这个模块没有热更」',
  )
})

test('★★ classpath：pom 声明了、清单里没有的第三方依赖 → classpath-missing-artifact', async () => {
  // 这是 IDEA「改完 pom 自动 re-import」的替代品：DSH 只能靠"声明 vs 解析结果"自检。
  const tree = projectTree()
  tree['order-service/pom.xml'] = ORDER_POM_WITH_MISSING_LIB
  const ws = await realWorkspace(tree)
  const subprocess = fakeSubprocess({ classpathEntries: [DEP_A] })
  const { tool } = makeTool({ fs: ws.fs, subprocess })
  const ctx = fakeContext({ root: ws.root })
  const classpath = await tool.classpath(ctx, await unitOf(tool, 'order-service', ctx))

  const warning = classpath.warnings.find((item) => item.code === 'classpath-missing-artifact')
  assert.ok(warning !== undefined, '声明了却解析不到，必须当场说')
  assert.match(warning.message, /missing-lib/u)
  assert.match(warning.message, /mvn install/u)
})

test('★★ compile：命令形状 = 工具链 mvn + -pl <模块> … compile，输出透传', async () => {
  const subprocess = fakeSubprocess({ exitCodeFor: () => 0, out: 'BUILD SUCCESS' })
  const { tool } = makeTool({ subprocess })
  const ctx = fakeContext()
  const unit = await unitOf(tool, 'order-service')
  const compiled = await tool.compile(ctx, unit)

  const spawn = subprocess.spawns.find((item) => item.argv.includes('compile'))
  assert.ok(spawn !== undefined, '应该跑过一次 compile')
  assert.equal(spawn.argv[0], MVN, 'argv[0] 是工具链解析出的 mvn')
  assert.ok(spawn.argv.includes('-pl') && spawn.argv.includes('order-service'), '模块选择用 -pl（reactor 里命中）')
  assert.ok(spawn.argv.includes('-o'), '先离线编译（与既有策略一致）')
  assert.ok(spawn.argv.includes('-DskipTests'), '编译跳过测试')
  assert.equal(spawn.argv.at(-1), 'compile')
  assert.equal(spawn.spec.cwd, ROOT, '-pl 的 cwd 是工作区根')
  assert.equal(spawn.spec.env.JAVA_HOME, '/opt/fake-jdk/21', '工具链 env 注入子进程（ctx.env）')

  assert.equal(compiled.ok, true)
  assert.equal(typeof compiled.ms, 'number')
  assert.equal(compiled.output, 'BUILD SUCCESS', '构建工具输出透传')
  assert.equal(compiled.reason, undefined)
  assert.ok(typeof compiled.initialLog === 'string' && compiled.initialLog.length > 0, '成功时给初始日志块')
})

test('★ compile：失败时 ok=false、可读 reason，输出透传（不伪造成功）', async () => {
  const subprocess = fakeSubprocess({
    exitCodeFor: () => 1,
    err: '[ERROR] cannot find symbol',
  })
  const { tool } = makeTool({ subprocess })
  const unit = await unitOf(tool, 'order-service')
  const compiled = await tool.compile(fakeContext(), unit)

  assert.equal(compiled.ok, false)
  assert.equal(typeof compiled.reason, 'string')
  assert.match(compiled.reason, /mvn|compile/u, '失败原因里带实际命令 / 失败事实')
  assert.equal(compiled.output, '[ERROR] cannot find symbol', 'stderr 透传成 output')
})

test('★ compile：没有子进程能力时 ok=false + 可读原因', async () => {
  const { tool } = makeTool({ subprocess: undefined })
  const compiled = await tool.compile(fakeContext(), await unitOf(tool, 'order-service'))
  assert.equal(compiled.ok, false)
  assert.match(compiled.reason, /subprocess/u)
})

// ───────────────────────────── lspSettings ─────────────────────────────

test('★ lspSettings：现在明确返回 undefined（票 14 才迁 settings.xml 提供逻辑）', async () => {
  const { tool } = makeTool()
  assert.equal(await tool.lspSettings(fakeContext()), undefined)
})

test('★ 文件系统不可用：detect false、模型为空 + 可读告警', async () => {
  const tool = createMavenBuildTool({ fs: () => undefined, subprocess: () => undefined })
  const ctx = fakeContext()
  assert.equal(await tool.detect(ctx), false)
  const model = await tool.projectModel(ctx)
  assert.deepEqual(model.units, [])
  assert.equal(model.warnings[0]?.code, 'fs-unavailable')
})

// ─────────────────────────────────────────────────────────────────────────────
// 票 14：Maven 工具链规格 / 安装器 / 候选发现（从 runs 的 toolchain 目录搬来）
//
// 这些用例原来跑在 `dsh-ide-runs/test/toolchain-acquisition.test.mjs`；实现
// 搬到 lang-java 后跟着实现在一起，**注入边界不变**（fetch / 解压 / 自检 / fs 全部
// 经 `MavenInstallDeps`，不碰网络、不起子进程）。
// ─────────────────────────────────────────────────────────────────────────────

const mavenToolchainLib = '../lib/build/maven/toolchain/'
const {
  DEFAULT_MAVEN_VERSION,
  describeMavenFailure,
  isSupportedMavenVersion,
  mavenArchiveName,
  mavenExecutableOfHome,
  mavenExtractArgv,
  mavenHomeOf,
  mavenMirrors,
  mavenSelfCheckDetail,
  mavenVersionFromOutput,
  parseMavenVersion,
  parseSha512Checksum,
  planMavenInstall,
  sha512Of,
  verifySha512,
} = await import(`${mavenToolchainLib}maven.js`)
const { installMaven } = await import(`${mavenToolchainLib}install.js`)
const { compareMavenVersions, locateDownloadedMavens } = await import(`${mavenToolchainLib}candidates.js`)
const { createMavenToolchainSpec, mavenExecutableFrom, isMavenWrapperPath } = await import(
  `${mavenToolchainLib}spec.js`
)

const TOOLCHAIN_ROOT = '/home/dev/.dsh/dshIDE/toolchains'

/** Maven 版本线 / 镜像 / 计划 ────────────────────────────────────────────── */

test('★ 计划：已装同版本 → 跳过（幂等，不重新下载）', () => {
  const plan = planMavenInstall({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    force: false,
    installed: [{ version: '3.9.9', home: '/x/maven/3.9.9', executable: '/x/maven/3.9.9/bin/mvn', usable: true }],
  })
  assert.equal(plan.kind, 'installed')
  assert.equal(plan.version, '3.9.9')
  assert.match(plan.hint, /already installed/u)
})

test('★ 计划：没指定版本时，任意可用的 3.9.x 都算已装（不为补丁号重下 9MB）', () => {
  const plan = planMavenInstall({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    force: false,
    installed: [{ version: '3.9.7', home: '/x/maven/3.9.7', executable: '/x/maven/3.9.7/bin/mvn', usable: true }],
  })
  assert.equal(plan.kind, 'installed')
  assert.equal(plan.version, '3.9.7')
})

test('计划：装了但不可用（半成品）→ 重新下载修复', () => {
  const plan = planMavenInstall({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    force: false,
    installed: [{ version: '3.9.9', home: '/x/maven/3.9.9', executable: '/x/maven/3.9.9/bin/mvn', usable: false }],
  })
  assert.equal(plan.kind, 'download')
  assert.equal(plan.version, '3.9.9')
})

test('计划：force → 即使已装也下载（覆盖）', () => {
  const plan = planMavenInstall({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    force: true,
    installed: [{ version: '3.9.9', home: '/x/maven/3.9.9', executable: '/x/maven/3.9.9/bin/mvn', usable: true }],
  })
  assert.equal(plan.kind, 'download')
})

test('计划：版本不在 3.9.x → 可读错误 + 可照抄的下一步', () => {
  const plan = planMavenInstall({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', force: false, installed: [], version: '4.0.0' })
  assert.equal(plan.kind, 'error')
  assert.match(plan.reason, /not a 3\.9\.x/u)
  assert.match(plan.hint, /3\.9\.9/u)
})

test('★ 镜像顺序：官方 Apache 归档 → Maven Central → 区域镜像（Aliyun），URL 带版本与 .sha512', () => {
  const mirrors = mavenMirrors('3.9.9')
  assert.deepEqual(
    mirrors.map((mirror) => mirror.id),
    ['apache-archive', 'maven-central', 'aliyun'],
  )
  assert.match(mirrors[0].archiveUrl, /archive\.apache\.org\/dist\/maven\/maven-3\/3\.9\.9/u)
  assert.match(mirrors[1].archiveUrl, /repo\.maven\.apache\.org\/maven2\/org\/apache\/maven\/apache-maven\/3\.9\.9/u)
  assert.match(mirrors[2].archiveUrl, /maven\.aliyun\.com/u)
  for (const mirror of mirrors) {
    assert.equal(mirror.checksumUrl, `${mirror.archiveUrl}.sha512`)
    assert.ok(mirror.archiveUrl.endsWith(mavenArchiveName('3.9.9')))
  }
})

test('版本线解析：3.9.x 合法，3.8 / 4.0 / 空串非法', () => {
  assert.equal(isSupportedMavenVersion('3.9.9'), true)
  assert.equal(isSupportedMavenVersion('3.9.11'), true)
  assert.equal(isSupportedMavenVersion('3.8.9'), false)
  assert.equal(isSupportedMavenVersion('4.0.0'), false)
  assert.equal(isSupportedMavenVersion(''), false)
})

test('路径工具：home / 可执行文件 / 解压参数（strip-components 去掉发行包顶层目录）', () => {
  assert.equal(mavenHomeOf('/root', '3.9.9'), '/root/maven/3.9.9')
  assert.equal(mavenExecutableOfHome('/root/maven/3.9.9', 'darwin'), '/root/maven/3.9.9/bin/mvn')
  assert.equal(mavenExecutableOfHome('C:\\root\\maven\\3.9.9', 'win32'), 'C:\\root\\maven\\3.9.9\\bin\\mvn.cmd')
  const argv = mavenExtractArgv('/tmp/maven.tar.gz', '/tmp/home')
  assert.deepEqual(argv.slice(0, 4), ['tar', '-x', '-f', '/tmp/maven.tar.gz'])
  assert.ok(argv.includes('--strip-components'))
  assert.ok(argv.includes('/tmp/home'))
})

test('★ SHA-512：Maven Central 的裸 hash 与 Apache 归档的 "<hash>  <文件>" 都能解析', () => {
  const hash = 'a'.repeat(128)
  assert.equal(parseSha512Checksum(hash), hash)
  assert.equal(parseSha512Checksum(`${hash}  apache-maven-3.9.9-bin.tar.gz`), hash)
  assert.equal(parseSha512Checksum(`${hash.toUpperCase()} *apache-maven-3.9.9-bin.tar.gz`), hash)
  assert.equal(parseSha512Checksum('not a checksum'), undefined)
})

test('★ SHA-512：匹配通过；不匹配 / 校验文件缺失都算失败（必须校验，不跳过）', () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const actual = sha512Of(bytes)
  assert.equal(verifySha512(actual, actual), undefined)
  assert.match(verifySha512('b'.repeat(128), actual), /sha512 mismatch/u)
  assert.match(verifySha512('', actual), /did not publish a SHA-512/u)
})

test('自检输出解析：Apache Maven 版本；JAVA_HOME 错误时细节里带 JDK 提示', () => {
  assert.equal(mavenVersionFromOutput('Apache Maven 3.9.9 (8e8579a9e76f7d015ee5ec7bfcdc97d260186937)'), '3.9.9')
  assert.equal(parseMavenVersion('Apache Maven 3.9.9 (b3c50c2)'), '3.9.9')
  assert.equal(parseMavenVersion('no maven'), undefined)
  const detail = mavenSelfCheckDetail(1, 'The JAVA_HOME environment variable is not defined correctly\n')
  assert.match(detail, /exit 1/u)
  assert.match(detail, /JDK 17\+/u)
  const spawnFail = mavenSelfCheckDetail(null, 'spawn mvn ENOENT')
  assert.match(spawnFail, /exit \?/u)
})

test('失败文案：http / checksum / extract / write / self-check 各给原因 + 下一步', () => {
  const cases = [
    ['http', /Could not download the Maven archive/u, /network\/proxy/u],
    ['checksum', /SHA-512 verification failed/u, /next mirror is tried automatically/u],
    ['extract', /Could not extract/u, /tar/u],
    ['write', /Could not write the Maven toolchain directory/u, /write permission/u],
    ['self-check', /failed its self-check/u, /JDK 17\+/u],
  ]
  for (const [stage, reasonPattern, hintPattern] of cases) {
    const failure = describeMavenFailure(stage, new Error('boom'))
    assert.match(failure.reason, reasonPattern)
    assert.match(failure.hint, hintPattern)
  }
})

/** 安装编排（注入 IO，不碰网络） ─────────────────────────────────────────── */

/**
 * 造一份内存版 IO 边界。
 * @param options - 文件树 / 下载表 / 解压与自检结果。
 * @returns `{ deps, log, fsState }`。
 */
function fakeInstallIo(options = {}) {
  const files = new Map() // path → Uint8Array（内容无关紧要，记录存在）
  const dirs = new Set()
  /** 把一个路径的所有父目录登记成目录（exists 要能认出 `<root>/maven`）。 */
  const addParents = (absolutePath) => {
    const parts = absolutePath.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/')
      if (parent !== '') dirs.add(parent)
    }
  }
  for (const path of options.files ?? []) {
    files.set(path, new Uint8Array())
    addParents(path)
  }
  const log = { fetches: [], extracts: [], selfChecks: [], removed: [], renamed: [], writes: [] }
  const bytesTable = options.archives ?? {}
  const checksumTable = options.checksums ?? {}

  const prefixMove = (from, to) => {
    for (const [path, value] of [...files]) {
      if (path === from || path.startsWith(`${from}/`)) {
        files.delete(path)
        files.set(`${to}${path.slice(from.length)}`, value)
      }
    }
    for (const dir of [...dirs]) {
      if (dir === from || dir.startsWith(`${from}/`)) {
        dirs.delete(dir)
        dirs.add(`${to}${dir.slice(from.length)}`)
      }
    }
  }

  const deps = {
    async fetchBytes(url, signal) {
      log.fetches.push(url)
      if (signal?.aborted === true) {
        const error = new Error('The operation was aborted')
        error.name = 'AbortError'
        throw error
      }
      const entry = bytesTable[url]
      if (entry === undefined) throw new Error('HTTP 404 Not Found')
      return entry
    },
    async fetchText(url) {
      log.fetches.push(url)
      const entry = checksumTable[url]
      if (entry === undefined) throw new Error('HTTP 404 Not Found')
      return entry
    },
    fs: {
      async exists(path) {
        return dirs.has(path) || files.has(path)
      },
      async listDir(path) {
        const prefix = `${path}/`
        const names = new Set()
        for (const candidate of [...dirs, ...files.keys()]) {
          if (!candidate.startsWith(prefix)) continue
          const rest = candidate.slice(prefix.length)
          const first = rest.split('/')[0]
          if (first !== undefined && first !== '') names.add(first)
        }
        return [...names]
      },
      async mkdir(path) {
        dirs.add(path)
        addParents(path)
      },
      async writeFile(path, bytes) {
        log.writes.push(path)
        files.set(path, bytes)
        addParents(path)
      },
      async remove(path) {
        log.removed.push(path)
        for (const candidate of [...files.keys()]) if (candidate === path || candidate.startsWith(`${path}/`)) files.delete(candidate)
        for (const dir of [...dirs]) if (dir === path || dir.startsWith(`${path}/`)) dirs.delete(dir)
      },
      async rename(from, to) {
        log.renamed.push([from, to])
        prefixMove(from, to)
      },
    },
    async extract(input) {
      log.extracts.push({ archive: input.archive, destination: input.destination })
      if (options.extractFails === true) return { ok: false, detail: 'tar exited 2: gzip: not in gzip format' }
      // 模拟 --strip-components=1 之后解压目录就是 Maven home。
      // 真实的 Maven 发行包**两个平台都带** `bin/mvn` 与 `bin/mvn.cmd`：这里两个都造，
      // 否则按宿主 platform 找 `bin/mvn.cmd` 时会把「解压成功」判成 extract 失败。
      dirs.add(`${input.destination}/bin`)
      files.set(`${input.destination}/bin/mvn`, new Uint8Array())
      files.set(`${input.destination}/bin/mvn.cmd`, new Uint8Array())
      return { ok: true }
    },
    async selfCheck(input) {
      log.selfChecks.push(input)
      if (options.selfCheck !== undefined) return options.selfCheck
      return { ok: true, version: '3.9.9' }
    },
    now: () => 1_700_000_000_000,
  }
  return { deps, log, fsState: { files, dirs } }
}

/** 造一个「下载成功」的 deps（只用第一个镜像）。 */
function happyIo(options = {}) {
  const bytes = new Uint8Array([9, 8, 7])
  const mirror = mavenMirrors(DEFAULT_MAVEN_VERSION)[0]
  return fakeInstallIo({
    ...options,
    archives: { [mirror.archiveUrl]: bytes },
    checksums: { [mirror.checksumUrl]: sha512Of(bytes) },
  })
}

test('★ 下载成功路径：SHA-512 通过 → 解压 → 自检 → 装进全局工具链目录；临时目录清掉', async () => {
  const { deps, log, fsState } = happyIo()
  const result = await installMaven(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: { JAVA_HOME: '/opt/jdk21' } },
    deps,
  )
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'download')
  assert.equal(result.skipped, undefined)
  assert.equal(result.version, '3.9.9')
  assert.equal(result.root, `${TOOLCHAIN_ROOT}/maven/3.9.9`)
  assert.equal(result.executable, `${TOOLCHAIN_ROOT}/maven/3.9.9/bin/mvn`)
  assert.equal(result.source, 'apache-archive')
  assert.match(result.sha512, /^[0-9a-f]{128}$/u)
  assert.equal(log.selfChecks.length, 1)
  assert.equal(log.selfChecks[0].env.JAVA_HOME, '/opt/jdk21', '自检必须用选定 JDK 的环境')
  assert.equal(fsState.files.has(`${TOOLCHAIN_ROOT}/maven/3.9.9/bin/mvn`), true)
  // 临时目录（发行包 + 解压残留）必须删掉
  assert.ok(log.removed.some((path) => path.includes('/maven/.install-3.9.9-')), '临时目录没有清理')
})

test('★ 幂等：已装 → 直接返回 skipped，一次网络请求都不发', async () => {
  const { deps, log } = fakeInstallIo({
    files: [`${TOOLCHAIN_ROOT}/maven/3.9.9/bin/mvn`],
  })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'installed')
  assert.equal(result.skipped, true)
  assert.equal(log.fetches.length, 0)
  assert.equal(log.extracts.length, 0)
})

test('★ 镜像回退：官方源 404 → 自动换 Maven Central，并记录试过的顺序', async () => {
  const bytes = new Uint8Array([1, 2, 3])
  const mirrors = mavenMirrors('3.9.9')
  const { deps, log } = fakeInstallIo({
    archives: { [mirrors[1].archiveUrl]: bytes },
    checksums: { [mirrors[1].checksumUrl]: sha512Of(bytes) },
  })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'maven-central')
  assert.deepEqual(log.fetches.slice(0, 2), [mirrors[0].archiveUrl, mirrors[1].archiveUrl])
})

test('镜像回退：全部源都失败 → 可读 http 失败（列出试过的源）', async () => {
  const { deps } = fakeInstallIo()
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'http')
  assert.match(result.reason, /Could not download the Maven archive/u)
  assert.match(result.reason, /tried Apache archive → Maven Central → Aliyun mirror/u)
})

test('★ 校验失败：第一个源校验不过 → 换第二个源；全部不过 → stage=checksum', async () => {
  const bytes = new Uint8Array([5, 5, 5])
  const mirrors = mavenMirrors('3.9.9')
  const mismatched = fakeInstallIo({
    archives: { [mirrors[0].archiveUrl]: bytes },
    checksums: { [mirrors[0].checksumUrl]: 'c'.repeat(128) },
  })
  assert.equal((await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, mismatched.deps)).ok, false)

  const recovered = fakeInstallIo({
    archives: { [mirrors[0].archiveUrl]: bytes, [mirrors[1].archiveUrl]: bytes },
    checksums: { [mirrors[0].checksumUrl]: 'c'.repeat(128), [mirrors[1].checksumUrl]: sha512Of(bytes) },
  })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, recovered.deps)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'maven-central')

  const allBad = fakeInstallIo({
    archives: Object.fromEntries(mirrors.map((mirror) => [mirror.archiveUrl, bytes])),
    checksums: Object.fromEntries(mirrors.map((mirror) => [mirror.checksumUrl, 'd'.repeat(128)])),
  })
  const failed = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, allBad.deps)
  assert.equal(failed.ok, false)
  assert.equal(failed.stage, 'checksum')
  assert.match(failed.reason, /SHA-512 verification failed/u)
})

test('★ 自检失败：不给出"已装"结论，临时目录清掉，正式目录不存在', async () => {
  const { deps, log, fsState } = happyIo({
    selfCheck: { ok: false, detail: 'exit 1: JAVA_HOME is not defined correctly' },
  })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'self-check')
  assert.match(result.reason, /self-check/u)
  assert.ok(log.removed.some((path) => path.includes('/maven/.install-3.9.9-')), '自检失败必须清理半成品')
  assert.equal(fsState.files.has(`${TOOLCHAIN_ROOT}/maven/3.9.9/bin/mvn`), false)
})

test('解压失败：stage=extract，清理临时目录', async () => {
  const { deps } = happyIo({ extractFails: true })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'extract')
  assert.match(result.reason, /Could not extract the Maven archive/u)
})

test('★ 取消：下载中被 abort → cancelled，临时目录不残留', async () => {
  const controller = new AbortController()
  const { deps, log } = fakeInstallIo()
  const running = installMaven(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, signal: controller.signal },
    {
      ...deps,
      async fetchBytes(url, signal) {
        controller.abort()
        return deps.fetchBytes(url, signal)
      },
    },
  )
  const result = await running
  assert.equal(result.ok, false)
  assert.equal(result.cancelled, true)
  assert.ok(log.removed.some((path) => path.includes('/maven/.install-3.9.9-')))
})

test('取消：调用前已 abort → 直接 cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  const { deps } = fakeInstallIo()
  const result = await installMaven(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, signal: controller.signal },
    deps,
  )
  assert.equal(result.cancelled, true)
})

test('★ 半成品清理：安装前清掉上次异常中断留下的 .install-* 临时目录', async () => {
  const stale = `${TOOLCHAIN_ROOT}/maven/.install-3.8.0-1/home/bin/mvn`
  const io = happyIo({ files: [stale] })
  const result = await installMaven({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, io.deps)
  assert.equal(result.ok, true)
  assert.ok(io.log.removed.some((path) => path === `${TOOLCHAIN_ROOT}/maven/.install-3.8.0-1`), '陈旧的半成品目录没有被清理')
})

/** 已装扫描 / 本机发现 ─────────────────────────────────────────────────── */

/** 假探测能力（路径集合）。 */
function fakeProbe(paths) {
  const set = new Set(paths)
  return {
    async exists(path) {
      if (set.has(path)) return true
      for (const candidate of set) if (candidate.startsWith(`${path}/`)) return true
      return false
    },
    async listDir(path) {
      const prefix = `${path}/`
      const names = new Set()
      for (const candidate of set) {
        if (!candidate.startsWith(prefix)) continue
        const first = candidate.slice(prefix.length).split('/')[0]
        if (first !== undefined && first !== '') names.add(first)
      }
      return [...names]
    },
  }
}

test('★ 下载的 Maven 扫描：只认 3.9.x 版本目录，按版本降序，.install 临时目录忽略', async () => {
  const mavens = await locateDownloadedMavens({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    probe: fakeProbe([
      `${TOOLCHAIN_ROOT}/maven/3.9.7/bin/mvn`,
      `${TOOLCHAIN_ROOT}/maven/3.9.9/bin/mvn`,
      `${TOOLCHAIN_ROOT}/maven/.install-3.9.9-1700000000000/home/bin/mvn`,
      `${TOOLCHAIN_ROOT}/maven/not-a-version/bin/mvn`,
    ]),
  })
  assert.deepEqual(
    mavens.map((maven) => maven.version),
    ['3.9.9', '3.9.7'],
  )
  assert.equal(mavens[0].usable, true)
  assert.equal(compareMavenVersions('3.9.10', '3.9.9') > 0, true)
})

/** Maven 工具链规格（解析优先级 / envOf） ─────────────────────────── */

/**
 * 造一个规格（注入内存 fs / 固定 home / 全局覆盖）。
 * @param options - 树 / 覆盖 / 环境。
 */
function specFor(options = {}) {
  const tree = options.tree ?? {}
  const fake = fakeFs(tree, '/fake')
  return createMavenToolchainSpec({
    fs: () => fake,
    subprocess: () => undefined,
    command: () => options.command ?? '',
    home: () => options.home ?? '/fake/home',
    now: () => 1,
  })
}

/** 造一个解析上下文。 */
function resolveContext(overrides = {}) {
  return {
    root: '/fake',
    platform: 'linux',
    env: {},
    projectToolchain: {},
    ...overrides,
  }
}

test('规格：mavenExecutableFrom —— 目录→bin/mvn，可执行文件→原样，命令名→交给 PATH，wrapper→原样', () => {
  assert.equal(mavenExecutableFrom('/opt/maven', 'linux'), '/opt/maven/bin/mvn')
  assert.equal(mavenExecutableFrom('/opt/maven/bin/mvn', 'linux'), '/opt/maven/bin/mvn')
  assert.equal(mavenExecutableFrom('/opt/maven/bin/mvn.cmd', 'win32'), '/opt/maven/bin/mvn.cmd')
  assert.equal(mavenExecutableFrom('mvn', 'linux'), undefined)
  assert.equal(mavenExecutableFrom('/work/shop/mvnw', 'linux'), '/work/shop/mvnw')
  assert.equal(isMavenWrapperPath('/work/shop/mvnw.cmd'), true)
  assert.equal(isMavenWrapperPath('/work/shop/mvn'), false)
})

test('★ 规格：全局设置 maven.command 参与解析（项目配置 > wrapper > 全局 > 旧覆盖 > MAVEN_HOME）', async () => {
  const spec = specFor({ command: '/opt/old-command' })
  const context = resolveContext({ settings: { command: '/opt/global-settings-mvn' } })
  // 没有项目配置 / wrapper：全局设置赢过旧组件配置
  const resolved = await spec.resolve(context)
  assert.equal(resolved.path, '/opt/global-settings-mvn/bin/mvn')
  // 项目配置优先
  const project = await spec.resolve(resolveContext({ settings: { command: '/opt/global-settings-mvn' }, projectToolchain: { maven: '/opt/project-mvn' } }))
  assert.equal(project.path, '/opt/project-mvn/bin/mvn')
  // wrapper 优先于全局设置（保持既有行为）
  const wrapperSpec = specFor({ tree: { mvnw: '' }, command: '/opt/old-command' })
  const wrapper = await wrapperSpec.resolve(resolveContext({ settings: { command: '/opt/global-settings-mvn' } }))
  assert.equal(wrapper.path, '/fake/mvnw')
  // 旧组件配置仍作为兜底
  const legacy = await spec.resolve(resolveContext())
  assert.equal(legacy.path, '/opt/old-command/bin/mvn')
})

test('★ 规格 resolve 优先级：项目配置 > wrapper > 全局覆盖；环境变量与 PATH 不参与（票 06）', async () => {
  const spec = specFor({ tree: { mvnw: '' }, command: '/opt/global-maven' })
  const env = { MAVEN_HOME: '/env/maven', PATH: '/fake/bin' }
  assert.deepEqual(
    await spec.resolve(resolveContext({ env, projectToolchain: { maven: '/project/maven' } })),
    { path: '/project/maven/bin/mvn', source: 'project' },
    '项目配置最高',
  )
  assert.deepEqual(
    await spec.resolve(resolveContext({ env })),
    { path: '/fake/mvnw', source: 'project', wrapper: true },
    '项目 wrapper 赢过全局覆盖',
  )
  const withoutWrapper = specFor({ command: '/opt/global-maven' })
  assert.deepEqual(
    await withoutWrapper.resolve(resolveContext({ env })),
    { path: '/opt/global-maven/bin/mvn', source: 'global' },
    '全局覆盖可用（与 MAVEN_HOME 无关）',
  )
  assert.equal(
    await specFor({}).resolve(resolveContext({ env })),
    undefined,
    '只剩环境变量 / PATH 时解析不出东西 —— 自动发现已经被移除',
  )
})

test('★ 规格 resolve：产品下载的 Maven 也要用户显式选中，不再自动优先于 PATH', async () => {
  const tree = {
    'toolchains/maven/3.9.9/bin/mvn': '',
    'toolchains/maven/3.9.7/bin/mvn': '',
    'bin/mvn': '',
  }
  const spec = specFor({ tree })
  const resolved = await spec.resolve(
    resolveContext({ env: { DSH_DEVTOOLS_TOOLCHAINS: '/fake/toolchains', PATH: '/fake/bin' } }),
  )
  assert.equal(resolved, undefined, '没有配置就解析不出来（下载目录不再自动参与）')
  const explicit = await spec.resolve(
    resolveContext({ settings: { command: '/fake/toolchains/maven/3.9.9/bin/mvn' } }),
  )
  assert.equal(explicit?.path, '/fake/toolchains/maven/3.9.9/bin/mvn', '显式选中后照常解析')
})

test('★ 规格 resolve：wrapper 标成工作区事实（wrapper: true），不读环境变量', async () => {
  const tree = {
    mvnw: '',
    'toolchains/maven/3.9.9/bin/mvn': '',
  }
  const spec = specFor({ tree, command: '/opt/global-maven' })
  const env = { MAVEN_HOME: '/env/maven', PATH: '/fake/bin', DSH_DEVTOOLS_TOOLCHAINS: '/fake/toolchains' }
  assert.deepEqual(
    await spec.resolve(resolveContext({ env, projectToolchain: { maven: '/project/maven' } })),
    { path: '/project/maven/bin/mvn', source: 'project' },
    '项目配置最高',
  )
  assert.deepEqual(
    await spec.resolve(resolveContext({ env })),
    { path: '/fake/mvnw', source: 'project', wrapper: true },
    '项目 wrapper 是工作区事实（标 wrapper），赢过全局覆盖',
  )
})

test('★ 规格 resolve：没有项目配置 / wrapper / 全局值时只有环境变量也不解析（缺配置 = 用户没填）', async () => {
  const spec = specFor({})
  assert.equal(
    await spec.resolve(resolveContext({ env: { M2_HOME: '/m2/maven', PATH: '/fake/bin' } })),
    undefined,
  )
})

test('★ 规格 envOf：安装目录 → MAVEN_HOME + PATH 前置；wrapper / 裸命令不注入；Windows 分号', () => {
  const spec = specFor({})
  const linux = spec.envOf({ path: '/opt/maven/bin/mvn' }, { PATH: '/usr/bin', HOME: '/home/me' }, 'linux')
  assert.equal(linux.MAVEN_HOME, '/opt/maven')
  assert.equal(linux.PATH, '/opt/maven/bin:/usr/bin')
  assert.equal(linux.HOME, '/home/me')

  const wrapper = spec.envOf({ path: '/work/shop/mvnw' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(wrapper.MAVEN_HOME, undefined, 'wrapper 不能当 MAVEN_HOME（会让 mvnw 找不到 Maven）')
  assert.equal(wrapper.PATH, '/usr/bin')

  const bare = spec.envOf({ path: 'mvn' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(bare.MAVEN_HOME, undefined)
  assert.equal(bare.PATH, '/usr/bin')

  const win = spec.envOf({ path: 'C:\\maven\\bin\\mvn.cmd' }, { PATH: 'C:\\Windows' }, 'win32')
  assert.equal(win.MAVEN_HOME, 'C:\\maven')
  assert.equal(win.PATH, 'C:\\maven\\bin;C:\\Windows')
})

test('★ 规格的形状：kind / resolve / 可选安装都在，且不再有候选发现面（票 06）', () => {
  const spec = specFor({})
  assert.equal(spec.kind, 'maven')
  assert.equal(typeof spec.resolve, 'function')
  assert.equal(typeof spec.probeVersion, 'function')
  assert.equal(typeof spec.install, 'function')
  assert.equal('detect' in spec, false, '候选发现已从契约删除')
  assert.equal('envNames' in spec, false, '环境变量名已从契约删除')
})

test('★ 构建贡献的 lspSettings：~/.m2/settings.xml 存在才给 `mavenUserSettings`（票 14）', async () => {
  const originalHome = process.env.HOME
  try {
    process.env.HOME = '/home/tester'
    const { createMavenBuildTool } = await import('../lib/build/maven/contribution.js')
    const withSettings = createMavenBuildTool({
      fs: () => fakeFs({ '.m2/settings.xml': '<settings/>' }, '/home/tester'),
      subprocess: () => undefined,
    })
    const settings = await withSettings.lspSettings?.(/** @type {never} */ ({}))
    assert.deepEqual(settings, { mavenUserSettings: '/home/tester/.m2/settings.xml' })

    const withoutSettings = createMavenBuildTool({
      fs: () => fakeFs({}, '/home/tester'),
      subprocess: () => undefined,
    })
    assert.equal(await withoutSettings.lspSettings?.(/** @type {never} */ ({})), undefined)
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  }
})

test('★ 构建贡献的 lspSettings：项目声明 Lombok 时给出本地仓库里匹配版本的 lombokJar', async () => {
  const originalHome = process.env.HOME
  try {
    process.env.HOME = '/fake'
    const pom = `<?xml version="1.0" encoding="UTF-8"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.shop</groupId>
  <artifactId>shop</artifactId>
  <version>1.0.0</version>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.42</version>
      <scope>provided</scope>
    </dependency>
  </dependencies>
</project>`
    const tree = {
      'pom.xml': pom,
      '.m2/repository/org/projectlombok/lombok/1.18.30/lombok-1.18.30.jar': '',
      '.m2/repository/org/projectlombok/lombok/1.18.42/lombok-1.18.42.jar': '',
    }
    const { tool } = makeTool({ fs: fakeFs(tree), subprocess: undefined })
    const settings = await tool.lspSettings(fakeContext())
    assert.equal(
      settings?.lombokJar,
      '/fake/.m2/repository/org/projectlombok/lombok/1.18.42/lombok-1.18.42.jar',
      '必须优先使用项目声明的版本，而不是本机仓库里的最新版',
    )

    const withoutLombok = makeTool({ fs: fakeFs({ 'pom.xml': ROOT_POM }), subprocess: undefined })
    const plain = await withoutLombok.tool.lspSettings(fakeContext())
    assert.equal(plain?.lombokJar, undefined, '项目没声明 Lombok 时不得给 lombokJar')
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  }
})

// ───────────────────── 票 14：插件 Config.mavenCommand 的兜底 ─────────────────────

test('★ classpath / compile：工具链解析不到 mvn 时，命令兜底用插件配置的 mavenCommand（旧 devMavenCommand 语义）', async () => {
  const subprocess = fakeSubprocess()
  const { tool } = makeTool({ subprocess, mavenCommand: () => '/opt/custom-maven/bin/mvn' })
  const ctx = fakeContext({
    toolchain: {
      calls: [],
      async resolve() {
        return undefined
      },
    },
  })
  const unit = await unitOf(tool, 'order-service', ctx)
  await tool.classpath(ctx, unit)
  assert.equal(subprocess.spawns.at(-1)?.argv[0], '/opt/custom-maven/bin/mvn', '全局覆盖要参与命令拼法')

  // 没配（空串）→ 退回 PATH 上的 mvn（与搬家前一致）。
  const plain = makeTool({ subprocess: fakeSubprocess() })
  await plain.tool.classpath(ctx, unit)
  assert.equal(plain.subprocess.spawns.at(-1)?.argv[0], 'mvn')
})
