// Java 结构分析（Lezer ClassBody → Member[]）的单测。
//
// 守的是 P7-1 的验收点：选中一个方法范围精确（含 javadoc / 注解）；嵌套类、
// 静态初始化块正确；fixture 覆盖 CRLF / 中文注释。纯语法树 + 字符串，
// 不需要 DOM（包测试脚本会先把客户端源码编译到 `.scratch/client`）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { java } from '@codemirror/lang-java'
import { foldable } from '@codemirror/language'
import { EditorState } from '@codemirror/state'

const {
  bodyAt,
  declarationsNamed,
  lineAt,
  membersOf,
  parseJava,
  syntaxErrorCount,
} = await import('../../.scratch/client/client/editor/java-structure.js')

/** 找第一次出现的位置（测试文本里必须存在）。 */
function at(text, needle) {
  const index = text.indexOf(needle)
  assert.ok(index >= 0, `文本里没有 ${needle}`)
  return index
}

/** 一个覆盖各种成员的 fixture。 */
const FIXTURE = [
  'package com.shop.user;',
  '',
  'import java.util.List;',
  '',
  '/** 用户服务。 */',
  'public class UserService {',
  '  /** 按 id 找用户。 */',
  '  @Deprecated',
  '  public User findUserById(int id) {',
  '    return null;',
  '  }',
  '',
  '  int a, b;',
  '',
  '  static {',
  '    init();',
  '  }',
  '',
  '  {',
  '    instanceInit();',
  '  }',
  '',
  '  class Inner {',
  '    /** 内层方法 */',
  '    void inner() {}',
  '  }',
  '',
  '  interface Callback {',
  '    void onChange();',
  '  }',
  '',
  '  enum Color { RED, GREEN }',
  '}',
  '',
].join('\n')

test('★ 成员种类 / 名字 / 容器链：方法、构造器、字段、嵌套类型、初始化块', () => {
  const tree = parseJava(FIXTURE)
  assert.equal(syntaxErrorCount(tree), 0, 'fixture 本身有语法错误')
  const members = membersOf(tree, FIXTURE)
  const table = members.map((member) => `${member.kind}:${member.name}@${member.container}`)
  assert.ok(table.includes('class:UserService@com.shop.user'), '顶层类型没被收进来（点类名要能跳回来）')
  assert.ok(table.includes('method:findUserById@UserService'))
  assert.ok(table.includes('field:a@UserService'))
  assert.ok(table.includes('initializer:static@UserService'))
  assert.ok(table.includes('initializer:{}@UserService'))
  assert.ok(table.includes('class:Inner@UserService'))
  assert.ok(table.includes('method:inner@UserService.Inner'))
  assert.ok(table.includes('interface:Callback@UserService'))
  assert.ok(table.includes('method:onChange@UserService.Callback'))
  assert.ok(table.includes('enum:Color@UserService'))
})

test('★ 方法的 range 从 javadoc 起（含注解），折叠范围一致', () => {
  const tree = parseJava(FIXTURE)
  const members = membersOf(tree, FIXTURE)
  const method = members.find((member) => member.name === 'findUserById')
  assert.ok(method !== undefined)
  assert.equal(method.javadoc, '/** 按 id 找用户。 */')
  assert.deepEqual(method.annotations, ['@Deprecated'])
  const slice = FIXTURE.slice(method.range.from, method.range.to)
  assert.ok(slice.startsWith('/** 按 id 找用户。 */\n  @Deprecated'), `range 没包含 javadoc/注解：${slice.slice(0, 40)}`)
  assert.ok(slice.trimEnd().endsWith('}'), 'range 没盖到方法体结尾')
  assert.deepEqual(method.fold, method.range)
  // 行号：javadoc 所在行（跳转时先看到说明，符合 IDEA 的行为）。
  assert.equal(lineAt(FIXTURE, method.range.from), 7)
})

test('★ 字段多声明：一个块、两个名字都能按名字命中', () => {
  const tree = parseJava(FIXTURE)
  const members = membersOf(tree, FIXTURE)
  const field = members.find((member) => member.kind === 'field')
  assert.ok(field !== undefined)
  assert.equal(field.name, 'a')
  assert.deepEqual(field.names, ['a', 'b'])
  const hits = declarationsNamed(tree, FIXTURE, 'b')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.names.includes('b'), true)
})

