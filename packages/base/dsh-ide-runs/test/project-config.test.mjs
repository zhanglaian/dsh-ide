/**
 * 票 03：项目配置存储 + 工具链按工作区解析。
 *
 * 这一层错了的后果都不是"报个错"，而是**悄悄用错环境**：
 * - `.dshremote/project.json` 写坏了 → 插件起不来 / 用户配置消失；
 * - 优先级接反 → 运行配置里选的 JDK 被全局设置顶掉；
 * - 两个工作区共用一个登记表 → A 项目的 JVM 跑到 B 项目上；
 * - 坏 JSON / 不存在的路径直接抛 → 整个 runs 插件加载失败。
 *
 * 所以这里只测**可观察行为**：读到什么、写了什么、解析出哪套环境、诊断说了什么。
 * 四条注入路径（spawn / 终端 / jdtls / dev 编译）各自有自己的断言。
 *
 * 跑法：`pnpm --filter @zhangzhian/dsh-ide-runs test`
 */
import assert from 'node:assert/strict'

const lib = '../lib/launch/'
const { readProjectConfig, writeProjectConfig, projectConfigPath, serializeProjectConfig } = await import(
  `${lib}project-config.js`
)
const {
  ToolchainRegistry,
  workspaceToolchain,
  workspaceEnv,
  javaExecutableOf,
  javacExecutableOf,
  resolveToolchain,
  toolchainEnv,
  toolchainId,
  describeToolchain,
} = await import(`${lib}toolchain.js`)
const { resolveWorkspaceToolchain } = await import(`${lib}workspace.js`)

let passed = 0
let failed = 0
/** 平台能力缺失被跳过的用例数（目前只有「Windows 建不了软链」这一条）。 */
let skipped = 0
/**
 * 跑一条断言（同步或异步）。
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

/**
 * 内存假文件系统：够 `readProjectConfig` / `writeProjectConfig` 用。
 *
 * `writeText` 只有一次调用（原子写在 `ctx.fs` 的契约里，这里验证的是**写入点
 * 只有一个、内容一次成型**，不是半个文件）。
 * @param {Record<string, string>} files - 初始文件（绝对路径 → 文本）。
 */
function fakeFs(files = {}) {
  const store = new Map(Object.entries(files))
  const dirs = new Set()
  for (const file of store.keys()) {
    let dir = file.slice(0, file.lastIndexOf('/'))
    while (dir !== '' && !dirs.has(dir)) {
      dirs.add(dir)
      dir = dir.slice(0, dir.lastIndexOf('/'))
    }
  }
  return {
    store,
    writes: [],
    resolves: 0,
    async resolve(path, opts = {}) {
      this.resolves += 1
      const absolute = path.startsWith('/') ? path : `${opts.cwd ?? ''}/${path}`
      return absolute.replace(/\/+/gu, '/').replace(/\/$/u, '')
    },
    async stat(target) {
      if (store.has(target)) return { type: 'file', size: store.get(target).length, version: 'v1' }
      if (dirs.has(target) || store.has(target)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      if (!store.has(target)) throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' })
      return store.get(target)
    },
    async listDir() {
      return []
    },
    async writeText(target, content) {
      this.writes.push({ target, content })
      // 原子：内容一次成型，写完即可读
      store.set(target, content)
      return { operation: 'create', version: 'v2' }
    },
  }
}

/** 现有路径集合（模拟工作区之外的真实目录）。 */
function existing(...paths) {
  const set = new Set(paths)
  return async (path) => set.has(path)
}

const ROOT = '/work/shop'
const CONFIG_PATH = '/work/shop/.dshremote/project.json'

// ───────────────────────── 读：缺失 / 坏 JSON / 坏字段 ─────────────────────────

await check('缺 `.dshremote/project.json`：exists=false、空配置、无诊断（回退全局）', async () => {
  const result = await readProjectConfig(fakeFs(), ROOT)
  assert.equal(result.exists, false)
  assert.deepEqual(result.config, {})
  assert.deepEqual(result.diagnostics, [])
})

await check('正常 JSON：工具链与环境变量都读出来', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({
      version: 1,
      toolchain: { jdk: '/jdks/21', maven: '/opt/maven' },
      env: { SPRING_PROFILES_ACTIVE: 'dev' },
    }),
  })
  const result = await readProjectConfig(fs, ROOT, {
    pathExists: existing('/jdks/21', '/opt/maven'),
  })
  assert.equal(result.exists, true)
  assert.equal(result.config.toolchain.jdk, '/jdks/21')
  assert.equal(result.config.toolchain.maven, '/opt/maven')
  assert.equal(result.config.env.SPRING_PROFILES_ACTIVE, 'dev')
  assert.deepEqual(result.diagnostics, [])
})

