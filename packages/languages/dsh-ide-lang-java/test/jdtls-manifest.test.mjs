/**
 * **jdtls pinned 清单**（ADR-0027 第 9 条 / 票 05）的单测。
 *
 * 为什么单独一个测试文件：清单是「自动下载」的唯一版本/校验来源，写错一个 sha256
 * 就等于让所有用户装到一个校验不过或来源不对的包上。票 05 起清单**不再按 JDK 主
 * 版本 / 项目目标挑候选**（系统 JDK 选取退出自动路径）——这里钉：
 *
 * 1. pin 的形状（https、64 位小写 hex、精确版本、体积）；
 * 2. 候选是**固定一条**，与 env / JDK / 项目目标无关（自动模式结果只取决于清单）；
 * 3. 归档没有打头目录（jdtls 发行包根就是 `plugins/` / `config_*`），因此不剥层。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/language-service/'
const { JDTLS_PIN, jdtlsArtifactCandidates } = await import(`${lib}manifest.js`)

test('jdtls pin 形状：https / 64 位小写 hex / 精确版本 / 体积', () => {
  assert.equal(JDTLS_PIN.version, '1.54.0-202511200503')
  assert.match(JDTLS_PIN.url, /^https:\/\//u, '只允许 https')
  assert.match(JDTLS_PIN.sha256, /^[0-9a-f]{64}$/u, 'sha256 必须是 64 位小写 hex')
  assert.equal(JDTLS_PIN.archive, 'tar.gz')
  assert.ok(
    Number.isInteger(JDTLS_PIN.sizeBytes) && JDTLS_PIN.sizeBytes > 10_000_000,
    '下载体积要写（知道才有；jdtls 发行包约 49 MB）',
  )
  assert.equal(JDTLS_PIN.minJavaMajor, 21, 'minVersion 出处：jdtls bundle 的 osgi.ee')
})

test('候选：固定一条 pin，不依赖 env / JDK 主版本 / 项目目标', () => {
  const first = jdtlsArtifactCandidates()
  const second = jdtlsArtifactCandidates()
  assert.equal(first.length, 1)
  assert.deepEqual(second, first, '候选必须只由清单决定（两次调用逐字一致）')
  const [candidate] = first
  assert.equal(candidate.version, JDTLS_PIN.version)
  assert.equal(candidate.url, JDTLS_PIN.url)
  assert.equal(candidate.sha256, JDTLS_PIN.sha256)
  assert.equal(candidate.archive, 'tar.gz')
  assert.equal(candidate.sizeBytes, JDTLS_PIN.sizeBytes)
  assert.ok(!('requires' in candidate), '不再按 JDK 门槛返回 requires —— 门槛语义已退役')
  assert.ok(!('executable' in candidate), 'jdtls 的产物是 jar，复核交给 resolveServer')
  assert.ok(!('stripComponents' in candidate), 'jdtls 归档没有打头目录，不能剥层')
})