test('★ bodyAt 取最内层类体；嵌套类里移动的是内层方法', () => {
  const tree = parseJava(FIXTURE)
  const inner = bodyAt(tree, FIXTURE, at(FIXTURE, 'void inner'))
  assert.ok(inner !== undefined)
  assert.equal(inner.container, 'UserService.Inner')
  assert.deepEqual(
    inner.members.map((member) => member.name),
    ['inner'],
  )
  const outer = bodyAt(tree, FIXTURE, at(FIXTURE, 'int a, b;'))
  assert.ok(outer !== undefined)
  assert.equal(outer.container, 'UserService')
  assert.ok(outer.members.some((member) => member.name === 'findUserById'))
  // 顶层类声明的头部（`{` 之前）落在最外层 body 里 → 可以移动整个嵌套类。
  const header = bodyAt(tree, FIXTURE, at(FIXTURE, 'class Inner'))
  assert.ok(header !== undefined)
  assert.equal(header.container, 'UserService')
})

test('★ 类体内部的 gap 是「上一个成员结尾 → 本成员 javadoc 起点」', () => {
  const tree = parseJava(FIXTURE)
  const body = bodyAt(tree, FIXTURE, at(FIXTURE, 'findUserById'))
  assert.ok(body !== undefined)
  const method = body.members.find((member) => member.name === 'findUserById')
  assert.ok(method !== undefined)
  assert.equal(method.gap, '\n  ', '第一个成员前应该只有换行 + 缩进')
  const field = body.members.find((member) => member.name === 'a')
  assert.ok(field !== undefined)
  assert.equal(field.gap, '\n\n  ', '字段前的空行应该计入 gap')
})

test('★ 同一行两个成员 → singleLine（附 A.2 边界 ②）', () => {
  const text = 'class A { void a() {} void b() {} }\n'
  const body = bodyAt(parseJava(text), text, at(text, 'void a'))
  assert.ok(body !== undefined)
  assert.equal(body.singleLine, true)
  const normal = 'class A {\n  void a() {}\n  void b() {}\n}\n'
  assert.equal(bodyAt(parseJava(normal), normal, 10)?.singleLine, false)
})

test('★ 中文注释 + CRLF：javadoc 按行往上吞，换行不被拆坏', () => {
  const text = [
    'class 用户 {',
    '  /**',
    '   * 中文说明第一行。',
    '   * 第二行。',
    '   */',
    '  void 处理() {}',
    '}',
    '',
  ].join('\r\n')
  const tree = parseJava(text)
  const members = membersOf(tree, text)
  const method = members.find((member) => member.name === '处理')
  assert.ok(method !== undefined)
  assert.match(method.javadoc, /中文说明第一行。/)
  assert.match(method.javadoc, /第二行。/)
  assert.equal(method.container, '用户')
  assert.ok(text.slice(method.range.from, method.range.to).includes('/**'))
  assert.ok(!text.slice(method.range.from, method.range.to).includes('class 用户'), 'range 吃进了类声明')
})

test('★ javadoc 和成员之间隔了空行 → 不归它', () => {
  const text = 'class A {\n  /** 别给我 */\n\n  void m() {}\n}\n'
  const method = membersOf(parseJava(text), text).find((member) => member.name === 'm')
  assert.ok(method !== undefined)
  assert.equal(method.javadoc, '')
  assert.equal(text.slice(method.range.from, method.range.to), 'void m() {}')
})

test('★ 行注释也按行往上吞（`//` 连续行）', () => {
  const text = 'class A {\n  // 一\n  // 二\n  void m() {}\n}\n'
  const method = membersOf(parseJava(text), text).find((member) => member.name === 'm')
  assert.ok(method !== undefined)
  assert.equal(method.javadoc, '// 一\n  // 二')
})

test('★ syntaxErrorCount 数 ERROR（移动前后比较用）', () => {
  assert.equal(syntaxErrorCount(parseJava('class A {}\n')), 0)
  assert.ok(syntaxErrorCount(parseJava('class A { void m( {} }\n')) > 0)
})

test('★ lineAt 1-based，且越界会被夹住', () => {
  assert.equal(lineAt('a\nb\nc', 0), 1)
  assert.equal(lineAt('a\nb\nc', 2), 2)
  assert.equal(lineAt('a\nb\nc', 4), 3)
  assert.equal(lineAt('a\nb\nc', 999), 3)
})

test('★ 语言扩展自带折叠（方法体 / 类体都能折，P7-1 的「折叠」验收）', () => {
  const doc = 'class A {\n  void a() {\n    int x = 1;\n  }\n}\n'
  const state = EditorState.create({ doc, extensions: [java()] })
  const methodLine = state.doc.line(2)
  const classLine = state.doc.line(1)
  assert.ok(foldable(state, methodLine.from, methodLine.to) !== null, '方法体折不了')
  assert.ok(foldable(state, classLine.from, classLine.to) !== null, '类体折不了')
})
