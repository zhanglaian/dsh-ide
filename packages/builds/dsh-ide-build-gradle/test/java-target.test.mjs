/**
 * Gradle 目标 Java 版本的文本解析（best-effort）。
 *
 * 只钉常见写法：toolchain（Groovy/Kotlin DSL）、`jvmToolchain(n)`、
 * `sourceCompatibility` / `targetCompatibility`；认不出来返回 undefined。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { javaTargetOfGradleScript } = await import('../lib/java-target.js')

test('toolchain 写法（Groovy / Kotlin DSL）', () => {
  assert.deepEqual(
    javaTargetOfGradleScript('java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }'),
    { major: 21, evidence: 'java.toolchain.languageVersion' },
  )
  assert.equal(
    javaTargetOfGradleScript('java { toolchain { languageVersion.set(JavaLanguageVersion.of(17)) } }')?.major,
    17,
  )
  assert.equal(javaTargetOfGradleScript('kotlin { jvmToolchain(11) }')?.major, 11)
})

test('sourceCompatibility / targetCompatibility（含 JavaVersion 枚举与 1.8 写法）', () => {
  assert.equal(javaTargetOfGradleScript("sourceCompatibility = '1.8'")?.major, 8)
  assert.equal(javaTargetOfGradleScript('sourceCompatibility = JavaVersion.VERSION_17')?.major, 17)
  assert.equal(javaTargetOfGradleScript('targetCompatibility = 11')?.major, 11)
})

test('认不出来 → undefined（不瞎猜）', () => {
  assert.equal(javaTargetOfGradleScript('plugins { id("java") }'), undefined)
})