await check('坏 JSON：可读诊断 + 空配置，**不抛**（不阻止插件加载）', async () => {
  const fs = fakeFs({ [CONFIG_PATH]: '{"toolchain": {jdk:' })
  const result = await readProjectConfig(fs, ROOT)
  assert.equal(result.exists, true)
  assert.deepEqual(result.config, {})
  assert.equal(result.diagnostics.length, 1)
  assert.equal(result.diagnostics[0].code, 'invalid-json')
  assert.match(result.diagnostics[0].message, /JSON/u)
  assert.match(result.diagnostics[0].message, /global/u)
})

await check('字段类型不对：坏的丢掉并给 invalid-field，好的保留', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({
      toolchain: { jdk: 42, maven: '/opt/maven' },
      env: { A: '1', B: 2 },
      unknownKey: true,
    }),
  })
  const result = await readProjectConfig(fs, ROOT, { pathExists: existing('/opt/maven') })
  assert.equal(result.config.toolchain.jdk, undefined)
  assert.equal(result.config.toolchain.maven, '/opt/maven')
  assert.deepEqual(result.config.env, { A: '1' })
  assert.ok(result.diagnostics.some((item) => item.code === 'invalid-field' && /toolchain\.jdk/u.test(item.message)))
  assert.ok(result.diagnostics.some((item) => item.code === 'invalid-field' && /env\.B/u.test(item.message)))
})

await check('★ 不存在的项目工具链路径：保留显式覆盖 + missing-path（不静默回退全局）', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({ toolchain: { jdk: '/jdks/gone', maven: '/opt/maven' } }),
  })
  const result = await readProjectConfig(fs, ROOT, { pathExists: existing('/opt/maven') })
  assert.equal(result.config.toolchain.jdk, '/jdks/gone', '显式覆盖不能被读配置层丢弃')
  assert.equal(result.config.toolchain.maven, '/opt/maven')
  assert.equal(result.diagnostics.length, 1)
  assert.equal(result.diagnostics[0].code, 'missing-path')
  assert.match(result.diagnostics[0].message, /\/jdks\/gone/u)
  assert.match(result.diagnostics[0].message, /project override kept/u)
})

await check('JDK 的四种写法（home / bin / bin/java / 尾斜杠）都认', async () => {
  // 根因：`toolchainPathCandidates` 按 **platform** 生成候选（Windows 用 `\` 和
  // `java.exe`）；原来这里写死 POSIX 的 `/jdks/21/bin/java`，Windows 上没有任何
  // 候选等于 pathExists 认识的那个 home → 被当成 missing-path 丢掉。
  // 现在四种写法都按宿主平台拼，断言语义不变（四种都应保留、无诊断）。
  const sep = process.platform === 'win32' ? '\\' : '/'
  const home = process.platform === 'win32' ? 'C:\\jdks\\21' : '/jdks/21'
  const javaName = process.platform === 'win32' ? 'java.exe' : 'java'
  const forms = [home, `${home}${sep}`, `${home}${sep}bin`, `${home}${sep}bin${sep}${javaName}`]
  for (const configured of forms) {
    const fs = fakeFs({ [CONFIG_PATH]: JSON.stringify({ toolchain: { jdk: configured } }) })
    const result = await readProjectConfig(fs, ROOT, { pathExists: existing(home) })
    assert.equal(result.config.toolchain.jdk, configured, configured)
    assert.deepEqual(result.diagnostics, [], configured)
  }
})

await check('PATH 上的命令名（`mvn`）不探测存在性，不误报', async () => {
  const fs = fakeFs({ [CONFIG_PATH]: JSON.stringify({ toolchain: { maven: 'mvn' } }) })
  const result = await readProjectConfig(fs, ROOT, { pathExists: async () => false })
  assert.equal(result.config.toolchain.maven, 'mvn')
  assert.deepEqual(result.diagnostics, [])
})

