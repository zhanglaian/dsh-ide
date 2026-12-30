/**
 * **项目目标 Java 版本**解析（`java-target.ts`）的单测。
 *
 * 判据顺序：`maven.compiler.release` > `java.version` > `maven.compiler.source` >
 * `maven.compiler.target`；`1.8` 归一到 8；认不出来返回 undefined（不瞎猜）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/build/maven/'
const { javaMajorOfValue, javaTargetOfPom } = await import(`${lib}java-target.js`)

test('版本写法归一：1.8 → 8 / 17.0.8 → 17 / 垃圾 → undefined', () => {
  assert.equal(javaMajorOfValue('1.8'), 8)
  assert.equal(javaMajorOfValue('1.8.0_402'), 8)
  assert.equal(javaMajorOfValue('17'), 17)
  assert.equal(javaMajorOfValue('17.0.8'), 17)
  assert.equal(javaMajorOfValue(' 21 '), 21)
  assert.equal(javaMajorOfValue('lts'), undefined)
})

test('判据顺序：release 优先于 java.version 与 source/target', () => {
  const pom = `<project><properties>
    <maven.compiler.source>1.8</maven.compiler.source>
    <maven.compiler.target>1.8</maven.compiler.target>
    <java.version>11</java.version>
    <maven.compiler.release>17</maven.compiler.release>
  </properties></project>`
  assert.deepEqual(javaTargetOfPom(pom), { major: 17, evidence: 'maven.compiler.release' })
})

test('老工程只有 source/target → 取 source；都没有 → undefined', () => {
  assert.deepEqual(
    javaTargetOfPom('<project><properties><maven.compiler.source>1.8</maven.compiler.source></properties></project>'),
    { major: 8, evidence: 'maven.compiler.source' },
  )
  assert.equal(javaTargetOfPom('<project><artifactId>x</artifactId></project>'), undefined)
})

test('多模块：根 + 各模块取最大目标版本（模块比根新时以模块为准）', async () => {
  const { fakeFs } = await import('./fake-fs.mjs')
  const { readProjectJavaTarget } = await import(`${lib}java-target.js`)
  const fs = fakeFs({
    'pom.xml': `<project><properties><java.version>17</java.version></properties>
      <modules><module>a</module><module>b</module></modules></project>`,
    'a/pom.xml': `<project><properties><maven.compiler.release>21</maven.compiler.release></properties></project>`,
    'b/pom.xml': '<project><artifactId>b</artifactId></project>',
  })
  const fact = await readProjectJavaTarget(fs, '/fake', new AbortController().signal)
  assert.deepEqual(fact, { major: 21, evidence: 'maven.compiler.release' })
})

test('多模块：只有模块声明版本时也能读到', async () => {
  const { fakeFs } = await import('./fake-fs.mjs')
  const { readProjectJavaTarget } = await import(`${lib}java-target.js`)
  const fs = fakeFs({
    'pom.xml': '<project><modules><module>svc</module></modules></project>',
    'svc/pom.xml': '<project><properties><maven.compiler.source>1.8</maven.compiler.source></properties></project>',
  })
  const fact = await readProjectJavaTarget(fs, '/fake', new AbortController().signal)
  assert.deepEqual(fact, { major: 8, evidence: 'maven.compiler.source' })
})
