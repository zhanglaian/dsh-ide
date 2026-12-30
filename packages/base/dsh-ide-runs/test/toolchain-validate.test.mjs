/**
 * 票 02：保存时校验的纯部分 —— 按 kind 探什么、版本从哪来。
 *
 * 三条路径都要覆盖（票 06 决策 6）：
 * - `jdk`：核心拥有的种类 → 看 `<home>/bin/java`，版本从 `java -version` 读；
 * - `maven`：路径规则由核心判（`<home>/bin/mvn`），**版本读法来自注册规格**；
 * - 其它 kind：路径存在即可（没有规格时核心不认识它的可执行文件），版本由规格给。
 *
 * 真实执行 `-version` 的部分由 `run` 注入点替身覆盖，不 spawn。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateToolchainPath, versionOfToolchainOutput } from '../lib/launch/toolchain-validate.js'

/** 只有这些路径存在。 */
const existsIn = (paths) => async (path) => paths.includes(path)

/** 一个只会回固定输出的执行器。 */
const runOutput = (text) => async () => ({ code: 0, out: '', err: text })

/** 规格式的版本读法（`probeVersion`）。 */
const probeVersion = (version) => async () => version

test('java -version 的版本在 stderr 的引号里（17/21/1.8 都认）', () => {
  assert.equal(
    versionOfToolchainOutput('openjdk version "21.0.4" 2024-07-16\nOpenJDK Runtime Environment'),
    '21.0.4',
  )
  assert.equal(versionOfToolchainOutput('java version "1.8.0_302"\nJava(TM) SE'), '1.8.0_302')
})

test('输出里没有版本号就返回 undefined（调用方据此说"跑不起来"）', () => {
  assert.equal(versionOfToolchainOutput(''), undefined)
  assert.equal(versionOfToolchainOutput('command not found'), undefined)
  // Maven 的版本读法在规格里（`probeVersion`），核心不再自己认 mvn -v 的正则。
  assert.equal(versionOfToolchainOutput('Apache Maven 3.9.6 (bc0240f3c744dd6b6ec2920b3cd08dcc295161ae)'), undefined)
})

test('jdk：<home>/bin/java 存在 → 跑一次 -version 得到版本', async () => {
  const result = await validateToolchainPath({
    kind: 'jdk',
    path: '/opt/jdk-21',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/jdk-21/bin/java']),
    run: runOutput('openjdk version "21.0.4" 2024-07-16\n'),
  })
  assert.deepEqual(result, { ok: true, version: '21.0.4' })
})

test('jdk：目录下没有 bin/java → pathInvalid（不起进程）', async () => {
  let spawned = 0
  const result = await validateToolchainPath({
    kind: 'jdk',
    path: '/opt/not-a-jdk',
    platform: 'linux',
    root: '/ws',
    exists: existsIn([]),
    run: async () => {
      spawned += 1
      return undefined
    },
  })
  assert.deepEqual(result, { ok: false, reason: 'toolchain.pathInvalid' })
  assert.equal(spawned, 0, '路径无效时不该再起子进程')
})

test('jdk：有 bin/java 但跑不起来 / 读不出版本 → notRunnable（带原始输出首行）', async () => {
  const base = {
    kind: 'jdk',
    path: '/opt/jdk-21',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/jdk-21/bin/java']),
  }
  assert.deepEqual(await validateToolchainPath({ ...base, run: async () => undefined }), {
    ok: false,
    reason: 'toolchain.notRunnable',
  })
  const garbage = await validateToolchainPath({ ...base, run: runOutput('bye\nmore\n') })
  assert.deepEqual(garbage, { ok: false, reason: 'toolchain.notRunnable', detail: 'bye' })
})

test('maven：<home>/bin/mvn 存在 → 版本由注册规格的 probeVersion 给（核心不认 mvn 输出）', async () => {
  const result = await validateToolchainPath({
    kind: 'maven',
    path: '/opt/maven',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/maven/bin/mvn']),
    spec: { probeVersion: probeVersion('3.9.9'), normalizePath: (raw) => raw },
  })
  assert.deepEqual(result, { ok: true, version: '3.9.9' })
})

test('maven：没有 bin/mvn → pathInvalid；裸命令名（mvn）按声明通过、不给版本', async () => {
  assert.deepEqual(
    await validateToolchainPath({
      kind: 'maven',
      path: '/opt/not-maven',
      platform: 'linux',
      root: '/ws',
      exists: existsIn([]),
      spec: { probeVersion: probeVersion(undefined), normalizePath: (raw) => raw },
    }),
    { ok: false, reason: 'toolchain.pathInvalid' },
  )
  assert.deepEqual(
    await validateToolchainPath({
      kind: 'maven',
      path: 'mvn',
      platform: 'linux',
      root: '/ws',
      exists: existsIn([]),
      spec: { probeVersion: probeVersion(undefined), normalizePath: (raw) => raw },
    }),
    { ok: true },
  )
})

test('其它 kind：有规格 → 归一化路径存在即通过，版本来自 probeVersion', async () => {
  const result = await validateToolchainPath({
    kind: 'python',
    path: '/opt/py',
    platform: 'linux',
    root: '/ws',
    exists: existsIn(['/opt/py/bin/python']),
    spec: {
      probeVersion: probeVersion('3.12.1'),
      normalizePath: (raw) => `${raw}/bin/python`,
    },
  })
  assert.deepEqual(result, { ok: true, version: '3.12.1' })
})

test('其它 kind：没有规格 → 退化成"路径存在即通过"（不认识可执行文件叫什么）', async () => {
  assert.deepEqual(
    await validateToolchainPath({
      kind: 'gradle',
      path: '/opt/gradle',
      platform: 'linux',
      root: '/ws',
      exists: existsIn(['/opt/gradle']),
    }),
    { ok: true },
  )
  assert.deepEqual(
    await validateToolchainPath({
      kind: 'gradle',
      path: '/opt/missing',
      platform: 'linux',
      root: '/ws',
      exists: existsIn([]),
    }),
    { ok: false, reason: 'toolchain.pathInvalid' },
  )
})