await check('读不出来的文件：unreadable 诊断，不抛', async () => {
  const fs = fakeFs()
  fs.resolve = async () => {
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  const result = await readProjectConfig(fs, ROOT)
  assert.equal(result.exists, false)
  assert.deepEqual(result.config, {})
  assert.equal(result.diagnostics[0].code, 'unreadable')
})

// ───────────────────────── 写：原子 + 往返 ─────────────────────────

await check('★ 写：一次 writeText 到 `.dshremote/project.json`，内容是可读 JSON', async () => {
  const fs = fakeFs()
  const written = await writeProjectConfig(fs, ROOT, {
    toolchain: { jdk: '/jdks/21' },
    env: { APP_ENV: 'dev' },
  })
  assert.equal(fs.writes.length, 1)
  assert.equal(fs.writes[0].target, CONFIG_PATH)
  const parsed = JSON.parse(fs.writes[0].content)
  assert.equal(parsed.toolchain.jdk, '/jdks/21')
  assert.equal(parsed.env.APP_ENV, 'dev')
  assert.equal(written.config.toolchain.jdk, '/jdks/21')
})

await check('写 → 读 往返一致（空配置也写成可解析的文件）', async () => {
  const fs = fakeFs()
  await writeProjectConfig(fs, ROOT, {})
  const back = await readProjectConfig(fs, ROOT)
  assert.equal(back.exists, true)
  assert.deepEqual(back.config, {})
  assert.equal(serializeProjectConfig({}).trim().startsWith('{'), true)
})

await check('★ 写之前校验：空环境变量名 / 非法名字 / 非字符串 → 可读错误，不静默丢', async () => {
  const fs = fakeFs()
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { env: { '': 'x' } }), /environment variable/u)
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { env: { 'BAD NAME': 'x' } }), /BAD NAME/u)
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { env: { A: 1 } }), /env\.A/u)
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { toolchain: { jdk: 42 } }), /jdk/u)
  assert.equal(fs.writes.length, 0)
})

await check('写：空白工具链字段 = 不配（弹窗清空输入框是常态，不该报错）', async () => {
  const fs = fakeFs()
  const written = await writeProjectConfig(fs, ROOT, { toolchain: { jdk: '   ', maven: '' } })
  assert.deepEqual(written.config, {})
})

await check('★ 票 01：项目配置的 gradle 工具链可读可写（不再被 jdk/maven/node 白名单丢掉）', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({ version: 1, toolchain: { gradle: '/opt/gradle' } }),
  })
  const result = await readProjectConfig(fs, ROOT, { pathExists: existing('/opt/gradle') })
  assert.equal(result.config.toolchain.gradle, '/opt/gradle')
  assert.deepEqual(result.diagnostics, [])

  const written = await writeProjectConfig(fakeFs(), ROOT, { toolchain: { gradle: '/opt/gradle' } })
  assert.equal(written.config.toolchain.gradle, '/opt/gradle')

  const missing = await readProjectConfig(
    fakeFs({ [CONFIG_PATH]: JSON.stringify({ toolchain: { gradle: '/opt/gone-gradle' } }) }),
    ROOT,
    { pathExists: existing() },
  )
  assert.equal(missing.config.toolchain?.gradle, '/opt/gone-gradle')
  assert.ok(
    missing.diagnostics.some((item) => item.code === 'missing-path' && /toolchain\.gradle/u.test(item.message)),
  )
})

await check('★ 开放工具链字段：python 等插件声明的覆盖可读可写，不被白名单丢掉', async () => {
  const fs = fakeFs()
  const written = await writeProjectConfig(fs, ROOT, {
    toolchain: { python: '/opt/venvs/shop/bin/python', jdk: '/jdks/17', customTool: '/opt/custom' },
  })
  assert.equal(written.config.toolchain?.python, '/opt/venvs/shop/bin/python')
  assert.equal(written.config.toolchain?.jdk, '/jdks/17')
  assert.equal(written.config.toolchain?.customTool, '/opt/custom')
  const readBack = await readProjectConfig(fs, ROOT, { pathExists: existing('/jdks/17') })
  assert.equal(readBack.config.toolchain?.python, '/opt/venvs/shop/bin/python')
  assert.equal(readBack.config.toolchain?.customTool, '/opt/custom')
})

await check('projectConfigPath 拼在根下（尾斜杠 / 反斜杠都归一）', () => {
  assert.equal(projectConfigPath('/work/shop'), CONFIG_PATH)
  assert.equal(projectConfigPath('/work/shop/'), CONFIG_PATH)
})

// ───────────────────────── 解析优先级 ─────────────────────────

const GLOBAL = { jdkPath: '/global/jdk' }

await check('★ 优先级：项目配置 > 全局设置（JDK；Maven 归工具链规格）', () => {
  const withProject = workspaceToolchain({ global: GLOBAL, project: { toolchain: { jdk: '/project/jdk' } } })
  assert.equal(withProject.resolved.jdk.path, '/project/jdk')

  const withoutProject = workspaceToolchain({ global: GLOBAL })
  assert.equal(withoutProject.resolved.jdk.path, '/global/jdk')

  // ★ 票 01（环境 v2）：环境变量不再是解析输入 —— 只有 JAVA_HOME 就是"没配"。
  const onlyEnv = workspaceToolchain({ global: {} })
  assert.equal(onlyEnv.resolved.jdk, undefined)
  // ★ 票 14：核心不再把 Maven 播进登记表 —— Maven 解析由规格 `resolve` 负责
  //   （载体是 `extraEntries`；优先级覆盖见 lang-java 的 `build-maven.test.mjs`）。
  assert.equal(withProject.resolved.maven, undefined)
})

