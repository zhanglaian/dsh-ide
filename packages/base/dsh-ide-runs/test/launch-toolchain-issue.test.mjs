/**
 * 票 01：**运行期唯一那句话**的核心侧证据。
 *
 * 这里只钉一件事：给定"这次运行需要什么"和"按显式三层解析出了什么"，判定该不该
 * 拒绝启动、拒绝的理由码是什么、修复入口指向哪。它是产品里唯一一处判断"环境够
 * 不够用"的地方 —— 设置页保存时的校验走同一份判定，所以这条缝同时覆盖两侧。
 *
 * ⚠️ 不碰 fs / 不读 env：路径可用性由调用方以 `usable` 谓词注入；解析链里已经
 * 没有环境变量与扫盘这两层（票 01 决策 2）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { launchToolchainNeeds, toolchainExecutablePaths, toolchainIssueForLaunch } from '../lib/launch/toolchain-guard.js'
import { validateToolchainPath } from '../lib/launch/toolchain-validate.js'
import { withJdkVersion, workspaceToolchain } from '../lib/launch/toolchain.js'

/** 一切路径都可用（不关心路径有效性的用例）。 */
const allUsable = () => true

/**
 * 造一份判定输入。
 * @param overrides - 覆盖字段（深合并 needs / resolved 的常用形态）。
 * @returns 判定输入。
 */
function facts(overrides = {}) {
  return {
    needs: { jdk: true, maven: false, gradle: false },
    resolved: { jdk: { path: '/opt/jdk-21', version: '21.0.4' } },
    mvnw: undefined,
    gradlew: undefined,
    expectedJava: undefined,
    usable: allUsable,
    ...overrides,
  }
}

// ─────────────────────────── 这次运行需要什么 ───────────────────────────

test('via=maven 需要 Maven；java / source / dev 需要 JDK；普通命令两者都不需要', () => {
  assert.deepEqual(
    launchToolchainNeeds({ via: 'maven', mode: 'spawn', argv: ['mvn', '-v'], platform: 'darwin' }),
    { jdk: true, maven: true, gradle: false },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'java', mode: 'spawn', argv: ['java', 'Main'], platform: 'darwin' }),
    { jdk: true, maven: false, gradle: false },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'source', mode: 'spawn', argv: ['java', 'Main.java'], platform: 'darwin' }),
    { jdk: true, maven: false, gradle: false },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'java', mode: 'dev', argv: ['java', '@args'], platform: 'darwin' }),
    { jdk: true, maven: false, gradle: false },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'other', mode: 'spawn', argv: ['npm', 'run', 'dev'], platform: 'darwin' }),
    { jdk: false, maven: false, gradle: false },
  )
  // argv 头是 mvn 的裸命令即使 via 标错，也按 Maven 计（与既有守卫一致）
  assert.deepEqual(
    launchToolchainNeeds({ via: 'other', mode: 'spawn', argv: ['mvnw'], platform: 'darwin' }),
    { jdk: false, maven: true, gradle: false },
  )
})

test('★ via=gradle / argv 头是 gradle.wrapper 时按 Gradle 计；Gradle 也要 JDK', () => {
  assert.deepEqual(
    launchToolchainNeeds({ via: 'gradle', mode: 'spawn', argv: ['gradle', 'build'], platform: 'darwin' }),
    { jdk: true, maven: false, gradle: true },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'command', mode: 'spawn', argv: ['./gradlew', 'build'], platform: 'darwin' }),
    { jdk: false, maven: false, gradle: true },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'other', mode: 'spawn', argv: ['gradle.bat', 'build'], platform: 'win32' }),
    { jdk: false, maven: false, gradle: true },
  )
  assert.deepEqual(
    launchToolchainNeeds({ via: 'command', mode: 'spawn', argv: ['mvn', 'test'], platform: 'darwin' }),
    { jdk: false, maven: true, gradle: false },
  )
})

// ─────────────────────────── 判定：缺什么就说什么 ───────────────────────────

test('三层都没配 JDK：拒绝并指向环境设置里的 jdk 行', () => {
  const issue = toolchainIssueForLaunch(facts({ resolved: {} }))
  assert.equal(issue?.code, 'toolchain.missing')
  assert.equal(issue?.kind, 'jdk')
  assert.deepEqual(issue?.fix, { kind: 'open-settings', section: 'devtools.environment', target: 'jdk' })
})

test('JDK 路径存在但不是 JDK：拒绝，理由码是路径无效', () => {
  const invalid = toolchainIssueForLaunch(
    facts({
      resolved: { jdk: { path: '/opt/not-a-jdk', version: '21.0.4' } },
      usable: () => false,
    }),
  )
  assert.equal(invalid?.code, 'toolchain.pathInvalid')
  assert.equal(invalid?.found, '/opt/not-a-jdk')
})

