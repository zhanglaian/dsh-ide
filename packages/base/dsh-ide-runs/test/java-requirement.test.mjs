/**
 * 票 01：项目要求的 Java 版本只在**运行时**判，来源是构建描述文件里的通用属性。
 * 这里钉三件事：认哪几个键、值怎么归一成大版本、没有要求时不产生要求。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { javaRequirementOf, javaRequirementOfText } from '../lib/launch/java-requirement.js'

/** 造一份带 properties 的构建描述文件。 */
function descriptor(properties) {
  return `<?xml version="1.0"?>\n<project>\n  <properties>\n${properties}\n  </properties>\n</project>\n`
}

test('读发布目标与常见版本键；缺省返回 undefined（无要求就不比较）', () => {
  assert.equal(javaRequirementOfText(descriptor('    <maven.compiler.release>21</maven.compiler.release>')), '21')
  assert.equal(javaRequirementOfText(descriptor('    <java.version>17</java.version>')), '17')
  assert.equal(javaRequirementOfText(descriptor('    <maven.compiler.source>11</maven.compiler.source>')), '11')
  assert.equal(javaRequirementOfText(descriptor('    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>')), undefined)
  assert.equal(javaRequirementOfText('<project></project>'), undefined)
  assert.equal(javaRequirementOfText(''), undefined)
})

test('版本值归一成大版本：21.0 → 21、1.8 → 8、带空白的照样认', () => {
  assert.equal(javaRequirementOfText(descriptor('    <java.version> 21.0 </java.version>')), '21')
  assert.equal(javaRequirementOfText(descriptor('    <maven.compiler.release>1.8</maven.compiler.release>')), '8')
})

test('多个键同时存在时按键名表的优先级取第一个', () => {
  const text = descriptor(
    [
      '    <maven.compiler.target>11</maven.compiler.target>',
      '    <java.version>17</java.version>',
      '    <maven.compiler.release>21</maven.compiler.release>',
    ].join('\n'),
  )
  assert.equal(javaRequirementOfText(text), '21')
})

test('多个描述文件时取第一个说得清的（不因为后者覆盖）', () => {
  assert.equal(
    javaRequirementOf([
      { name: 'a', text: descriptor('    <java.version>17</java.version>') },
      { name: 'b', text: descriptor('    <java.version>21</java.version>') },
    ]),
    '17',
  )
  assert.equal(
    javaRequirementOf([
      { name: 'a', text: '<project></project>' },
      { name: 'b', text: descriptor('    <java.version>21</java.version>') },
    ]),
    '21',
  )
})