await check('★ 运行配置 > 项目配置：配置里的 ref 命中就它赢', () => {
  const table = workspaceToolchain({ global: GLOBAL, project: { toolchain: { jdk: '/project/jdk' } } })
  const projectId = table.registry.list('jdk')[0].id
  assert.equal(resolveToolchain(table.registry, { jdk: projectId }).jdk.path, '/project/jdk')
  // 引用了本机不存在的 id（换机器）→ 落回项目配置
  assert.equal(resolveToolchain(table.registry, { jdk: 'jdk_missing' }).jdk.path, '/project/jdk')
})

await check('★ 两个工作区不同 JDK：各解析各的，登记表互不串味', () => {
  const a = workspaceToolchain({ global: GLOBAL, project: { toolchain: { jdk: '/jdks/a-21' } } })
  const b = workspaceToolchain({ global: GLOBAL, project: { toolchain: { jdk: '/jdks/b-17' } },
  })
  assert.equal(a.resolved.jdk.path, '/jdks/a-21')
  assert.equal(b.resolved.jdk.path, '/jdks/b-17')
  assert.equal(a.registry.get(toolchainId('jdk', '/jdks/b-17')), undefined)
  assert.equal(javaExecutableOf(a.resolved, 'darwin'), '/jdks/a-21/bin/java')
  assert.equal(javaExecutableOf(b.resolved, 'darwin'), '/jdks/b-17/bin/java')
})

await check('★ 改配置无需重启：重新读一次就用新值', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({ toolchain: { jdk: '/jdks/21' } }),
  })
  const first = await readProjectConfig(fs, ROOT, { pathExists: async () => true })
  const one = workspaceToolchain({ env: {}, global: GLOBAL, project: first.config })
  assert.equal(toolchainEnv(one.resolved, {}, 'linux').JAVA_HOME, '/jdks/21')

  await writeProjectConfig(fs, ROOT, { toolchain: { jdk: '/jdks/17' } })
  const second = await readProjectConfig(fs, ROOT, { pathExists: async () => true })
  const two = workspaceToolchain({ env: {}, global: GLOBAL, project: second.config })
  assert.equal(toolchainEnv(two.resolved, {}, 'linux').JAVA_HOME, '/jdks/17')
})

await check('describeToolchain：按项目配置解析后日志行是项目那套', () => {
  const ws = workspaceToolchain({ env: {}, global: GLOBAL, project: { toolchain: { jdk: '/jdks/21' } } })
  assert.match(describeToolchain(ws.resolved), /JDK 21/u)
})

// ───────────────────────── 注入：四条路径 ─────────────────────────

await check('★ 注入①spawn：运行配置 env 赢过项目 env，项目 env 赢过宿主 env', () => {
  const ws = workspaceToolchain({
    env: { PATH: '/usr/bin', JAVA_HOME: '/env/jdk' },
    global: {},
    project: { toolchain: { jdk: '/jdks/21' }, env: { APP_ENV: 'project', SHARED: 'project' } },
  })
  const env = workspaceEnv({
    resolved: ws.resolved,
    base: { PATH: '/usr/bin', JAVA_HOME: '/env/jdk', HOME: '/home/me' },
    projectEnv: { APP_ENV: 'project', SHARED: 'project' },
    overrides: { SHARED: 'run-config' },
    platform: 'linux',
  })
  assert.equal(env.JAVA_HOME, '/jdks/21')
  assert.equal(env.APP_ENV, 'project')
  assert.equal(env.SHARED, 'run-config')
  assert.equal(env.HOME, '/home/me')
  assert.match(env.PATH, /^\/jdks\/21\/bin:/u)
})

await check('★ 注入②终端：没有运行配置时用项目 env 与项目工具链', () => {
  const ws = workspaceToolchain({
    env: { PATH: '/usr/bin', JAVA_HOME: '/env/jdk' },
    global: {},
    project: { toolchain: { jdk: '/jdks/21' }, env: { CI: '1' } },
  })
  const env = workspaceEnv({
    resolved: ws.resolved,
    base: { PATH: '/usr/bin', JAVA_HOME: '/env/jdk' },
    projectEnv: { CI: '1' },
    platform: 'linux',
  })
  assert.equal(env.CI, '1')
  assert.equal(env.JAVA_HOME, '/jdks/21')
  assert.match(env.PATH, /^\/jdks\/21\/bin:/u)
  // ★ 票 14：Maven 的环境键由 Maven 工具链规格的 `envOf` 产出（服务端合并），
  //   核心的 `workspaceEnv` 不再认识它们。
  assert.equal(env.MAVEN_HOME, undefined)
})