test('JDK 版本低于项目要求：拒绝，并同时给出要求与实际', () => {
  const issue = toolchainIssueForLaunch(
    facts({ resolved: { jdk: { path: '/opt/jdk-17', version: '17.0.9' } }, expectedJava: '21' }),
  )
  assert.equal(issue?.code, 'toolchain.versionMismatch')
  assert.equal(issue?.expected, '21')
  assert.equal(issue?.found, '17.0.9')
})

test('项目没有版本要求就不比较版本；版本读不出来也不误杀', () => {
  assert.equal(
    toolchainIssueForLaunch(facts({ resolved: { jdk: { path: '/opt/jdk-17', version: '17.0.9' } } })),
    undefined,
  )
  assert.equal(
    toolchainIssueForLaunch(facts({ resolved: { jdk: { path: '/opt/jdk', version: undefined } }, expectedJava: '21' })),
    undefined,
  )
})

test('需要 Maven 且没配、也没有 mvnw：拒绝并指向 maven 行', () => {
  const issue = toolchainIssueForLaunch(facts({ needs: { jdk: false, maven: true }, resolved: {} }))
  assert.equal(issue?.kind, 'maven')
  assert.equal(issue?.code, 'toolchain.missing')
  assert.deepEqual(issue?.fix, { kind: 'open-settings', section: 'devtools.environment', target: 'maven' })
})

test('工作区里有 mvnw：视为该项目已配置 Maven，不拒绝', () => {
  assert.equal(
    toolchainIssueForLaunch(
      facts({ needs: { jdk: false, maven: true }, resolved: {}, mvnw: '/ws/mvnw' }),
    ),
    undefined,
  )
})

test('需要 Maven 时配了但路径无效：拒绝，理由码是路径无效', () => {
  const issue = toolchainIssueForLaunch(
    facts({ needs: { jdk: false, maven: true }, resolved: { maven: { path: '/opt/mvn' } }, usable: () => false }),
  )
  assert.equal(issue?.kind, 'maven')
  assert.equal(issue?.code, 'toolchain.pathInvalid')
})

test('JDK 先于 Maven 判：两者都缺时先报 JDK（先装能跑单文件的那个）', () => {
  const issue = toolchainIssueForLaunch(facts({ needs: { jdk: true, maven: true }, resolved: {} }))
  assert.equal(issue?.kind, 'jdk')
})

test('什么都不缺：不产生问题（运行照常）', () => {
  assert.equal(toolchainIssueForLaunch(facts()), undefined)
  assert.equal(
    toolchainIssueForLaunch(facts({ needs: { jdk: false, maven: false }, resolved: {} })),
    undefined,
  )
})

// ───────────── 生产路径：显式解析出来的 JDK 带版本（票 01 决策 11） ─────────────

test('★ 项目要 21、全局设置配了 17：解析补版本 → 拒绝并给 expected/found', async () => {
  /*
   * 这是"版本不符分支可达"的证据：只靠 `toolchainIssueForLaunch` 的纯函数用例不够
   * —— 生产路径上版本来自显式解析 + 一次 `<home>/bin/java -version`。这里把两步
   * 串起来：三层解析 → 补版本 → 判定。
   */
  const workspace = workspaceToolchain({ global: { jdkPath: '/opt/jdk-17' } })
  assert.equal(workspace.resolved.jdk?.version, undefined, '登记表本身不读版本（纯内存）')

  const validated = await validateToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-17',
    platform: 'linux',
    root: '/ws',
    exists: async (path) => path === '/opt/jdk-17/bin/java',
    run: async () => ({ code: 0, out: '', err: 'openjdk version "17.0.9" 2024-01-01\n' }),
  })
  assert.deepEqual(validated, { ok: true, version: '17.0.9' })

  const resolved = withJdkVersion(workspace, validated.ok ? validated.version : undefined).resolved
  assert.equal(resolved.jdk?.version, '17.0.9', '显式解析出来的 JDK 必须带上真实版本')

  const issue = toolchainIssueForLaunch({
    needs: { jdk: true, maven: false },
    resolved,
    mvnw: undefined,
    expectedJava: '21',
    usable: () => true,
  })
  assert.equal(issue?.code, 'toolchain.versionMismatch')
  assert.equal(issue?.expected, '21')
  assert.equal(issue?.found, '17.0.9')
})

test('同一份解析，读不到版本（跑不起来）时不误杀：不判版本不符', async () => {
  const workspace = workspaceToolchain({ global: { jdkPath: '/opt/jdk-17' } })
  const validated = await validateToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-17',
    platform: 'linux',
    root: '/ws',
    exists: async (path) => path === '/opt/jdk-17/bin/java',
    run: async () => undefined,
  })
  assert.equal(validated.ok, false)
  const resolved = withJdkVersion(workspace, undefined).resolved
  assert.equal(
    toolchainIssueForLaunch({ needs: { jdk: true, maven: false }, resolved, mvnw: undefined, expectedJava: '21' }),
    undefined,
  )
})