await check('★ 注入③jdtls：语言服务用工作区解析出的 JDK（两个工作区不同）', () => {
  const a = workspaceToolchain({ env: {}, global: {}, project: { toolchain: { jdk: '/jdks/a' } } })
  const b = workspaceToolchain({ env: {}, global: {}, project: { toolchain: { jdk: '/jdks/b' } } })
  assert.equal(javaExecutableOf(a.resolved, 'linux'), '/jdks/a/bin/java')
  assert.equal(javaExecutableOf(b.resolved, 'linux'), '/jdks/b/bin/java')
  assert.equal(javacExecutableOf(a.resolved, 'linux'), '/jdks/a/bin/javac')
  assert.equal(javaExecutableOf(workspaceToolchain({ env: {}, global: {} }).resolved, 'linux'), undefined)
})

await check('★ 注入④dev 编译：JDK 用工作区工具链（Maven 可执行文件归规格 resolve）', () => {
  const ws = workspaceToolchain({
    env: { PATH: '/usr/bin' },
    global: {},
    project: { toolchain: { jdk: '/jdks/21', maven: '/opt/maven' } },
  })
  const env = workspaceEnv({ resolved: ws.resolved, base: { PATH: '/usr/bin' }, platform: 'linux' })
  const tc = {
    java: javaExecutableOf(ws.resolved, 'linux'),
    javac: javacExecutableOf(ws.resolved, 'linux'),
    env,
  }
  // ★ 票 14：Maven 的「目录→bin/mvn / 可执行文件原样 / 命令名交给 PATH」判据已搬进
  //   lang-java 的工具链规格（见 lang-java 的 `build-maven.test.mjs`）。
  assert.equal(tc.java, '/jdks/21/bin/java')
  assert.equal(tc.javac, '/jdks/21/bin/javac')
  assert.equal(tc.env.JAVA_HOME, '/jdks/21')
})


// ───────────────────── 运行默认值（D5：schema 定稿） ─────────────────────

await check('读：run 默认值（cwd/jvmArgs/programArgs/port）都读出来', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({
      run: {
        cwd: 'order-service',
        jvmArgs: ['-Xmx1g'],
        programArgs: ['--spring.profiles.active=dev'],
        port: { mode: 'auto', expected: 8083 },
      },
    }),
  })
  const result = await readProjectConfig(fs, ROOT)
  assert.deepEqual(result.config.run, {
    cwd: 'order-service',
    jvmArgs: ['-Xmx1g'],
    programArgs: ['--spring.profiles.active=dev'],
    port: { mode: 'auto', expected: 8083 },
  })
  assert.deepEqual(result.diagnostics, [])
})

await check('读：run 里坏项逐个丢掉并给诊断（好的留下）', async () => {
  const fs = fakeFs({
    [CONFIG_PATH]: JSON.stringify({
      run: {
        cwd: 42,
        jvmArgs: ['-Xmx1g', 7, '-Dx=1\n-Dy=2'],
        port: { mode: 'auto', expected: 70000 },
      },
    }),
  })
  const result = await readProjectConfig(fs, ROOT)
  assert.equal(result.config.run.cwd, undefined)
  assert.deepEqual(result.config.run.jvmArgs, ['-Xmx1g'])
  // 越界端口只丢 expected，mode 保留
  assert.deepEqual(result.config.run.port, { mode: 'auto' })
  assert.ok(result.diagnostics.some((item) => item.code === 'invalid-field' && /run\.cwd/u.test(item.message)))
  assert.ok(result.diagnostics.some((item) => item.code === 'invalid-field' && /run\.port\.expected/u.test(item.message)))
})

await check('写 → 读：run 默认值往返一致；越界端口/换行参数写前报错', async () => {
  const fs = fakeFs()
  await writeProjectConfig(fs, ROOT, {
    run: { cwd: 'order-service', jvmArgs: ['-Xmx1g'], programArgs: ['--x=1'], port: { mode: 'off', expected: 9000 } },
  })
  const back = await readProjectConfig(fs, ROOT)
  assert.deepEqual(back.config.run, {
    cwd: 'order-service',
    jvmArgs: ['-Xmx1g'],
    programArgs: ['--x=1'],
    port: { mode: 'off', expected: 9000 },
  })
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { run: { port: { mode: 'auto', expected: 0 } } }), /between 1 and 65535/u)
  await assert.rejects(() => writeProjectConfig(fs, ROOT, { run: { cwd: '/etc' } }), /inside the workspace/u)
})

// ───────────────────── 组合入口（D10：一次调用读完 + 解析） ─────────────────────