// ───────────────────── 可执行文件解析（票 01 / 票 02 同一套规则） ─────────────────────

test('★ 裸命令名（mvn）不 join 工作区根：按用户声明算可用（老配置 devMavenCommand=mvn 不能坏）', () => {
  assert.deepEqual(toolchainExecutablePaths('maven', 'mvn', 'linux', '/ws'), [])
  assert.deepEqual(toolchainExecutablePaths('maven', 'mvn.cmd', 'win32', 'C:\\ws'), [])
  assert.deepEqual(toolchainExecutablePaths('maven', '', 'linux', '/ws'), [])
})

test('★ Maven 目录先解析到 <home>/bin/mvn（绝不把目录交给 execFile）', () => {
  assert.deepEqual(toolchainExecutablePaths('maven', '/opt/maven', 'linux', '/ws'), ['/opt/maven/bin/mvn', '/opt/maven'])
  assert.deepEqual(toolchainExecutablePaths('maven', '/opt/maven/bin/mvn', 'linux', '/ws'), [
    '/opt/maven/bin/mvn/bin/mvn',
    '/opt/maven/bin/mvn',
  ])
  // 项目 wrapper 本身就是可执行入口，不再拼 bin/mvn。
  assert.deepEqual(toolchainExecutablePaths('maven', '/ws/mvnw', 'linux', '/ws'), ['/ws/mvnw'])
  // 相对路径按工作区根展开。
  assert.deepEqual(toolchainExecutablePaths('maven', './tools/mvn', 'linux', '/ws'), [
    '/ws/tools/mvn/bin/mvn',
    '/ws/tools/mvn',
  ])
})

test('JDK 的四种写法都归一成 <home>/bin/java', () => {
  assert.deepEqual(toolchainExecutablePaths('jdk', '/opt/jdk-21', 'linux', '/ws'), ['/opt/jdk-21/bin/java'])
  assert.deepEqual(toolchainExecutablePaths('jdk', '/opt/jdk-21/bin', 'linux', '/ws'), ['/opt/jdk-21/bin/java'])
  assert.deepEqual(toolchainExecutablePaths('jdk', '/opt/jdk-21/bin/java', 'linux', '/ws'), ['/opt/jdk-21/bin/java'])
})

// ───────────────────── Gradle：与 Maven 并列的工具链种类 ─────────────────────

test('★ 需要 Gradle 且没配、也没有 gradlew：拒绝并指向 gradle 行', () => {
  const issue = toolchainIssueForLaunch(
    facts({ needs: { jdk: false, maven: false, gradle: true }, resolved: {} }),
  )
  assert.equal(issue?.kind, 'gradle')
  assert.equal(issue?.code, 'toolchain.missing')
  assert.deepEqual(issue?.fix, { kind: 'open-settings', section: 'devtools.environment', target: 'gradle' })
})

test('工作区里有 gradlew / gradlew.bat：视为该项目已配置 Gradle，不拒绝', () => {
  assert.equal(
    toolchainIssueForLaunch(
      facts({ needs: { jdk: false, maven: false, gradle: true }, resolved: {}, gradlew: '/ws/gradlew' }),
    ),
    undefined,
  )
  assert.equal(
    toolchainIssueForLaunch(
      facts({ needs: { jdk: false, maven: false, gradle: true }, resolved: {}, gradlew: 'C:\\ws\\gradlew.bat' }),
    ),
    undefined,
  )
})

test('需要 Gradle 时配了但路径无效：拒绝，理由码是路径无效', () => {
  const issue = toolchainIssueForLaunch(
    facts({
      needs: { jdk: false, maven: false, gradle: true },
      resolved: { gradle: { path: '/opt/gradle' } },
      usable: () => false,
    }),
  )
  assert.equal(issue?.kind, 'gradle')
  assert.equal(issue?.code, 'toolchain.pathInvalid')
  assert.equal(issue?.found, '/opt/gradle')
})

test('★ Gradle 可执行文件解析：目录 → bin/gradle；wrapper 原样；裸命令不 join', () => {
  assert.deepEqual(toolchainExecutablePaths('gradle', '/opt/gradle', 'linux', '/ws'), [
    '/opt/gradle/bin/gradle',
    '/opt/gradle',
  ])
  assert.deepEqual(toolchainExecutablePaths('gradle', '/ws/gradlew', 'linux', '/ws'), ['/ws/gradlew'])
  assert.deepEqual(toolchainExecutablePaths('gradle', 'C:\\ws\\gradlew.bat', 'win32', 'C:\\ws'), [
    'C:\\ws\\gradlew.bat',
  ])
  assert.deepEqual(toolchainExecutablePaths('gradle', 'gradle', 'linux', '/ws'), [])
})