await check('★ resolveWorkspaceToolchain：fs + 根 + 全局 → 项目工具链生效（单入口）', async () => {
  const fs = fakeFs({ [CONFIG_PATH]: JSON.stringify({ toolchain: { jdk: '/jdks/21' } }) })
  const { project, workspace } = await resolveWorkspaceToolchain({
    fs,
    root: ROOT,
    env: { JAVA_HOME: '/env/jdk' },
    global: { jdkPath: '/global/jdk' },
    platform: 'linux',
    pathExists: async (path) => path === '/jdks/21',
  })
  assert.equal(project.exists, true)
  assert.equal(workspace.resolved.jdk.path, '/jdks/21')
  assert.equal(toolchainEnv(workspace.resolved, {}, 'linux').JAVA_HOME, '/jdks/21')
})

await check('resolveWorkspaceToolchain：坏 JSON 回退全局；显式坏路径保留并挡住该工作区默认解析', async () => {
  const bad = fakeFs({ [CONFIG_PATH]: '{oops' })
  const one = await resolveWorkspaceToolchain({
    fs: bad,
    root: ROOT,
    env: {},
    global: { jdkPath: '/global/jdk' },
    platform: 'linux',
  })
  assert.equal(one.project.diagnostics[0].code, 'invalid-json')
  assert.equal(one.workspace.resolved.jdk.path, '/global/jdk')

  const missing = fakeFs({ [CONFIG_PATH]: JSON.stringify({ toolchain: { jdk: '/jdks/gone' } }) })
  const two = await resolveWorkspaceToolchain({
    fs: missing,
    root: ROOT,
    env: {},
    global: { jdkPath: '/global/jdk' },
    platform: 'linux',
    pathExists: async () => false,
  })
  assert.equal(two.project.diagnostics[0].code, 'missing-path')
  assert.equal(two.workspace.resolved.jdk.path, '/jdks/gone', '显式项目覆盖优先于全局，且坏路径不能偷换成 21')
})


// ───────────────── B7-04：工作区作用域端点（无会话 + 安全边界） ─────────────────
//
// `projectConfigAt(root)` 收**绝对路径** = 任意路径读写，所以这里把安全边界逐条钉住：
// 相对路径 / `..` / 不存在 / 不是目录 / `.dshremote` 软链越界；正常路径只写
// `<root>/.dshremote/project.json`，不顺手创建别的东西。

const { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } = await import('node:fs/promises')
const nodePath = await import('node:path')
const { tmpdir } = await import('node:os')
const { RunsService } = await import('../lib/service.js')

/**
 * 真·node fs 适配器（FsLike + processPath/contains；resolve 做 realpath，
 * 这样 `.dshremote` 软链越界能被 `contains` 抓到）。
 */
function nodeFs() {
  return {
    async resolve(target, opts = {}) {
      const absolute = nodePath.isAbsolute(target) ? target : nodePath.resolve(opts.cwd ?? '.', target)
      try {
        return await realpath(absolute)
      } catch {
        try {
          return nodePath.join(await realpath(nodePath.dirname(absolute)), nodePath.basename(absolute))
        } catch {
          return nodePath.normalize(absolute)
        }
      }
    },
    async stat(target) {
      try {
        const info = await stat(target)
        return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      return readFile(target, 'utf8')
    },
    async listDir(target) {
      const entries = await readdir(target, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        target: nodePath.join(target, entry.name),
      }))
    },
    async writeText(target, content) {
      await mkdir(nodePath.dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
      return {}
    },
    processPath(target) {
      return target
    },
    contains(parent, child) {
      const relative = nodePath.relative(parent, child)
      return relative === '' || (!relative.startsWith('..') && !nodePath.isAbsolute(relative))
    },
  }
}

/** 只实现端点用到的 `this` 面（其余走原型方法）。 */
function serviceFor(fs) {
  return {
    ctx: { fs },
    log: { info() {}, warn() {}, debug() {} },
    projectConfigWarned: new Map(),
    // 端点用到的 private 方法（原型上；假实例显式接上）。
    validatedWorkspaceRoot: RunsService.prototype.validatedWorkspaceRoot,
    projectConfigViewOf: RunsService.prototype.projectConfigViewOf,
    saveProjectConfigFor: RunsService.prototype.saveProjectConfigFor,
    toolchainsViewFor: RunsService.prototype.toolchainsViewFor,
    reportProjectDiagnostics: RunsService.prototype.reportProjectDiagnostics,
    probeFs() {
      return {
        // `/jdks/21` 是测试里的"工作区外真实存在的 JDK"（pathExists 用）。
        exists: async (target) => target === '/jdks/21' || (await fs.stat(target)) !== undefined,
        listDir: async (target) => (await fs.listDir(target)).map((entry) => entry.name),
      }
    },
    async workspaceToolchainFor(root) {
      const project = await readProjectConfig(fs, root, { platform: process.platform })
      const workspace = workspaceToolchain({ global: { jdkPath: '/jdks/21' }, project: project.config })
      return { project, workspace }
    },
  }
}

/** 造一个临时工作区目录。 */
async function makeRoot() {
  return mkdtemp(nodePath.join(tmpdir(), 'dsh-project-config-at-'))
}

await check('★ projectConfigAt：相对路径 / `..` / 不存在 / 不是目录 → 可读错误（不创建任何东西）', async () => {
  const fs = nodeFs()
  const service = serviceFor(fs)
  const call = (root) => RunsService.prototype.projectConfigAt.call(service, root)
  await assert.rejects(call('work/shop'), /absolute path/u)
  await assert.rejects(call('/work/../etc'), /must not contain ".."/u)
  await assert.rejects(call('/definitely/not/here'), /does not exist/u)
  const root = await makeRoot()
  try {
    const file = nodePath.join(root, 'a.txt')
    await writeFile(file, 'x', 'utf8')
    await assert.rejects(call(file), /not a directory/u)
    assert.deepEqual(await readdir(root), ['a.txt'], '拒绝路径时不能顺手创建 .dshremote')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ projectConfigAt：正常路径读 `<root>/.dshremote/project.json`（无会话、只读不建目录）', async () => {
  const fs = nodeFs()
  const service = serviceFor(fs)
  const root = await makeRoot()
  try {
    const view = await RunsService.prototype.projectConfigAt.call(service, root)
    // 根因：期望值原来用 `nodePath.join`（Windows 上反斜杠），而产品的
    // `projectConfigPath` 统一拼正斜杠 → 严格比较不等。断言改成比产品同一个
    // 拼路径函数的结果（根仍按 realpath 归一，macOS 的 /var → /private/var）。
    assert.equal(view.path, projectConfigPath(await realpath(root)))
    assert.equal(view.exists, false)
    assert.deepEqual(view.config, {})
    assert.deepEqual(await readdir(root), [], '只读端点不能创建 .dshremote')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ projectConfigSaveAt：只写 `<root>/.dshremote/project.json`，读回来一致', async () => {
  const fs = nodeFs()
  const service = serviceFor(fs)
  const root = await makeRoot()
  try {
    const saved = await RunsService.prototype.projectConfigSaveAt.call(service, root, {
      toolchain: { jdk: '/jdks/21' },
      env: { SPRING_PROFILES_ACTIVE: 'dev' },
    })
    assert.equal(saved.exists, true)
    assert.equal(saved.config.toolchain.jdk, '/jdks/21')
    const written = JSON.parse(await readFile(nodePath.join(root, '.dshremote', 'project.json'), 'utf8'))
    assert.equal(written.toolchain.jdk, '/jdks/21')
    assert.deepEqual((await readdir(root)).sort(), ['.dshremote'], '工作区里只多出 .dshremote')
    const readBack = await RunsService.prototype.projectConfigAt.call(service, root)
    assert.equal(readBack.config.env.SPRING_PROFILES_ACTIVE, 'dev')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/**
 * 当前宿主能不能真的创建符号链接。
 *
 * 根因：Windows 默认（未开开发者模式 / 非管理员）`symlink` 直接 EPERM，
 * 原来这条安全边界用例在"探测越界"之前自己就抛了；平台能力确实不存在时
 * 只能跳过（并在输出里写明原因），不能假装产品行为不同。
 * @returns 能建软链时为 true。
 */
async function symlinkCapable() {
  const probe = await mkdtemp(nodePath.join(tmpdir(), 'dsh-symlink-probe-'))
  try {
    await symlink(probe, nodePath.join(probe, 'link'), 'dir')
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
}

if (await symlinkCapable()) {
  await check('★ 安全边界：`.dshremote` 是指向 root 外的软链 → 拒绝（不跟随出工作区）', async () => {
    const fs = nodeFs()
    const service = serviceFor(fs)
    const root = await makeRoot()
    const outside = await makeRoot()
    try {
      await symlink(outside, nodePath.join(root, '.dshremote'))
      await assert.rejects(
        RunsService.prototype.projectConfigSaveAt.call(service, root, { toolchain: { jdk: '/jdks/21' } }),
        /escapes the workspace root/u,
      )
      assert.deepEqual(await readdir(outside), [], '越界软链目标里不能写入任何东西')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
} else {
  skipped += 1
  process.stdout.write(
    '  ↷ ★ 安全边界：`.dshremote` 是指向 root 外的软链 → 拒绝' +
      '（跳过：当前平台无法创建符号链接 —— Windows 未开启开发者模式/非管理员时 symlink 返回 EPERM；' +
      '这是平台能力缺失，不是产品行为差异）\n',
  )
}

await check('★ launchToolchainsAt：工作区作用域返回同一套解析（条目 + resolved + 诊断）', async () => {
  const fs = nodeFs()
  const service = serviceFor(fs)
  const root = await makeRoot()
  try {
    const view = await RunsService.prototype.launchToolchainsAt.call(service, root)
    assert.equal(view.entries.length, 1)
    assert.equal(view.entries[0].kind, 'jdk')
    assert.equal(view.entries[0].path, '/jdks/21')
    assert.equal(view.resolved.jdk, view.entries[0].id)
    assert.deepEqual(view.diagnostics, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('session 作用域端点不退化：projectConfig(scope) 与 projectConfigAt 同源', async () => {
  const fs = nodeFs()
  const service = serviceFor(fs)
  const root = await makeRoot()
  try {
    await RunsService.prototype.projectConfigSaveAt.call(service, root, { toolchain: { jdk: '/jdks/21' } })
    const bySession = await RunsService.prototype.projectConfig.call(service, { workspaceRoot: await realpath(root) })
    const byRoot = await RunsService.prototype.projectConfigAt.call(service, root)
    assert.deepEqual(bySession, byRoot)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('工具链 provider 的 PATH 片段依次前置，不被后续 provider 覆盖（Maven 工具窗回归）', async () => {
  const { mergeToolchainProviderEnv } = await import('../lib/service.js')
  let env = { PATH: '/usr/bin', HOME: '/home/user' }
  env = mergeToolchainProviderEnv(env, { MAVEN_HOME: '/opt/maven', PATH: '/opt/maven/bin' }, 'linux')
  env = mergeToolchainProviderEnv(env, { GRADLE_HOME: '/opt/gradle', PATH: '/opt/gradle/bin' }, 'linux')
  env = mergeToolchainProviderEnv(env, { PATH: '/opt/node/bin' }, 'linux')
  env = mergeToolchainProviderEnv(env, { PATH: '/opt/python/bin' }, 'linux')
  assert.equal(env.PATH, '/opt/python/bin:/opt/node/bin:/opt/gradle/bin:/opt/maven/bin:/usr/bin')
  assert.equal(env.MAVEN_HOME, '/opt/maven')
  assert.equal(env.GRADLE_HOME, '/opt/gradle')
  assert.equal(env.HOME, '/home/user')

  let win = { Path: 'C:\\Windows\\System32' }
  win = mergeToolchainProviderEnv(win, { PATH: 'C:\\gradle\\bin' }, 'win32')
  win = mergeToolchainProviderEnv(win, { PATH: 'C:\\maven\\bin' }, 'win32')
  assert.equal(win.PATH, 'C:\\maven\\bin;C:\\gradle\\bin;C:\\Windows\\System32')
  assert.equal(win.Path, undefined)
  assert.equal(mergeToolchainProviderEnv({ PATH: '/bin' }, undefined, 'linux').PATH, '/bin')
})

await check('pluginToolchainEnv 真正合并多个 provider 的 PATH（Maven bin 保留在最终环境）', async () => {
  const { RunsService } = await import('../lib/service.js')
  const views = [
    {
      packId: 'maven',
      providerId: 'maven#toolchain',
      descriptor: { id: 'maven#toolchain', role: 'toolchain', name: 'Maven' },
    },
    {
      packId: 'node',
      providerId: 'node#toolchain',
      descriptor: { id: 'node#toolchain', role: 'toolchain', name: 'Node' },
    },
  ]
  const envs = {
    'maven#toolchain': { path: '/opt/maven/bin/mvn', env: { MAVEN_HOME: '/opt/maven', PATH: '/opt/maven/bin' } },
    'node#toolchain': { path: '/opt/node/bin/node', env: { PATH: '/opt/node/bin' } },
  }
  const service = {
    ctx: {
      get(name) {
        if (name === 'devtoolsLanguagePlatform') return { providers: () => views }
        if (name === 'devtoolsRoleGateway') {
          return {
            async toolchainResolve(providerId) {
              return envs[providerId]
            },
          }
        }
        return undefined
      },
    },
    async globalSettingsValues() {
      return {}
    },
    projectToolchainOf() {
      return {}
    },
    log: { debug() {}, warn() {} },
  }
  const env = await RunsService.prototype.pluginToolchainEnv.call(service, '/ws', { config: {} }, { PATH: '/usr/bin' })
  assert.equal(env.PATH, '/opt/node/bin:/opt/maven/bin:/usr/bin')
  assert.equal(env.MAVEN_HOME, '/opt/maven')
})

process.stdout.write(
  `\n${String(passed)} passed, ${String(failed)} failed${skipped === 0 ? '' : `, ${String(skipped)} skipped`}\n`,
)
if (failed > 0) process.exitCode = 1
